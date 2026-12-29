import assert from 'node:assert/strict'
import type { AddressInfo } from 'node:net'
import express from 'express'
import { describe, it } from 'mocha'
import {
  CLI_VERSION_HEADER,
  CLI_VERSION_MAX,
  cliVersionGate,
  cliVersionOf,
  cliVersionRefusal,
  missingRoute,
  oldestCliVersion,
  semverCore,
} from './cliVersion.js'

describe('The mason CLI version rule', () => {
  it('M3 the oldest CLI is the major’s first, whatever the minor', () => {
    assert.equal(oldestCliVersion('2.3.4'), '2.0.0')
    assert.equal(oldestCliVersion('2.0.1'), '2.0.0')
    assert.equal(oldestCliVersion('1.2.2'), '1.0.0')
    assert.equal(oldestCliVersion('2.1.0-rc.1'), '2.0.0')
    assert.throws(() => oldestCliVersion('2.1'), /not a semver version/)
  })

  it('M3 reads only semver versions', () => {
    assert.deepEqual(semverCore('1.2.3'), [1, 2, 3])
    assert.deepEqual(semverCore('1.2.3-dev.4+abc'), [1, 2, 3])
    for (const bad of ['1.2', '01.2.3', '1.2.3.4', 'v1.2.3', '1.2.3-', ''])
      assert.equal(semverCore(bad), undefined, bad)
  })

  it('M3 accepts every version of its major and newer ones, and says why it refuses the rest', () => {
    for (const cli of [
      '2.0.0',
      '2.0.0-dev.1',
      '2.11.1',
      '2.13.2',
      '2.14.0',
      '2.99.0',
      '3.0.0',
      '10.0.0',
    ])
      assert.equal(cliVersionRefusal(cli, 'master', '2.14.0'), undefined, cli)
    for (const cli of ['1.9.9', '0.0.0-dev'])
      assert.deepEqual(cliVersionRefusal(cli, 'master', '2.14.0'), {
        error: `This mason CLI (${cli}) speaks Mason ${cli[0]}; this master runs 2.14.0. Run \`mason update\`.`,
        oldest: '2.0.0',
        version: '2.14.0',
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
      assert.equal((await get('/api/v2/x', '2.0.0')).status, 200)
      assert.equal((await get('/apps', '1.0.0')).status, 200)
      assert.equal((await get('/apifoo', '1.0.0')).status, 200)
      const refused = await get('/api/jobs', '1.9.0')
      assert.equal(refused.status, 426)
      assert.deepEqual(refused.json, {
        error:
          'This mason CLI (1.9.0) speaks Mason 1; this host runs 2.3.4. Run `mason update`.',
        oldest: '2.0.0',
        version: '2.3.4',
      })
    } finally {
      server.close()
    }
  })

  it('cliVersionOf gives the header’s semver version, and ignores any other', () => {
    const read = (cli?: string): string | undefined =>
      cliVersionOf({
        get: (name: string): string | undefined =>
          name === CLI_VERSION_HEADER ? cli : undefined,
      } as Parameters<typeof cliVersionOf>[0])
    const longest = `2.3.4-${'a'.repeat(CLI_VERSION_MAX - 6)}`
    assert.equal(longest.length, 64)
    for (const cli of ['0.0.1', '2.3.4', '3.0.0-rc.1', '2.3.4+abc', longest])
      assert.equal(read(cli), cli)
    for (const bad of [undefined, '', 'banana', '1.2', `${longest}a`])
      assert.equal(read(bad), undefined, bad)
  })

  it('missingRoute names both versions, and which one to update', () => {
    const ask = (
      cli: string | undefined,
      url = '/api/v2/example?token=x',
      node: Parameters<typeof missingRoute>[0] = {
        role: 'master',
        version: '2.18.0',
      },
    ): unknown => {
      let sent: unknown
      const res = {
        status(code: number): unknown {
          assert.equal(code, 404)
          return res
        },
        json(body: unknown): void {
          sent = body
        },
      }
      const req = {
        method: 'GET',
        originalUrl: url,
        get: (name: string): string | undefined =>
          name === CLI_VERSION_HEADER ? cli : undefined,
      }
      void missingRoute(node)(req as never, res as never, () => undefined)
      return sent
    }
    const says = (cli: string, remedy: string): unknown => ({
      error: `This master runs Mason 2.18.0 and has no GET /api/v2/example, which mason ${cli} asked for.${remedy}`,
      version: '2.18.0',
    })
    for (const older of ['2.11.1', '1.99.99', '2.17.9-rc.1'])
      assert.deepEqual(ask(older), says(older, ' Run `mason update`.'))
    for (const newer of ['2.18.1', '2.19.0', '3.0.0'])
      assert.deepEqual(ask(newer), says(newer, ' Update this master.'))
    for (const same of ['2.18.0', '2.18.0-dev.1'])
      assert.deepEqual(ask(same), says(same, ''))
    for (const none of [undefined, 'banana'])
      assert.deepEqual(ask(none), { error: 'Not found' })
    // A long path is cut at 200 characters.
    const long = '/api/v2/' + 'a'.repeat(300)
    assert.deepEqual(
      ask('2.19.0', long, { role: 'worker', version: '2.18.0' }),
      {
        error: `This worker runs Mason 2.18.0 and has no GET ${long.slice(0, 200)}, which mason 2.19.0 asked for. A worker serves only calls about itself; ask a master or a host.`,
        version: '2.18.0',
      },
    )
  })
})
