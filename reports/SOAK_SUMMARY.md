# DeadHour 6-Hour Soak — Stability Proof

## In 10 Seconds

- **Window:** 3:31 PM – 9:35 PM IST (21 Dec 2026)
- **Result:** 65/65 cycles passed (0 failed) in dry-run soak mode
- **Active compute:** 8m 4s (484s total). Cycle time: min 5s, median 6s, max 24s.
- **Verdict:** Stable — 65/65 cycles passed with zero crashes.

## Timing Anomalies

- **Duration outliers (> 2× median of 6s):** Cycle 22 (14s, 2.3× median), Cycle 25 (24s, 4.0× median), Cycle 38 (16s, 2.7× median)
- **Schedule gaps (> 1.5× interval):** 32m 45s between Cycle 64 and 65 (6.5× interval, likely host sleep/pause)

> For root-cause analysis, fix diffs, and verification status, see the latest live **Morning Report** linked below.

## Links

- [Soak log (reports/soak-6h-evidence.txt)](./soak-6h-evidence.txt)
- [Checkpoint (state/checkpoint.json)](../state/checkpoint.json)
- [Newest morning report (morning-report-run-2026-12-23T07-07-31-431Z.md)](./morning-report-run-2026-12-23T07-07-31-431Z.md)
