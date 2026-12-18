import fs from "node:fs";
import path from "node:path";

export type LogLevel = "debug" | "info" | "warn" | "error";

export type AgentRole = "orchestrator" | "scout" | "fixer" | "reporter";

export interface LogEntry {
  timestamp: string;
  runId: string;
  agent: AgentRole;
  step: string;
  level: LogLevel;
  message: string;
  data?: Record<string, unknown>;
}

export interface RunLoggerOptions {
  runsDir?: string;
  runId?: string;
  logFilePath?: string;
}

function sanitizeFilenameSegment(value: string): string {
  return value.replaceAll(/[^a-zA-Z0-9_-]/g, "-");
}

function formatRunTimestamp(date: Date): string {
  return date.toISOString().replaceAll(":", "-").replaceAll(".", "-");
}

export class JsonlLogger {
  public readonly runId: string;
  public readonly runsDir: string;
  public readonly logFilePath: string;

  constructor(options: RunLoggerOptions = {}) {
    const now = new Date();
    this.runId = options.runId ?? `run-${formatRunTimestamp(now)}`;
    this.runsDir = path.resolve(options.runsDir ?? "runs");

    if (options.logFilePath) {
      this.logFilePath = path.resolve(options.logFilePath);
    } else {
      const safeRunId = sanitizeFilenameSegment(this.runId);
      this.logFilePath = path.join(this.runsDir, `${safeRunId}.jsonl`);
    }

    fs.mkdirSync(path.dirname(this.logFilePath), { recursive: true });
  }

  public log(
    agent: AgentRole,
    step: string,
    message: string,
    options: { level?: LogLevel; data?: Record<string, unknown> } = {}
  ): LogEntry {
    const entry: LogEntry = {
      timestamp: new Date().toISOString(),
      runId: this.runId,
      agent,
      step,
      level: options.level ?? "info",
      message,
      ...(options.data === undefined ? {} : { data: options.data }),
    };

    const line = `${JSON.stringify(entry)}\n`;
    fs.appendFileSync(this.logFilePath, line, "utf8");
    return entry;
  }

  public info(
    agent: AgentRole,
    step: string,
    message: string,
    data?: Record<string, unknown>
  ): LogEntry {
    return this.log(agent, step, message, { level: "info", data });
  }

  public warn(
    agent: AgentRole,
    step: string,
    message: string,
    data?: Record<string, unknown>
  ): LogEntry {
    return this.log(agent, step, message, { level: "warn", data });
  }

  public error(
    agent: AgentRole,
    step: string,
    message: string,
    data?: Record<string, unknown>
  ): LogEntry {
    return this.log(agent, step, message, { level: "error", data });
  }

  public debug(
    agent: AgentRole,
    step: string,
    message: string,
    data?: Record<string, unknown>
  ): LogEntry {
    return this.log(agent, step, message, { level: "debug", data });
  }
}

export function createRunLogger(options: RunLoggerOptions = {}): JsonlLogger {
  return new JsonlLogger(options);
}
