import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { resolveConfig } from "./config.ts";
import type { LogEntry } from "./logger.ts";
import { DeadHourMemoryStore, type MemorySummaryStats } from "./state/memory.ts";

export interface ShiftReportInput {
  shiftId: string;
  startedAt: string;
  endedAt: string;
  soakLogPath: string;
  runsDir: string;
  reportsDir: string;
  memoryPath: string;
  cycles: number;
  passedCycles: number;
  failedCycles: number;
  resumedCycles: number;
  dryRun: boolean;
}

interface FlakyAggregate {
  testId: string;
  occurrences: number;
  minScore: number;
  maxScore: number;
  firstSeen: string;
  lastSeen: string;
  lastRatio: string;
}

interface ShiftMetrics {
  runIds: Set<string>;
  omegaCheckpoints: number;
  omegaResumes: number;
  memoryRecalls: number;
  memoryStores: number;
  verifiedCount: number;
  needsReviewCount: number;
  skippedCount: number;
  branches: Set<string>;
  flakyByTest: Map<string, FlakyAggregate>;
  errors: string[];
  reportPaths: string[];
}

function sanitizeSegment(value: string): string {
  return value.replaceAll(/[^a-zA-Z0-9_-]/g, "-");
}

function formatDuration(startedAt: string, endedAt: string): string {
  const startMs = Date.parse(startedAt);
  const endMs = Date.parse(endedAt);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs < startMs) {
    return "n/a";
  }
  const totalSec = Math.floor((endMs - startMs) / 1000);
  const hours = Math.floor(totalSec / 3600);
  const minutes = Math.floor((totalSec % 3600) / 60);
  const seconds = totalSec % 60;
  return `${hours}h ${minutes}m ${seconds}s`;
}

function parseArgs(argv: string[]): Partial<ShiftReportInput> {
  const out: Partial<ShiftReportInput> = {};
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const value = argv[i + 1];
    switch (flag) {
      case "--shift-id":
        if (value) { out.shiftId = value; i += 1; }
        break;
      case "--started-at":
        if (value) { out.startedAt = value; i += 1; }
        break;
      case "--ended-at":
        if (value) { out.endedAt = value; i += 1; }
        break;
      case "--log":
        if (value) { out.soakLogPath = value; i += 1; }
        break;
      case "--runs-dir":
        if (value) { out.runsDir = value; i += 1; }
        break;
      case "--reports-dir":
        if (value) { out.reportsDir = value; i += 1; }
        break;
      case "--memory-path":
        if (value) { out.memoryPath = value; i += 1; }
        break;
      case "--cycles":
        if (value) { out.cycles = Number.parseInt(value, 10) || 0; i += 1; }
        break;
      case "--passed":
        if (value) { out.passedCycles = Number.parseInt(value, 10) || 0; i += 1; }
        break;
      case "--failed":
        if (value) { out.failedCycles = Number.parseInt(value, 10) || 0; i += 1; }
        break;
      case "--resumed":
        if (value) { out.resumedCycles = Number.parseInt(value, 10) || 0; i += 1; }
        break;
      case "--dry-run":
        out.dryRun = value !== "false";
        if (value === "true" || value === "false") { i += 1; }
        break;
      default:
        break;
    }
  }
  return out;
}

function collectJsonlEntries(runsDir: string, startedAtMs: number): LogEntry[] {
  if (!fs.existsSync(runsDir)) {
    return [];
  }
  const files = fs
    .readdirSync(runsDir)
    .filter((name) => name.endsWith(".jsonl"))
    .sort((a, b) => a.localeCompare(b));

  const entries: LogEntry[] = [];
  for (const file of files) {
    const raw = fs.readFileSync(path.join(runsDir, file), "utf8");
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed) as LogEntry;
        const tsMs = Date.parse(parsed.timestamp);
        if (Number.isFinite(startedAtMs) && Number.isFinite(tsMs) && tsMs < startedAtMs) {
          continue;
        }
        entries.push(parsed);
      } catch {
        // Skip malformed partial line if process was killed mid-write
      }
    }
  }
  entries.sort((a, b) => a.timestamp.localeCompare(b.timestamp));
  return entries;
}

function aggregateMetrics(entries: LogEntry[]): ShiftMetrics {
  const m: ShiftMetrics = {
    runIds: new Set<string>(),
    omegaCheckpoints: 0,
    omegaResumes: 0,
    memoryRecalls: 0,
    memoryStores: 0,
    verifiedCount: 0,
    needsReviewCount: 0,
    skippedCount: 0,
    branches: new Set<string>(),
    flakyByTest: new Map<string, FlakyAggregate>(),
    errors: [],
    reportPaths: [],
  };

  for (const entry of entries) {
    m.runIds.add(entry.runId);
    const data = entry.data ?? {};

    if (entry.agent === "orchestrator" && entry.step === "omega_checkpoint") {
      m.omegaCheckpoints += 1;
    } else if (entry.agent === "orchestrator" && (entry.step === "omega_resume" || entry.step === "resume")) {
      m.omegaResumes += 1;
    } else if (entry.agent === "scout" && entry.step === "test_result" && data.isFlaky === true) {
      const testId = typeof data.testId === "string" ? data.testId : "unknown";
      const score = typeof data.flakinessScore === "number" ? data.flakinessScore : 0;
      const passCount = typeof data.passCount === "number" ? data.passCount : 0;
      const totalRuns = typeof data.totalRuns === "number" ? data.totalRuns : 0;
      const ratio = `${passCount}/${totalRuns}`;
      const existing = m.flakyByTest.get(testId);
      if (existing) {
        existing.occurrences += 1;
        existing.minScore = Math.min(existing.minScore, score);
        existing.maxScore = Math.max(existing.maxScore, score);
        existing.lastSeen = entry.timestamp;
        existing.lastRatio = ratio;
      } else {
        m.flakyByTest.set(testId, {
          testId,
          occurrences: 1,
          minScore: score,
          maxScore: score,
          firstSeen: entry.timestamp,
          lastSeen: entry.timestamp,
          lastRatio: ratio,
        });
      }
    } else if (entry.agent === "fixer" && entry.step === "memory_recalled") {
      m.memoryRecalls += typeof data.count === "number" ? data.count : 1;
    } else if (entry.agent === "fixer" && entry.step === "memory_stored") {
      m.memoryStores += 1;
    } else if (entry.agent === "fixer" && entry.step === "verified") {
      if (data.status === "Verified") {
        m.verifiedCount += 1;
      } else if (data.status === "Needs Review") {
        m.needsReviewCount += 1;
      }
      if (typeof data.branchName === "string" && data.branchName && data.branchName !== "dry-run") {
        m.branches.add(data.branchName);
      }
    } else if (entry.agent === "fixer" && entry.step === "file_skipped_dry_run") {
      const ids = Array.isArray(data.testIds) ? data.testIds.length : 1;
      m.skippedCount += ids;
    } else if (entry.agent === "reporter" && entry.step === "report_written" && typeof data.reportPath === "string") {
      m.reportPaths.push(data.reportPath);
    }

    if (entry.level === "error") {
      m.errors.push(`- \`${entry.timestamp}\` [${entry.agent}/${entry.step}] ${entry.message}`);
    }
  }

  return m;
}

export function buildShiftReportMarkdown(
  input: ShiftReportInput,
  metrics: ShiftMetrics,
  memoryStats?: MemorySummaryStats
): string {
  const duration = formatDuration(input.startedAt, input.endedAt);
  const flakyRows = [...metrics.flakyByTest.values()].sort((a, b) => b.maxScore - a.maxScore);
  const branches = [...metrics.branches].sort((a, b) => a.localeCompare(b));

  const lines: string[] = [
    "# DeadHour Consolidated Morning Shift Report",
    "",
    `- **Shift ID:** \`${input.shiftId}\``,
    `- **Started:** ${input.startedAt}`,
    `- **Ended:** ${input.endedAt}`,
    `- **Total Duration:** ${duration}`,
    `- **Mode:** ${input.dryRun ? "Dry Run" : "Live (Gemini + Isolated Git Branches + Omega Memory)"}`,
    `- **Master Soak Log:** \`${input.soakLogPath}\``,
    "",
    "## Shift Summary",
    "",
    "| Metric | Value |",
    "| --- | ---: |",
    `| Cycles Run | ${input.cycles} |`,
    `| Cycles Passed | ${input.passedCycles} |`,
    `| Cycles Failed | ${input.failedCycles} |`,
    `| Resumed Cycles (Omega) | ${input.resumedCycles} |`,
    `| Distinct Run IDs | ${metrics.runIds.size} |`,
    `| Omega Checkpoints Saved | ${metrics.omegaCheckpoints} |`,
    `| Omega Resumes Triggered | ${metrics.omegaResumes} |`,
    `| Unique Flaky Tests Seen | ${flakyRows.length} |`,
    `| Verified Fixes | ${metrics.verifiedCount} |`,
    `| Needs Review | ${metrics.needsReviewCount} |`,
    `| Skipped (Dry Run) | ${metrics.skippedCount} |`,
    `| Isolated Fix Branches Created | ${branches.length} |`,
    "",
    "## Cross-Run Memory (`@future-agi/omega-memory`)",
    "",
    `- **Memory Store:** \`${input.memoryPath}\``,
    `- **Episodes Recalled During Shift:** ${metrics.memoryRecalls}`,
    `- **Episodes Stored During Shift:** ${metrics.memoryStores}`,
  ];

  if (memoryStats) {
    lines.push(
      `- **Total Remembered Records:** ${memoryStats.totalRecords} (${memoryStats.verifiedRecords} Verified, ${memoryStats.needsReviewRecords} Needs Review)`
    );
  }

  lines.push("", "## Unique Flaky Tests Seen (First → Last Observed)", "");
  if (flakyRows.length === 0) {
    lines.push("_No flaky tests were detected during this shift._");
  } else {
    lines.push(
      "| Test ID | Times Flagged | Score Range | Last Pass/Total | First Seen | Last Seen |",
      "| --- | ---: | ---: | ---: | --- | --- |"
    );
    for (const row of flakyRows) {
      const scoreRange =
        row.minScore === row.maxScore
          ? row.maxScore.toFixed(4)
          : `${row.minScore.toFixed(4)}–${row.maxScore.toFixed(4)}`;
      lines.push(
        `| \`${row.testId}\` | ${row.occurrences} | ${scoreRange} | ${row.lastRatio} | ${row.firstSeen} | ${row.lastSeen} |`
      );
    }
  }

  lines.push("", "## Isolated Fix Branches Created", "");
  if (branches.length === 0) {
    lines.push("_No fix branches created in this shift._");
  } else {
    for (const branch of branches.slice(0, 15)) {
      lines.push(`- \`${branch}\``);
    }
    if (branches.length > 15) {
      lines.push(`- _...and ${branches.length - 15} more (see master log)._`);
    }
  }

  lines.push("", "## Errors Encountered", "");
  if (metrics.errors.length === 0) {
    lines.push("_Zero errors logged across the entire shift._");
  } else {
    lines.push(...metrics.errors.slice(0, 20));
    if (metrics.errors.length > 20) {
      lines.push(`- _...and ${metrics.errors.length - 20} more (see cycle JSONL logs)._`);
    }
  }

  lines.push(
    "",
    "## Morning Review Checklist",
    "",
    branches.length > 0
      ? `- [ ] Review the latest verified fix branch (\`${branches[branches.length - 1]}\`) and merge into \`main\` once approved.`
      : "- [ ] No fix branches require review from this shift.",
    `- [ ] Inspect full shift timeline: \`${input.soakLogPath}\`.`,
    `- [ ] Per-cycle Morning Reports generated: ${metrics.reportPaths.length}.`,
    ""
  );

  return lines.join("\n");
}

export async function generateShiftReport(
  partial: Partial<ShiftReportInput> = {}
): Promise<{ reportPath: string; markdown: string }> {
  const config = resolveConfig();
  const endedAt = partial.endedAt ?? new Date().toISOString();
  const startedAt = partial.startedAt ?? endedAt;
  const shiftId = partial.shiftId ?? `shift-${sanitizeSegment(startedAt)}`;
  const input: ShiftReportInput = {
    shiftId,
    startedAt,
    endedAt,
    soakLogPath: partial.soakLogPath ?? path.join(config.runsDir, "soak-6h.log"),
    runsDir: path.resolve(partial.runsDir ?? config.runsDir),
    reportsDir: path.resolve(partial.reportsDir ?? config.reportsDir),
    memoryPath: path.resolve(partial.memoryPath ?? config.memoryPath),
    cycles: partial.cycles ?? 0,
    passedCycles: partial.passedCycles ?? 0,
    failedCycles: partial.failedCycles ?? 0,
    resumedCycles: partial.resumedCycles ?? 0,
    dryRun: partial.dryRun ?? false,
  };

  const startedAtMs = partial.startedAt ? Date.parse(partial.startedAt) : Number.NaN;
  const entries = collectJsonlEntries(input.runsDir, startedAtMs);
  const metrics = aggregateMetrics(entries);

  let memoryStats: MemorySummaryStats | undefined;
  try {
    if (fs.existsSync(input.memoryPath)) {
      const store = new DeadHourMemoryStore(input.memoryPath);
      memoryStats = await store.getStats();
    }
  } catch {
    memoryStats = undefined;
  }

  fs.mkdirSync(input.reportsDir, { recursive: true });
  const fileName = `shift-morning-report-${sanitizeSegment(input.shiftId)}.md`;
  const reportPath = path.join(input.reportsDir, fileName);
  const markdown = buildShiftReportMarkdown(input, metrics, memoryStats);
  fs.writeFileSync(reportPath, markdown, "utf8");
  return { reportPath, markdown };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const { reportPath } = await generateShiftReport(args);
  console.log(`[DeadHour] Consolidated Morning Shift Report: ${reportPath}`);
}

const isDirectExecution =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isDirectExecution) {
  main().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[DeadHour] Failed to generate shift report: ${message}`);
    process.exitCode = 1;
  });
}
