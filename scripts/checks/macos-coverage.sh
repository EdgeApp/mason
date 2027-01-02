#!/usr/bin/env bash
# The whole suite on a Mac, the darwin-only tests included, under the 90%
# per-file coverage gate.
source "$(dirname "$0")/lib.sh"

need git-lfs
use node 24
step npm ci

# Two tests change the account's keychain search list, which an app build that
# signs on this Mac uses at the same time. It is kept in the home folder, so the
# tests have a home of their own.
HOME=$(mktemp -d)
export HOME
trap 'rm -rf "$HOME"' EXIT
step npm run coverage
