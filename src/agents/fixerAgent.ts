import fs from "node:fs";
import path from "node:path";
import { runAgent } from "@future-agi/omega-sdk";
import type { DeadHourConfig } from "../config.ts";
import {
  applyAndCommitFixInWorktree,
  cleanupIsolatedWorktree,
  createIsolatedWorktree,
  makeUniqueFixBranchName,
  type IsolatedWorktreeContext,
} from "../git-helper.ts";
import type { JsonlLogger } from "../logger.ts";
import { runSinglePytest } from "../pytest-runner.ts";
import type {
  CheckpointState,
  CheckpointStore,
  FixerTestResult,
  FlakyTestSummary,
  VerificationStatus,
} from "../state/checkpoint.ts";
import type { DeadHourMemoryStore, RecalledFixMemory } from "../state/memory.ts";
import { getFlakyTestsFromCheckpoint } from "./scoutAgent.ts";

export interface FixProposal {
  rootCause: string;
  updatedContent: string;
  summary: string;
  notes?: string;
}

export interface FixProposalRequest {
  testFile: string;
  fileContent: string;
  flakyTests: FlakyTestSummary[];
  config: DeadHourConfig;
  priorMemories?: RecalledFixMemory[];
}

export type FixProposalFn = (request: FixProposalRequest) => Promise<FixProposal>;

export interface FixerAgentOptions {
  config: DeadHourConfig;
  logger: JsonlLogger;
  checkpointStore: CheckpointStore;
  state: CheckpointState;
  rootDir?: string;
  timeoutMs?: number;
  proposeFix?: FixProposalFn;
  memoryStore?: DeadHourMemoryStore;
  shouldStop?: () => boolean;
}

const FIXER_SYSTEM_INSTRUCTIONS = [
  "You are DeadHour's Fixer Agent, an expert Python/pytest engineer specializing in eliminating flaky tests.",
  "Analyze the flaky test file and the captured failure logs carefully.",
  "Propose the smallest safe change to remove non-determinism (timing races, unseeded randomness, shared mutable state, clock dependence, ordering assumptions, or missing isolation/fixtures) while preserving the test's real assertions.",
  "You MUST NOT:",
  "- weaken, alter, or remove existing assertions",
  "- raise time budgets, latency limits, or numeric thresholds",
  "- add skip, xfail, flaky markers, or retry loops/decorators",
  "- change simulated latency (e.g., time.sleep durations) or random ranges just to make a test pass",
  "You MAY seed or mock randomness (e.g., random.seed or monkeypatch), inject a fake clock, or use proper thread synchronization (e.g., threading.Event or thread.join), as long as the test still checks the same behaviour.",
  "Respond with ONLY a single valid JSON object (no extra prose) matching this exact shape:",
  '{ "rootCause": string, "updatedContent": string, "summary": string, "notes": string }',
  "- rootCause: concise explanation of why the test(s) are flaky.",
  "- updatedContent: the COMPLETE updated content of the Python test file.",
  "- summary: short one-line fix summary suitable for a git commit message.",
  "- notes: brief caveats or follow-up advice for human reviewers.",
].join("\n");

function extractJsonObject(raw: string): string {
  const trimmed = raw.trim();
  const fenceStart = trimmed.indexOf("```");
  if (fenceStart >= 0) {
    const afterOpen = fenceStart + 3;
    const fenceEnd = trimmed.indexOf("```", afterOpen);
    if (fenceEnd > afterOpen) {
      const inner = trimmed.slice(afterOpen, fenceEnd).trimStart();
      const withoutLang = inner.toLowerCase().startsWith("json")
        ? inner.slice(4)
        : inner;
      return withoutLang.trim();
    }
  }
  const firstBrace = trimmed.indexOf("{");
  const lastBrace = trimmed.lastIndexOf("}");
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    return trimmed.slice(firstBrace, lastBrace + 1);
  }
  return trimmed;
}

export function parseFixProposal(raw: string): FixProposal {
  const jsonText = extractJsonObject(raw);
  const parsed: unknown = JSON.parse(jsonText);

  if (typeof parsed !== "object" || parsed === null) {
    throw new Error("Gemini fix proposal must be a JSON object");
  }

  const record = parsed as Record<string, unknown>;
  if (typeof record.rootCause !== "string" || !record.rootCause.trim()) {
    throw new Error("Gemini fix proposal is missing a non-empty 'rootCause' string");
  }
  if (typeof record.updatedContent !== "string" || !record.updatedContent.trim()) {
    throw new Error("Gemini fix proposal is missing a non-empty 'updatedContent' string");
  }

  const summary =
    typeof record.summary === "string" && record.summary.trim()
      ? record.summary.trim()
      : "stabilize flaky pytest test";
  const notes =
    typeof record.notes === "string" && record.notes.trim()
      ? record.notes.trim()
      : undefined;

  return {
    rootCause: record.rootCause.trim(),
    updatedContent: record.updatedContent,
    summary,
    ...(notes === undefined ? {} : { notes }),
  };
}

function buildFixPrompt(request: FixProposalRequest): string {
  const sections: string[] = [
    `Target test file: ${request.testFile}`,
    "",
    "Flaky test summaries and failure logs:",
  ];

  for (const test of request.flakyTests) {
    sections.push(
      `### ${test.testId}`,
      `- Pass/Fail/Total: ${test.passCount}/${test.failCount}/${test.totalRuns}`,
      `- Flakiness Score: ${test.flakinessScore}`
    );

    const failures = test.runs.filter((run) => run.outcome !== "PASS" && run.stackTrace);
    if (failures.length === 0) {
      sections.push("- Captured stack traces: (none)");
    } else {
      for (const failure of failures.slice(0, 3)) {
        sections.push(
          `- Run #${failure.runIndex} (${failure.outcome}, ${failure.durationMs}ms):`,
          "```text",
          failure.stackTrace ?? "",
          "```"
        );
      }
    }
    sections.push("");
  }

  if (request.priorMemories && request.priorMemories.length > 0) {
    sections.push(
      "Historical context from Omega Memory (prior runs on this file):"
    );
    for (const mem of request.priorMemories) {
      sections.push(`- [${mem.status ?? "History"}] ${mem.content}`);
    }
    sections.push("");
  }

  sections.push(
    "Current file contents:",
    "```python",
    request.fileContent,
    "```",
    "",
    "Return ONLY the JSON object with rootCause, updatedContent, summary, and notes."
  );

  return sections.join("\n");
}

function ensureGeminiApiKeyEnv(config: DeadHourConfig): boolean {
  const key =
    config.geminiApiKey ?? process.env.GEMINI_API_KEY ?? process.env.GOOGLE_API_KEY;
  if (!key) {
    return false;
  }
  if (!process.env.GEMINI_API_KEY) {
    process.env.GEMINI_API_KEY = key;
  }
  return true;
}

const MAX_GEMINI_ATTEMPTS = 3;
const GEMINI_RETRY_BACKOFF_MS = 1500;

function isTransientModelError(error: unknown): boolean {
  const message = (error instanceof Error ? error.message : String(error)).toLowerCase();
  return (
    message.includes("stream ended before") ||
    message.includes("incomplete") ||
    message.includes("stalled") ||
    message.includes("fetch failed") ||
    message.includes("timeout") ||
    message.includes("429") ||
    message.includes("503") ||
    message.includes("500") ||
    message.includes("econnreset")
  );
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function requestFixProposalFromGemini(
  request: FixProposalRequest
): Promise<FixProposal> {
  if (!ensureGeminiApiKeyEnv(request.config)) {
    throw new Error(
      "Missing Gemini API key. Set GEMINI_API_KEY or GOOGLE_API_KEY in the environment or config."
    );
  }

  const prompt = buildFixPrompt(request);
  let lastError: unknown;

  for (let attempt = 1; attempt <= MAX_GEMINI_ATTEMPTS; attempt += 1) {
    try {
      const output = await runAgent(
        {
          id: "deadhour-fixer",
          name: "DeadHour Fixer Agent",
          instructions: FIXER_SYSTEM_INSTRUCTIONS,
          model: request.config.geminiModel,
        },
        prompt
      );

      const contentText = typeof output.content === "string"
        ? output.content
        : output.content.map((part) => ("text" in part ? String(part.text ?? "") : "")).join("");

      return parseFixProposal(contentText);
    } catch (error) {
      lastError = error;
      if (attempt < MAX_GEMINI_ATTEMPTS && isTransientModelError(error)) {
        await sleep(GEMINI_RETRY_BACKOFF_MS * attempt);
        continue;
      }
      throw error;
    }
  }

  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

const SKIP_OR_XFAIL_RE =
  /\b(?:pytest\.skip|pytest\.mark\.skip|pytest\.mark\.skipif|pytest\.xfail|pytest\.mark\.xfail|unittest\.skip|skipTest)\b/;
const RETRY_OR_FLAKY_RE =
  /\b(?:pytest\.mark\.flaky|reruns|tenacity|retrying)\b|@retry\b/;
const NUMERIC_ASSIGN_RE =
  /^([a-zA-Z_][a-zA-Z0-9_]*)\s*=\s*(-?\d+(?:\.\d+)?)(?=\s|$|#)/;
const COMPARISON_NUM_RE = /(?:<=|>=|<|>|==|!=)\s*(-?\d+(?:\.\d+)?)\b/g;

function extractFunctionCalls(line: string, fnName: string): string[] {
  const calls: string[] = [];
  const token = `${fnName}(`;
  let searchFrom = 0;

  while (searchFrom < line.length) {
    const start = line.indexOf(token, searchFrom);
    if (start < 0) break;

    let depth = 0;
    let end = -1;
    for (let i = start + token.length - 1; i < line.length; i += 1) {
      if (line[i] === "(") depth += 1;
      else if (line[i] === ")") {
        depth -= 1;
        if (depth === 0) {
          end = i;
          break;
        }
      }
    }
    if (end < 0) break;
    calls.push(line.slice(start, end + 1));
    searchFrom = end + 1;
  }

  return calls;
}

function isCommentOnly(trimmedLine: string): boolean {
  return trimmedLine.length === 0 || trimmedLine.startsWith("#");
}

function isAssertionLine(trimmedLine: string): boolean {
  return trimmedLine.startsWith("assert ") || trimmedLine.startsWith("self.assert");
}

function extractRandomCalls(line: string): string[] {
  const names = [
    "random.uniform",
    "random.randint",
    "random.randrange",
    "random.choice",
    "random.choices",
    "random.gauss",
    "random.normalvariate",
    "random.expovariate",
  ];
  const found: string[] = [];
  for (const name of names) {
    found.push(...extractFunctionCalls(line, name));
  }
  return found;
}

/**
 * Inspects a unified git diff for changes that may weaken or hide a flaky test
 * instead of fixing its root cause. Returns human-readable reasons; empty means
 * no suspicious edit was detected.
 */
export function inspectFixDiff(diff: string): string[] {
  const removed: string[] = [];
  const added: string[] = [];

  for (const rawLine of diff.split(/\r?\n/)) {
    if (rawLine.startsWith("---") || rawLine.startsWith("+++")) continue;
    if (rawLine.startsWith("-")) {
      const trimmed = rawLine.slice(1).trim();
      if (!isCommentOnly(trimmed)) removed.push(trimmed);
    } else if (rawLine.startsWith("+")) {
      const trimmed = rawLine.slice(1).trim();
      if (!isCommentOnly(trimmed)) added.push(trimmed);
    }
  }

  const reasons = new Set<string>();
  const addedSet = new Set(added);

  for (const line of added) {
    if (SKIP_OR_XFAIL_RE.test(line)) {
      reasons.add(`Added skip/xfail marker: ${line}`);
    }
    if (RETRY_OR_FLAKY_RE.test(line)) {
      reasons.add(`Added retry/flaky marker: ${line}`);
    }
  }

  for (const line of removed) {
    if (isAssertionLine(line) && !addedSet.has(line)) {
      reasons.add(`Changed or removed assertion: ${line}`);
    }
  }

  const removedNums = new Map<string, string>();
  for (const line of removed) {
    const match = NUMERIC_ASSIGN_RE.exec(line);
    if (match) removedNums.set(match[1], match[2]);
  }
  for (const line of added) {
    const match = NUMERIC_ASSIGN_RE.exec(line);
    if (
      match &&
      removedNums.has(match[1]) &&
      Number(removedNums.get(match[1])) !== Number(match[2])
    ) {
      reasons.add(
        `Changed numeric threshold: ${match[1]} (${removedNums.get(match[1])} -> ${match[2]})`
      );
    }
  }

  const removedComparisons = new Set<string>();
  for (const line of removed) {
    for (const match of line.matchAll(COMPARISON_NUM_RE)) {
      removedComparisons.add(match[1]);
    }
  }
  for (const line of added) {
    for (const match of line.matchAll(COMPARISON_NUM_RE)) {
      if (removedComparisons.size > 0 && !removedComparisons.has(match[1])) {
        reasons.add(`Changed comparison threshold: ${line}`);
      }
    }
  }

  const removedSleeps = removed.flatMap((line) => extractFunctionCalls(line, "time.sleep"));
  const addedSleeps = added.flatMap((line) => extractFunctionCalls(line, "time.sleep"));
  for (const sleepCall of addedSleeps) {
    if (!removedSleeps.includes(sleepCall)) {
      reasons.add(`Changed or added sleep duration: ${sleepCall}`);
    }
  }

  const removedRandoms = removed.flatMap((line) => extractRandomCalls(line));
  const addedRandoms = added.flatMap((line) => extractRandomCalls(line));
  for (const randomCall of removedRandoms) {
    if (!addedRandoms.includes(randomCall)) {
      reasons.add(`Changed or removed random range: ${randomCall}`);
    }
  }

  return [...reasons];
}

function groupFlakyTestsByFile(
  flakyTests: FlakyTestSummary[]
): Map<string, FlakyTestSummary[]> {
  const grouped = new Map<string, FlakyTestSummary[]>();
  for (const test of flakyTests) {
    const existing = grouped.get(test.testFile);
    if (existing) {
      existing.push(test);
    } else {
      grouped.set(test.testFile, [test]);
    }
  }
  return grouped;
}

function makeBatchFixerResults(
  flakyTests: FlakyTestSummary[],
  fields: {
    branchName: string;
    rootCause: string;
    diff: string;
    status: VerificationStatus;
    verificationRuns: number;
    verificationPasses: number;
    notes?: string;
  }
): Record<string, FixerTestResult> {
  const completedAt = new Date().toISOString();
  const entries: Record<string, FixerTestResult> = {};
  for (const test of flakyTests) {
    entries[test.testId] = {
      testId: test.testId,
      testFile: test.testFile,
      branchName: fields.branchName,
      rootCause: fields.rootCause,
      diff: fields.diff,
      status: fields.status,
      verificationRuns: fields.verificationRuns,
      verificationPasses: fields.verificationPasses,
      ...(fields.notes === undefined ? {} : { notes: fields.notes }),
      completedAt,
    };
  }
  return entries;
}

/**
 * Analyzes flaky test logs with Gemini, creates an isolated git branch/worktree
 * per affected file, applies the proposed fix, re-runs each flaky test to mark
 * it Verified or Needs Review, and checkpoints after each file.
 */
export async function runFixerAgent(
  options: FixerAgentOptions
): Promise<CheckpointState> {
  const { config, logger, checkpointStore } = options;
  const rootDir = options.rootDir ?? process.cwd();
  const proposeFix = options.proposeFix ?? requestFixProposalFromGemini;

  let state: CheckpointState = {
    ...options.state,
    stage: "fixer",
  };

  const flakyTests = getFlakyTestsFromCheckpoint(state);
  const groupedByFile = groupFlakyTestsByFile(flakyTests);
  const completedSet = new Set(state.completedFixerFiles);
  let recalledCount = state.memorySummary?.recalledCount ?? 0;
  let storedCount = state.memorySummary?.storedCount ?? 0;

  logger.info(
    "fixer",
    "start",
    `Fixer started for ${flakyTests.length} flaky test(s) across ${groupedByFile.size} file(s)`,
    {
      flakyCount: flakyTests.length,
      fileCount: groupedByFile.size,
      dryRun: config.dryRun,
      model: config.geminiModel,
    }
  );

  for (const [testFile, fileFlakyTests] of groupedByFile.entries()) {
    if (options.shouldStop?.()) {
      logger.warn(
        "fixer",
        "interrupted",
        `Fixer paused before ${testFile} (${state.completedFixerFiles.length}/${groupedByFile.size} file(s) checkpointed)`,
        {
          testFile,
          completedCount: state.completedFixerFiles.length,
          totalFiles: groupedByFile.size,
        }
      );
      return state;
    }

    if (completedSet.has(testFile)) {
      logger.debug("fixer", "skip_file", `Skipping already processed file ${testFile}`, {
        testFile,
      });
      continue;
    }

    const sourcePath = path.resolve(rootDir, testFile);
    if (!fs.existsSync(sourcePath)) {
      const notes = `Source test file not found at ${sourcePath}`;
      logger.error("fixer", "missing_file", notes, { testFile, sourcePath });

      completedSet.add(testFile);
      state = {
        ...state,
        completedFixerFiles: [...completedSet],
        fixerResults: {
          ...state.fixerResults,
          ...makeBatchFixerResults(fileFlakyTests, {
            branchName: "",
            rootCause: "Unable to read flaky test file.",
            diff: "",
            status: "Needs Review",
            verificationRuns: 0,
            verificationPasses: 0,
            notes,
          }),
        },
      };
      state = checkpointStore.save(state);
      continue;
    }

    if (config.dryRun) {
      let rootCause = "Dry run enabled; Gemini analysis skipped (no API key configured).";
      let notes = "Dry run enabled; no git branch created and no fix applied.";

      if (options.proposeFix || ensureGeminiApiKeyEnv(config)) {
        try {
          const fileContent = fs.readFileSync(sourcePath, "utf8");
          const proposal = await proposeFix({
            testFile,
            fileContent,
            flakyTests: fileFlakyTests,
            config,
          });
          rootCause = proposal.rootCause;
          notes = proposal.notes
            ? `${notes} Proposed summary: ${proposal.summary}. ${proposal.notes}`
            : `${notes} Proposed summary: ${proposal.summary}.`;
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          notes = `Dry run analysis failed: ${message}`;
          logger.warn("fixer", "dry_run_analysis_failed", notes, { testFile, error: message });
        }
      }

      completedSet.add(testFile);
      state = {
        ...state,
        completedFixerFiles: [...completedSet],
        fixerResults: {
          ...state.fixerResults,
          ...makeBatchFixerResults(fileFlakyTests, {
            branchName: "dry-run",
            rootCause,
            diff: "",
            status: "Skipped",
            verificationRuns: 0,
            verificationPasses: 0,
            notes,
          }),
        },
      };
      state = checkpointStore.save(state);
      logger.info("fixer", "file_skipped_dry_run", `Dry-run skipped branch/fix for ${testFile}`, {
        testFile,
        testIds: fileFlakyTests.map((t) => t.testId),
      });
      continue;
    }

    const fileContent = fs.readFileSync(sourcePath, "utf8");

    let priorMemories: RecalledFixMemory[] = [];
    if (options.memoryStore) {
      try {
        priorMemories = await options.memoryStore.recallPriorFixes(
          testFile,
          fileFlakyTests.map((t) => t.testName)
        );
        if (priorMemories.length > 0) {
          recalledCount += priorMemories.length;
          logger.info(
            "fixer",
            "memory_recalled",
            `Recalled ${priorMemories.length} prior Omega Memory record(s) for ${testFile}`,
            {
              testFile,
              count: priorMemories.length,
              memoryIds: priorMemories.map((m) => m.id),
            }
          );
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        logger.warn("fixer", "memory_recall_failed", `Omega Memory recall failed for ${testFile}: ${message}`, {
          testFile,
          error: message,
        });
      }
    }

    let proposal: FixProposal;
    try {
      logger.info("fixer", "analyze", `Analyzing ${testFile} with ${config.geminiModel}`, {
        testFile,
        testIds: fileFlakyTests.map((t) => t.testId),
        priorMemoryCount: priorMemories.length,
      });
      proposal = await proposeFix({
        testFile,
        fileContent,
        flakyTests: fileFlakyTests,
        config,
        ...(priorMemories.length > 0 ? { priorMemories } : {}),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      logger.error("fixer", "analyze_failed", `Fix proposal failed for ${testFile}: ${message}`, {
        testFile,
        error: message,
      });

      completedSet.add(testFile);
      state = {
        ...state,
        completedFixerFiles: [...completedSet],
        fixerResults: {
          ...state.fixerResults,
          ...makeBatchFixerResults(fileFlakyTests, {
            branchName: "",
            rootCause: `Analysis failed: ${message}`,
            diff: "",
            status: "Needs Review",
            verificationRuns: 0,
            verificationPasses: 0,
            notes: "Gemini analysis did not produce a valid fix proposal.",
          }),
        },
      };
      state = checkpointStore.save(state);
      continue;
    }

    let worktree: IsolatedWorktreeContext | undefined;
    const branchName = makeUniqueFixBranchName(testFile, state.runId, rootDir);
    const fileResults: Record<string, FixerTestResult> = {};

    try {
      worktree = createIsolatedWorktree({
        cwd: rootDir,
        branchName,
        baseBranch: config.baseBranch,
        targetFileRelative: testFile,
      });

      logger.info("fixer", "branch_created", `Created isolated branch ${branchName} for ${testFile}`, {
        testFile,
        branchName,
        baseBranch: worktree.baseBranch,
      });

      const commitMessage = `fix(deadhour): ${proposal.summary}`;
      const diff = applyAndCommitFixInWorktree(
        worktree,
        proposal.updatedContent,
        commitMessage
      );

      if (diff.length === 0) {
        logger.warn("fixer", "empty_diff", `Proposed fix made no changes to ${testFile}`, {
          testFile,
          branchName,
        });
        Object.assign(
          fileResults,
          makeBatchFixerResults(fileFlakyTests, {
            branchName,
            rootCause: proposal.rootCause,
            diff: "",
            status: "Needs Review",
            verificationRuns: 0,
            verificationPasses: 0,
            notes: proposal.notes
              ? `No changes produced by proposal. ${proposal.notes}`
              : "No changes produced by proposal.",
          })
        );
      } else {
        logger.info("fixer", "fix_committed", `Committed proposed fix on ${branchName}`, {
          testFile,
          branchName,
          diffLength: diff.length,
        });

        const reviewReasons = inspectFixDiff(diff);

        for (const test of fileFlakyTests) {
          let passes = 0;
          let firstFailure: string | undefined;

          for (let runIndex = 1; runIndex <= config.verifyRuns; runIndex += 1) {
            const record = runSinglePytest(test.testId, runIndex, {
              pythonBin: config.pythonBin,
              cwd: worktree.worktreePath,
              ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
            });
            if (record.outcome === "PASS") {
              passes += 1;
            } else if (!firstFailure && record.stackTrace) {
              firstFailure = record.stackTrace.split(/\r?\n/)[0];
            }
          }

          const passedAll = passes === config.verifyRuns;
          const status: VerificationStatus =
            passedAll && reviewReasons.length === 0 ? "Verified" : "Needs Review";
          const noteParts: string[] = [];
          if (proposal.notes) {
            noteParts.push(proposal.notes);
          }
          if (reviewReasons.length > 0) {
            noteParts.push(`Flagged for review: ${reviewReasons.join("; ")}.`);
          }
          if (!passedAll) {
            noteParts.push(
              `Verification passed ${passes}/${config.verifyRuns} run(s).${firstFailure ? ` First failure: ${firstFailure}` : ""}`
            );
          }
          const notes = noteParts.length > 0 ? noteParts.join(" ") : undefined;

          fileResults[test.testId] = {
            testId: test.testId,
            testFile,
            branchName,
            rootCause: proposal.rootCause,
            diff,
            status,
            verificationRuns: config.verifyRuns,
            verificationPasses: passes,
            ...(reviewReasons.length > 0 ? { reviewReasons } : {}),
            ...(notes === undefined ? {} : { notes }),
            completedAt: new Date().toISOString(),
          };

          logger.info(
            "fixer",
            "verified",
            `${test.testId}: ${status} (${passes}/${config.verifyRuns} passed on ${branchName})`,
            {
              testId: test.testId,
              testFile,
              branchName,
              status,
              verificationRuns: config.verifyRuns,
              verificationPasses: passes,
              ...(reviewReasons.length > 0 ? { reviewReasons } : {}),
            }
          );
        }
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      logger.error("fixer", "apply_or_verify_failed", `Error fixing ${testFile}: ${message}`, {
        testFile,
        branchName,
        error: message,
      });

      Object.assign(
        fileResults,
        makeBatchFixerResults(fileFlakyTests, {
          branchName,
          rootCause: proposal.rootCause,
          diff: "",
          status: "Needs Review",
          verificationRuns: 0,
          verificationPasses: 0,
          notes: `Failed while applying or verifying fix: ${message}`,
        })
      );
    } finally {
      if (worktree) {
        cleanupIsolatedWorktree(worktree, rootDir);
      }
    }

    if (options.memoryStore) {
      const scoreByTestId = new Map(fileFlakyTests.map((t) => [t.testId, t.flakinessScore]));
      for (const result of Object.values(fileResults)) {
        try {
          const savedRecord = await options.memoryStore.recordFixOutcome(result, {
            runId: state.runId,
            flakinessScore: scoreByTestId.get(result.testId) ?? 0,
          });
          if (savedRecord) {
            storedCount += 1;
            logger.info(
              "fixer",
              "memory_stored",
              `Stored Omega Memory record ${savedRecord.id} for ${result.testId} (${result.status})`,
              {
                testId: result.testId,
                memoryId: savedRecord.id,
                status: result.status,
              }
            );
          }
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          logger.warn("fixer", "memory_store_failed", `Omega Memory store failed for ${result.testId}: ${message}`, {
            testId: result.testId,
            error: message,
          });
        }
      }
    }

    completedSet.add(testFile);
    state = {
      ...state,
      completedFixerFiles: [...completedSet],
      fixerResults: {
        ...state.fixerResults,
        ...fileResults,
      },
      memorySummary: {
        ...state.memorySummary,
        recalledCount,
        storedCount,
      },
    };
    state = checkpointStore.save(state);
  }

  const allResults = Object.values(state.fixerResults);
  const verifiedCount = allResults.filter((r) => r.status === "Verified").length;
  const needsReviewCount = allResults.filter((r) => r.status === "Needs Review").length;
  const skippedCount = allResults.filter((r) => r.status === "Skipped").length;

  state = {
    ...state,
    stage: "reporter",
  };
  state = checkpointStore.save(state);

  logger.info(
    "fixer",
    "completed",
    `Fixer completed: ${verifiedCount} Verified, ${needsReviewCount} Needs Review, ${skippedCount} Skipped`,
    {
      verifiedCount,
      needsReviewCount,
      skippedCount,
    }
  );

  return state;
}
