#!/usr/bin/env sh
set -eu
exec node src/soak.ts "$@"
