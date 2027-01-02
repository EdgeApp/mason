#!/usr/bin/env bash
# The whole suite on a Mac, the darwin-only tests included, under the 90%
# per-file coverage gate.
source "$(dirname "$0")/lib.sh"

need git-lfs
use node 24
step npm ci
step npm run coverage
