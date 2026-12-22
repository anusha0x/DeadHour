import fs from "node:fs";
import path from "node:path";

const logPath = path.resolve(
  process.argv[2] ?? process.env.SOAK_LOG_FILE ?? path.join("runs", "soak-6h.log")
);
const outputPath = path.resolve(
  process.argv[3] ??
    process.env.SOAK_SUMMARY_PATH ??
    path.join("reports", "SOAK_SUMMARY.md")
);
const checkpointPath = path.resolve(
  process.env.SOAK_CHECKPOINT_PATH ?? path.join("state", "checkpoint.json")
);
const reportsDir = path.resolve(process.env.SOAK_REPORTS_DIR ?? "reports");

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

function toRelativeLink(fromFilePath, targetFilePath) {
  const rel = path.relative(path.dirname(fromFilePath), targetFilePath).replaceAll("\\", "/");
  return rel.startsWith(".") || rel.startsWith("/") ? rel : `./${rel}`;
}

function toDisplayPath(targetFilePath) {
  return path.relative(process.cwd(), targetFilePath).replaceAll("\\", "/") || path.basename(targetFilePath);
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
  const candidates = fs
    .readdirSync(dirPath, { withFileTypes: true })
    .filter(
      (entry) =>
        entry.isFile() &&
        entry.name.startsWith("morning-report-") &&
        entry.name.endsWith(".md")
    )
    .map((entry) => {
      const fullPath = path.join(dirPath, entry.name);
      return { name: entry.name, fullPath, mtimeMs: fs.statSync(fullPath).mtimeMs };
    })
    .sort((a, b) => b.name.localeCompare(a.name) || b.mtimeMs - a.mtimeMs);

  return candidates[0]?.fullPath ?? null;
}

function buildBriefing(parsed, latestReportPath) {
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

  lines.push(
    "",
    "> For root-cause analysis, fix diffs, and verification status, see the latest live **Morning Report** linked below.",
    "",
    "## Links",
    "",
    `- [Soak log (${toDisplayPath(logPath)})](${toRelativeLink(outputPath, logPath)})`
  );
  if (fs.existsSync(checkpointPath)) {
    lines.push(
      `- [Checkpoint (${toDisplayPath(checkpointPath)})](${toRelativeLink(outputPath, checkpointPath)})`
    );
  }
  if (latestReportPath) {
    lines.push(
      `- [Newest morning report (${path.basename(latestReportPath)})](${toRelativeLink(outputPath, latestReportPath)})`
    );
  }
  lines.push("");

  return lines.join("\n");
}

function main() {
  if (!fs.existsSync(logPath)) {
    throw new Error(`Soak log file not found: ${logPath}`);
  }
  const parsed = parseSoakLog(fs.readFileSync(logPath, "utf8"));
  const latestReportPath = findLatestMorningReport(reportsDir);
  const markdown = buildBriefing(parsed, latestReportPath);

  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  fs.writeFileSync(outputPath, markdown, "utf8");
  console.log(
    `[DeadHour] Stability summary written to ${outputPath} (${parsed.cycles.length} cycles)`
  );
}

main();
