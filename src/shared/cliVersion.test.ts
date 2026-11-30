import assert from 'node:assert/strict'
import type { AddressInfo } from 'node:net'
import express from 'express'
import { describe, it } from 'mocha'
import {
  CLI_VERSION_HEADER,
  cliVersionGate,
  cliVersionRefusal,
  oldestCliVersion,
  semverCore,
} from './cliVersion.js'

describe('The mason CLI version rule', () => {
  it('M3 the oldest CLI is one minor back, or the major’s first at minor 0', () => {
    assert.equal(oldestCliVersion('2.3.4'), '2.2.0')
    assert.equal(oldestCliVersion('2.0.1'), '2.0.0')
    assert.equal(oldestCliVersion('1.2.2'), '1.1.0')
    assert.equal(oldestCliVersion('2.1.0-rc.1'), '2.0.0')
    assert.throws(() => oldestCliVersion('2.1'), /not a semver version/)
  })

  it('M3 reads only semver versions', () => {
    assert.deepEqual(semverCore('1.2.3'), [1, 2, 3])
    assert.deepEqual(semverCore('1.2.3-dev.4+abc'), [1, 2, 3])
    for (const bad of ['1.2', '01.2.3', '1.2.3.4', 'v1.2.3', '1.2.3-', ''])
      assert.equal(semverCore(bad), undefined, bad)
  })

  it('M3 accepts the oldest version and newer ones of the major, and says why it refuses the rest', () => {
    for (const cli of ['2.2.0', '2.2.0-dev.1', '2.2.7', '2.3.4', '2.9.0'])
      assert.equal(cliVersionRefusal(cli, 'master', '2.3.4'), undefined, cli)
    assert.deepEqual(cliVersionRefusal('2.1.9', 'master', '2.3.4'), {
      error:
        'This mason CLI (2.1.9) is older than the oldest master 2.3.4 accepts (2.2.0). Run `mason update`.',
      oldest: '2.2.0',
      version: '2.3.4',
    })
    assert.deepEqual(cliVersionRefusal('3.0.0', 'host', '2.3.4'), {
      error:
        'This mason CLI (3.0.0) speaks Mason 3; this host runs 2.3.4. Run `mason update`.',
      oldest: '2.2.0',
      version: '2.3.4',
    })
    assert.equal(
      cliVersionRefusal('1.9.9', 'host', '2.0.0')?.error,
      'This mason CLI (1.9.9) speaks Mason 1; this host runs 2.0.0. Run `mason update`.',
    )
    assert.equal(
      cliVersionRefusal('latest', 'host', '2.3.4')?.error,
      'This mason CLI sent the version "latest", which is not a semver version; this host runs 2.3.4. Run `mason update`.',
    )
    // A long value is cut short in the message, and refused even if it parses.
    const long = `2.3.4-${'a'.repeat(70)}`
    const refused = cliVersionRefusal(long, 'master', '2.3.4')!
    assert.match(refused.error, /not a semver version/)
    assert.ok(refused.error.includes(`${long.slice(0, 64)}…`))
  })

  it('M3 the gate judges /api/ requests that carry the header, and nothing else', async () => {
    assert.throws(() => cliVersionGate('master', 'dev'), /not a semver/)
    const app = express()
    app.use(cliVersionGate('host', '2.3.4'))
    app.use((_req, res) => {
      res.json({ passed: true })
    })
    const server = app.listen(0, '127.0.0.1')
    await new Promise((resolve) => server.once('listening', resolve))
    try {
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
      const get = async (
        route: string,
        cli?: string,
      ): Promise<{ status: number; json: unknown }> => {
        const response = await fetch(base + route, {
          headers: cli == null ? {} : { [CLI_VERSION_HEADER]: cli },
        })
        return { status: response.status, json: await response.json() }
      }
      assert.equal((await get('/api/v2/x')).status, 200)
      assert.equal((await get('/api/v2/x', '2.2.0')).status, 200)
      assert.equal((await get('/apps', '1.0.0')).status, 200)
      assert.equal((await get('/apifoo', '1.0.0')).status, 200)
      const refused = await get('/api/jobs', '2.1.0')
      assert.equal(refused.status, 426)
      assert.deepEqual(refused.json, {
        error:
          'This mason CLI (2.1.0) is older than the oldest host 2.3.4 accepts (2.2.0). Run `mason update`.',
        oldest: '2.2.0',
        version: '2.3.4',
      })
    } finally {
      server.close()
    }
  })
})
