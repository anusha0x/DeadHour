import fs from "node:fs";
import path from "node:path";

export interface DeadHourConfig {
  targetDir: string;
  runsPerTest: number;
  verifyRuns: number;
  geminiModel: string;
  checkpointPath: string;
  runsDir: string;
  reportsDir: string;
  memoryPath: string;
  pythonBin: string;
  baseBranch: string;
  dryRun: boolean;
  geminiApiKey?: string;
  discordWebhookUrl?: string;
}

function stripQuotes(value: string): string {
  if (
    (value.startsWith('"') && value.endsWith('"')) ||
    (value.startsWith("'") && value.endsWith("'"))
  ) {
    return value.slice(1, -1);
  }
  return value;
}

export function loadDotEnv(envPath: string = ".env"): void {
  const resolved = path.resolve(envPath);
  if (!fs.existsSync(resolved)) {
    return;
  }

  const content = fs.readFileSync(resolved, "utf8");
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) {
      continue;
    }

    const eqIndex = line.indexOf("=");
    if (eqIndex <= 0) {
      continue;
    }

    const key = line.slice(0, eqIndex).trim();
    const rawValue = line.slice(eqIndex + 1).trim();
    if (key && process.env[key] === undefined) {
      process.env[key] = stripQuotes(rawValue);
    }
  }
}

function parsePositiveInt(
  raw: string | undefined,
  fallback: number,
  name: string
): number {
  if (raw === undefined || raw.trim() === "") {
    return fallback;
  }
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new RangeError(`${name} must be a positive integer, got "${raw}"`);
  }
  return parsed;
}

export function resolveConfig(
  overrides: Partial<DeadHourConfig> = {}
): DeadHourConfig {
  loadDotEnv();

  const geminiApiKey =
    overrides.geminiApiKey ??
    process.env.GEMINI_API_KEY ??
    process.env.GOOGLE_API_KEY;
  const discordWebhookUrl =
    overrides.discordWebhookUrl ?? process.env.DEADHOUR_DISCORD_WEBHOOK_URL;

  return {
    targetDir: path.resolve(
      overrides.targetDir ?? process.env.DEADHOUR_TARGET_DIR ?? "sample-target"
    ),
    runsPerTest:
      overrides.runsPerTest ??
      parsePositiveInt(
        process.env.DEADHOUR_RUNS_PER_TEST,
        5,
        "DEADHOUR_RUNS_PER_TEST"
      ),
    verifyRuns:
      overrides.verifyRuns ??
      parsePositiveInt(
        process.env.DEADHOUR_VERIFY_RUNS,
        5,
        "DEADHOUR_VERIFY_RUNS"
      ),
    geminiModel:
      overrides.geminiModel ??
      process.env.DEADHOUR_GEMINI_MODEL ??
      "gemini:gemini-2.5-flash",
    checkpointPath: path.resolve(
      overrides.checkpointPath ??
        process.env.DEADHOUR_CHECKPOINT_PATH ??
        path.join("state", "checkpoint.json")
    ),
    runsDir: path.resolve(
      overrides.runsDir ?? process.env.DEADHOUR_RUNS_DIR ?? "runs"
    ),
    reportsDir: path.resolve(
      overrides.reportsDir ?? process.env.DEADHOUR_REPORTS_DIR ?? "reports"
    ),
    memoryPath: path.resolve(
      overrides.memoryPath ??
        process.env.DEADHOUR_MEMORY_PATH ??
        path.join("state", "memory.json")
    ),
    pythonBin:
      overrides.pythonBin ?? process.env.DEADHOUR_PYTHON_BIN ?? "python",
    baseBranch:
      overrides.baseBranch ?? process.env.DEADHOUR_BASE_BRANCH ?? "main",
    dryRun: overrides.dryRun ?? process.env.DEADHOUR_DRY_RUN === "true",
    ...(geminiApiKey ? { geminiApiKey } : {}),
    ...(discordWebhookUrl ? { discordWebhookUrl } : {}),
  };
}
