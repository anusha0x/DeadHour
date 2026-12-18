# DeadHour

**DeadHour** is an overnight **Flaky Test Hunter & Stabilizer** built with TypeScript, Node.js, and `@future-agi/omega-sdk`. It hunts non-deterministic pytest tests, proposes minimal stabilization fixes using Gemini on isolated git branches, verifies those fixes with repeated test runs, and leaves a **Morning Report** ready for review.

---

## 1. Overview

DeadHour runs a three-agent sequential pipeline orchestrated by `src/index.ts`:

```mermaid
flowchart LR
    S["Scout Agent\n(repeated pytest runs\n+ flakiness scores)"] --> F["Fixer Agent\n(Gemini analysis\n+ isolated branch\n+ re-run verification)"] --> R["Reporter Agent\n(Markdown Morning\nReport in reports/)"]
    S -.-> C[("state/checkpoint.json")]
    F -.-> C
    R -.-> C
```

| Agent | File | Responsibility |
| --- | --- | --- |
| **Scout** | `src/agents/scoutAgent.ts` | Discovers pytest files, runs each test repeatedly (`DEADHOUR_RUNS_PER_TEST`), calculates a normalized flakiness score in `[0, 1]` using `4 × pass × fail / total²`, and checkpoints atomically after each file. |
| **Fixer** | `src/agents/fixerAgent.ts` | Groups flaky tests by file, sends source and failure stack traces to Gemini via `@future-agi/omega-sdk`'s `runAgent`, creates an isolated git branch and temporary worktree off `DEADHOUR_BASE_BRANCH`, commits the proposed fix, re-runs each affected test (`DEADHOUR_VERIFY_RUNS`), marks it **Verified** or **Needs Review** (or **Skipped** in dry-run mode), and cleans up the temporary worktree while preserving the branch. |
| **Reporter** | `src/agents/reporterAgent.ts` | Writes a Markdown Morning Report (`reports/morning-report-<runId>.md`) summarizing scanned files, flakiness scores, fix statuses, isolated branch names, proposed diffs, and a morning review checklist. Marks the checkpoint stage as `completed`. |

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
│       └── checkpoint.ts       # Schema validation & atomic checkpoint persistence
├── state/                      # Runtime state (created automatically)
│   └── checkpoint.json         # Active/resumable pipeline checkpoint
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
| `DEADHOUR_MEMORY_PATH` | `state/memory.json` | Reserved path for persistent memory state. |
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

## 6. SonarQube Cloud

- **Project Key:** `anusha0x_DeadHour`
- **Dashboard:** `https://sonarcloud.io/project/overview?id=anusha0x_DeadHour`

**DeadHour** is an overnight **Flaky Test Hunter & Stabilizer** built with TypeScript, Node.js, and `@future-agi/omega-sdk`. It hunts non-deterministic pytest tests, proposes minimal stabilization fixes using Gemini on isolated git branches, verifies those fixes with repeated test runs, and leaves a **Morning Report** ready for review.

---

## 1. Overview

DeadHour runs a three-agent sequential pipeline orchestrated by `src/index.ts`:

```mermaid
flowchart LR
    S["Scout Agent\n(repeated pytest runs\n+ flakiness scores)"] --> F["Fixer Agent\n(Gemini analysis\n+ isolated branch\n+ re-run verification)"] --> R["Reporter Agent\n(Markdown Morning\nReport in reports/)"]
    S -.-> C[("state/checkpoint.json")]
    F -.-> C
    R -.-> C
```

| Agent | File | Responsibility |
| --- | --- | --- |
| **Scout** | `src/agents/scoutAgent.ts` | Discovers pytest files, runs each test repeatedly (`DEADHOUR_RUNS_PER_TEST`), calculates a normalized flakiness score in `[0, 1]` using `4 × pass × fail / total²`, and checkpoints atomically after each file. |
| **Fixer** | `src/agents/fixerAgent.ts` | Groups flaky tests by file, sends source and failure stack traces to Gemini via `@future-agi/omega-sdk`'s `runAgent`, creates an isolated git branch and temporary worktree off `DEADHOUR_BASE_BRANCH`, commits the proposed fix, re-runs each affected test (`DEADHOUR_VERIFY_RUNS`), marks it **Verified** or **Needs Review** (or **Skipped** in dry-run mode), and cleans up the temporary worktree while preserving the branch. |
| **Reporter** | `src/agents/reporterAgent.ts` | Writes a Markdown Morning Report (`reports/morning-report-<runId>.md`) summarizing scanned files, flakiness scores, fix statuses, isolated branch names, proposed diffs, and a morning review checklist. Marks the checkpoint stage as `completed`. |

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
│       └── checkpoint.ts       # Schema validation & atomic checkpoint persistence
├── state/                      # Runtime state (created automatically)
│   └── checkpoint.json         # Active/resumable pipeline checkpoint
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
| `DEADHOUR_MEMORY_PATH` | `state/memory.json` | Reserved path for persistent memory state. |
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

## 6. SonarQube Cloud

- **Project Key:** `anusha0x_DeadHour`
- **Dashboard:** `https://sonarcloud.io/project/overview?id=anusha0x_DeadHour`
