// The write of a leases.json update to a client binary that exits without
// reading it: the caller gets the binary's own reason, whether the write
// fails with EPIPE or with macOS's ENOTCONN.

import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import * as fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import * as os from 'node:os'
import * as path from 'node:path'
import { after, before, describe, test } from 'node:test'

import './cloneRoot.mjs'
import { recordLease } from '../dist/esm/leasefile.js'

const { execFile } = childProcess
let dir
let bin

/** Makes every child's stdin fail with `code` in place of its write. */
function failWrites(code) {
  childProcess.execFile = (...args) => {
    const child = execFile(...args)
    child.stdin.end = () =>
      child.stdin.destroy(Object.assign(new Error(`write ${code}`), { code }))
    return child
  }
  syncBuiltinESMExports()
}

describe('a client binary that exits without reading the update', () => {
  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mason-leasefile-'))
    bin = path.join(dir, 'old-mason')
    fs.writeFileSync(bin, '#!/bin/sh\necho "unknown command" >&2\nexit 1\n', {
      mode: 0o755,
    })
  })
  after(() => {
    childProcess.execFile = execFile
    syncBuiltinESMExports()
    fs.rmSync(dir, { recursive: true, force: true })
  })

  const record = () =>
    recordLease('h', { id: 'x', device: 'd' }, undefined, true, undefined, bin)

  for (const code of ['EPIPE', 'ENOTCONN'])
    test(`${code}: the binary's own reason`, async () => {
      failWrites(code)
      await assert.rejects(
        record,
        /lease-file-update could not update .*unknown command/,
      )
    })

  test('any other write error is given as it is', async () => {
    failWrites('EIO')
    await assert.rejects(
      record,
      /lease-file-update could not read the update: write EIO/,
    )
  })
})
