import fs from "node:fs";
import path from "node:path";

const WORKSPACE_ROOT = path.resolve(process.cwd());
const RUNS_DIR = path.resolve(WORKSPACE_ROOT, "runs");
const REPORTS_DIR = path.resolve(WORKSPACE_ROOT, "reports");
const STATE_DIR = path.resolve(WORKSPACE_ROOT, "state");

const DEFAULT_LOG_FILE = "soak-6h.log";
const DEFAULT_SUMMARY_FILE = "SOAK_SUMMARY.md";
const DEFAULT_CHECKPOINT_FILE = "checkpoint.json";

const SAFE_SEGMENT_RE = /^[a-zA-Z0-9._-]+$/;
const SAFE_RUN_ID_RE = /^[a-zA-Z0-9_-]+$/;
const SAFE_MORNING_REPORT_RE = /^morning-report-([a-zA-Z0-9_-]+)\.md$/;

function hasControlCharsOrNull(value) {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) {
      return true;
    }
  }
  return false;
}

function stripMatchingBasePrefix(input, baseDir) {
  const baseName = path.basename(baseDir);
  const prefix = `${baseName}/`;
  if (input.startsWith(prefix)) {
    return input.slice(prefix.length);
  }
  return input;
}

function validateRelativeSegments(relativePath, label) {
  const segments = relativePath.split("/");
  for (const segment of segments) {
    if (
      !segment ||
      segment === "." ||
      segment === ".." ||
      !SAFE_SEGMENT_RE.test(segment)
    ) {
      throw new Error(`Invalid ${label} path segment: "${segment}"`);
    }
  }
}

/**
 * Resolves a relative path safely inside `baseDir`, blocking null bytes,
 * control characters, backslashes, absolute paths, traversal (".."),
 * and sibling-prefix escapes (e.g., "reports-evil").
 */
function safeResolve(baseDir, inputPath, label = "path") {
  if (typeof inputPath !== "string" || inputPath.length === 0) {
    throw new Error(`Invalid ${label}: expected a non-empty string`);
  }
  if (hasControlCharsOrNull(inputPath) || inputPath.includes("\\")) {
    throw new Error(`Invalid ${label}: forbidden control characters or backslash`);
  }
  if (path.isAbsolute(inputPath) || inputPath.startsWith("/")) {
    throw new Error(`Invalid ${label}: absolute paths are not allowed`);
  }

  const candidate = stripMatchingBasePrefix(inputPath, baseDir);
  if (!candidate) {
    throw new Error(`Invalid ${label}: path resolves to base directory`);
  }
  validateRelativeSegments(candidate, label);

  const resolvedBase = path.resolve(baseDir);
  const resolved = path.resolve(resolvedBase, candidate);
  const rel = path.relative(resolvedBase, resolved);

  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(
      `Invalid ${label}: path escapes base directory "${path.basename(resolvedBase)}"`
    );
  }
  return resolved;
}

/**
 * Resolves an optional subdirectory override inside `WORKSPACE_ROOT`.
 * Allows the exact default directory name (e.g., "reports") itself.
 */
function safeResolveReportsDir(inputPath) {
  if (typeof inputPath !== "string" || inputPath.length === 0) {
    return REPORTS_DIR;
  }
  if (hasControlCharsOrNull(inputPath) || inputPath.includes("\\")) {
    throw new Error("Invalid reports directory: forbidden control characters or backslash");
  }
  if (path.isAbsolute(inputPath) || inputPath.startsWith("/")) {
    throw new Error("Invalid reports directory: absolute paths are not allowed");
  }
  validateRelativeSegments(inputPath, "reports directory");

  const resolved = path.resolve(WORKSPACE_ROOT, inputPath);
  const rel = path.relative(WORKSPACE_ROOT, resolved);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error("Invalid reports directory: path escapes workspace root");
  }
  const relToReports = path.relative(REPORTS_DIR, resolved);
  if (relToReports.startsWith("..") || path.isAbsolute(relToReports)) {
    throw new Error('Invalid reports directory: must stay within "reports"');
  }
  return resolved;
}

function assertContainedRealPath(baseDir, targetPath, label) {
  const realBase = fs.realpathSync(baseDir);
  const realTarget = fs.realpathSync(targetPath);
  const rel = path.relative(realBase, realTarget);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`Invalid ${label}: resolved symlink escapes base directory`);
  }
  return realTarget;
}

function readSafeCliInput(rawArg, envValue, fallback) {
  if (rawArg !== undefined && rawArg !== "") {
    return rawArg;
  }
  if (envValue !== undefined && envValue !== "") {
    return envValue;
  }
  return fallback;
}

const IST_TIME_FORMAT = new Intl.DateTimeFormat("en-US", {
  timeZone: "Asia/Kolkata",
  hour: "numeric",
  minute: "2-digit",
  hour12: true,
});

const IST_DATE_FORMAT = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Asia/Kolkata",
  day: "numeric",
  month: "short",
  year: "numeric",
});

function formatElapsed(totalSeconds) {
  if (!Number.isFinite(totalSeconds) || totalSeconds < 0) {
    return "n/a";
  }
  const whole = Math.round(totalSeconds);
  const hours = Math.floor(whole / 3600);
  const minutes = Math.floor((whole % 3600) / 60);
  const seconds = whole % 60;
  if (hours > 0) {
    return `${hours}h ${minutes}m`;
  }
  if (minutes > 0) {
    return `${minutes}m ${seconds}s`;
  }
  return `${seconds}s`;
}

function formatIstWindow(startIso, endIso) {
  if (!startIso || !endIso) {
    return "n/a";
  }
  const startDate = new Date(startIso);
  const endDate = new Date(endIso);
  if (Number.isNaN(startDate.getTime()) || Number.isNaN(endDate.getTime())) {
    return "n/a";
  }

  const startDay = IST_DATE_FORMAT.format(startDate);
  const endDay = IST_DATE_FORMAT.format(endDate);
  const startTime = IST_TIME_FORMAT.format(startDate);
  const endTime = IST_TIME_FORMAT.format(endDate);

  if (startDay === endDay) {
    return `${startTime} – ${endTime} IST (${startDay})`;
  }
  return `${startDay}, ${startTime} – ${endDay}, ${endTime} IST`;
}

function calculateMedian(values) {
  if (values.length === 0) {
    return null;
  }
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) {
    return sorted[mid];
  }
  return (sorted[mid - 1] + sorted[mid]) / 2;
}

function toSafeRelativeLink(fromFilePath, targetFilePath) {
  const rel = path.relative(path.dirname(fromFilePath), targetFilePath).replaceAll("\\", "/");
  const normalized = rel.startsWith(".") || rel.startsWith("/") ? rel : `./${rel}`;
  if (hasControlCharsOrNull(normalized) || normalized.includes(")") || normalized.includes("(")) {
    throw new Error(`Unsafe markdown link target: "${normalized}"`);
  }
  return normalized;
}

function toDisplayPath(targetFilePath) {
  return (
    path.relative(WORKSPACE_ROOT, targetFilePath).replaceAll("\\", "/") ||
    path.basename(targetFilePath)
  );
}

function parseSoakLog(content) {
  let runStartTs = null;
  let runEndTs = null;
  let configuredIntervalSec = null;
  let runStatus = "Unknown";
  const cycleStarts = new Map();
  const cycles = [];

  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith("[")) continue;
    const closeBracket = line.indexOf("]");
    if (closeBracket <= 1) continue;

    const timestamp = line.slice(1, closeBracket);
    const body = line.slice(closeBracket + 1).trim();

    if (body.startsWith("Starting DeadHour soak test:")) {
      runStartTs = timestamp;
      const intMatch = /interval=(\d+)s/.exec(body);
      if (intMatch) configuredIntervalSec = Number(intMatch[1]);
    } else if (body.startsWith("Soak test COMPLETE:")) {
      runEndTs = timestamp;
      runStatus = "Completed";
    } else if (body.startsWith("Received ") && body.includes("stopping soak test")) {
      runEndTs = timestamp;
      runStatus = "Interrupted";
    } else {
      const startMatch = /^Cycle (\d+) START:/.exec(body);
      if (startMatch) {
        cycleStarts.set(Number(startMatch[1]), timestamp);
        continue;
      }
      const endMatch = /^Cycle (\d+) END: exit_code=(\d+) duration=(\d+)s/.exec(body);
      if (endMatch) {
        const cycleNumber = Number(endMatch[1]);
        cycles.push({
          cycle: cycleNumber,
          startTs: cycleStarts.get(cycleNumber) ?? null,
          endTs: timestamp,
          exitCode: Number(endMatch[2]),
          durationSec: Number(endMatch[3]),
        });
      }
    }
  }

  cycles.sort((a, b) => a.cycle - b.cycle);
  if (!runStartTs && cycles.length > 0) runStartTs = cycles[0].startTs;
  if (!runEndTs && cycles.length > 0) runEndTs = cycles[cycles.length - 1].endTs;

  return { runStartTs, runEndTs, configuredIntervalSec, runStatus, cycles };
}

function findLatestMorningReport(dirPath) {
  if (!fs.existsSync(dirPath)) return null;
  const candidates = [];

  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const match = SAFE_MORNING_REPORT_RE.exec(entry.name);
    if (!match) continue;
    const runId = match[1];
    if (!SAFE_RUN_ID_RE.test(runId)) continue;

    const baseName = path.basename(entry.name);
    if (baseName !== entry.name) continue;

    const fullPath = safeResolve(REPORTS_DIR, path.relative(REPORTS_DIR, path.join(dirPath, baseName)).replaceAll("\\", "/"), "morning report");
    candidates.push({
      name: baseName,
      runId,
      fullPath,
      mtimeMs: fs.statSync(fullPath).mtimeMs,
    });
  }

  candidates.sort((a, b) => b.name.localeCompare(a.name) || b.mtimeMs - a.mtimeMs);
  return candidates[0] ?? null;
}

function buildBriefing(parsed, logPath, outputPath, checkpointPath, latestReport) {
  const { runStartTs, runEndTs, configuredIntervalSec, runStatus, cycles } = parsed;
  const total = cycles.length;
  const failed = cycles.filter((c) => c.exitCode !== 0);
  const passed = total - failed.length;
  const durations = cycles.map((c) => c.durationSec);
  const activeSec = durations.reduce((sum, d) => sum + d, 0);
  const medianSec = calculateMedian(durations);
  const minSec = durations.length > 0 ? Math.min(...durations) : null;
  const maxSec = durations.length > 0 ? Math.max(...durations) : null;

  const outliers =
    medianSec === null
      ? []
      : cycles
          .filter((c) => c.durationSec > medianSec * 2)
          .map((c) => ({
            cycle: c.cycle,
            durationSec: c.durationSec,
            ratio: medianSec > 0 ? (c.durationSec / medianSec).toFixed(1) : null,
          }));

  const gaps = [];
  if (configuredIntervalSec !== null) {
    const gapLimit = configuredIntervalSec * 1.5;
    for (let i = 1; i < cycles.length; i += 1) {
      const prev = cycles[i - 1];
      const curr = cycles[i];
      if (!prev.endTs || !curr.startTs) continue;
      const gapSec = (Date.parse(curr.startTs) - Date.parse(prev.endTs)) / 1000;
      if (Number.isFinite(gapSec) && gapSec > gapLimit) {
        gaps.push({
          prevCycle: prev.cycle,
          nextCycle: curr.cycle,
          gapSec,
          ratio: (gapSec / configuredIntervalSec).toFixed(1),
        });
      }
    }
  }

  let verdict = "No completed cycles found.";
  if (total > 0 && failed.length > 0) {
    verdict = `Degraded — ${failed.length} of ${total} cycle(s) failed.`;
  } else if (total > 0 && runStatus === "Interrupted") {
    verdict = `Partial — stopped early after ${passed}/${total} passing cycle(s).`;
  } else if (total > 0) {
    verdict = `Stable — ${passed}/${total} cycles passed with zero crashes.`;
  }

  const istWindow = formatIstWindow(runStartTs, runEndTs);
  const durationLine =
    minSec === null
      ? ""
      : ` Cycle time: min ${minSec}s, median ${medianSec}s, max ${maxSec}s.`;

  const lines = [
    "# DeadHour 6-Hour Soak — Stability Proof",
    "",
    "## In 10 Seconds",
    "",
    `- **Window:** ${istWindow}`,
    `- **Result:** ${passed}/${total} cycles passed (${failed.length} failed) in dry-run soak mode`,
    `- **Active compute:** ${formatElapsed(activeSec)} (${activeSec}s total).${durationLine}`,
    `- **Verdict:** ${verdict}`,
    "",
    "## Timing Anomalies",
    "",
  ];

  const anomalies = [];
  if (failed.length > 0) {
    const list = failed.map((c) => `#${c.cycle} (exit ${c.exitCode})`).join(", ");
    anomalies.push(`- **Failed cycles:** ${list}`);
  }
  if (outliers.length > 0) {
    const list = outliers
      .map((o) => `Cycle ${o.cycle} (${o.durationSec}s${o.ratio ? `, ${o.ratio}× median` : ""})`)
      .join(", ");
    anomalies.push(`- **Duration outliers (> 2× median of ${medianSec}s):** ${list}`);
  }
  if (gaps.length > 0) {
    const list = gaps
      .map(
        (g) =>
          `${formatElapsed(g.gapSec)} between Cycle ${g.prevCycle} and ${g.nextCycle} (${g.ratio}× interval, likely host sleep/pause)`
      )
      .join("; ");
    anomalies.push(`- **Schedule gaps (> 1.5× interval):** ${list}`);
  }

  if (anomalies.length === 0) {
    lines.push("- None — all cycles ran on cadence within normal duration.");
  } else {
    lines.push(...anomalies);
  }

  const evidenceLogPath = path.join(REPORTS_DIR, "soak-6h-evidence.txt");
  const soakLogLine = fs.existsSync(evidenceLogPath)
    ? `- [Soak log (${toDisplayPath(evidenceLogPath)})](${toSafeRelativeLink(outputPath, evidenceLogPath)})`
    : `- Soak log: \`${toDisplayPath(logPath)}\` *(local log, excluded by \`*.log\` in \`.gitignore\`)*`;

  lines.push(
    "",
    "> For root-cause analysis, fix diffs, and verification status, see the latest live **Morning Report** linked below.",
    "",
    "## Links",
    "",
    soakLogLine
  );
  if (checkpointPath && fs.existsSync(checkpointPath)) {
    lines.push(
      `- [Checkpoint (${toDisplayPath(checkpointPath)})](${toSafeRelativeLink(outputPath, checkpointPath)})`
    );
  }
  if (latestReport) {
    lines.push(
      `- [Newest morning report (${latestReport.name})](${toSafeRelativeLink(outputPath, latestReport.fullPath)})`
    );
  }
  lines.push("");

  return lines.join("\n");
}

function main() {
  const rawLogInput = readSafeCliInput(
    process.argv[2],
    process.env.SOAK_LOG_FILE,
    DEFAULT_LOG_FILE
  );
  const rawOutputInput = readSafeCliInput(
    process.argv[3],
    process.env.SOAK_SUMMARY_PATH,
    DEFAULT_SUMMARY_FILE
  );
  const rawCheckpointInput = readSafeCliInput(
    undefined,
    process.env.SOAK_CHECKPOINT_PATH,
    DEFAULT_CHECKPOINT_FILE
  );

  const safeLogPath = safeResolve(RUNS_DIR, rawLogInput, "soak log");
  const safeOutputPath = safeResolve(REPORTS_DIR, rawOutputInput, "summary output");
  const safeCheckpointPath = safeResolve(STATE_DIR, rawCheckpointInput, "checkpoint");
  const safeReportsDir = safeResolveReportsDir(process.env.SOAK_REPORTS_DIR);

  if (!fs.existsSync(safeLogPath)) {
    throw new Error(`Soak log file not found: ${toDisplayPath(safeLogPath)}`);
  }

  const realLogPath = assertContainedRealPath(RUNS_DIR, safeLogPath, "soak log");
  const parsed = parseSoakLog(fs.readFileSync(realLogPath, "utf8"));
  const latestReport = findLatestMorningReport(safeReportsDir);
  const markdown = buildBriefing(
    parsed,
    safeLogPath,
    safeOutputPath,
    safeCheckpointPath,
    latestReport
  );

  fs.mkdirSync(REPORTS_DIR, { recursive: true });
  const outputParent = path.dirname(safeOutputPath);
  const parentRel = path.relative(REPORTS_DIR, outputParent);
  if (parentRel.startsWith("..") || path.isAbsolute(parentRel)) {
    throw new Error('Invalid summary output directory: escapes "reports"');
  }
  fs.mkdirSync(outputParent, { recursive: true });

  const finalOutputRel = path.relative(REPORTS_DIR, safeOutputPath);
  if (!finalOutputRel || finalOutputRel.startsWith("..") || path.isAbsolute(finalOutputRel)) {
    throw new Error('Invalid summary output path: escapes "reports"');
  }
  fs.writeFileSync(safeOutputPath, markdown, "utf8");
  console.log(
    `[DeadHour] Stability summary written to ${toDisplayPath(safeOutputPath)} (${parsed.cycles.length} cycles)`
  );
}

main();
