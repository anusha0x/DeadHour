#!/usr/bin/env sh
set -u

DURATION_SECONDS="${SOAK_DURATION_SECONDS:-21600}"
INTERVAL_SECONDS="${SOAK_INTERVAL_SECONDS:-900}"
SOAK_DRY_RUN="${SOAK_DRY_RUN:-false}"
LOG_FILE="${SOAK_LOG_FILE:-runs/soak-6h.log}"
CHECKPOINT_FILE="${DEADHOUR_CHECKPOINT_PATH:-state/checkpoint.json}"
SHIFT_STARTED_AT="$(date -u +"%Y-%m-%dT%H:%M:%SZ")"
SHIFT_ID="shift-$(date -u +"%Y-%m-%dT%H-%M-%SZ")"

mkdir -p "$(dirname "$LOG_FILE")"

log_line() {
  printf '%s\n' "$1" | tee -a "$LOG_FILE"
}

checkpoint_needs_resume() {
  node --input-type=module -e '
    import fs from "node:fs";
    const p = process.argv[1];
    if (!fs.existsSync(p)) { process.exit(1); }
    try {
      const data = JSON.parse(fs.readFileSync(p, "utf8"));
      process.exit(data && data.stage && data.stage !== "completed" ? 0 : 1);
    } catch {
      process.exit(1);
    }
  ' "$CHECKPOINT_FILE" >/dev/null 2>&1
}

write_shift_report() {
  if [ "$cycle" -le 0 ]; then
    return 0
  fi
  ended_at="$(date -u +"%Y-%m-%dT%H:%M:%SZ")"
  report_out="$(node src/shift-report.ts \
    --shift-id "$SHIFT_ID" \
    --started-at "$SHIFT_STARTED_AT" \
    --ended-at "$ended_at" \
    --log "$LOG_FILE" \
    --cycles "$cycle" \
    --passed "$passed" \
    --failed "$failed" \
    --resumed "$resumed" \
    --dry-run "$SOAK_DRY_RUN" 2>&1)"
  log_line "[${ended_at}] ${report_out}"
}

start_epoch="$(date +%s)"
end_epoch=$((start_epoch + DURATION_SECONDS))
cycle=0
passed=0
failed=0
resumed=0
stop_requested=0

on_stop() {
  signal_name="$1"
  stop_requested=1
  log_line "[$(date -u +"%Y-%m-%dT%H:%M:%SZ")] Received ${signal_name}; stopping soak shift ${SHIFT_ID} after ${cycle} cycle(s) (passed=${passed}, failed=${failed}, resumed=${resumed})."
  write_shift_report
  if [ "$signal_name" = "INT" ]; then
    exit 130
  fi
  exit 143
}

trap 'on_stop INT' INT
trap 'on_stop TERM' TERM

log_line "[${SHIFT_STARTED_AT}] Starting DeadHour soak shift ${SHIFT_ID}: duration=${DURATION_SECONDS}s interval=${INTERVAL_SECONDS}s dry_run=${SOAK_DRY_RUN} log=${LOG_FILE}"

while [ "$stop_requested" -eq 0 ]; do
  now_epoch="$(date +%s)"
  if [ "$now_epoch" -ge "$end_epoch" ]; then
    break
  fi

  cycle=$((cycle + 1))
  cycle_start_ts="$(date -u +"%Y-%m-%dT%H:%M:%SZ")"
  cycle_start_epoch="$(date +%s)"

  mode="FRESH"
  if checkpoint_needs_resume; then
    mode="RESUME"
    resumed=$((resumed + 1))
  fi

  if [ "$SOAK_DRY_RUN" = "true" ]; then
    log_line "[${cycle_start_ts}] Cycle ${cycle} START (mode=${mode}): node src/index.ts --dry-run"
    node src/index.ts --dry-run
  else
    log_line "[${cycle_start_ts}] Cycle ${cycle} START (mode=${mode}): node src/index.ts"
    node src/index.ts
  fi
  exit_code=$?

  cycle_end_ts="$(date -u +"%Y-%m-%dT%H:%M:%SZ")"
  cycle_end_epoch="$(date +%s)"
  cycle_duration=$((cycle_end_epoch - cycle_start_epoch))

  if [ "$exit_code" -eq 0 ]; then
    passed=$((passed + 1))
  else
    failed=$((failed + 1))
  fi

  log_line "[${cycle_end_ts}] Cycle ${cycle} END (mode=${mode}): exit_code=${exit_code} duration=${cycle_duration}s (passed=${passed}, failed=${failed}, resumed=${resumed})"

  if [ "$stop_requested" -ne 0 ]; then
    break
  fi

  remaining=$((end_epoch - cycle_end_epoch))
  if [ "$remaining" -le 0 ]; then
    break
  fi

  sleep_for="$INTERVAL_SECONDS"
  if [ "$remaining" -lt "$sleep_for" ]; then
    sleep_for="$remaining"
  fi

  slept=0
  while [ "$stop_requested" -eq 0 ] && [ "$slept" -lt "$sleep_for" ]; do
    sleep 1
    slept=$((slept + 1))
  done
done

log_line "[$(date -u +"%Y-%m-%dT%H:%M:%SZ")] Soak shift ${SHIFT_ID} COMPLETE: cycles=${cycle} passed=${passed} failed=${failed} resumed=${resumed}"
write_shift_report

if [ "$failed" -gt 0 ]; then
  exit 1
fi
exit 0
