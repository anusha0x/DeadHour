#!/usr/bin/env sh
set -u

DURATION_SECONDS="${SOAK_DURATION_SECONDS:-21600}"
INTERVAL_SECONDS="${SOAK_INTERVAL_SECONDS:-900}"
SOAK_DRY_RUN="${SOAK_DRY_RUN:-false}"
LOG_FILE="${SOAK_LOG_FILE:-runs/soak-6h.log}"

if [ "$SOAK_DRY_RUN" = "true" ]; then
  RUN_ARGS="--fresh --dry-run"
else
  RUN_ARGS="--fresh"
fi

mkdir -p "$(dirname "$LOG_FILE")"

log_line() {
  printf '%s\n' "$1" | tee -a "$LOG_FILE"
}

start_epoch="$(date +%s)"
end_epoch=$((start_epoch + DURATION_SECONDS))
cycle=0
passed=0
failed=0
stop_requested=0

on_stop() {
  signal_name="$1"
  stop_requested=1
  log_line "[$(date -u +"%Y-%m-%dT%H:%M:%SZ")] Received ${signal_name}; stopping soak test after ${cycle} cycle(s) (passed=${passed}, failed=${failed})."
  if [ "$signal_name" = "INT" ]; then
    exit 130
  fi
  exit 143
}

trap 'on_stop INT' INT
trap 'on_stop TERM' TERM

log_line "[$(date -u +"%Y-%m-%dT%H:%M:%SZ")] Starting DeadHour soak test: duration=${DURATION_SECONDS}s interval=${INTERVAL_SECONDS}s dry_run=${SOAK_DRY_RUN} log=${LOG_FILE}"

while [ "$stop_requested" -eq 0 ]; do
  now_epoch="$(date +%s)"
  if [ "$now_epoch" -ge "$end_epoch" ]; then
    break
  fi

  cycle=$((cycle + 1))
  cycle_start_ts="$(date -u +"%Y-%m-%dT%H:%M:%SZ")"
  cycle_start_epoch="$(date +%s)"

  log_line "[${cycle_start_ts}] Cycle ${cycle} START: node src/index.ts ${RUN_ARGS}"
  # shellcheck disable=SC2086
  node src/index.ts $RUN_ARGS
  exit_code=$?

  cycle_end_ts="$(date -u +"%Y-%m-%dT%H:%M:%SZ")"
  cycle_end_epoch="$(date +%s)"
  cycle_duration=$((cycle_end_epoch - cycle_start_epoch))

  if [ "$exit_code" -eq 0 ]; then
    passed=$((passed + 1))
  else
    failed=$((failed + 1))
  fi

  log_line "[${cycle_end_ts}] Cycle ${cycle} END: exit_code=${exit_code} duration=${cycle_duration}s (passed=${passed}, failed=${failed})"

  remaining=$((end_epoch - cycle_end_epoch))
  if [ "$remaining" -le 0 ]; then
    break
  fi

  sleep_for="$INTERVAL_SECONDS"
  if [ "$remaining" -lt "$sleep_for" ]; then
    sleep_for="$remaining"
  fi

  sleep "$sleep_for"
done

log_line "[$(date -u +"%Y-%m-%dT%H:%M:%SZ")] Soak test COMPLETE: cycles=${cycle} passed=${passed} failed=${failed}"

if [ "$failed" -gt 0 ]; then
  exit 1
fi
exit 0
