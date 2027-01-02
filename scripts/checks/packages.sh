#!/usr/bin/env bash
# The two npm packages, packed with Linux x64's mason only and installed with no
# registry, as a user would install them from npm.
source "$(dirname "$0")/lib.sh"

use node 24
use go 1.25.6
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
step npm ci
step npm run pack:npm -- --out "$work/packs" --platform linux-x64
ls -l "$work/packs/npm"
(cd "$work/packs/npm" && step sha256sum -c SHA256SUMS.npm)
mkdir "$work/app"
cd "$work/app"
npm init -y > /dev/null
step npm install --offline --no-audit --no-fund -D \
  "$work"/packs/npm/edge.app-mason-types-[0-9]*.tgz \
  "$work"/packs/npm/edge.app-mason-[0-9]*.tgz
# --no-install: plain npx would fetch the unrelated public `mason`.
step npx --no-install mason --version
step node -e "console.log(typeof require('@edge.app/mason').Mason.connect)"
step node -e "import('@edge.app/mason').then((m) => console.log(typeof m.Mason.connect))"
