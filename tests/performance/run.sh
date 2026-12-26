#!/usr/bin/env bash
# Runs a k6 test against the accounts the seed wrote for a target. Use the npm scripts:
#
#   npm run test:perf:load                                   load test, local API
#   npm run test:perf:load:staging                           load test, staging API
#   npm run test:perf:load -- --only=uk,ng                   just these markets
#   npm run test:perf:load -- --situation=rentDay --vus=50   a different mix, more users
#   npm run test:perf:load -- --mix=tenant=70,admin=30 --duration=5m
#   npm run test:perf:stress -- --vus=300 --logins=5
#   npm run test:perf:spike -- --vus=200                     the launch-day rush
#   npm run test:perf:signup -- --rate=60 --plan=growth      signups (writes data; see signup.js)
#
# Situations and their mixes are in lib/scenarios.js (SITUATIONS).
set -euo pipefail

USAGE="Usage: run.sh <smoke|load|stress|spike|signup> <local|staging> [--only=uk,ng] [--situation=name] [--mix=tenant=70,admin=30] [--vus=N] [--duration=5m] [--logins=N] [--rate=N] [--plan=name]"
TEST="${1:?$USAGE}"
TARGET="${2:?$USAGE}"
shift 2

# Options after the target become PERF_* variables for k6
OPTIONS=()
for arg in "$@"; do
  case "$arg" in
    --only=*) OPTIONS+=(-e "PERF_MARKETS=${arg#--only=}") ;;
    --situation=*) OPTIONS+=(-e "PERF_SITUATION=${arg#--situation=}") ;;
    --mix=*) OPTIONS+=(-e "PERF_MIX=${arg#--mix=}") ;;
    --vus=*) OPTIONS+=(-e "PERF_VUS=${arg#--vus=}") ;;
    --duration=*) OPTIONS+=(-e "PERF_DURATION=${arg#--duration=}") ;;
    --logins=*) OPTIONS+=(-e "PERF_LOGINS=${arg#--logins=}") ;;
    --rate=*) OPTIONS+=(-e "PERF_SIGNUP_RATE=${arg#--rate=}") ;;
    --plan=*) OPTIONS+=(-e "PERF_PLAN=${arg#--plan=}") ;;
    *) echo "Unknown option: $arg" >&2; echo "$USAGE" >&2; exit 1 ;;
  esac
done

DIR="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$DIR/../.." && pwd)"

# Every test but signup logs in as seeded accounts
if [ "$TEST" != "signup" ] && [ ! -f "$DIR/data/$TARGET.json" ]; then
  if [ "$TARGET" = "staging" ]; then SEED="seed:perf:staging"; else SEED="seed:perf"; fi
  echo "No k6 data for $TARGET yet: run 'npm run $SEED' first" >&2
  exit 1
fi

# The seeded password: from the shell, else from .env (never stored with the k6 data).
# Simple KEY=value parsing: a password with # or single quotes should be exported in the shell.
if [ -z "${SEED_PASSWORD:-}" ] && [ -f "$ROOT/.env" ]; then
  SEED_PASSWORD="$(grep -E '^SEED_PASSWORD=' "$ROOT/.env" | tail -1 | cut -d= -f2- | sed -e 's/^"//' -e 's/"$//' || true)"
fi

# PERF_RUN_ID keeps each signup run's emails unique
ARGS=(-e "TARGET=$TARGET" -e "PERF_RUN_ID=$(date +%s)")
if [ -n "${SEED_PASSWORD:-}" ]; then ARGS+=(-e "SEED_PASSWORD=$SEED_PASSWORD"); fi
# Point a run at another API without reseeding: BASE_URL=http://localhost:5055 npm run …
if [ -n "${BASE_URL:-}" ]; then ARGS+=(-e "BASE_URL=$BASE_URL"); fi

# Every run also saves an HTML report
mkdir -p "$DIR/reports"
REPORT="$DIR/reports/$TEST-$TARGET-$(date +%Y%m%d-%H%M).html"
K6_WEB_DASHBOARD=true K6_WEB_DASHBOARD_EXPORT="$REPORT" k6 run "${ARGS[@]}" ${OPTIONS[@]+"${OPTIONS[@]}"} "$DIR/$TEST.js"
echo "Report: ${REPORT#$ROOT/}"
