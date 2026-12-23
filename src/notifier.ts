import path from "node:path";
import type { DeadHourConfig } from "./config.ts";
import type { CheckpointState } from "./state/checkpoint.ts";
import { getFlakyTestsFromCheckpoint } from "./agents/scoutAgent.ts";

const ALLOWED_DISCORD_HOSTS = new Set(["discord.com", "discordapp.com"]);
const REQUEST_TIMEOUT_MS = 10_000;
const MAX_FIELD_LEN = 980;

const COLOR_VERIFIED = 0x1b6446;
const COLOR_REVIEW = 0xc43e1c;
const COLOR_NEUTRAL = 0x1e4e79;

export interface DiscordEmbedField {
  name: string;
  value: string;
  inline?: boolean;
}

export interface DiscordEmbed {
  title: string;
  description?: string;
  color: number;
  fields: DiscordEmbedField[];
  footer?: { text: string };
  timestamp?: string;
}

export interface DiscordNotifyResult {
  sent: boolean;
  reason?: string;
}

export function isValidDiscordWebhookUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return (
      parsed.protocol === "https:" &&
      ALLOWED_DISCORD_HOSTS.has(parsed.hostname) &&
      parsed.pathname.startsWith("/api/webhooks/")
    );
  } catch {
    return false;
  }
}

function truncate(text: string, maxLen: number): string {
  if (text.length <= maxLen) {
    return text;
  }
  return `${text.slice(0, maxLen - 16)}\n...[truncated]`;
}

async function postDiscordWebhook(
  webhookUrl: string,
  embed: DiscordEmbed,
  attachment: { fileName: string; content: string }
): Promise<DiscordNotifyResult> {
  if (!isValidDiscordWebhookUrl(webhookUrl)) {
    return {
      sent: false,
      reason: "Invalid Discord webhook URL (must use https://discord.com/api/webhooks/...)",
    };
  }

  const form = new FormData();
  form.append(
    "payload_json",
    JSON.stringify({
      username: "DeadHour",
      embeds: [embed],
    })
  );
  form.append(
    "files[0]",
    new Blob([attachment.content], { type: "text/markdown; charset=utf-8" }),
    attachment.fileName
  );

  const response = await fetch(webhookUrl, {
    method: "POST",
    body: form,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });

  if (!response.ok) {
    return {
      sent: false,
      reason: `Discord webhook returned HTTP ${response.status}`,
    };
  }

  return { sent: true };
}

export function buildRunDiscordEmbed(
  state: CheckpointState,
  config: DeadHourConfig
): DiscordEmbed {
  const flakyTests = getFlakyTestsFromCheckpoint(state);
  const fixerList = Object.values(state.fixerResults);
  const verified = fixerList.filter((r) => r.status === "Verified");
  const needsReview = fixerList.filter((r) => r.status === "Needs Review");
  const skipped = fixerList.filter((r) => r.status === "Skipped");

  const branches = [...new Set(fixerList.map((r) => r.branchName).filter((b) => b && b !== "dry-run"))];
  const reviewReasons = [
    ...new Set(fixerList.flatMap((r) => r.reviewReasons ?? [])),
  ];
  const firstDiff = fixerList.find((r) => r.diff.trim().length > 0)?.diff.trim();

  let color = COLOR_NEUTRAL;
  if (needsReview.length > 0) {
    color = COLOR_REVIEW;
  } else if (verified.length > 0) {
    color = COLOR_VERIFIED;
  }

  const fields: DiscordEmbedField[] = [
    {
      name: "Files Scanned",
      value: `${state.completedScoutFiles.length} / ${state.discoveredTestFiles.length}`,
      inline: true,
    },
    { name: "Flaky Found", value: String(flakyTests.length), inline: true },
    {
      name: "Outcomes",
      value: `Verified: **${verified.length}** · Needs Review: **${needsReview.length}** · Skipped: **${skipped.length}**`,
      inline: false,
    },
  ];

  if (state.memorySummary) {
    fields.push({
      name: "Omega Memory",
      value: `Recalled: **${state.memorySummary.recalledCount}** · Stored: **${state.memorySummary.storedCount}**` +
        (state.memorySummary.totalRecords !== undefined
          ? ` · Total: **${state.memorySummary.totalRecords}**`
          : ""),
      inline: false,
    });
  }

  if (branches.length > 0) {
    fields.push({
      name: "Isolated Branch(es)",
      value: truncate(branches.map((b) => `\`${b}\``).join("\n"), MAX_FIELD_LEN),
      inline: false,
    });
  }

  if (reviewReasons.length > 0) {
    fields.push({
      name: "Diff Guard Flagged",
      value: truncate(reviewReasons.map((r) => `• ${r}`).join("\n"), MAX_FIELD_LEN),
      inline: false,
    });
  }

  if (firstDiff) {
    const innerLimit = MAX_FIELD_LEN - 14;
    fields.push({
      name: "Diff Preview (full report attached)",
      value: `\`\`\`diff\n${truncate(firstDiff, innerLimit)}\n\`\`\``,
      inline: false,
    });
  }

  return {
    title: `DeadHour Morning Report · ${state.runId}`,
    description: config.dryRun
      ? "Dry-run completed (no branches created)."
      : `Model: \`${config.geminiModel}\` · Base branch: \`${config.baseBranch}\``,
    color,
    fields,
    footer: { text: "Full Markdown report attached below" },
    timestamp: new Date().toISOString(),
  };
}

export async function sendRunReportToDiscord(options: {
  webhookUrl: string;
  state: CheckpointState;
  config: DeadHourConfig;
  reportPath: string;
  markdown: string;
}): Promise<DiscordNotifyResult> {
  const embed = buildRunDiscordEmbed(options.state, options.config);
  return postDiscordWebhook(options.webhookUrl, embed, {
    fileName: path.basename(options.reportPath),
    content: options.markdown,
  });
}

export async function sendShiftReportToDiscord(options: {
  webhookUrl: string;
  shiftId: string;
  startedAt: string;
  endedAt: string;
  cycles: number;
  passed: number;
  failed: number;
  resumed: number;
  dryRun: boolean;
  reportPath: string;
  markdown: string;
}): Promise<DiscordNotifyResult> {
  const color = options.failed > 0 ? COLOR_REVIEW : COLOR_VERIFIED;
  const embed: DiscordEmbed = {
    title: `DeadHour Shift Complete · ${options.shiftId}`,
    description: options.dryRun
      ? "Consolidated dry-run shift summary."
      : "Consolidated overnight shift summary (full report attached).",
    color,
    fields: [
      { name: "Started", value: options.startedAt, inline: true },
      { name: "Ended", value: options.endedAt, inline: true },
      {
        name: "Cycles",
        value: `Total: **${options.cycles}** · Passed: **${options.passed}** · Failed: **${options.failed}** · Resumed: **${options.resumed}**`,
        inline: false,
      },
    ],
    footer: { text: "Full Consolidated Morning Shift Report attached below" },
    timestamp: options.endedAt,
  };

  return postDiscordWebhook(options.webhookUrl, embed, {
    fileName: path.basename(options.reportPath),
    content: options.markdown,
  });
}
