import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  AgentWorkflowRunner,
  OmegaRuntime,
  ToolRegistry,
  defineWorkflow,
  inputStep,
  outputStep,
  tool,
  toolStep,
  type AgentWorkflow,
  type AgentWorkflowStreamEvent,
} from "@future-agi/omega-core";
import { runFixerAgent, type FixProposalFn } from "./agents/fixerAgent.ts";
import { runReporterAgent } from "./agents/reporterAgent.ts";
import { getFlakyTestsFromCheckpoint, runScoutAgent } from "./agents/scoutAgent.ts";
import { resolveConfig, type DeadHourConfig } from "./config.ts";
import { createRunLogger, type JsonlLogger } from "./logger.ts";
import {
  CheckpointStore,
  createInitialCheckpoint,
  type CheckpointState,
} from "./state/checkpoint.ts";
import { DeadHourMemoryStore } from "./state/memory.ts";

const INTERRUPTED_ERROR_NAME = "DeadHourInterruptedError";

class DeadHourInterruptedError extends Error {
  constructor(stage: string) {
    super(`DeadHour interrupted during stage "${stage}"`);
    this.name = INTERRUPTED_ERROR_NAME;
  }
}

function isInterruptedError(error: unknown): boolean {
  if (error instanceof DeadHourInterruptedError) {
    return true;
  }
  const message = error instanceof Error ? error.message : String(error);
  return message.includes("DeadHour interrupted during stage");
}

function buildDeadHourWorkflow(): AgentWorkflow {
  return defineWorkflow({
    id: "deadhour-overnight-pipeline",
    name: "DeadHour Overnight Flaky Test Pipeline",
    steps: [
      inputStep("input"),
      toolStep("scout", "deadhour_scout", {
        arguments: { runId: "{{input.runId}}" },
      }),
      toolStep("fixer", "deadhour_fixer", {
        arguments: { runId: "{{input.runId}}" },
      }),
      toolStep("reporter", "deadhour_reporter", {
        arguments: { runId: "{{input.runId}}" },
      }),
      outputStep("final", {
        inputFrom: "nodes.reporter.content",
      }),
    ],
  }).workflow;
}

export interface CliArgs {
  help: boolean;
  reset: boolean;
  overrides: Partial<DeadHourConfig>;
}

export interface OrchestratorOptions {
  config?: DeadHourConfig;
  overrides?: Partial<DeadHourConfig>;
  reset?: boolean;
  rootDir?: string;
  timeoutMs?: number;
  proposeFix?: FixProposalFn;
}

export interface OrchestratorResult {
  state: CheckpointState;
  reportPath?: string;
  resumed: boolean;
  interrupted: boolean;
  logFilePath: string;
}

function parsePositiveIntFlag(flag: string, value: string | undefined): number {
  if (!value) {
    throw new Error(`Missing value for ${flag}`);
  }
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new RangeError(`${flag} must be a positive integer, got "${value}"`);
  }
  return parsed;
}

export function parseCliArgs(argv: string[]): CliArgs {
  const overrides: Partial<DeadHourConfig> = {};
  let help = false;
  let reset = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    switch (arg) {
      case "--help":
      case "-h":
        help = true;
        break;
      case "--reset":
      case "--fresh":
        reset = true;
        break;
      case "--dry-run":
        overrides.dryRun = true;
        break;
      case "--target": {
        const value = argv[i + 1];
        if (!value) {
          throw new Error("Missing value for --target");
        }
        overrides.targetDir = path.resolve(value);
        i += 1;
        break;
      }
      case "--runs":
        overrides.runsPerTest = parsePositiveIntFlag("--runs", argv[i + 1]);
        i += 1;
        break;
      case "--verify-runs":
        overrides.verifyRuns = parsePositiveIntFlag("--verify-runs", argv[i + 1]);
        i += 1;
        break;
      case "--model": {
        const value = argv[i + 1];
        if (!value) {
          throw new Error("Missing value for --model");
        }
        overrides.geminiModel = value;
        i += 1;
        break;
      }
      default:
        throw new Error(`Unknown CLI argument: ${arg}`);
    }
  }

  return { help, reset, overrides };
}

function printUsage(): void {
  const lines = [
    "Usage: node src/index.ts [options]",
    "",
    "Options:",
    "  --dry-run             Analyze without creating branches or applying fixes",
    "  --reset, --fresh      Discard any incomplete checkpoint and start a new run",
    "  --target <dir>        Override DEADHOUR_TARGET_DIR",
    "  --runs <n>            Override DEADHOUR_RUNS_PER_TEST",
    "  --verify-runs <n>     Override DEADHOUR_VERIFY_RUNS",
    "  --model <model>       Override DEADHOUR_GEMINI_MODEL",
    "  -h, --help            Show this help message",
  ];
  console.log(lines.join("\n"));
}

function initializeRun(
  config: DeadHourConfig,
  checkpointStore: CheckpointStore,
  reset: boolean
): { state: CheckpointState; logger: JsonlLogger; resumed: boolean } {
  if (reset) {
    checkpointStore.reset();
  }

  const existing = checkpointStore.load();
  if (existing && existing.stage !== "completed") {
    const logger = createRunLogger({
      runsDir: config.runsDir,
      runId: existing.runId,
      logFilePath: existing.logFilePath,
    });

    logger.info(
      "orchestrator",
      "resume",
      `Resuming run ${existing.runId} at stage "${existing.stage}"`,
      {
        stage: existing.stage,
        completedScoutFiles: existing.completedScoutFiles.length,
        discoveredTestFiles: existing.discoveredTestFiles.length,
        completedFixerFiles: existing.completedFixerFiles.length,
      }
    );

    return { state: existing, logger, resumed: true };
  }

  const logger = createRunLogger({ runsDir: config.runsDir });
  const initialState = createInitialCheckpoint({
    runId: logger.runId,
    logFilePath: logger.logFilePath,
    targetDir: config.targetDir,
    runsPerTest: config.runsPerTest,
  });
  const saved = checkpointStore.save(initialState);

  logger.info("orchestrator", "start", `Started new DeadHour run ${saved.runId}`, {
    targetDir: config.targetDir,
    runsPerTest: config.runsPerTest,
    verifyRuns: config.verifyRuns,
    geminiModel: config.geminiModel,
    baseBranch: config.baseBranch,
    dryRun: config.dryRun,
    checkpointPath: checkpointStore.filePath,
    logFilePath: logger.logFilePath,
  });

  return { state: saved, logger, resumed: false };
}

/**
 * Runs the DeadHour pipeline: Scout -> Fixer -> Reporter.
 * Automatically resumes from an incomplete checkpoint and handles SIGINT
 * gracefully so the run can be restarted mid-flight without losing progress.
 */
export async function runOrchestrator(
  options: OrchestratorOptions = {}
): Promise<OrchestratorResult> {
  const config = options.config ?? resolveConfig(options.overrides);
  const rootDir = options.rootDir ?? process.cwd();
  const checkpointStore = new CheckpointStore(config.checkpointPath);
  const memoryStore = new DeadHourMemoryStore(config.memoryPath);
  const { state: initialState, logger, resumed } = initializeRun(
    config,
    checkpointStore,
    options.reset ?? false
  );

  let currentState = initialState;
  let interrupted = false;
  let sigintCount = 0;

  const onSigint = (): void => {
    sigintCount += 1;
    if (sigintCount >= 2) {
      logger.warn(
        "orchestrator",
        "force_exit",
        "Received second SIGINT; exiting immediately. Latest checkpoint remains on disk."
      );
      process.exit(130);
    }

    interrupted = true;
    const latest = checkpointStore.load() ?? currentState;
    checkpointStore.save(latest);
    logger.warn(
      "orchestrator",
      "sigint",
      `SIGINT received during stage "${latest.stage}". Checkpointed at ${checkpointStore.filePath}; restart to resume.`,
      {
        stage: latest.stage,
        completedScoutFiles: latest.completedScoutFiles.length,
        completedFixerFiles: latest.completedFixerFiles.length,
      }
    );
    console.error(
      `\n[DeadHour] SIGINT received. Progress saved at ${checkpointStore.filePath} (stage: ${latest.stage}). Re-run to resume.`
    );
  };

  process.on("SIGINT", onSigint);

  let reportPath = currentState.reportPath;

  const isResumableOmegaCheckpoint =
    currentState.omegaCheckpoint !== undefined &&
    currentState.omegaCheckpoint.phase !== "finished" &&
    currentState.omegaCheckpoint.nextNodeIds.length > 0;

  const tools = new ToolRegistry();
  tools.register(
    tool({
      name: "deadhour_scout",
      description:
        "Discover pytest files, run each test repeatedly, compute flakiness scores, and checkpoint per file.",
      inputSchema: { runId: "string" },
      execute: async () => {
        if (interrupted) {
          throw new DeadHourInterruptedError("scout");
        }
        const latest = checkpointStore.load() ?? currentState;
        if (latest.stage !== "scout") {
          currentState = latest;
          return {
            stage: latest.stage,
            skipped: true,
            scannedFiles: latest.completedScoutFiles.length,
            flakyCount: getFlakyTestsFromCheckpoint(latest).length,
          };
        }
        currentState = await runScoutAgent({
          config,
          logger,
          checkpointStore,
          state: latest,
          rootDir,
          shouldStop: () => interrupted,
          ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
        });
        if (interrupted) {
          throw new DeadHourInterruptedError("scout");
        }
        return {
          stage: currentState.stage,
          skipped: false,
          scannedFiles: currentState.completedScoutFiles.length,
          flakyCount: getFlakyTestsFromCheckpoint(currentState).length,
        };
      },
    })
  );

  tools.register(
    tool({
      name: "deadhour_fixer",
      description:
        "Analyze flaky tests with Gemini via @future-agi/omega-sdk, patch on isolated git branches, and verify fixes.",
      inputSchema: { runId: "string" },
      execute: async () => {
        if (interrupted) {
          throw new DeadHourInterruptedError("fixer");
        }
        const latest = checkpointStore.load() ?? currentState;
        if (latest.stage !== "fixer") {
          currentState = latest;
          return {
            stage: latest.stage,
            skipped: true,
            processedFiles: latest.completedFixerFiles.length,
          };
        }
        currentState = await runFixerAgent({
          config,
          logger,
          checkpointStore,
          state: latest,
          rootDir,
          memoryStore,
          shouldStop: () => interrupted,
          ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
          ...(options.proposeFix === undefined ? {} : { proposeFix: options.proposeFix }),
        });
        if (interrupted) {
          throw new DeadHourInterruptedError("fixer");
        }
        return {
          stage: currentState.stage,
          skipped: false,
          processedFiles: currentState.completedFixerFiles.length,
        };
      },
    })
  );

  tools.register(
    tool({
      name: "deadhour_reporter",
      description:
        "Generate DeadHour's Markdown Morning Report and mark the run completed.",
      inputSchema: { runId: "string" },
      execute: async () => {
        if (interrupted) {
          throw new DeadHourInterruptedError("reporter");
        }
        const latest = checkpointStore.load() ?? currentState;
        if (latest.stage === "completed") {
          currentState = latest;
          reportPath = latest.reportPath;
          return {
            stage: latest.stage,
            skipped: true,
            reportPath: reportPath ?? "",
          };
        }
        const reportResult = await runReporterAgent({
          config,
          logger,
          checkpointStore,
          state: latest,
          memoryStore,
        });
        currentState = reportResult.state;
        reportPath = reportResult.reportPath;
        return {
          stage: currentState.stage,
          skipped: false,
          reportPath,
        };
      },
    })
  );

  const workflow = buildDeadHourWorkflow();
  const runtime = new OmegaRuntime({ tools });
  const runner = new AgentWorkflowRunner({
    runtime,
    onEvent: (event: AgentWorkflowStreamEvent) => {
      if (event.kind !== "workflow.checkpointed" || !event.checkpoint) {
        return;
      }
      const latest = checkpointStore.load() ?? currentState;
      currentState = checkpointStore.save({
        ...latest,
        omegaCheckpoint: event.checkpoint,
      });
      logger.info(
        "orchestrator",
        "omega_checkpoint",
        `Saved Omega workflow checkpoint (phase=${event.checkpoint.phase}, superstep=${event.checkpoint.superstep})`,
        {
          workflowId: event.workflowId,
          workflowRunId: event.workflowRunId,
          phase: event.checkpoint.phase,
          superstep: event.checkpoint.superstep,
          completedNodeIds: [...event.checkpoint.completedNodeIds],
          nextNodeIds: [...event.checkpoint.nextNodeIds],
        }
      );
    },
  });

  const runInput = { input: { runId: currentState.runId } };

  try {
    if (isResumableOmegaCheckpoint && currentState.omegaCheckpoint) {
      logger.info(
        "orchestrator",
        "omega_resume",
        `Resuming Omega workflow from superstep ${currentState.omegaCheckpoint.superstep} (next: ${currentState.omegaCheckpoint.nextNodeIds.join(", ")})`,
        {
          superstep: currentState.omegaCheckpoint.superstep,
          completedNodeIds: [...currentState.omegaCheckpoint.completedNodeIds],
          nextNodeIds: [...currentState.omegaCheckpoint.nextNodeIds],
        }
      );
      await runner.resume(workflow, runInput, {
        checkpoint: currentState.omegaCheckpoint,
        runId: currentState.runId,
      });
    } else {
      await runner.run(workflow, runInput);
    }

    if (interrupted) {
      const latest = checkpointStore.load() ?? currentState;
      return {
        state: latest,
        ...(latest.reportPath === undefined ? {} : { reportPath: latest.reportPath }),
        resumed,
        interrupted: true,
        logFilePath: logger.logFilePath,
      };
    }

    const latest = checkpointStore.load() ?? currentState;
    currentState = latest;
    reportPath = latest.reportPath ?? reportPath;

    const flakyCount = getFlakyTestsFromCheckpoint(currentState).length;
    const fixerResults = Object.values(currentState.fixerResults);
    const verifiedCount = fixerResults.filter((r) => r.status === "Verified").length;
    const needsReviewCount = fixerResults.filter((r) => r.status === "Needs Review").length;

    logger.info(
      "orchestrator",
      "completed",
      `Run ${currentState.runId} completed (${flakyCount} flaky, ${verifiedCount} Verified, ${needsReviewCount} Needs Review)`,
      {
        flakyCount,
        verifiedCount,
        needsReviewCount,
        reportPath,
      }
    );

    return {
      state: currentState,
      ...(reportPath === undefined ? {} : { reportPath }),
      resumed,
      interrupted: false,
      logFilePath: logger.logFilePath,
    };
  } catch (error) {
    if (interrupted || isInterruptedError(error)) {
      const latest = checkpointStore.load() ?? currentState;
      return {
        state: latest,
        ...(latest.reportPath === undefined ? {} : { reportPath: latest.reportPath }),
        resumed,
        interrupted: true,
        logFilePath: logger.logFilePath,
      };
    }
    const message = error instanceof Error ? error.message : String(error);
    logger.error("orchestrator", "failed", `Run ${currentState.runId} failed: ${message}`, {
      stage: currentState.stage,
      error: message,
    });
    throw error;
  } finally {
    process.off("SIGINT", onSigint);
  }
}

async function main(): Promise<void> {
  const cli = parseCliArgs(process.argv.slice(2));
  if (cli.help) {
    printUsage();
    return;
  }

  const result = await runOrchestrator({
    overrides: cli.overrides,
    reset: cli.reset,
  });

  if (result.interrupted) {
    process.exitCode = 130;
    return;
  }

  console.log(`[DeadHour] Run ${result.state.runId} completed.`);
  if (result.reportPath) {
    console.log(`[DeadHour] Morning Report: ${result.reportPath}`);
  }
  console.log(`[DeadHour] Log file: ${result.logFilePath}`);
}

const isDirectExecution =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isDirectExecution) {
  main().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[DeadHour] Fatal error: ${message}`);
    process.exitCode = 1;
  });
}
