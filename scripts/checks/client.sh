#!/usr/bin/env bash
# @edge.app/mason's JavaScript client against the Go mason it spawns, on both
# the platforms it bundles mason for. It builds @edge.app/mason-types first,
# which it links through a file: dependency.
source "$(dirname "$0")/lib.sh"

use node 24
use go 1.25.6
(cd types/mason && step npm ci --no-audit --no-fund && step npm run build)
cd npm/mason
step npm ci --no-audit --no-fund
step npm run test:coverage
