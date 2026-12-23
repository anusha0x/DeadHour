import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { resolveConfig } from "./config.ts";
import { sendShiftReportToDiscord } from "./notifier.ts";
import { generateShiftReport } from "./shift-report.ts";

function parsePositiveIntEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw || !raw.trim()) {
    return fallback;
  }
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new RangeError(`${name} must be a positive integer, got "${raw}"`);
  }
  return parsed;
}

function formatUtcTimestamp(date: Date = new Date()): string {
  return date.toISOString().slice(0, 19) + "Z";
}

function checkpointNeedsResume(checkpointPath: string): boolean {
  if (!fs.existsSync(checkpointPath)) {
    return false;
  }
  try {
    const raw = fs.readFileSync(checkpointPath, "utf8");
    const parsed = JSON.parse(raw) as { stage?: unknown };
    return typeof parsed.stage === "string" && parsed.stage !== "completed";
  } catch {
    return false;
  }
}

function appendLog(logPath: string, line: string): void {
  console.log(line);
  fs.appendFileSync(logPath, `${line}\n`, "utf8");
}

function runCycle(args: string[]): { child: ChildProcess; done: Promise<number> } {
  const child = spawn(process.execPath, args, {
    cwd: process.cwd(),
    stdio: "inherit",
  });
  const done = new Promise<number>((resolve) => {
    child.once("error", () => resolve(1));
    child.once("exit", (code) => resolve(code ?? 1));
  });
  return { child, done };
}

async function interruptibleWait(
  ms: number,
  shouldStop: () => boolean,
  onCancelRegister: (cancel: () => void) => void
): Promise<void> {
  if (ms <= 0 || shouldStop()) {
    return;
  }
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      onCancelRegister(() => {});
      resolve();
    }, ms);
    const cancel = (): void => {
      clearTimeout(timer);
      resolve();
    };
    onCancelRegister(cancel);
  });
}

async function main(): Promise<void> {
  const config = resolveConfig();
  const durationSec = parsePositiveIntEnv("SOAK_DURATION_SECONDS", 21600);
  const intervalSec = parsePositiveIntEnv("SOAK_INTERVAL_SECONDS", 900);
  const dryRun = process.env.SOAK_DRY_RUN === "true";
  const logFile = path.resolve(process.env.SOAK_LOG_FILE ?? path.join(config.runsDir, "soak-6h.log"));

  fs.mkdirSync(path.dirname(logFile), { recursive: true });

  const startedDate = new Date();
  const shiftStartedAt = formatUtcTimestamp(startedDate);
  const shiftId = `shift-${shiftStartedAt.replaceAll(":", "-")}`;
  const endMs = startedDate.getTime() + durationSec * 1000;

  let cycle = 0;
  let passed = 0;
  let failed = 0;
  let resumed = 0;
  let stopRequested = false;
  let stopSignal: string | undefined;
  let activeChild: ChildProcess | undefined;
  let cancelWait: () => void = () => {};

  const requestStop = (signalName: string): void => {
    if (stopRequested) {
      if (activeChild && !activeChild.killed) {
        activeChild.kill("SIGKILL");
      }
      process.exit(signalName === "SIGINT" ? 130 : 143);
    }
    stopRequested = true;
    stopSignal = signalName;
    cancelWait();
    if (activeChild && !activeChild.killed) {
      activeChild.kill("SIGINT");
    }
  };

  process.on("SIGINT", () => requestStop("SIGINT"));
  process.on("SIGTERM", () => requestStop("SIGTERM"));

  appendLog(
    logFile,
    `[${shiftStartedAt}] Starting DeadHour soak shift ${shiftId}: duration=${durationSec}s interval=${intervalSec}s dry_run=${dryRun} log=${logFile}`
  );

  while (!stopRequested && Date.now() < endMs) {
    cycle += 1;
    const cycleStart = Date.now();
    const cycleStartTs = formatUtcTimestamp(new Date(cycleStart));
    const needsResume = checkpointNeedsResume(config.checkpointPath);
    const mode = needsResume ? "RESUME" : "FRESH";
    if (needsResume) {
      resumed += 1;
    }

    const args = dryRun ? ["src/index.ts", "--dry-run"] : ["src/index.ts"];
    appendLog(
      logFile,
      `[${cycleStartTs}] Cycle ${cycle} START (mode=${mode}): node ${args.join(" ")}`
    );

    const { child, done } = runCycle(args);
    activeChild = child;
    const exitCode = await done;
    activeChild = undefined;

    const cycleEnd = Date.now();
    const cycleEndTs = formatUtcTimestamp(new Date(cycleEnd));
    const duration = Math.round((cycleEnd - cycleStart) / 1000);

    if (exitCode === 0) {
      passed += 1;
    } else {
      failed += 1;
    }

    appendLog(
      logFile,
      `[${cycleEndTs}] Cycle ${cycle} END (mode=${mode}): exit_code=${exitCode} duration=${duration}s (passed=${passed}, failed=${failed}, resumed=${resumed})`
    );

    if (stopRequested) {
      break;
    }

    const remainingMs = endMs - cycleEnd;
    if (remainingMs <= 0) {
      break;
    }

    const waitMs = Math.min(intervalSec * 1000, remainingMs);
    await interruptibleWait(waitMs, () => stopRequested, (cancel) => {
      cancelWait = cancel;
    });
    cancelWait = () => {};
  }

  const endedAt = formatUtcTimestamp();
  if (stopRequested && stopSignal) {
    appendLog(
      logFile,
      `[${endedAt}] Received ${stopSignal}; stopped soak shift ${shiftId} after ${cycle} cycle(s) (passed=${passed}, failed=${failed}, resumed=${resumed}).`
    );
  } else {
    appendLog(
      logFile,
      `[${endedAt}] Soak shift ${shiftId} COMPLETE: cycles=${cycle} passed=${passed} failed=${failed} resumed=${resumed}`
    );
  }

  if (cycle > 0) {
    const { reportPath, markdown } = await generateShiftReport({
      shiftId,
      startedAt: shiftStartedAt,
      endedAt,
      soakLogPath: logFile,
      runsDir: config.runsDir,
      reportsDir: config.reportsDir,
      memoryPath: config.memoryPath,
      cycles: cycle,
      passedCycles: passed,
      failedCycles: failed,
      resumedCycles: resumed,
      dryRun,
    });
    appendLog(logFile, `[${endedAt}] [DeadHour] Consolidated Morning Shift Report: ${reportPath}`);

    if (config.discordWebhookUrl) {
      try {
        const notify = await sendShiftReportToDiscord({
          webhookUrl: config.discordWebhookUrl,
          shiftId,
          startedAt: shiftStartedAt,
          endedAt,
          cycles: cycle,
          passed,
          failed,
          resumed,
          dryRun,
          reportPath,
          markdown,
        });
        appendLog(
          logFile,
          notify.sent
            ? `[${endedAt}] [DeadHour] Consolidated shift report sent to Discord webhook.`
            : `[${endedAt}] [DeadHour] Discord shift notification skipped: ${notify.reason ?? "unknown error"}`
        );
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        appendLog(logFile, `[${endedAt}] [DeadHour] Discord shift notification failed: ${message}`);
      }
    }
  }

  if (stopRequested) {
    process.exitCode = stopSignal === "SIGINT" ? 130 : 143;
  } else if (failed > 0) {
    process.exitCode = 1;
  }
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`[DeadHour] Soak runner fatal error: ${message}`);
  process.exitCode = 1;
});
