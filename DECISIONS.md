# Architecture Decision Records (ADRs)

Key architectural and engineering decisions for **DeadHour**.

---

## ADR-001: TypeScript / Node.js + `@future-agi/omega-sdk` Over Python / FastAPI

- **Status:** Accepted
- **Context:** DeadHour targets Python `pytest` suites, so a Python/FastAPI backend was a natural candidate. However, the hackathon stack centers on TypeScript/Node.js (`>= 22.18.0` with native `.ts` execution) and `@future-agi/omega-sdk`.
- **Decision:** Build the orchestrator and agents in TypeScript/Node.js using `@future-agi/omega-sdk` (calling Gemini via `runAgent` with `gemini:gemini-2.5-flash`), while invoking Python/pytest out-of-process via `src/pytest-runner.ts`.
- **Consequences / Rationale:**
  - Aligns directly with the hackathon ecosystem and Omega SDK primitives with minimal dependencies.
  - Keeps target-repo isolation clean: DeadHour runs any Python environment configured via `DEADHOUR_PYTHON_BIN` without coupling its runtime to the target repository's Python packages.
  - Requires both Node.js `>= 22.18.0` and Python 3/`pytest` to be installed locally.

---

## ADR-002: 3-Agent Sequential Pipeline (`Scout -> Fixer -> Reporter`)

- **Status:** Accepted
- **Context:** Hunting, fixing, and reporting flaky tests have distinct failure modes, runtime costs, and determinism requirements. Running them in an unstructured single loop makes partial recovery, testing, and debugging harder.
- **Decision:** Split the workflow into three focused agents under `src/agents/` orchestrated sequentially by `src/index.ts`:
  1. `scoutAgent.ts` — deterministically discovers and repeatedly runs pytest files to compute flakiness scores (`4 * pass * fail / total^2`).
  2. `fixerAgent.ts` — invokes Gemini only for tests flagged as flaky, applies candidate fixes on isolated branches, and re-runs verification.
  3. `reporterAgent.ts` — renders the final Markdown Morning Report from checkpointed results.
- **Consequences / Rationale:**
  - Avoids spending LLM calls on stable or consistently failing tests.
  - Each stage reads and advances `CheckpointState.stage` (`scout` → `fixer` → `reporter` → `completed`), making stages easy to reason about, resume, and verify independently.
  - Sequential execution keeps git worktree operations and pytest resource contention predictable for overnight unattended runs.

---

## ADR-003: Atomic Checkpointing, Graceful `SIGINT` Handling, and Auto-Resume

- **Status:** Accepted
- **Context:** Overnight test suites can run for a long time and may be interrupted by `Ctrl+C`, terminal closure, or transient errors. Losing progress or corrupting the state file forces a full restart.
- **Decision:**
  - Persist pipeline state via `src/state/checkpoint.ts` (`state/checkpoint.json`) using a write-to-temp-file (PID + UUID) → `fsync` → atomic `rename` sequence after each completed file in Scout and Fixer.
  - Handle `SIGINT` in `src/index.ts`: the first `Ctrl+C` marks the run interrupted, reloads the latest atomic checkpoint from disk (preventing stale overwrites), logs the interruption, stops before the next stage, and exits with code `130`. A second `Ctrl+C` exits immediately with `130`.
  - Automatically resume any incomplete checkpoint (`stage !== "completed"`) on restart, reusing `runId` and `logFilePath` and skipping files already listed in `completedScoutFiles` / `completedFixerFiles`.
- **Consequences / Rationale:**
  - Eliminates partial/corrupted JSON checkpoints on crash or abrupt termination.
  - Lets developers pause and resume overnight runs safely with no manual flags (`--reset` / `--fresh` opts out explicitly).
  - Reloading from disk on `SIGINT` prevents a subtle race where an in-memory snapshot could overwrite newer per-file checkpoints.

---

## ADR-004: Isolated Git Branches/Worktrees, `--dry-run`, and Verification Gates

- **Status:** Accepted
- **Context:** Automated overnight edits must never mutate `main`/`master`, corrupt an engineer's active working tree, or silently declare an unverified patch safe.
- **Decision:**
  - Guard `src/git-helper.ts` to refuse `main` and `master` as fix branches.
  - Apply each file's proposed fix on a unique `deadhour/fix-<slug>-<runSlug>` branch inside a temporary worktree under `.deadhour-worktrees/`, always cleaning up the worktree in a `finally` block while preserving the branch for morning review. If a target file is not yet tracked on the base branch, seed it as a baseline commit on the fix branch so `git diff` stays accurate.
  - Support `--dry-run` / `DEADHOUR_DRY_RUN=true` to analyze without creating branches or modifying files (marking tests `Skipped`).
  - Gate status strictly: a fix is marked **Verified** only when every run in `DEADHOUR_VERIFY_RUNS` passes; partial passes, failures, empty diffs, or proposal errors are marked **Needs Review** without crashing the rest of the batch.
- **Consequences / Rationale:**
  - Engineers wake up to clean, reviewable branches rather than risky edits on their active checkout.
  - Unverified or failed attempts surface transparently instead of blocking other flaky tests in the suite.
  - Creates a temporary `.deadhour-worktrees/` directory during execution, trading minor disk overhead for complete workspace isolation.

---

## ADR-005: Dual Observability — JSONL Run Logs & Markdown Morning Reports

- **Status:** Accepted
- **Context:** Unattended runs need both machine-parseable audit trails for debugging and a human-readable summary engineers can review in minutes.
- **Decision:**
  - Append structured, single-line JSON entries (`timestamp`, `runId`, `agent`, `step`, `level`, `message`, optional `data`) to `runs/<runId>.jsonl` via `src/logger.ts`.
  - Generate a self-contained Markdown report at `reports/morning-report-<runId>.md` via `src/agents/reporterAgent.ts` containing summary metrics, a flakiness table, per-test fix details (status, branch, verification ratio, root cause, notes, fenced diff), and a morning review checklist.
- **Consequences / Rationale:**
  - JSONL logs are resilient to interruption (append-only, valid line by line) and easy to grep/parse across resumed sessions sharing the same `runId`.
  - Markdown reports render natively in GitHub, editors, and local previews with zero extra tooling.

---

## ADR-006: SonarQube Cloud (`anusha0x_DeadHour`) Trade-Offs

- **Status:** Accepted
- **Context:** Static analysis via SonarQube Cloud (`anusha0x_DeadHour`) surfaced regular-expression backtracking concerns and a low-severity `PATH` lookup warning on invoking `git`.
- **Decision:**
  - **Resolved (regexes):** Replaced backtracking regexes in `src/agents/fixerAgent.ts` and `src/git-helper.ts` with linear-time string parsing.
  - **Resolved (`PATH` lookup):** Updated `src/git-helper.ts` to resolve `git` from a fixed allowlist of standard, non-user-writable system paths (`C:\Program Files\Git\cmd\git.exe` on Windows; `/usr/bin/git`, `/usr/local/bin/git`, `/opt/homebrew/bin/git` on Unix/macOS/Docker) instead of relying on `PATH`.
- **Consequences / Rationale:**
  - Eliminating backtracking regexes removes ReDoS risk and improves clarity and predictability on arbitrary LLM output and branch slugs.
  - Resolving `git` from fixed absolute paths clears `typescript:S4036` while preserving `execFileSync` argument-array safety (no shell) and cross-platform portability.

---

## ADR-007: Full Omega Stack Integration (`omega-core` Workflow, `omega-sdk` Retries, `omega-memory`)

- **Status:** Accepted
- **Context:** DeadHour initially used only `@future-agi/omega-sdk`'s `runAgent` in `fixerAgent.ts`, with manual `if (stage === ...)` orchestration, no transient stream retry, and an unused `DEADHOUR_MEMORY_PATH`. A live run also hit a dropped Gemini SSE stream (`stream ended before a finish_reason or [DONE]`).
- **Decision:**
  - **Workflow orchestration (`@future-agi/omega-core`):** Refactored `src/index.ts` onto `defineWorkflow`, `inputStep`, `toolStep`, `outputStep`, `ToolRegistry`, `OmegaRuntime`, and `AgentWorkflowRunner` (modeled after Omega Cookbook 39). Persists `AgentWorkflowCheckpoint` snapshots inside `state/checkpoint.json` on every `workflow.checkpointed` event and resumes via `runner.resume(...)`. Added `shouldStop` checks between files in `scoutAgent.ts` and `fixerAgent.ts` for responsive `SIGINT` pausing.
  - **Stream resilience (`@future-agi/omega-sdk`):** Added transient-error retry logic (up to 3 attempts with linear backoff) to `requestFixProposalFromGemini` in `src/agents/fixerAgent.ts`.
  - **Cross-run episodic memory (`@future-agi/omega-memory`):** Implemented `src/state/memory.ts` using `FileMemoryStore` (`state/memory.json`, zero vector DB, `deduplicate: true`, `readLog: false`). Fixer recalls prior episodes before calling Gemini and stores non-skipped outcomes afterward; Reporter surfaces memory statistics in the Morning Report.
- **Consequences / Rationale:**
  - Actively exercises all three installed `@future-agi/omega-*` packages with clear, testable responsibilities.
  - Guarantees crash-safe stage **and** per-file resumption without repeating finished work.
  - Enables overnight 6-hour runs to build up searchable flaky-test history across cycles while tolerating transient API stream drops.

---

## ADR-008: Deterministic Diff Guard & Expanded Reproducible Test Corpus

- **Status:** Accepted
- **Context:** A live Docker run (`125af2e`) demonstrated that an LLM fix can pass `5/5` verification re-runs while quietly weakening the test (raising `budget_seconds` from `0.025` to `0.050` and shortening simulated sleep). Additionally, the original 2-file `sample-target/` suite completed Scout in ~3.5 seconds and contained only one flaky file, making interactive pull-the-plug testing difficult and leaving deterministic `0/N` failure filtering and per-file Fixer resume unexercised.
- **Decision:**
  - **Diff Guard (`inspectFixDiff` in `src/agents/fixerAgent.ts`):** Deterministically inspects the unified git diff after verification passes, flagging added `skip`/`xfail`/`flaky`/`retry` markers, altered/removed assertions, changed numeric or comparison thresholds, changed `time.sleep` durations, and changed/removed `random.*` range calls. Any hit downgrades the fix to **Needs Review** with explicit reasons, even when all verification runs pass. Covered by `tests/diffGuard.test.ts` replaying exact commit `125af2e` hunks.
  - **Expanded `sample-target/` corpus (6 files, 13 tests):** Kept `test_flaky.py` and `test_stable.py` intact and added `test_flaky_state.py` (cross-subprocess `PYTHONHASHSEED` set order & wall-clock millisecond parity), `test_always_failing.py` (deterministic `0/N` regression confirming Scout scores `0.00` and skips the LLM), `test_stable_parser.py`, and `test_stable_retry_policy.py`.
- **Consequences / Rationale:**
  - Verification gates now check both **stability** (repeated passes) and **integrity** (the test wasn't weakened to pass).
  - Pull-the-plug testing now has a comfortable mid-run window and visibly demonstrates skipping finished files across both Scout and Fixer stages.
  - Known trade-off: `inspectFixDiff` is line-level and file-scoped (if one test in a multi-test file triggers it, every test in that commit is flagged **Needs Review**).
