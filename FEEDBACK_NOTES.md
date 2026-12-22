# Hackathon Setup, Issues & Feedback Notes

Chronological log of issues, errors, workarounds, and observations encountered while setting up and running **DeadHour** for the **WeMakeDevs Night Shift** hackathon (Dec 17–23, 2026).

> Kept separate from [`DECISIONS.md`](./DECISIONS.md), which stores Architecture Decision Records (ADRs). This file doubles as raw notes for the Night Shift feedback form on **Tirion** and **Omega**.
>
> Do **not** record API keys, tokens, or private user paths in this file.

---

## 1. Issues & Errors Encountered

### Issue 1 — `tirion` command not recognized in existing editor terminal (Windows)
- **Date:** 2026-12-21
- **Symptom:** Running `tirion` in a new terminal tab opened inside the editor failed with:
  `tirion : The term 'tirion' is not recognized as the name of a cmdlet, function, script file, or operable program.`
- **Root cause:** Tirion *was* installed correctly (`%LOCALAPPDATA%\Programs\tirion\tirion.exe`) and added to Windows User `PATH`, but the already-running editor passed a cached pre-install `PATH` to its integrated terminal.
- **Workaround / Fix:** Refresh `PATH` in the current PowerShell session:
  ```powershell
  $env:Path = [Environment]::GetEnvironmentVariable("Path","User") + ";" + [Environment]::GetEnvironmentVariable("Path","Machine")
  ```
  Or fully restart the editor / open a standalone Windows PowerShell window.
- **Feedback note:** Helpful if the Windows installer output explicitly warns users to restart VS Code/IDEs (not just open a new integrated terminal tab).

---

### Issue 2 — Sonar Vortex unavailable on SonarQube Cloud Free plan
- **Date:** 2026-12-21
- **Symptom:** Running `/config vortex` in Tirion and connecting to organization `anusha0x` displayed:
  `Vortex is not enabled for organization 'anusha0x'. Ask an administrator to enable it, or choose another organization. Use Vortex is off in User settings.`
- **Root cause:** Sonar Vortex (context + analysis) requires a separate subscription on an annual Team or Enterprise plan and is **not available** on the SonarQube Cloud Free plan used for public hackathon repos.
- **Workaround / Fix:** Cancel Vortex setup in Tirion; continue using Tirion normally, keep **SonarQube Cloud Free** automatic analysis on `main` for the Quality Gate check, and configure the **SonarQube MCP Server** separately (`/config mcp-servers`) if available.
- **Feedback note:** The Night Shift hackathon guide directs participants to run `/config vortex`, but Vortex is gated behind a paid plan. Clearer upfront docs (or a temporary hackathon Vortex entitlement) would avoid confusion for first-time users.

---

### Issue 3 — Tirion + Gemini 2.5 Flash failed with `missing thought_signature`
- **Date:** 2026-12-21
- **Symptom:** Running a coding prompt in Tirion with `Gemini 2.5 Flash` failed with:
  ```text
  provider request failed: Google rejected request (INVALID_ARGUMENT):
  Function call is missing a thought_signature in functionCall parts.
  This is required for tools to work correctly, and missing thought_signature may lead to degraded model performance.
  Additional data, function call `default_api:invoke_deferred_tool`, position 3.
  Please refer to https://aistudio.google.com/docs/thought-signatures for more details.
  ```
- **Root cause:** Google's API requires echoing back `thought_signature` metadata on multi-turn `functionCall` parts for reasoning-enabled Gemini models. Tirion's Gemini provider integration omitted the signature when relaying `default_api:invoke_deferred_tool` in the conversation history.
- **Impact:** Blocks multi-step agentic tool calls inside Tirion when using Gemini 2.5 Flash. (Does **not** affect DeadHour's own `src/agents/fixerAgent.ts`, which makes single-turn Gemini calls via `@future-agi/omega-sdk` without tool calling.)
- **Workaround:** Update Tirion (`tirion update install`) and/or switch Tirion to a non-Gemini provider (e.g., **OpenRouter** with a tool-calling free model such as `recursive/flint-v1.1:free`) in a **new session**.
- **Feedback note:** High-priority bug report for the Sonar Tirion team — preserving `thought_signature` on Gemini `functionCall` parts (especially `invoke_deferred_tool`) is required for Gemini API compatibility.

---

## 2. Repo & Hackathon Compliance Gaps Caught During Review

- **Duplicate content in `README.md`:** Lines 187–369 duplicate lines 3–185 verbatim (to be removed before submission).
- **`.gitignore` gaps:** `sample-target/__pycache__/` appeared as untracked after running `pytest`; add `__pycache__/` and `.deadhour-worktrees/`.
- **Tracked runtime files:** `state/checkpoint.json`, `reports/`, and `runs/` are currently tracked in Git (earlier dry-run outputs also contain local absolute Windows paths). Consider keeping demo/runtime artifacts clean and free of personal paths where possible.
- **API key setup:** `.env` had no real `GEMINI_API_KEY` configured yet, so all three saved Dec 18 reports (`reports/morning-report-run-2026-12-18T*.md`) ran in `--dry-run` mode with Fixer status `Skipped`.
- **Omega usage depth (resolved):** All three `@future-agi/omega-*` packages are now actively integrated — `@future-agi/omega-core` (`defineWorkflow`, `AgentWorkflowRunner`), `@future-agi/omega-sdk` (`runAgent` with transient retry), and `@future-agi/omega-memory` (`FileMemoryStore` cross-run episodic memory in `state/memory.json`). See `DECISIONS.md` ADR-007.
- **6-hour unattended run (Rule 06):** `scripts/soak-6h.sh` currently runs `node src/index.ts --fresh --dry-run` and no 6-hour log exists in `runs/` yet. Needs a real non-dry-run unattended 6+ hour run before submission (Dec 23, 11:59 PM IST).
- **Demo video (Rule 07):** Still to record (≤ 3 min) showing Tirion, SonarQube Cloud `Passed` gate, live agents running, pull-the-plug test (`Ctrl+C` / stop → resume without redoing finished files), 6-hour log timestamps, and Morning Report.

---

## 3. Model Provider Notes (Tirion Coding Sessions)

Low-spec machine, so local **Ollama** is skipped. Comparing free cloud options checked on **2026-12-22**:

| Provider | Free RPM | Free RPD | Token Limit | Notes for Tirion |
| --- | ---: | ---: | --- | --- |
| **OpenRouter (`:free`)** | 20 | 50 *(1,000 if $10+ lifetime credits)* | No tight 8K TPM wall | **Chosen for Tirion demo recording.** `recursive/flint-v1.1:free` has 262K context and tool calling, avoiding sudden TPM throttling. |
| **Groq (Free)** | 10 | 100 | **8,000 TPM** | Very fast, but 8K TPM hits quickly when a coding agent sends file contents + tool schemas on every turn. |

---

## 4. Follow-Up Issues (2026-12-22)

### Issue 4 — `recursive/flint-v1.1:free` on OpenRouter produced no edits in Tirion
- **Date:** 2026-12-22
- **Symptom:** Switched Tirion to OpenRouter (`recursive/flint-v1.1:free`) to bypass the Gemini `thought_signature` error. After running the edit prompt, `git diff` was completely empty (no edits made).
- **Workaround:** Verified via `git status` / `git diff`, completed cleanup and Omega workflow refactor directly, and added `GEMINI_API_KEY` to `.env` for DeadHour's own Fixer agent.

### Issue 5 — Omega `runAgent` Gemini stream cut off mid-response on long prompt
- **Date:** 2026-12-22
- **Symptom:** On the first live run (`run-2026-12-22T08-46-41-224Z`), Scout caught both flaky tests (`1.0000` and `0.8400`) and Omega checkpointed every superstep, but Fixer hit:
  `Model provider gemini:gemini-2.5-flash stream ended before a finish_reason or [DONE] (chat.completions): the answer is incomplete.`
- **Root cause:** Dropped SSE stream from Google's OpenAI-compatible endpoint during a longer JSON response (a short `"ping"` call via the same `runAgent` returned `"OK"` immediately).
- **Fix:** Added transient-error retry logic (up to 3 attempts with linear backoff) in `requestFixProposalFromGemini` inside `src/agents/fixerAgent.ts`.


