import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import './cloneRoot.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))

test('cloneRoot.mjs points the code-sign copies at a path that does not exist', () => {
  const root = process.env.MAESTRO_D_CODE_SIGN_CLONE_ROOT
  assert(path.isAbsolute(root) && root.includes(String(process.pid)), root)
  assert(!fs.existsSync(root))
})

test('every test file that names MAESTRO_D_BIN imports cloneRoot.mjs', () => {
  const missing = fs
    .readdirSync(here)
    .filter((name) => name.endsWith('.test.mjs'))
    .filter((name) => {
      const text = fs.readFileSync(path.join(here, name), 'utf8')
      return (
        /\bMAESTRO_D_BIN\b/.test(text) && !/^import '\.\/cloneRoot\.mjs'$/m.test(text)
      )
    })
  assert.deepEqual(missing, [])
})

// hubMesh drives hubs that already run, and starts nothing.
test('every engine/e2e script that starts a daemon or hub imports cloneRoot.mjs', () => {
  const dir = path.join(here, '..', '..', '..', 'e2e')
  const missing = fs
    .readdirSync(dir)
    .filter((name) => name.endsWith('.e2e.ts') && name !== 'hubMesh.e2e.ts')
    .filter(
      (name) =>
        !/^import '\.\/cloneRoot\.mjs'$/m.test(
          fs.readFileSync(path.join(dir, name), 'utf8'),
        ),
    )
  assert.deepEqual(missing, [])
})

test('engine/e2e/cloneRoot.mjs names a path that does not exist, or keeps the one set', () => {
  const file = path.join(here, '..', '..', '..', 'e2e', 'cloneRoot.mjs')
  const print = `await import(${JSON.stringify(pathToFileURL(file).href)}); process.stdout.write(process.env.MAESTRO_D_CODE_SIGN_CLONE_ROOT)`
  const rootFrom = (value) =>
    execFileSync(process.execPath, ['--input-type=module', '-e', print], {
      encoding: 'utf8',
      env: { ...process.env, MAESTRO_D_CODE_SIGN_CLONE_ROOT: value },
    })
  const root = rootFrom('')
  assert(path.isAbsolute(root) && !fs.existsSync(root), root)
  assert.equal(rootFrom('/scratch/clones'), '/scratch/clones')
})
