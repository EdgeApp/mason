#!/usr/bin/env node
// npm links only an installed package's own bins, never its dependencies':
// this is @edge.app/mason's mason, which runs @edge.app/mason-cli's, so
// `npm i -g @edge.app/mason` gives mason beside masond.
import { createRequire } from 'node:module'
import path from 'node:path'

const require = createRequire(import.meta.url)
const cli = path.dirname(require.resolve('@edge.app/mason-cli/package.json'))
require(path.join(cli, 'bin', 'mason.js'))
