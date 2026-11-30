import { fileURLToPath } from 'node:url'
import { npmPackMain } from '../lib/release/npmPack.js'
// fileURLToPath decodes the URL: a checkout path may hold a space.
process.exitCode = await npmPackMain(
  process.argv.slice(2),
  fileURLToPath(new URL('..', import.meta.url)),
)
