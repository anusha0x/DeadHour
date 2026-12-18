import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { TestOutcome, TestRunRecord } from "./state/checkpoint.ts";

const IGNORED_DIRS = new Set([
  "__pycache__",
  ".pytest_cache",
  ".venv",
  "venv",
  ".git",
  "node_modules",
]);

const MAX_STACK_TRACE_CHARS = 4000;

export interface PytestRunnerOptions {
  pythonBin?: string;
  cwd?: string;
  timeoutMs?: number;
}

export function isPytestFileName(fileName: string): boolean {
  return (
    fileName.endsWith(".py") &&
    (fileName.startsWith("test_") || fileName.endsWith("_test.py"))
  );
}

export function discoverTestFiles(
  targetDir: string,
  rootDir: string = process.cwd()
): string[] {
  const resolvedTarget = path.resolve(rootDir, targetDir);
  if (!fs.existsSync(resolvedTarget)) {
    throw new Error(`Target test directory does not exist: ${resolvedTarget}`);
  }

  const found: string[] = [];

  function walk(dir: string): void {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (!IGNORED_DIRS.has(entry.name)) {
          walk(path.join(dir, entry.name));
        }
      } else if (entry.isFile() && isPytestFileName(entry.name)) {
        const fullPath = path.join(dir, entry.name);
        found.push(path.relative(rootDir, fullPath).replaceAll("\\", "/"));
      }
    }
  }

  walk(resolvedTarget);
  found.sort((a, b) => a.localeCompare(b));
  return found;
}

export function parseCollectedTestIds(stdout: string): string[] {
  const ids: string[] = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || !line.includes("::")) {
      continue;
    }
    if (line.startsWith("=") || line.startsWith("ERROR")) {
      continue;
    }
    ids.push(line.replaceAll("\\", "/"));
  }
  return ids;
}

export function collectTestIds(
  testFile: string,
  options: PytestRunnerOptions = {}
): string[] {
  const pythonBin = options.pythonBin ?? "python";
  const cwd = options.cwd ?? process.cwd();
  const result = spawnSync(
    pythonBin,
    ["-m", "pytest", "--collect-only", "-q", testFile],
    {
      cwd,
      encoding: "utf8",
      timeout: options.timeoutMs ?? 30_000,
    }
  );

  if (result.error) {
    throw new Error(
      `Failed to invoke ${pythonBin} -m pytest for collection: ${result.error.message}`
    );
  }

  const ids = parseCollectedTestIds(result.stdout ?? "");
  if (ids.length === 0 && (result.status ?? 1) !== 0) {
    const combined = `${result.stdout ?? ""}\n${result.stderr ?? ""}`.trim();
    throw new Error(
      `Pytest collection failed for ${testFile} (exit ${result.status}): ${combined}`
    );
  }
  return ids;
}

export function truncateStackTrace(output: string): string {
  const trimmed = output.trim();
  if (trimmed.length <= MAX_STACK_TRACE_CHARS) {
    return trimmed;
  }
  return `${trimmed.slice(0, MAX_STACK_TRACE_CHARS)}\n...[truncated]`;
}

export function runSinglePytest(
  testId: string,
  runIndex: number,
  options: PytestRunnerOptions = {}
): TestRunRecord {
  const pythonBin = options.pythonBin ?? "python";
  const cwd = options.cwd ?? process.cwd();
  const startedAt = performance.now();

  const result = spawnSync(
    pythonBin,
    ["-m", "pytest", testId, "--tb=short", "-q", "--no-header"],
    {
      cwd,
      encoding: "utf8",
      timeout: options.timeoutMs ?? 60_000,
    }
  );

  const durationMs = Number((performance.now() - startedAt).toFixed(2));

  if (result.error) {
    return {
      runIndex,
      outcome: "ERROR",
      durationMs,
      stackTrace: truncateStackTrace(result.error.message),
    };
  }

  const exitCode = result.status ?? 1;
  let outcome: TestOutcome = "PASS";
  if (exitCode === 1) {
    outcome = "FAIL";
  } else if (exitCode !== 0) {
    outcome = "ERROR";
  }

  if (outcome === "PASS") {
    return {
      runIndex,
      outcome,
      durationMs,
    };
  }

  const combined = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
  return {
    runIndex,
    outcome,
    durationMs,
    stackTrace: truncateStackTrace(combined),
  };
}

/**
 * Computes a normalized flakiness score in [0, 1].
 * 0.0 means consistent pass or consistent failure; 1.0 means a 50/50 split.
 */
export function calculateFlakinessScore(
  passCount: number,
  failCount: number,
  totalRuns: number
): number {
  if (totalRuns <= 0) {
    return 0;
  }
  const score = (4 * passCount * failCount) / (totalRuns * totalRuns);
  return Number(score.toFixed(4));
}

export function extractTestName(testId: string): string {
  const separatorIdx = testId.lastIndexOf("::");
  return separatorIdx >= 0 ? testId.slice(separatorIdx + 2) : testId;
}
