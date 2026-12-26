import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import { describe, it } from 'mocha'
import { compareSemver } from '../release/install.js'
import {
  asReleaseVersion,
  hasUpdater,
  requestUpdate,
  takeUpdateRequest,
} from './update.js'
import { parseRoleCommand } from './args.js'
import { reinstallCommand } from './service.js'

const scratch = (): string =>
  mkdtempSync(path.join(process.env.MASON_TEST_ROOT!, 'update-'))

describe('Updates over the link', function () {
  it('U1.2a takes only release versions', () => {
    for (const good of ['0.2.0', '10.0.1', '0.3.0-dev.4', '1.0.0-rc.1'])
      assert.equal(asReleaseVersion(good), good)
    for (const bad of ['', 'v0.2.0', '0.2', '0.2.0; rm', '0.2.0-', 2, null])
      assert.throws(() => asReleaseVersion(bad), /release version/)
  })

  it('U1.2b orders prereleases as semver does', () => {
    const sorted = [
      '0.2.0',
      '0.3.0-dev.2',
      '0.3.0-dev.10',
      '0.3.0-dev.10.1',
      '0.3.0-rc',
      '0.3.0',
      '0.3.1',
    ]
    for (let i = 0; i < sorted.length; i++)
      for (let j = 0; j < sorted.length; j++)
        assert.equal(
          Math.sign(compareSemver(sorted[i]!, sorted[j]!)),
          Math.sign(i - j),
          `${sorted[i]} vs ${sorted[j]}`,
        )
    assert(compareSemver('1.0.0-alpha', '1.0.0-1') > 0)
    assert(compareSemver('1.0.0-1', '1.0.0-alpha') < 0)
  })

  it('U1.2c takes a request once: newer is installed, the same is nothing, older or malformed is refused', () => {
    const dir = scratch()
    const file = path.join(dir, 'update-request.json')
    const write = (body: string): void => writeFileSync(file, body)
    write(JSON.stringify({ version: '0.3.0-dev.3', at: 1 }))
    assert.equal(takeUpdateRequest(file, '0.3.0-dev.2'), '0.3.0-dev.3')
    assert(!existsSync(file))
    write(JSON.stringify({ version: '0.3.0-dev.3' }))
    assert.equal(takeUpdateRequest(file, '0.3.0-dev.3'), undefined)
    assert(!existsSync(file))
    write(JSON.stringify({ version: '0.3.0-dev.1' }))
    assert.throws(
      () => takeUpdateRequest(file, '0.3.0-dev.2'),
      /older than the running 0\.3\.0-dev\.2/,
    )
    assert(!existsSync(file))
    for (const body of ['{"version":"latest"}', 'not json', '{}']) {
      write(body)
      assert.throws(() => takeUpdateRequest(file, '0.2.0'), /not a release/)
      assert(!existsSync(file))
    }
    assert.throws(() => takeUpdateRequest(file, '0.2.0'), /No update request/)
  })

  it('U1.3 node.update writes a private request when the updater exists, and names the remedy when not', () => {
    const dir = scratch()
    const units: string[] = []
    const command = (): string => 'sudo masond host --install'
    const exists = (file: string): boolean => {
      units.push(file)
      return true
    }
    assert.deepEqual(
      requestUpdate(dir, 'host', '0.3.0', {
        command,
        exists,
        now: () => 42,
        platform: 'linux',
      }),
      { requested: '0.3.0' },
    )
    assert.deepEqual(units, ['/etc/systemd/system/mason-host-update.path'])
    const file = path.join(dir, 'update-request.json')
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), {
      version: '0.3.0',
      at: 42,
    })
    assert.equal(statSync(file).mode & 0o777, 0o600)
    assert.throws(
      () =>
        requestUpdate(dir, 'host', '0.3.0', { command, exists: () => false }),
      /^Error: This node updates only by hand: its service has no updater\. Run this on it once: sudo masond host --install$/,
    )
    assert.throws(
      () => requestUpdate(dir, 'host', '../0.3.0', { command, exists }),
      /release version/,
    )
    assert.equal(
      hasUpdater(
        'worker',
        (unit) => unit.endsWith('mason-worker-update.path'),
        'linux',
      ),
      true,
    )
  })

  it('U13 a macOS host has an updater when launchd has its job, root’s or the user’s', () => {
    const only =
      (file: string) =>
      (name: string): boolean =>
        name === file
    const has = (role: string, file: string): boolean =>
      hasUpdater(role, only(file), 'darwin', '/Users/ada')
    assert(has('host', '/Library/LaunchDaemons/app.mason.host-update.plist'))
    assert(
      has(
        'host',
        '/Users/ada/Library/LaunchAgents/app.mason.host-update.plist',
      ),
    )
    assert(!has('worker', '/Library/LaunchDaemons/app.mason.host-update.plist'))
    assert(!has('host', '/etc/systemd/system/mason-host-update.path'))
    assert(
      !hasUpdater(
        'host',
        only('/Library/LaunchDaemons/app.mason.host-update.plist'),
        'linux',
      ),
    )
  })

  it('U13 the remedy is the node’s own install command, quoted for a shell', () => {
    const args = [
      '--port',
      '9200',
      '--web-cert',
      "/Users/ada/My Certs/it's.pem",
      '--web-plain',
    ]
    const command = reinstallCommand({
      role: 'host',
      user: 'ada',
      data: '/Users/ada/.mason',
      serviceArgs: args,
    })
    assert.equal(
      command,
      "sudo masond host --install --user ada --data /Users/ada/.mason --port 9200 --web-cert '/Users/ada/My Certs/it'\\''s.pem' --web-plain",
    )
    // A shell reads the words back, and they are the same service.
    const words = execFileSync(
      '/bin/sh',
      ['-c', `sudo() { printf '%s\\0' "$@"; }; ${command}`],
      { encoding: 'utf8' },
    )
      .split('\0')
      .slice(0, -1)
    assert.deepEqual(words.slice(0, 2), ['masond', 'host'])
    const parsed = parseRoleCommand('host', words.slice(2))
    assert(parsed.install)
    assert.equal(parsed.user, 'ada')
    assert.equal(parsed.dataFlag, '/Users/ada/.mason')
    assert.deepEqual([...parsed.serviceArgs].sort(), [...args].sort())
    // A service never runs as root: one in root's terminal names no user.
    assert.equal(
      reinstallCommand({
        role: 'worker',
        user: 'root',
        data: '/root/.mason',
        serviceArgs: [],
      }),
      'sudo masond worker --install --data /root/.mason',
    )
  })
})
