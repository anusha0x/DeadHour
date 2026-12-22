# DeadHour Morning Report

- **Run ID:** `run-2026-12-22T08-46-41-224Z`
- **Started:** 2026-12-22T08:46:41.226Z
- **Generated:** 2026-12-22T08:48:02.400Z
- **Target Directory:** `E:\DeadHour\DeadHour\sample-target`
- **Base Branch:** `main`
- **Scout Runs per Test:** 10
- **Verification Runs:** 5
- **Dry Run:** No
- **Gemini Model:** `gemini:gemini-2.5-flash`

## Summary

| Metric | Count |
| --- | ---: |
| Test Files Scanned | 2 / 2 |
| Tests Evaluated | 4 |
| Flaky Tests Detected | 2 |
| Verified Fixes | 0 |
| Needs Review | 2 |
| Skipped | 0 |

## Flaky Tests Detected

| Test ID | File | Pass / Fail / Total | Flakiness Score | Status |
| --- | --- | --- | ---: | --- |
| `sample-target/test_flaky.py::test_background_worker_race_condition` | `sample-target/test_flaky.py` | 5 / 5 / 10 | 1.0000 | Needs Review |
| `sample-target/test_flaky.py::test_unseeded_retry_jitter_budget` | `sample-target/test_flaky.py` | 3 / 7 / 10 | 0.8400 | Needs Review |

## Fix Attempts & Verification

### `sample-target/test_flaky.py::test_background_worker_race_condition` — **Needs Review**

- **File:** `sample-target/test_flaky.py`
- **Branch:** _(none created)_
- **Verification:** 0/0 passed
- **Completed At:** 2026-12-22T08:48:02.383Z
- **Root Cause:** Analysis failed: Model provider gemini:gemini-2.5-flash stream ended before a finish_reason or [DONE] (chat.completions): the answer is incomplete.
- **Notes:** Gemini analysis did not produce a valid fix proposal.

---

### `sample-target/test_flaky.py::test_unseeded_retry_jitter_budget` — **Needs Review**

- **File:** `sample-target/test_flaky.py`
- **Branch:** _(none created)_
- **Verification:** 0/0 passed
- **Completed At:** 2026-12-22T08:48:02.383Z
- **Root Cause:** Analysis failed: Model provider gemini:gemini-2.5-flash stream ended before a finish_reason or [DONE] (chat.completions): the answer is incomplete.
- **Notes:** Gemini analysis did not produce a valid fix proposal.

## Morning Review Checklist

- [ ] Manually review 2 test(s) marked **Needs Review** before merging any changes.
- [ ] Full execution log: `E:\DeadHour\DeadHour\runs\run-2026-12-22T08-46-41-224Z.jsonl`.
