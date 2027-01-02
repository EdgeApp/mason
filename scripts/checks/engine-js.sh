#!/usr/bin/env bash
# The engine's JavaScript library against a client and hub that it builds.
source "$(dirname "$0")/lib.sh"

use node 22
use go 1.25.6
cd engine/npm/maestro-d
step npm ci --no-audit --no-fund
step npm test
