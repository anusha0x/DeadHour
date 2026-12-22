import type { DeadHourConfig } from "../config.ts";
import type { JsonlLogger } from "../logger.ts";
import {
  calculateFlakinessScore,
  collectTestIds,
  discoverTestFiles,
  extractTestName,
  runSinglePytest,
  type PytestRunnerOptions,
} from "../pytest-runner.ts";
import type {
  CheckpointState,
  CheckpointStore,
  FlakyTestSummary,
  ScoutFileResult,
  TestRunRecord,
} from "../state/checkpoint.ts";

export interface ScoutAgentOptions {
  config: DeadHourConfig;
  logger: JsonlLogger;
  checkpointStore: CheckpointStore;
  state: CheckpointState;
  rootDir?: string;
  timeoutMs?: number;
  shouldStop?: () => boolean;
}

/**
 * Returns all flaky test summaries recorded in a checkpoint, ordered by
 * highest flakiness score first and then by test ID for determinism.
 */
export function getFlakyTestsFromCheckpoint(
  state: CheckpointState
): FlakyTestSummary[] {
  const flaky: FlakyTestSummary[] = [];
  for (const fileResult of Object.values(state.scoutResults)) {
    for (const testSummary of fileResult.tests) {
      if (testSummary.isFlaky) {
        flaky.push(testSummary);
      }
    }
  }
  flaky.sort((a, b) => {
    if (b.flakinessScore !== a.flakinessScore) {
      return b.flakinessScore - a.flakinessScore;
    }
    return a.testId.localeCompare(b.testId);
  });
  return flaky;
}

function summarizeTestRuns(
  testId: string,
  testFile: string,
  runs: TestRunRecord[]
): FlakyTestSummary {
  const totalRuns = runs.length;
  const passCount = runs.filter((run) => run.outcome === "PASS").length;
  const failCount = totalRuns - passCount;
  const flakinessScore = calculateFlakinessScore(passCount, failCount, totalRuns);
  const isFlaky = passCount > 0 && failCount > 0;

  return {
    testId,
    testFile,
    testName: extractTestName(testId),
    totalRuns,
    passCount,
    failCount,
    flakinessScore,
    isFlaky,
    runs,
  };
}

/**
 * Runs pytest repeatedly across every discovered test file, computes flakiness
 * scores per test, and checkpoints state atomically after each file completes.
 */
export async function runScoutAgent(
  options: ScoutAgentOptions
): Promise<CheckpointState> {
  const { config, logger, checkpointStore } = options;
  const rootDir = options.rootDir ?? process.cwd();
  const runnerOptions: PytestRunnerOptions = {
    pythonBin: config.pythonBin,
    cwd: rootDir,
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
  };

  let state: CheckpointState = {
    ...options.state,
    stage: "scout",
  };

  if (state.discoveredTestFiles.length === 0) {
    const discovered = discoverTestFiles(config.targetDir, rootDir);
    state = {
      ...state,
      discoveredTestFiles: discovered,
    };
    state = checkpointStore.save(state);
    logger.info("scout", "discover", `Discovered ${discovered.length} pytest file(s)`, {
      targetDir: config.targetDir,
      files: discovered,
    });
  } else {
    logger.info(
      "scout",
      "resume",
      `Resuming scout with ${state.discoveredTestFiles.length} discovered file(s) and ${state.completedScoutFiles.length} completed`,
      {
        completedScoutFiles: state.completedScoutFiles,
      }
    );
  }

  const completedSet = new Set(state.completedScoutFiles);

  for (const testFile of state.discoveredTestFiles) {
    if (options.shouldStop?.()) {
      logger.warn(
        "scout",
        "interrupted",
        `Scout paused before ${testFile} (${state.completedScoutFiles.length}/${state.discoveredTestFiles.length} file(s) checkpointed)`,
        {
          testFile,
          completedCount: state.completedScoutFiles.length,
          totalFiles: state.discoveredTestFiles.length,
        }
      );
      return state;
    }

    if (completedSet.has(testFile)) {
      logger.debug("scout", "skip_file", `Skipping already checkpointed file ${testFile}`, {
        testFile,
      });
      continue;
    }

    logger.info("scout", "collect", `Collecting tests in ${testFile}`, { testFile });

    let testIds: string[];
    try {
      testIds = collectTestIds(testFile, runnerOptions);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      logger.error("scout", "collect_failed", `Failed to collect tests in ${testFile}: ${message}`, {
        testFile,
        error: message,
      });
      throw error;
    }

    logger.info(
      "scout",
      "run_file",
      `Running ${testIds.length} test(s) in ${testFile} (${config.runsPerTest}x each)`,
      {
        testFile,
        testCount: testIds.length,
        runsPerTest: config.runsPerTest,
      }
    );

    const testSummaries: FlakyTestSummary[] = [];

    for (const testId of testIds) {
      const runs: TestRunRecord[] = [];
      for (let runIndex = 1; runIndex <= config.runsPerTest; runIndex += 1) {
        const record = runSinglePytest(testId, runIndex, runnerOptions);
        runs.push(record);
      }

      const summary = summarizeTestRuns(testId, testFile, runs);
      testSummaries.push(summary);

      logger.info(
        "scout",
        "test_result",
        `${testId}: ${summary.passCount}/${summary.totalRuns} passed (score=${summary.flakinessScore}${summary.isFlaky ? ", FLAKY" : ""})`,
        {
          testId,
          testFile,
          passCount: summary.passCount,
          failCount: summary.failCount,
          totalRuns: summary.totalRuns,
          flakinessScore: summary.flakinessScore,
          isFlaky: summary.isFlaky,
        }
      );
    }

    const fileResult: ScoutFileResult = {
      testFile,
      completedAt: new Date().toISOString(),
      tests: testSummaries,
    };

    const flakyInFile = testSummaries.filter((test) => test.isFlaky).length;
    const maxScore = testSummaries.reduce(
      (max, test) => (test.flakinessScore > max ? test.flakinessScore : max),
      0
    );

    completedSet.add(testFile);
    state = {
      ...state,
      completedScoutFiles: [...completedSet],
      scoutResults: {
        ...state.scoutResults,
        [testFile]: fileResult,
      },
    };
    state = checkpointStore.save(state);

    logger.info(
      "scout",
      "file_checkpointed",
      `Checkpointed ${testFile}: ${flakyInFile}/${testSummaries.length} flaky (maxScore=${maxScore})`,
      {
        testFile,
        testCount: testSummaries.length,
        flakyCount: flakyInFile,
        maxScore,
        completedCount: state.completedScoutFiles.length,
        totalFiles: state.discoveredTestFiles.length,
      }
    );
  }

  const totalFlaky = getFlakyTestsFromCheckpoint(state).length;
  state = {
    ...state,
    stage: "fixer",
  };
  state = checkpointStore.save(state);

  logger.info(
    "scout",
    "completed",
    `Scout completed across ${state.discoveredTestFiles.length} file(s); detected ${totalFlaky} flaky test(s)`,
    {
      totalFiles: state.discoveredTestFiles.length,
      totalFlaky,
    }
  );

  return state;
}
