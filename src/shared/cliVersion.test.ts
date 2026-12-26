import assert from 'node:assert/strict'
import { describe, it } from 'mocha'
import {
  CLI_VERSION_HEADER,
  CLI_VERSION_MAX,
  cliVersionOf,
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
        get: (name: string) => (name === CLI_VERSION_HEADER ? cli : undefined),
      } as Parameters<typeof cliVersionOf>[0])
    const longest = `2.3.4-${'a'.repeat(CLI_VERSION_MAX - 6)}`
    assert.equal(longest.length, 64)
    for (const cli of ['0.0.1', '2.3.4', '3.0.0-rc.1', '2.3.4+abc', longest])
      assert.equal(read(cli), cli)
    for (const bad of [undefined, '', 'banana', '1.2', `${longest}a`])
      assert.equal(read(bad), undefined, bad)
  })
})
