#!/usr/bin/env bash
# browser-tests.sh <0|1>: one half of engine/pkg/driver/browser/cdp, whose tests
# take longer than all the others together. It fails unless it ran every test
# of its half once.
source "$(dirname "$0")/lib.sh"

half=${1:?Name the half: 0 or 1}
need make cc
use node 22
use go 1.25.6
use_ffmpeg
step make engine-test-cdp-half HALF="$half"
go_counts "engine/.cover/cdp$half.log"
