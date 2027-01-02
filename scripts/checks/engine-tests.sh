#!/usr/bin/env bash
# The engine's Go tests, without the browser driver's (browser-tests.sh).
source "$(dirname "$0")/lib.sh"

need make cc zip unzip
use node 22
use go 1.25.6
use_ffmpeg
mkdir -p engine/.cover
log=engine/.cover/tests.log
# -v, so that skipped tests can be counted. The output is long: packages and
# skipped or failed tests are shown as they come, and all of it on a failure.
printf '\n== make engine-test-but-cdp\n'
make engine-test-but-cdp GOTEST='go test -v' 2>&1 | tee "$log" |
  grep --line-buffered -E '^(ok|FAIL|panic:|make)|^ *--- (SKIP|FAIL)|DATA RACE' || {
  echo 'The whole output:'
  cat "$log"
  go_counts "$log"
  exit 1
}
go_counts "$log"
