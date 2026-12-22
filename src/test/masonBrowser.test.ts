import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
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
    const entry = path.join(checkout, 'npm/mason/dist/cjs/index.js')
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

  it('gives the daemon a code-sign clone root that does not exist, or the one the caller set', async () => {
    const name = 'MAESTRO_D_CODE_SIGN_CLONE_ROOT'
    const root = mkdtempSync(path.join(tmpdir(), 'mason-browser-'))
    const entry = path.join(root, 'dist/cjs/index.js')
    mkdirSync(path.dirname(entry), { recursive: true })
    writeFileSync(
      entry,
      `exports.Mason = { connect: async () => ({ seen: process.env.${name} }) }\n`,
    )
    const seen = async (): Promise<string | undefined> =>
      (
        (await connectMason({ root, name: 'm9' })) as unknown as {
          seen?: string
        }
      ).seen
    const before = process.env[name]
    try {
      delete process.env[name]
      const chosen = await seen()
      assert(chosen != null && path.isAbsolute(chosen), chosen)
      assert(!existsSync(chosen))
      process.env[name] = '/scratch/clones'
      assert.equal(await seen(), '/scratch/clones')
    } finally {
      if (before == null) delete process.env[name]
      else process.env[name] = before
    }
  })
})
