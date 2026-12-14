import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, it } from 'mocha'
import { connectMason, masonClientEntry } from './masonBrowser.js'

/** A stand-in client at `entry` whose `Mason.connect` answers its options. */
function fakeClient(entry: string, label: string): void {
  mkdirSync(path.dirname(entry), { recursive: true })
  writeFileSync(
    entry,
    `exports.Mason = { connect: async (options) => ({ client: ${JSON.stringify(label)}, options }) }\n`,
  )
}

describe('masonBrowser', () => {
  it('U9.1 loads the client under MASON_CLIENT_ROOT as a package or a checkout, and connects with name and bin', async () => {
    const parent = mkdtempSync(path.join(tmpdir(), 'mason-browser-'))

    const pkg = path.join(parent, 'mason-cli')
    fakeClient(path.join(pkg, 'dist/cjs/index.js'), 'package')
    assert.equal(masonClientEntry(pkg), path.join(pkg, 'dist/cjs/index.js'))
    const fromPackage = (await connectMason({
      root: pkg,
      name: 'm9',
      bin: '/opt/mason/bin/mason',
    })) as unknown as { client: string; options: object }
    assert.deepEqual(fromPackage, {
      client: 'package',
      options: { name: 'm9', bin: '/opt/mason/bin/mason' },
    })

    const checkout = path.join(parent, 'mason')
    const entry = path.join(checkout, 'npm/mason-cli/dist/cjs/index.js')
    fakeClient(entry, 'checkout')
    assert.equal(masonClientEntry(checkout), entry)
    // No MASON_BIN: the client picks its own binary.
    const fromCheckout = (await connectMason({
      root: checkout,
      name: 'm9',
    })) as unknown as { client: string; options: object }
    assert.deepEqual(fromCheckout, {
      client: 'checkout',
      options: { name: 'm9' },
    })

    const empty = path.join(parent, 'empty')
    mkdirSync(empty)
    assert.throws(() => masonClientEntry(empty), {
      message: `No Mason client under ${empty}`,
    })
    await assert.rejects(connectMason({ root: empty, name: 'm9' }), {
      message: `No Mason client under ${empty}`,
    })
  })
})
