import assert from 'node:assert/strict'
import { describe, it } from 'mocha'
import {
  CLI_VERSION_HEADER,
  CLI_VERSION_MAX,
  cliVersionOf,
  missingRoute,
  semverCore,
} from './cliVersion.js'

describe('The mason CLI’s version', () => {
  it('reads only semver versions', () => {
    assert.deepEqual(semverCore('1.2.3'), [1, 2, 3])
    assert.deepEqual(semverCore('1.2.3-dev.4+abc'), [1, 2, 3])
    for (const bad of ['1.2', '01.2.3', '1.2.3.4', 'v1.2.3', '1.2.3-', ''])
      assert.equal(semverCore(bad), undefined, bad)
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
        version: '2.17.0',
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
      error: `This master runs Mason 2.17.0 and has no GET /api/v2/example, which mason ${cli} asked for.${remedy}`,
      version: '2.17.0',
    })
    for (const older of ['2.11.1', '1.99.99', '2.16.9-rc.1'])
      assert.deepEqual(ask(older), says(older, ' Run `mason update`.'))
    for (const newer of ['2.17.1', '2.18.0', '3.0.0'])
      assert.deepEqual(ask(newer), says(newer, ' Update this master.'))
    for (const same of ['2.17.0', '2.17.0-dev.1'])
      assert.deepEqual(ask(same), says(same, ''))
    for (const none of [undefined, 'banana'])
      assert.deepEqual(ask(none), { error: 'Not found' })
    // A long path is cut at 200 characters.
    const long = '/api/v2/' + 'a'.repeat(300)
    assert.deepEqual(
      ask('2.18.0', long, { role: 'worker', version: '2.17.0' }),
      {
        error: `This worker runs Mason 2.17.0 and has no GET ${long.slice(0, 200)}, which mason 2.18.0 asked for. Update this worker.`,
        version: '2.17.0',
      },
    )
  })
})
