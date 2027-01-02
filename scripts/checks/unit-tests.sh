#!/usr/bin/env bash
# The compiled suite on Linux without the coverage gate: the darwin-only tests
# skip here, so the files they cover would fall under 90% per file.
source "$(dirname "$0")/lib.sh"

# terminalPrompt.test.ts drives the prompts through expect; the others are what
# the archive, LFS, SSH, certificate and conditioner tests run.
need expect git-lfs zip unzip openssl ssh-keygen python3 make cc
use node 24
step npm ci
step npm run test:lib
