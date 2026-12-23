import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import './cloneRoot.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))

test('cloneRoot.mjs points the code-sign copies at a path that does not exist', () => {
  const root = process.env.MAESTRO_D_CODE_SIGN_CLONE_ROOT
  assert(path.isAbsolute(root) && root.includes(String(process.pid)), root)
  assert(!fs.existsSync(root))
})

test('every test file that names MASON_CLI_BIN imports cloneRoot.mjs', () => {
  const missing = fs
    .readdirSync(here)
    .filter((name) => name.endsWith('.test.mjs'))
    .filter((name) => {
      const text = fs.readFileSync(path.join(here, name), 'utf8')
      return (
        /\bMASON_CLI_BIN\b/.test(text) &&
        !/^import '\.\/cloneRoot\.mjs'$/m.test(text)
      )
    })
  assert.deepEqual(missing, [])
})
