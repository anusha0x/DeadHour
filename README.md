# DeadHour

Your tests fail at random. DeadHour investigates and leaves you a fix to review in the morning.

Built with TypeScript, Node.js, and `@future-agi/omega-core`, `@future-agi/omega-sdk`, and `@future-agi/omega-memory`.

---

## A Fix That Passed 5/5 and Was Still Not Trusted

On a live Docker run against `sample-target/test_flaky.py`, Gemini fixed the race condition with `threading.Event` and seeded the RNG with `random.seed(42)`. Every verification run passed **5/5** — yet Gemini also raised `budget_seconds` from `0.025` to `0.050`.

DeadHour's diff guard caught the threshold change and refused to mark the run **Verified**, downgrading both tests in the file to **Needs Review** with the reason:

> `Changed numeric threshold: budget_seconds (0.025 -> 0.050)`

| Run | Morning Report | Fix Branch | Result |
| --- | --- | --- | --- |
| **Before diff guard** (`gemini:gemini-3.1-flash-lite`) | [`morning-report-run-2026-12-22T17-12-41-772Z.md`](./reports/morning-report-run-2026-12-22T17-12-41-772Z.md) | [`deadhour/fix-sample-target-test-flaky-py-7-12-41-772z`](https://github.com/anusha0x/DeadHour/tree/deadhour/fix-sample-target-test-flaky-py-7-12-41-772z) (`125af2e`) | Marked **Verified** (`5/5`) despite raising `budget_seconds` (`0.025 -> 0.050`) and shortening worker sleep |
| **After diff guard** (`gemini:gemini-3.1-flash-lite`) | [`morning-report-run-2026-12-23T07-07-31-431Z.md`](./reports/morning-report-run-2026-12-23T07-07-31-431Z.md) | [`deadhour/fix-sample-target-test-flaky-py-7-07-31-431z`](https://github.com/anusha0x/DeadHour/tree/deadhour/fix-sample-target-test-flaky-py-7-07-31-431z) (`1e0e324`) | Passed `5/5`, flagged **Needs Review** for `budget_seconds (0.025 -> 0.050)` |

---

## How It Works

DeadHour runs a three-agent sequential workflow (`Scout -> Fixer -> Reporter`) orchestrated by `@future-agi/omega-core`'s `defineWorkflow` and `AgentWorkflowRunner` (`src/index.ts`), with a deterministic **diff guard** (`inspectFixDiff` in `src/agents/fixerAgent.ts`) gating verification before anything can be marked **Verified**:

```mermaid
flowchart LR
    S["Scout\n(repeated pytest\n+ flakiness score)"] --> F["Fixer\n(Omega Memory + Gemini\n+ isolated branch + re-run)"] --> G{"Diff Guard\n(inspectFixDiff)"}
    G -->|clean & all pass| V["Verified"]
    G -->|flagged or fail| N["Needs Review"]
    V --> R["Reporter\n(Morning Report)"]
    N --> R
```

- **Scout** (`src/agents/scoutAgent.ts`) — runs each pytest test repeatedly (`DEADHOUR_RUNS_PER_TEST`), computes flakiness score `4 × pass × fail / total²`, and checkpoints atomically after each file.
- **Fixer** (`src/agents/fixerAgent.ts`) — recalls prior episodes from Omega Memory, asks Gemini via `@future-agi/omega-sdk` for a minimal fix on an isolated `deadhour/fix-*` worktree branch, re-runs affected tests (`DEADHOUR_VERIFY_RUNS`), and stores outcomes back to Omega Memory.
- **Diff Guard** (`inspectFixDiff` in `src/agents/fixerAgent.ts`) — inspects the generated unified diff for changed/removed assertions, changed numeric thresholds, added/changed `time.sleep` calls, changed/removed `random.*` range calls, or added skip/xfail/flaky/retry markers. Any hit forces **Needs Review** with the reason even if all verification runs pass.
- **Reporter** (`src/agents/reporterAgent.ts`) — writes `reports/morning-report-<runId>.md` with flakiness scores, statuses, review reasons, branch names, diffs, and a review checklist.

---

## Quick Start

Copy `.env.example` to `.env` and add your `GEMINI_API_KEY`. The `Dockerfile` excludes `.env` and `.git` from the image and runs as non-root `USER node`, so pass `--env-file .env` and mount `.git`, `runs/`, `reports/`, and `state/` at runtime:

```bash
# Build the image
docker build -t deadhour .

# Live run on an isolated deadhour/fix-* branch (passes safe.directory only inside the container)
docker run --rm \
  --env-file .env \
  -e GIT_CONFIG_COUNT=1 \
  -e GIT_CONFIG_KEY_0=safe.directory \
  -e GIT_CONFIG_VALUE_0=/app \
  -v "${PWD}/runs:/app/runs" \
  -v "${PWD}/reports:/app/reports" \
  -v "${PWD}/state:/app/state" \
  -v "${PWD}/.git:/app/.git" \
  deadhour node src/index.ts --fresh --model gemini:gemini-3.1-flash-lite
```

*(On Windows PowerShell, use backticks `` ` `` for line continuation or run it on one line. For a safe dry run without creating branches or calling Gemini, run `docker run --rm deadhour`.)*

---

## Evidence

- **6-hour dry-run soak test:** **65/65 cycles passed** (`0` failed), **8m 4s** (`484s`) of active compute (`min 5s`, `median 6s`, `max 24s`), with one **32m 45s** schedule gap between Cycles 64 and 65 (likely host sleep/pause) and duration outliers on Cycles 22, 25, and 38.
- **Summary & raw log:** [`reports/SOAK_SUMMARY.md`](./reports/SOAK_SUMMARY.md) (links to [`reports/soak-6h-evidence.txt`](./reports/soak-6h-evidence.txt), [`state/checkpoint.json`](./state/checkpoint.json), and [`reports/morning-report-run-2026-12-23T07-07-31-431Z.md`](./reports/morning-report-run-2026-12-23T07-07-31-431Z.md)).

---

## Limitations

- **The diff guard is a pattern check:** it catches common shortcuts (assertions, numeric thresholds, sleep durations, random ranges, skip/xfail/flaky/retry markers) via simple line-level parsing, not semantic AST analysis.
- **It judges the whole file diff:** if one test in a multi-test file triggers the guard, every flaky test fixed in that same file commit is marked **Needs Review** (as seen in `run-2026-12-23T07-07-31-431Z`, where both tests shared `budget_seconds (0.025 -> 0.050)`).
- **It can miss unusual shortcuts:** indirect threshold changes, helper-function indirection, or clever rewrites that bypass the line patterns still require human review of the Morning Report diff.

---

## 2. Architecture & Folder Layout

```text
DeadHour/
├── sample-target/              # Sample pytest target suite for testing
│   ├── requirements.txt        # Python dependencies (pytest)
│   ├── test_flaky.py           # Intentionally flaky test cases
│   └── test_stable.py          # Deterministic passing test cases
├── src/
│   ├── index.ts                # Main orchestrator CLI (Scout -> Fixer -> Reporter, SIGINT/resume)
│   ├── config.ts               # .env loader and runtime configuration resolver
│   ├── logger.ts               # Structured JSONL run logger
│   ├── pytest-runner.ts        # Test discovery, collection, execution, and flakiness scoring
│   ├── git-helper.ts           # Safe git branch/worktree creation, diff, commit, and cleanup
│   ├── agents/
│   │   ├── scoutAgent.ts       # Repeated pytest execution & per-file checkpointing
│   │   ├── fixerAgent.ts       # Gemini root-cause analysis, isolated patch, and verification
│   │   └── reporterAgent.ts    # Markdown Morning Report generator
│   └── state/
│       ├── checkpoint.ts       # Schema validation & atomic checkpoint persistence (+ Omega checkpoint)
│       └── memory.ts           # Cross-run episodic memory via @future-agi/omega-memory FileMemoryStore
├── state/                      # Runtime state (created automatically)
│   ├── checkpoint.json         # Active/resumable pipeline & Omega workflow checkpoint
│   └── memory.json             # Persistent cross-run flaky test & fix memory
├── runs/                       # Runtime logs (created automatically)
│   └── <runId>.jsonl           # Append-only JSONL execution log per run
├── reports/                    # Generated reports (created automatically)
│   └── morning-report-<runId>.md
├── .env.example                # Environment variable template
└── package.json                # Node ESM config ("type": "module"), start script, Omega SDK deps
```

> During the Fixer phase, temporary git worktrees are created under `.deadhour-worktrees/` and removed in a `finally` block once each file finishes, while the fix branch (`deadhour/fix-...`) remains in git for inspection.

---

## 3. Setup & Environment Variables

### Prerequisites

- **Node.js** `>= 22.18.0` (required by `@future-agi/omega-sdk` and native `.ts` execution)
- **Python 3** with **pytest** installed
- **Git** (with at least one commit on your base branch so isolated worktrees can branch off it)
- A **Gemini API key** (required for the Fixer agent unless running with `--dry-run`)

### Installation

1. Install Node.js dependencies:
   ```bash
   npm install
   ```
2. Install Python dependencies for the sample target:
   ```bash
   python -m pip install -r sample-target/requirements.txt
   ```
3. Copy `.env.example` to `.env` and add your Gemini API key:
   ```bash
   cp .env.example .env
   ```

### Environment Variables

All variables are read by `src/config.ts` (automatically loaded from `.env` if present):

| Variable | Default | Description |
| --- | --- | --- |
| `GEMINI_API_KEY` | *(required for Fixer)* | API key for Gemini via `@future-agi/omega-sdk` (`GOOGLE_API_KEY` is also accepted as a fallback). |
| `DEADHOUR_TARGET_DIR` | `sample-target` | Directory containing pytest files to scan. |
| `DEADHOUR_RUNS_PER_TEST` | `5` | Number of times Scout executes each test to detect flakiness. |
| `DEADHOUR_VERIFY_RUNS` | `5` | Number of times Fixer re-runs each test on the fix branch to verify stability. |
| `DEADHOUR_GEMINI_MODEL` | `gemini:gemini-2.5-flash` | Model identifier passed to `@future-agi/omega-sdk`'s `runAgent`. |
| `DEADHOUR_CHECKPOINT_PATH` | `state/checkpoint.json` | Path to the resumable checkpoint file. |
| `DEADHOUR_RUNS_DIR` | `runs` | Directory where JSONL run logs are written. |
| `DEADHOUR_REPORTS_DIR` | `reports` | Directory where Morning Reports are generated. |
| `DEADHOUR_MEMORY_PATH` | `state/memory.json` | Persistent cross-run episodic memory file managed by `@future-agi/omega-memory` (`FileMemoryStore`). |
| `DEADHOUR_PYTHON_BIN` | `python` | Python executable used to invoke `-m pytest`. |
| `DEADHOUR_BASE_BRANCH` | `main` | Base branch that isolated fix branches are created from (falls back to `HEAD` if missing). |
| `DEADHOUR_DRY_RUN` | `false` | When `true`, skips creating git branches and applying fixes (marks flaky tests as `Skipped`). |

See [`.env.example`](./.env.example) for a ready-to-copy template.

---

## 4. Running, Interrupting & Resuming

### Basic Run

```bash
npm start
# or equivalently:
node src/index.ts
```

### CLI Options

```text
Usage: node src/index.ts [options]

Options:
  --dry-run             Analyze without creating branches or applying fixes
  --reset, --fresh      Discard any incomplete checkpoint and start a new run
  --target <dir>        Override DEADHOUR_TARGET_DIR
  --runs <n>            Override DEADHOUR_RUNS_PER_TEST
  --verify-runs <n>     Override DEADHOUR_VERIFY_RUNS
  --model <model>       Override DEADHOUR_GEMINI_MODEL
  -h, --help            Show this help message
```

Examples:

```bash
# Safe dry run against the sample target
node src/index.ts --dry-run

# Custom target directory and run counts
node src/index.ts --target path/to/tests --runs 10 --verify-runs 5

# Ignore an incomplete checkpoint and start fresh
node src/index.ts --reset
```

### Interrupting (`SIGINT` / `Ctrl+C`)

Press `Ctrl+C` once during a run to request a graceful shutdown:

1. DeadHour catches `SIGINT`, reloads the latest checkpoint already persisted to disk (avoiding overwriting newer per-file progress with stale state), saves and logs the interruption, and stops before starting the next stage.
2. It exits with code `130`.
3. Pressing `Ctrl+C` a second time forces an immediate exit (`130`) while leaving the latest atomic checkpoint intact.

### Resuming from `state/checkpoint.json`

Simply re-run the command:

```bash
npm start
```

When `state/checkpoint.json` exists and `stage !== "completed"`, the orchestrator automatically:

- Reuses the previous `runId` and appends to the same JSONL log file in `runs/`.
- Resumes at the recorded stage (`scout`, `fixer`, or `reporter`).
- Skips any test file already listed in `completedScoutFiles` or `completedFixerFiles`.

Once a run reaches `stage: "completed"`, the next invocation automatically starts a new run.

---

## 5. Safety Guardrails

- **Isolated Git Branches & Worktrees:** The Fixer agent refuses to operate on `main` or `master`. Each affected test file is patched on a unique `deadhour/fix-<slug>-<runSlug>` branch inside a temporary worktree under `.deadhour-worktrees/`, leaving your active working tree and base branch untouched. If a target file is not yet tracked on the base branch, it is seeded as a baseline commit on the isolated branch so `git diff` stays accurate. Worktrees are always cleaned up in a `finally` block.
- **Verification Gate:** A fix is only marked **Verified** when every single verification run (`DEADHOUR_VERIFY_RUNS`) passes. Any partial pass, failure, empty diff, or analysis error is marked **Needs Review** with captured diagnostics and never crashes the rest of the batch.
- **Dry-Run Mode:** Setting `DEADHOUR_DRY_RUN=true` or passing `--dry-run` prevents branch creation, commits, and file edits while still producing a Morning Report.
- **Atomic Checkpointing:** `src/state/checkpoint.ts` writes updates to a PID/UUID-scoped temporary file, calls `fsync`, and atomically renames it over `state/checkpoint.json`, preventing corrupt state files if interrupted mid-write.
- **Structured JSONL Logging:** Every stage and agent decision (`orchestrator`, `scout`, `fixer`, `reporter`) is appended as a single-line JSON entry to `runs/<runId>.jsonl` with ISO timestamp, `runId`, `agent`, `step`, `level`, `message`, and structured `data`.

---

## 6. Overnight 6-Hour Shift (`node src/soak.ts` / `scripts/soak-6h.sh`)

Run a real unattended 6-hour shift (default: `SOAK_DURATION_SECONDS=21600`, `SOAK_INTERVAL_SECONDS=900`, `SOAK_DRY_RUN=false`) natively on Windows PowerShell, macOS, Linux, Git Bash, WSL, or Docker:

```bash
node src/soak.ts
# or via shell wrapper (used by Docker):
bash scripts/soak-6h.sh
```

Set `SOAK_DRY_RUN=true` to test the loop safely without creating branches or calling Gemini. Key overnight behaviors:

- **Smart Omega Resume:** Cycles never pass `--fresh`, so if a previous cycle was interrupted mid-job (`stage !== "completed"`), the next cycle automatically resumes from `state/checkpoint.json` via Omega's `runner.resume(...)`.
- **Native Instant `Ctrl+C`:** `src/soak.ts` handles `SIGINT`/`SIGTERM` directly in Node.js (avoiding Git Bash/MSYS `sleep` trap issues), forwards interruption to any running cycle, generates the shift report, and exits cleanly (`130`/`143`).
- **Consolidated Morning Shift Report:** At shift end (or graceful stop), automatically runs `src/shift-report.ts` to write one unified `reports/shift-morning-report-<shiftId>.md` aggregating all cycle logs, unique flaky tests (first → last seen), fix branches, Omega checkpoints/resumes, and cross-run Omega Memory stats.

Each cycle also appends start/end timestamps, mode (`FRESH` or `RESUME`), exit code, and duration to `runs/soak-6h.log`, alongside its own `runs/run-<id>.jsonl` and `reports/morning-report-<id>.md`.

---

## 7. SonarQube Cloud & Hackathon Notes

- **Project Key:** `anusha0x_DeadHour`
- **Dashboard:** `https://sonarcloud.io/project/overview?id=anusha0x_DeadHour`
- **Issues & Feedback Log:** [`FEEDBACK_NOTES.md`](./FEEDBACK_NOTES.md)
