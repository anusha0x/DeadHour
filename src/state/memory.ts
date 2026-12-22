import fs from "node:fs";
import path from "node:path";
import { FileMemoryStore } from "@future-agi/omega-memory/stores";
import type { MemoryRecord } from "@future-agi/omega-memory";
import type { FixerTestResult } from "./checkpoint.ts";

const WORKSPACE_ID = "deadhour";

export interface RecalledFixMemory {
  id: string;
  content: string;
  score: number;
  createdAt: string;
  status?: string;
  rootCause?: string;
  branchName?: string;
}

export interface MemorySummaryStats {
  memoryPath: string;
  totalRecords: number;
  verifiedRecords: number;
  needsReviewRecords: number;
}

/**
 * Persistent cross-run episodic memory backed by `@future-agi/omega-memory`'s
 * `FileMemoryStore`. Lets DeadHour remember prior flaky test diagnoses and
 * verified fixes across overnight shifts without needing a vector database.
 */
export class DeadHourMemoryStore {
  public readonly filePath: string;
  private readonly store: FileMemoryStore;

  constructor(memoryPath: string = path.join("state", "memory.json")) {
    this.filePath = path.resolve(memoryPath);
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    this.store = new FileMemoryStore(this.filePath, {
      readLog: false,
    });
  }

  public async recallPriorFixes(
    testFile: string,
    testNames: string[],
    limit: number = 4
  ): Promise<RecalledFixMemory[]> {
    const queryText = [testFile, ...testNames].join(" ");
    const matches = await this.store.search({
      text: queryText,
      scopes: ["workspace"],
      workspaceId: WORKSPACE_ID,
      kinds: ["episodic"],
      tags: [testFile],
      limit,
    });

    return matches.map((match) => {
      const metadata = match.record.metadata ?? {};
      const status = typeof metadata.status === "string" ? metadata.status : undefined;
      const rootCause = typeof metadata.rootCause === "string" ? metadata.rootCause : undefined;
      const branchName = typeof metadata.branchName === "string" ? metadata.branchName : undefined;
      return {
        id: match.record.id,
        content: match.record.content,
        score: Number(match.score.toFixed(3)),
        createdAt: match.record.createdAt,
        ...(status === undefined ? {} : { status }),
        ...(rootCause === undefined ? {} : { rootCause }),
        ...(branchName === undefined ? {} : { branchName }),
      };
    });
  }

  public async recordFixOutcome(
    result: FixerTestResult,
    options: { runId: string; flakinessScore: number }
  ): Promise<MemoryRecord | null> {
    if (result.status === "Skipped") {
      return null;
    }

    const statusTag = result.status.toLowerCase().replaceAll(" ", "-");
    const importance = result.status === "Verified" ? 0.9 : 0.75;
    const summaryLine = [
      `Test ${result.testId} (${result.testFile}) scored ${options.flakinessScore.toFixed(4)} flakiness in run ${options.runId}.`,
      `Outcome: ${result.status} (${result.verificationPasses}/${result.verificationRuns} verification passes).`,
      `Root cause: ${result.rootCause}`,
      result.branchName ? `Branch: ${result.branchName}.` : "",
      result.notes ? `Notes: ${result.notes}` : "",
    ]
      .filter(Boolean)
      .join(" ");

    return this.store.put(
      {
        scope: "workspace",
        workspaceId: WORKSPACE_ID,
        kind: "episodic",
        content: summaryLine,
        importance,
        tags: ["deadhour", "flaky-test", result.testFile, result.testId, statusTag],
        metadata: {
          runId: options.runId,
          testId: result.testId,
          testFile: result.testFile,
          status: result.status,
          flakinessScore: options.flakinessScore,
          verificationPasses: result.verificationPasses,
          verificationRuns: result.verificationRuns,
          rootCause: result.rootCause,
          branchName: result.branchName,
        },
      },
      { deduplicate: true }
    );
  }

  public async getStats(): Promise<MemorySummaryStats> {
    const records = await this.store.list("workspace", {
      identity: { workspaceId: WORKSPACE_ID },
    });
    let verifiedRecords = 0;
    let needsReviewRecords = 0;
    for (const record of records) {
      const status = record.metadata?.status;
      if (status === "Verified") {
        verifiedRecords += 1;
      } else if (status === "Needs Review") {
        needsReviewRecords += 1;
      }
    }
    return {
      memoryPath: this.filePath,
      totalRecords: records.length,
      verifiedRecords,
      needsReviewRecords,
    };
  }
}
