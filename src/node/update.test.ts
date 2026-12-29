import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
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
import { reinstallCommand, updateObstacle, updaterObstacle } from './service.js'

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

  it('U1.2c takes a request once: newer is installed, the same or an older one is nothing, malformed is refused', () => {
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
    // Another master's worker may have installed a later release here.
    assert.equal(takeUpdateRequest(file, '0.3.0-dev.2'), undefined)
    assert(!existsSync(file))
    for (const body of ['{"version":"latest"}', 'not json', '{}']) {
      write(body)
      assert.throws(
        () => takeUpdateRequest(file, '0.2.0'),
        /^Error: The update request is not a release version$/,
      )
      assert(!existsSync(file))
    }
    assert.throws(() => takeUpdateRequest(file, '0.2.0'), /No update request/)
  })

  it('U1.2d takes a request only from a regular file no longer than one, and does not follow a link', () => {
    const dir = scratch()
    const file = path.join(dir, 'update-request.json')
    const elsewhere = path.join(dir, 'elsewhere.json')
    writeFileSync(elsewhere, '{"version":"0.3.0"}')
    for (const make of [
      (): unknown => symlinkSync(elsewhere, file),
      (): unknown => symlinkSync(path.join(dir, 'missing'), file),
      (): unknown => execFileSync('mkfifo', [file]),
      (): unknown => mkdirSync(file),
      (): unknown =>
        writeFileSync(file, `{"version":"0.3.0"}${' '.repeat(4096)}`),
    ]) {
      make()
      assert.throws(
        () => takeUpdateRequest(file, '0.2.0'),
        (error: Error) =>
          error.message ===
          `The update request at ${file} is not a regular file, or is too long`,
      )
      // A directory stays: no request, and nothing in it is removed.
      if (lstatSync(file, { throwIfNoEntry: false })?.isDirectory() === true)
        rmSync(file, { recursive: true })
      assert.equal(lstatSync(file, { throwIfNoEntry: false }), undefined)
    }
    assert.equal(readFileSync(elsewhere, 'utf8'), '{"version":"0.3.0"}')
  })

  it('U1.3 node.update writes a private request when the updater exists, and names the remedy when not', () => {
    const dir = scratch()
    const command = (): string => 'sudo masond host --install'
    const updater = (): boolean => true
    assert.deepEqual(
      requestUpdate(dir, 'host', '0.3.0', {
        command,
        updater,
        now: () => 42,
      }),
      { requested: '0.3.0' },
    )
    const file = path.join(dir, 'update-request.json')
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), {
      version: '0.3.0',
      at: 42,
    })
    assert.equal(statSync(file).mode & 0o777, 0o600)
    assert.throws(
      () =>
        requestUpdate(dir, 'host', '0.3.0', {
          command,
          obstacle: () => undefined,
        }),
      /^Error: This node updates only by hand: its service has no updater\. Run this on it once: sudo masond host --install$/,
    )
    // A command that would add none is not given.
    assert.throws(
      () =>
        requestUpdate(dir, 'host', '0.3.0', {
          command,
          obstacle: () => 'user 501 can change /x',
          updater: () => false,
        }),
      /its service has no updater \(user 501 can change \/x\)$/,
    )
    assert.throws(
      () => requestUpdate(dir, 'host', '../0.3.0', { command, updater }),
      /release version/,
    )
  })

  it('U13 a node has an updater only when one takes its own request file', () => {
    const user = { uid: 501, home: '/Users/ada' }
    const daemon = '/Library/LaunchDaemons/app.mason.host-update-501.plist'
    const agent =
      '/Users/ada/Library/LaunchAgents/app.mason.host-update-501.plist'
    const unit = '/etc/systemd/system/mason-host-update.path'
    const request = '/Users/ada/.mason/update-request.json'
    const has = (
      platform: 'darwin' | 'linux',
      role: string,
      file: string,
      line: string,
      data = '/Users/ada/.mason',
    ): boolean =>
      hasUpdater(
        data,
        role,
        { platform, readFile: (name) => (name === file ? line : undefined) },
        user,
      )
    const job = `<array>\n    <string>${request}</string>\n</array>`
    assert(has('darwin', 'host', daemon, job))
    assert(has('darwin', 'host', agent, job))
    assert(has('linux', 'host', unit, `[Path]\nPathExists=${request}\n`))
    // Another node's: another data directory, account, role or platform.
    assert(!has('darwin', 'host', daemon, job, '/Users/ada/other'))
    assert(!has('linux', 'host', unit, `PathExists=${request}`, '/srv/other'))
    assert(!has('darwin', 'host', daemon.replace('501', '502'), job))
    assert(!has('darwin', 'worker', daemon, job))
    assert(!has('linux', 'host', daemon, job))
  })

  it('U13 a node names what keeps --install from giving it an updater', () => {
    const found = { file: '/srv/x', uid: 502, renewable: false }
    const ask = (
      platform: 'darwin' | 'linux',
      role: string,
      program: string,
      changeable: () => typeof found | undefined,
    ): string | undefined =>
      updaterObstacle(role, [program], '/Users/ada', { platform, changeable })
    const program = '/srv/x/current/bin/masond'
    assert.match(
      ask('linux', 'worker', program, () => found)!,
      /user 502 can change \/srv\/x\. Make it root’s: sudo chown root \/srv\/x && sudo chmod go-w \/srv\/x, then run sudo masond worker --install$/,
    )
    assert.match(
      ask('linux', 'worker', '/home/x/app/bin/masond', () => ({
        ...found,
        file: '/home/x',
      }))!,
      /user 502 can change \/home\/x\. Install Mason with install\.sh as root/,
    )
    assert.match(ask('darwin', 'host', program, () => found)!, /user 502/)
    for (const none of [
      ask('linux', 'host', program, () => undefined),
      // --install unpacks these again itself.
      ask('linux', 'host', program, () => ({ ...found, renewable: true })),
      ask('linux', 'host', program, () => {
        throw new Error('EACCES')
      }),
      // The user's own job, and roles without one.
      ask('darwin', 'host', '/Users/ada/app/bin/masond', () => found),
      ask('darwin', 'worker', program, () => found),
    ])
      assert.equal(none, undefined)
  })

  it('U13 a source checkout, and a release without install.sh, refuse an update with the reason, updater or not', () => {
    const dir = mkdtempSync(path.join(process.env.MASON_TEST_ROOT!, 'unable-'))
    const program = path.join(dir, 'current', 'bin', 'masond')
    const ask = (words: string[], home = '/Users/ada'): unknown =>
      requestUpdate(dir, 'host', '2.18.0', {
        unable: () => updateObstacle(words, home),
        command: () => 'none',
        updater: () => true,
      })
    assert.throws(
      () => ask(['/usr/bin/node', '/Users/ada/mason/lib/cli.js']),
      /source checkout; update it with git$/,
    )
    assert.deepEqual(ask([program]), { requested: '2.18.0' }, 'not there')
    rmSync(path.join(dir, 'update-request.json'))
    mkdirSync(path.dirname(program), { recursive: true })
    writeFileSync(program, '')
    assert.throws(
      () => ask([program]),
      /no copy of install\.sh\. Install the release again: curl -fsSL https:\/\/github\.com\/EdgeApp\/mason\/releases\/latest\/download\/install\.sh \| sudo bash$/,
    )
    assert.throws(
      () => ask([program], dir),
      /install\.sh \| bash -s -- --user$/,
    )
    assert(!existsSync(path.join(dir, 'update-request.json')))
    mkdirSync(path.join(dir, 'current', 'release'))
    writeFileSync(path.join(dir, 'current', 'release', 'install.sh'), '')
    assert.deepEqual(ask([program]), { requested: '2.18.0' })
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
    // The service starts in /, and sudo may not find a program in a home.
    assert.equal(
      reinstallCommand({
        role: 'host',
        user: undefined,
        data: '/d',
        serviceArgs: ['--web-cert', 'c.pem', '--web-key', 'k.pem'],
        program: ['/Users/ada/.mason/app/current/bin/masond'],
      }),
      `sudo /Users/ada/.mason/app/current/bin/masond host --install --data /d --web-cert ${path.resolve('c.pem')} --web-key ${path.resolve('k.pem')}`,
    )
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
