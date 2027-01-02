#!/usr/bin/env bash
# The engine's checks that run no test.
source "$(dirname "$0")/lib.sh"

need make cc
use node 22
use go 1.25.6
# The Go, TypeScript and Markdown command tables must match the flow parser.
step make engine-gen-check
step make engine-build
step make engine-vet
# The groups fill the linter's cache; the full run decides.
step make engine-lint-groups
step make engine-lint
