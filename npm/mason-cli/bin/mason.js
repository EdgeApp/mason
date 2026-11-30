#!/usr/bin/env node
// Runs the Go mason: $MASON_CLI_BIN, else the platform package's bin/mason,
// else mason on PATH, passing the exit code or signal through.
const { binaryPath } = require('../dist/cjs/binary.js')
require('./run.js')('mason', binaryPath)
