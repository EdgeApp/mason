#!/usr/bin/env node
// Runs the Go mason: $MASON_CLI_BIN, else this package's bin/mason-<platform>-<arch>,
// else mason on PATH, passing the exit code or signal through.
const { binaryPath } = require('../dist/cjs/binary.js')
require('./run.js')('mason', binaryPath)
