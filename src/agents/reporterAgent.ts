import fs from "node:fs";
import path from "node:path";
import type { DeadHourConfig } from "../config.ts";
import type { JsonlLogger } from "../logger.ts";
import type {
  CheckpointState,
  CheckpointStore,
  FixerTestResult,
  FlakyTestSummary,
  MemorySummarySnapshot,
} from "../state/checkpoint.ts";
import type { DeadHourMemoryStore } from "../state/memory.ts";
import { sendRunReportToDiscord } from "../notifier.ts";
import { getFlakyTestsFromCheckpoint } from "./scoutAgent.ts";

export interface ReporterAgentOptions {
  config: DeadHourConfig;
  logger: JsonlLogger;
  checkpointStore: CheckpointStore;
  state: CheckpointState;
  reportFileName?: string;
  memoryStore?: DeadHourMemoryStore;
}

export interface ReporterAgentResult {
  state: CheckpointState;
  reportPath: string;
  markdown: string;
}

function sanitizeFilenameSegment(value: string): string {
  return value.replaceAll(/[^a-zA-Z0-9_-]/g, "-");
}

function escapeTableCell(value: string): string {
  return value.replaceAll("|", "\\|").replaceAll(/\r?\n/g, " ");
}

function countTotalTestsEvaluated(state: CheckpointState): number {
  let total = 0;
  for (const fileResult of Object.values(state.scoutResults)) {
    total += fileResult.tests.length;
  }
  return total;
}

function renderFlakyTable(
  flakyTests: FlakyTestSummary[],
  fixerResults: Record<string, FixerTestResult>
): string {
  if (flakyTests.length === 0) {
    return "_No flaky tests were detected in this run._";
  }

  const lines = [
    "| Test ID | File | Pass / Fail / Total | Flakiness Score | Status |",
    "| --- | --- | --- | ---: | --- |",
  ];

  for (const test of flakyTests) {
    const fix = fixerResults[test.testId];
    const status = fix?.status ?? "Pending";
    lines.push(
      `| \`${escapeTableCell(test.testId)}\` | \`${escapeTableCell(test.testFile)}\` | ${test.passCount} / ${test.failCount} / ${test.totalRuns} | ${test.flakinessScore.toFixed(4)} | ${status} |`
    );
  }

  return lines.join("\n");
}

function renderFixDetails(fixerResults: FixerTestResult[]): string {
  if (fixerResults.length === 0) {
    return "_No fix attempts were recorded._";
  }

  const sections: string[] = [];

  for (const result of fixerResults) {
    const lines = [
      `### \`${result.testId}\` — **${result.status}**`,
      "",
      `- **File:** \`${result.testFile}\``,
      `- **Branch:** ${result.branchName ? `\`${result.branchName}\`` : "_(none created)_"}`,
      `- **Verification:** ${result.verificationPasses}/${result.verificationRuns} passed`,
      ...(result.reviewReasons && result.reviewReasons.length > 0
        ? [`- **Review Reason:** ${result.reviewReasons.join("; ")}`]
        : []),
      `- **Completed At:** ${result.completedAt}`,
      `- **Root Cause:** ${result.rootCause}`,
    ];

    if (result.notes) {
      lines.push(`- **Notes:** ${result.notes}`);
    }

    if (result.diff.trim().length > 0) {
      lines.push("", "```diff", result.diff.trimEnd(), "```");
    }

    sections.push(lines.join("\n"));
  }

  return sections.join("\n\n---\n\n");
}

function renderNextSteps(
  state: CheckpointState,
  config: DeadHourConfig,
  verified: FixerTestResult[],
  needsReview: FixerTestResult[]
): string {
  const steps: string[] = [];

  if (verified.length > 0) {
    const branches = [...new Set(verified.map((r) => r.branchName).filter(Boolean))];
    steps.push(
      `- [ ] Inspect and merge verified fix branch(es) into \`${config.baseBranch}\`: ${branches
        .map((b) => `\`${b}\``)
        .join(", ")}.`
    );
  }

  if (needsReview.length > 0) {
    steps.push(
      `- [ ] Manually review ${needsReview.length} test(s) marked **Needs Review** before merging any changes.`
    );
  }

  if (verified.length === 0 && needsReview.length === 0) {
    steps.push("- [ ] No action required — no verified or pending flaky test fixes.");
  }

  steps.push(`- [ ] Full execution log: \`${state.logFilePath}\`.`);

  return steps.join("\n");
}

function renderMemorySection(
  config: DeadHourConfig,
  memorySummary?: MemorySummarySnapshot
): string {
  const recalled = memorySummary?.recalledCount ?? 0;
  const stored = memorySummary?.storedCount ?? 0;
  const lines = [
    `- **Memory Store:** \`${config.memoryPath}\` (\`@future-agi/omega-memory\`)`,
    `- **Prior Episodes Recalled:** ${recalled}`,
    `- **New Episodes Stored:** ${stored}`,
  ];
  if (memorySummary?.totalRecords !== undefined) {
    lines.push(
      `- **Total Remembered Records:** ${memorySummary.totalRecords} (${memorySummary.verifiedRecords ?? 0} Verified, ${memorySummary.needsReviewRecords ?? 0} Needs Review)`
    );
  }
  return lines.join("\n");
}

/**
 * Pure helper that builds the Markdown content for DeadHour's Morning Report.
 */
export function buildMorningReportMarkdown(
  state: CheckpointState,
  config: DeadHourConfig,
  generatedAt: string = new Date().toISOString()
): string {
  const totalTests = countTotalTestsEvaluated(state);
  const flakyTests = getFlakyTestsFromCheckpoint(state);
  const fixerList = Object.values(state.fixerResults).sort((a, b) =>
    a.testId.localeCompare(b.testId)
  );
  const verified = fixerList.filter((r) => r.status === "Verified");
  const needsReview = fixerList.filter((r) => r.status === "Needs Review");
  const skipped = fixerList.filter((r) => r.status === "Skipped");

  const lines = [
    "# DeadHour Morning Report",
    "",
    `- **Run ID:** \`${state.runId}\``,
    `- **Started:** ${state.startedAt}`,
    `- **Generated:** ${generatedAt}`,
    `- **Target Directory:** \`${state.targetDir}\``,
    `- **Base Branch:** \`${config.baseBranch}\``,
    `- **Scout Runs per Test:** ${state.runsPerTest}`,
    `- **Verification Runs:** ${config.verifyRuns}`,
    `- **Dry Run:** ${config.dryRun ? "Yes" : "No"}`,
    `- **Gemini Model:** \`${config.geminiModel}\``,
    "",
    "## Summary",
    "",
    "| Metric | Count |",
    "| --- | ---: |",
    `| Test Files Scanned | ${state.completedScoutFiles.length} / ${state.discoveredTestFiles.length} |`,
    `| Tests Evaluated | ${totalTests} |`,
    `| Flaky Tests Detected | ${flakyTests.length} |`,
    `| Verified Fixes | ${verified.length} |`,
    `| Needs Review | ${needsReview.length} |`,
    `| Skipped | ${skipped.length} |`,
    "",
    "## Cross-Run Memory (Omega Memory)",
    "",
    renderMemorySection(config, state.memorySummary),
    "",
    "## Flaky Tests Detected",
    "",
    renderFlakyTable(flakyTests, state.fixerResults),
    "",
    "## Fix Attempts & Verification",
    "",
    renderFixDetails(fixerList),
    "",
    "## Morning Review Checklist",
    "",
    renderNextSteps(state, config, verified, needsReview),
    "",
  ];

  return lines.join("\n");
}

/**
 * Generates the Markdown Morning Report in `config.reportsDir`, updates the
 * checkpoint with `reportPath` and `stage = "completed"`, and logs completion.
 */
export async function runReporterAgent(
  options: ReporterAgentOptions
): Promise<ReporterAgentResult> {
  const { config, logger, checkpointStore } = options;
  const generatedAt = new Date().toISOString();
  const safeRunId = sanitizeFilenameSegment(options.state.runId);
  const fileName = options.reportFileName ?? `morning-report-${safeRunId}.md`;

  fs.mkdirSync(config.reportsDir, { recursive: true });
  const reportPath = path.join(config.reportsDir, fileName);

  let stateForReport = options.state;
  if (options.memoryStore) {
    try {
      const stats = await options.memoryStore.getStats();
      stateForReport = {
        ...stateForReport,
        memorySummary: {
          recalledCount: stateForReport.memorySummary?.recalledCount ?? 0,
          storedCount: stateForReport.memorySummary?.storedCount ?? 0,
          totalRecords: stats.totalRecords,
          verifiedRecords: stats.verifiedRecords,
          needsReviewRecords: stats.needsReviewRecords,
        },
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      logger.warn("reporter", "memory_stats_failed", `Could not read Omega Memory stats: ${message}`, {
        error: message,
      });
    }
  }

  const markdown = buildMorningReportMarkdown(stateForReport, config, generatedAt);
  fs.writeFileSync(reportPath, markdown, "utf8");

  const nextState = checkpointStore.save({
    ...stateForReport,
    stage: "completed",
    reportPath,
  });

  logger.info("reporter", "report_written", `Morning Report written to ${reportPath}`, {
    reportPath,
    bytes: Buffer.byteLength(markdown, "utf8"),
    flakyCount: getFlakyTestsFromCheckpoint(nextState).length,
  });

  if (config.discordWebhookUrl) {
    try {
      const notify = await sendRunReportToDiscord({
        webhookUrl: config.discordWebhookUrl,
        state: nextState,
        config,
        reportPath,
        markdown,
      });
      if (notify.sent) {
        logger.info("reporter", "discord_notified", `Morning Report sent to Discord webhook`, {
          reportPath,
        });
      } else {
        logger.warn(
          "reporter",
          "discord_notify_failed",
          `Discord notification skipped: ${notify.reason ?? "unknown error"}`,
          { reason: notify.reason }
        );
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      logger.warn("reporter", "discord_notify_failed", `Discord notification failed: ${message}`, {
        error: message,
      });
    }
  }

  return {
    state: nextState,
    reportPath,
    markdown,
  };
}
