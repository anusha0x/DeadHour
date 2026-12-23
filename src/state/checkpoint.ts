import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { AgentWorkflowCheckpoint } from "@future-agi/omega-core";

export type WorkflowStage = "scout" | "fixer" | "reporter" | "completed";

export type TestOutcome = "PASS" | "FAIL" | "ERROR";

export type VerificationStatus = "Verified" | "Needs Review" | "Skipped";

export interface TestRunRecord {
  runIndex: number;
  outcome: TestOutcome;
  durationMs: number;
  stackTrace?: string;
}

export interface FlakyTestSummary {
  testId: string;
  testFile: string;
  testName: string;
  totalRuns: number;
  passCount: number;
  failCount: number;
  flakinessScore: number;
  isFlaky: boolean;
  runs: TestRunRecord[];
}

export interface ScoutFileResult {
  testFile: string;
  completedAt: string;
  tests: FlakyTestSummary[];
}

export interface FixerTestResult {
  testId: string;
  testFile: string;
  branchName: string;
  rootCause: string;
  diff: string;
  status: VerificationStatus;
  verificationRuns: number;
  verificationPasses: number;
  reviewReasons?: string[];
  notes?: string;
  completedAt: string;
}

export interface MemorySummarySnapshot {
  recalledCount: number;
  storedCount: number;
  totalRecords?: number;
  verifiedRecords?: number;
  needsReviewRecords?: number;
}

export interface CheckpointState {
  version: number;
  runId: string;
  logFilePath: string;
  startedAt: string;
  updatedAt: string;
  stage: WorkflowStage;
  targetDir: string;
  runsPerTest: number;
  discoveredTestFiles: string[];
  completedScoutFiles: string[];
  completedFixerFiles: string[];
  scoutResults: Record<string, ScoutFileResult>;
  fixerResults: Record<string, FixerTestResult>;
  omegaCheckpoint?: AgentWorkflowCheckpoint;
  memorySummary?: MemorySummarySnapshot;
  reportPath?: string;
}

export const DEFAULT_CHECKPOINT_PATH = path.join("state", "checkpoint.json");
export const CHECKPOINT_SCHEMA_VERSION = 1;

export interface CreateCheckpointOptions {
  runId: string;
  logFilePath: string;
  targetDir: string;
  runsPerTest: number;
  discoveredTestFiles?: string[];
}

export function createInitialCheckpoint(
  options: CreateCheckpointOptions
): CheckpointState {
  const now = new Date().toISOString();
  return {
    version: CHECKPOINT_SCHEMA_VERSION,
    runId: options.runId,
    logFilePath: options.logFilePath,
    startedAt: now,
    updatedAt: now,
    stage: "scout",
    targetDir: options.targetDir,
    runsPerTest: options.runsPerTest,
    discoveredTestFiles: options.discoveredTestFiles ?? [],
    completedScoutFiles: [],
    completedFixerFiles: [],
    scoutResults: {},
    fixerResults: {},
  };
}

function isValidCheckpoint(data: unknown): data is CheckpointState {
  if (typeof data !== "object" || data === null) {
    return false;
  }
  const candidate = data as Record<string, unknown>;
  return (
    typeof candidate.version === "number" &&
    typeof candidate.runId === "string" &&
    typeof candidate.stage === "string" &&
    Array.isArray(candidate.completedScoutFiles) &&
    Array.isArray(candidate.completedFixerFiles) &&
    typeof candidate.scoutResults === "object" &&
    candidate.scoutResults !== null &&
    typeof candidate.fixerResults === "object" &&
    candidate.fixerResults !== null
  );
}

export function loadCheckpoint(
  checkpointPath: string = DEFAULT_CHECKPOINT_PATH
): CheckpointState | null {
  const resolvedPath = path.resolve(checkpointPath);
  if (!fs.existsSync(resolvedPath)) {
    return null;
  }

  const raw = fs.readFileSync(resolvedPath, "utf8");
  const parsed: unknown = JSON.parse(raw);
  if (!isValidCheckpoint(parsed)) {
    throw new Error(
      `Invalid checkpoint schema at ${resolvedPath}: missing required fields`
    );
  }
  return parsed;
}

export function saveCheckpointAtomic(
  state: CheckpointState,
  checkpointPath: string = DEFAULT_CHECKPOINT_PATH
): CheckpointState {
  const resolvedPath = path.resolve(checkpointPath);
  const dir = path.dirname(resolvedPath);
  fs.mkdirSync(dir, { recursive: true });

  const nextState: CheckpointState = {
    ...state,
    updatedAt: new Date().toISOString(),
  };

  const payload = `${JSON.stringify(nextState, null, 2)}\n`;
  const tempName = `.checkpoint-${process.pid}-${crypto.randomUUID()}.tmp`;
  const tempPath = path.join(dir, tempName);

  let fd: number | undefined;
  try {
    fd = fs.openSync(tempPath, "w", 0o644);
    fs.writeFileSync(fd, payload, "utf8");
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;

    fs.renameSync(tempPath, resolvedPath);
    return nextState;
  } catch (error) {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close error while handling write failure
      }
    }
    if (fs.existsSync(tempPath)) {
      try {
        fs.unlinkSync(tempPath);
      } catch {
        // Ignore temp cleanup failure
      }
    }
    throw error;
  }
}

export function resetCheckpoint(
  checkpointPath: string = DEFAULT_CHECKPOINT_PATH
): void {
  const resolvedPath = path.resolve(checkpointPath);
  if (fs.existsSync(resolvedPath)) {
    fs.unlinkSync(resolvedPath);
  }
}

export class CheckpointStore {
  public readonly filePath: string;

  constructor(filePath: string = DEFAULT_CHECKPOINT_PATH) {
    this.filePath = path.resolve(filePath);
  }

  public load(): CheckpointState | null {
    return loadCheckpoint(this.filePath);
  }

  public save(state: CheckpointState): CheckpointState {
    return saveCheckpointAtomic(state, this.filePath);
  }

  public reset(): void {
    resetCheckpoint(this.filePath);
  }
}
