#!/usr/bin/env bash
# The TypeScript checks that run no test: types, lint, format, doc examples.
source "$(dirname "$0")/lib.sh"

use node 24
step npm ci
step npm run typecheck
step npm run typecheck:masonfiles
step npm run lint
step npx prettier --no-semi --single-quote --check '**/*.{ts,tsx,js,mjs}'
step npm run check:doc-examples
