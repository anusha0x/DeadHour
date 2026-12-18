# DeadHour Morning Report

- **Run ID:** `run-2026-12-18T18-49-12-937Z`
- **Started:** 2026-12-18T18:49:12.938Z
- **Generated:** 2026-12-18T18:49:39.308Z
- **Target Directory:** `C:\Users\Anusha Anu Prasad\Desktop\DeadHour\DeadHour\sample-target`
- **Base Branch:** `main`
- **Scout Runs per Test:** 5
- **Verification Runs:** 5
- **Dry Run:** Yes
- **Gemini Model:** `gemini:gemini-2.5-flash`

## Summary

| Metric | Count |
| --- | ---: |
| Test Files Scanned | 2 / 2 |
| Tests Evaluated | 4 |
| Flaky Tests Detected | 2 |
| Verified Fixes | 0 |
| Needs Review | 0 |
| Skipped | 2 |

## Flaky Tests Detected

| Test ID | File | Pass / Fail / Total | Flakiness Score | Status |
| --- | --- | --- | ---: | --- |
| `sample-target/test_flaky.py::test_unseeded_retry_jitter_budget` | `sample-target/test_flaky.py` | 2 / 3 / 5 | 0.9600 | Skipped |
| `sample-target/test_flaky.py::test_background_worker_race_condition` | `sample-target/test_flaky.py` | 1 / 4 / 5 | 0.6400 | Skipped |

## Fix Attempts & Verification

### `sample-target/test_flaky.py::test_background_worker_race_condition` — **Skipped**

- **File:** `sample-target/test_flaky.py`
- **Branch:** `dry-run`
- **Verification:** 0/0 passed
- **Completed At:** 2026-12-18T18:49:39.303Z
- **Root Cause:** Dry run enabled; Gemini analysis skipped (no API key configured).
- **Notes:** Dry run enabled; no git branch created and no fix applied.

---

### `sample-target/test_flaky.py::test_unseeded_retry_jitter_budget` — **Skipped**

- **File:** `sample-target/test_flaky.py`
- **Branch:** `dry-run`
- **Verification:** 0/0 passed
- **Completed At:** 2026-12-18T18:49:39.303Z
- **Root Cause:** Dry run enabled; Gemini analysis skipped (no API key configured).
- **Notes:** Dry run enabled; no git branch created and no fix applied.

## Morning Review Checklist

- [ ] No action required — no verified or pending flaky test fixes.
- [ ] Full execution log: `C:\Users\Anusha Anu Prasad\Desktop\DeadHour\DeadHour\runs\run-2026-12-18T18-49-12-937Z.jsonl`.
