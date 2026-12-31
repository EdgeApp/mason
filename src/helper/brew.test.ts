import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, it } from 'mocha'
import { softnetReady } from '../vmhost/softnet.js'
import {
  asServiceUser,
  installSoftnet,
  newestCommandLineTools,
  perform,
  Refused,
  tapOf,
  type HelperContext,
} from './catalog.js'
import { systemContext } from './server.js'

const sha256 = (data: Buffer): string =>
  createHash('sha256').update(data).digest('hex')

/** A softnet release of a one-line program, packed as the real one is. */
function softnetRelease(root: string): {
  release: NonNullable<HelperContext['softnetRelease']>
  tarball: Buffer
} {
  const dir = path.join(root, 'release')
  mkdirSync(dir, { recursive: true })
  writeFileSync(path.join(dir, 'softnet'), '#!/bin/sh\nexit 0\n', {
    mode: 0o755,
  })
  writeFileSync(path.join(dir, 'README.md'), 'softnet\n')
  const file = path.join(root, 'softnet.tar.gz')
  execFileSync('tar', ['-czf', file, '-C', dir, 'softnet', 'README.md'])
  const tarball = readFileSync(file)
  return {
    release: {
      version: '0.26.0',
      url: 'https://softnet.test/0.26.0/softnet.tar.gz',
      tarballSha256: sha256(tarball),
      binarySha256: sha256(readFileSync(path.join(dir, 'softnet'))),
    },
    tarball,
  }
}

/** A Mac without Homebrew: every command is recorded, git and brew simulated. */
class BrewMac {
  readonly root = mkdtempSync(
    path.join(process.env.MASON_TEST_ROOT ?? os.tmpdir(), 'brew-'),
  )
  readonly prefix = path.join(this.root, 'homebrew')
  readonly home = path.join(this.root, 'home')
  /** Where the helper keeps softnet: support/softnet. */
  readonly softnetDir = path.join(this.root, 'support', 'softnet')
  readonly softnet = softnetRelease(this.root)
  /** What the release's URL answers. */
  softnetBody: Buffer = this.softnet.tarball
  softnetFetches = 0
  readonly calls: Array<{
    command: string
    args: string[]
    asUser: boolean
    cwd?: string
    env?: Record<string, string>
  }> = []
  clt = false
  offline = false
  /** Formulae Homebrew refuses until each is trusted, by name. */
  readonly untrusted = new Set<string>()
  readonly trusted: string[] = []
  readonly installed: string[] = []
  /** A link the clone leaves in the prefix, by name, to a path. */
  planted: [string, string] | undefined
  tags =
    'aaaa\trefs/tags/7.0.20\nbbbb\trefs/tags/7.0.19\ncccc\trefs/tags/6.9.9\n'

  constructor(readonly platform: 'darwin' | 'linux' = 'darwin') {
    mkdirSync(this.home, { recursive: true })
  }

  line(index: number): string {
    const call = this.calls[index]!
    return [call.command, ...call.args].join(' ')
  }
  lines(): string[] {
    return this.calls.map((_, index) => this.line(index))
  }

  arch = 'arm64'
  /** What `brew --repository` prints: the prefix, as on Apple silicon. */
  repository = this.prefix

  context(): HelperContext {
    return {
      platform: this.platform,
      arch: this.arch,
      user: { name: 'mason', uid: 501, gid: 20, home: this.home },
      paths: {
        keyFile: path.join(this.root, 'master.pub'),
        prefix: path.join(this.root, 'opt'),
        bindir: path.join(this.root, 'bin'),
        applications: path.join(this.root, 'Applications'),
        work: path.join(this.root, 'work'),
        homebrew: this.prefix,
        softnet: this.softnetDir,
      },
      softnetRelease: this.softnet.release,
      fetch: async (url): Promise<Response> => {
        if (url !== this.softnet.release.url)
          return new Response('', { status: 404 })
        this.softnetFetches += 1
        return new Response(new Uint8Array(this.softnetBody))
      },
      run: async (
        command,
        args,
        options = {},
      ): ReturnType<HelperContext['run']> => {
        this.calls.push({
          command: command.startsWith(this.prefix)
            ? `$PREFIX${command.slice(this.prefix.length)}`
            : command,
          args: args.map((arg) => arg.replace(this.prefix, '$PREFIX')),
          asUser: options.asUser === true,
          ...(options.cwd == null ? {} : { cwd: options.cwd }),
          ...(options.env == null ? {} : { env: options.env }),
        })
        const ok = { stdout: '', stderr: '' }
        const fail = (stderr: string): never => {
          throw Object.assign(new Error('Command failed'), {
            stdout: '',
            stderr,
          })
        }
        switch (path.basename(command)) {
          case 'xcode-select':
            return this.clt ? ok : fail('no developer tools')
          case 'softwareupdate':
            if (args[0] === '--list')
              return {
                stdout: '* Label: Command Line Tools for Xcode-26.1\n',
                stderr: '',
              }
            this.clt = true
            return ok
          case 'git':
            if (this.offline)
              fail('fatal: unable to access: Could not resolve host')
            if (args[0] === 'ls-remote')
              return { stdout: this.tags, stderr: '' }
            // A tap the helper clones: the directory is made, nothing more.
            if (args[0] === 'clone' && args[2]?.includes('/Library/Taps/')) {
              mkdirSync(args[2], { recursive: true })
              return ok
            }
            mkdirSync(path.join(this.prefix, 'bin'), { recursive: true })
            mkdirSync(path.join(this.prefix, 'Library'), { recursive: true })
            writeFileSync(path.join(this.prefix, 'bin', 'brew'), '')
            if (this.planted != null)
              symlinkSync(
                this.planted[1],
                path.join(this.prefix, this.planted[0]),
              )
            return ok
          case 'brew': {
            if (args[0] === '--version')
              return { stdout: 'Homebrew 7.0.20\n', stderr: '' }
            if (args[0] === 'update') return ok
            if (args[0] === '--repository')
              return { stdout: `${this.repository}\n`, stderr: '' }
            if (args[0] === 'trust') {
              this.trusted.push(args[2]!)
              this.untrusted.delete(args[2]!)
              return ok
            }
            const names = args.filter((arg) => !arg.startsWith('-')).slice(1)
            const refused = [...this.untrusted].find(
              (name) => !names.includes(name),
            )
            if (refused != null)
              fail(
                `Error: Refusing to load formula ${refused} from untrusted tap ${tapOf(refused)!}.\nRun \`brew trust --formula ${refused}\``,
              )
            this.installed.push(...names)
            return ok
          }
          case 'tart':
            if (!this.installed.includes('openai/tools/tart'))
              fail(`${command}: No such file or directory`)
            return { stdout: '2.43.0\n', stderr: '' }
          case 'chown':
          case 'chmod':
            return ok
          case 'tar':
            execFileSync('tar', args, { stdio: 'pipe' })
            return ok
          default:
            return fail(`${command} is not on this Mac`)
        }
      },
      restartService: async () => undefined,
      restartHelper: async () => undefined,
    }
  }
}

describe('Homebrew through the helper', () => {
  it('U1.1 installs Homebrew: Command Line Tools first, the prefix for the user, the latest release, brew update', async () => {
    const mac = new BrewMac()
    const result = await perform('brew.bootstrap', {}, mac.context())
    assert.deepEqual(result, { installed: true, version: '7.0.20' })
    const lines = mac.lines()
    // Command Line Tools first, since xcode-select -p failed.
    assert.equal(lines[0], 'xcode-select -p')
    assert(
      lines.indexOf(
        'softwareupdate --install Command Line Tools for Xcode-26.1',
      ) > 0,
    )
    // The prefix is the user's, group admin, 0775, before anything goes in.
    // -h: a link is changed itself, never followed.
    const chown = lines.indexOf('chown -h mason:admin $PREFIX')
    const clone = lines.findIndex((line) => line.startsWith('git clone'))
    assert(chown > 0 && chown < clone)
    assert(lines.includes('chmod -h 775 $PREFIX'))
    // The newest tag, cloned shallow, as the user, from the user's home.
    assert.equal(
      lines[clone],
      'git clone --quiet --depth 1 --branch 7.0.20 https://github.com/Homebrew/brew $PREFIX',
    )
    assert(
      lines.some((line) =>
        line.startsWith('git ls-remote --tags --refs --sort=-v:refname'),
      ),
    )
    for (const call of mac.calls.filter(
      (entry) => entry.command === 'git' || entry.command.endsWith('brew'),
    )) {
      assert.equal(call.asUser, true)
      assert.equal(call.cwd, mac.home)
      assert.equal(call.env?.HOMEBREW_NO_ANALYTICS, '1')
    }
    // The standard directories, made and handed to the user after the clone.
    const dirs = lines.find((line) =>
      line.startsWith('chown -h mason:admin $PREFIX/bin'),
    )!
    for (const name of [
      'etc',
      'include',
      'lib',
      'sbin',
      'share',
      'var',
      'opt',
      'Cellar',
      'Caskroom',
      'Frameworks',
    ])
      assert(dirs.includes(`$PREFIX/${name}`), name)
    assert(lines.some((line) => line.startsWith('chmod -h 775 $PREFIX/bin')))
    assert(existsSync(path.join(mac.prefix, 'Cellar')))
    assert(lines.includes('$PREFIX/bin/brew update --force --quiet'))
    assert.equal(lines.at(-1), '$PREFIX/bin/brew --version')
  })

  it('U1.13 refuses a link planted in the prefix and hands nothing outside it to the user', async () => {
    const mac = new BrewMac()
    const helperOwn = path.join(mac.root, 'opt')
    mkdirSync(helperOwn, { recursive: true })
    mac.planted = ['etc', helperOwn]
    await assert.rejects(
      perform('brew.bootstrap', {}, mac.context()),
      (error: Error) =>
        error instanceof Refused &&
        /etc is not a directory/.test(error.message),
    )
    assert(
      !mac
        .lines()
        .some((line) => /^(chown|chmod) /.test(line) && line.includes('/bin')),
    )
  })

  it('U1.2 leaves Homebrew that is there alone, and skips Command Line Tools that are', async () => {
    const mac = new BrewMac()
    mkdirSync(path.join(mac.prefix, 'bin'), { recursive: true })
    writeFileSync(path.join(mac.prefix, 'bin', 'brew'), '')
    assert.deepEqual(await perform('brew.bootstrap', {}, mac.context()), {
      installed: false,
      version: '7.0.20',
    })
    assert.deepEqual(mac.lines(), ['$PREFIX/bin/brew --version'])

    const fresh = new BrewMac()
    fresh.clt = true
    await perform('brew.bootstrap', {}, fresh.context())
    assert(!fresh.lines().some((line) => line.startsWith('softwareupdate')))
  })

  it('U1.3 refuses off macOS, without the network, with a list of no releases, and into a prefix holding files', async () => {
    await assert.rejects(
      perform('brew.bootstrap', {}, new BrewMac('linux').context()),
      (error: Error) =>
        error instanceof Refused && /macOS only/.test(error.message),
    )
    const offline = new BrewMac()
    offline.clt = true
    offline.offline = true
    await assert.rejects(
      perform('brew.bootstrap', {}, offline.context()),
      (error: Error) =>
        error instanceof Refused &&
        /Could not read Homebrew's releases: .*Could not resolve host/.test(
          error.message,
        ),
    )
    const none = new BrewMac()
    none.clt = true
    none.tags = ''
    await assert.rejects(
      perform('brew.bootstrap', {}, none.context()),
      /Homebrew lists no release/,
    )
    const busy = new BrewMac()
    busy.clt = true
    mkdirSync(path.join(busy.prefix, 'old'), { recursive: true })
    await assert.rejects(
      perform('brew.bootstrap', {}, busy.context()),
      /holds files but no Homebrew/,
    )
    // An Intel Mac's Homebrew lives in /usr/local: installed by hand.
    const intel = new BrewMac()
    intel.arch = 'x64'
    await assert.rejects(
      perform('brew.bootstrap', {}, intel.context()),
      (error: Error) =>
        error instanceof Refused &&
        /on this Intel Mac, install it from brew.sh by hand/.test(
          error.message,
        ),
    )
    assert.deepEqual(intel.calls, [])
  })

  it('U1.12 brew runs as the user with Homebrew’s analytics off, through sudo’s reset environment', async () => {
    const ran: Array<{ file: string; args: string[] }> = []
    const context = systemContext(
      'darwin',
      { name: 'mason', uid: 502, gid: 20, home: '/Users/mason' },
      {},
      async (file, args) => {
        ran.push({ file, args })
        return { stdout: '', stderr: '' }
      },
    )
    await context.run('brew', ['update'], {
      asUser: true,
      env: { HOMEBREW_NO_ANALYTICS: '1' },
    })
    await context.run('git', ['--version'], { asUser: true })
    assert.deepEqual(ran, [
      {
        file: 'sudo',
        args: [
          '-u',
          'mason',
          '-H',
          '--',
          'env',
          'HOMEBREW_NO_ANALYTICS=1',
          'brew',
          'update',
        ],
      },
      { file: 'sudo', args: ['-u', 'mason', '-H', '--', 'git', '--version'] },
    ])
  })

  it('runs the user’s commands on Linux through runuser, since Proxmox VE has no sudo', async () => {
    const ran: Array<{ file: string; args: string[] }> = []
    const context = systemContext(
      'linux',
      { name: 'mason', uid: 998, gid: 998, home: '/var/lib/mason' },
      {},
      async (file, args) => {
        ran.push({ file, args })
        return { stdout: '', stderr: '' }
      },
    )
    await context.run('sh', ['-c', 'cat > "$1"', 'sh', 'token.json'], {
      asUser: true,
    })
    await context.run('git', ['--version'], {
      asUser: true,
      env: { LANG: 'C' },
    })
    await context.run('qm', ['list'])
    assert.deepEqual(ran, [
      {
        file: 'runuser',
        args: [
          '-u',
          'mason',
          '--',
          'env',
          'HOME=/var/lib/mason',
          'sh',
          '-c',
          'cat > "$1"',
          'sh',
          'token.json',
        ],
      },
      {
        file: 'runuser',
        args: [
          '-u',
          'mason',
          '--',
          'env',
          'HOME=/var/lib/mason',
          'LANG=C',
          'git',
          '--version',
        ],
      },
      { file: 'qm', args: ['list'] },
    ])
  })

  it('U1.4 a clone that fails leaves the prefix empty for the next try; a failed update is refused', async () => {
    const mac = new BrewMac()
    mac.clt = true
    const context = mac.context()
    const run = context.run
    context.run = async (
      command,
      args,
      options,
    ): ReturnType<HelperContext['run']> => {
      if (command === 'git' && args[0] === 'clone') {
        writeFileSync(path.join(mac.prefix, 'partial'), '')
        throw Object.assign(new Error('Command failed'), {
          stderr: 'fatal: early EOF\n',
        })
      }
      return await run(command, args, options)
    }
    await assert.rejects(
      perform('brew.bootstrap', {}, context),
      /Could not clone Homebrew 7\.0\.20: fatal: early EOF/,
    )
    assert.deepEqual(readdirSync(mac.prefix), [])

    const stale = new BrewMac()
    stale.clt = true
    const staleContext = stale.context()
    const staleRun = staleContext.run
    staleContext.run = async (
      command,
      args,
      options,
    ): ReturnType<HelperContext['run']> => {
      if (command.endsWith('/brew') && args[0] === 'update')
        throw new Error(
          'Command failed\nError: Failed to download portable Ruby',
        )
      return await staleRun(command, args, options)
    }
    await assert.rejects(
      perform('brew.bootstrap', {}, staleContext),
      /brew update failed: Error: Failed to download portable Ruby/,
    )
  })

  it('U1.5 installs tap formulae, trusting same-tap dependencies one formula at a time', async () => {
    const mac = new BrewMac()
    mac.untrusted.add('openai/tools/softnet')
    mac.untrusted.add('openai/tools/vnc-helper')
    await perform(
      'brew.install',
      { formulae: ['openai/tools/tart'] },
      mac.context(),
    )
    assert.deepEqual(mac.trusted, [
      'openai/tools/softnet',
      'openai/tools/vnc-helper',
    ])
    assert.deepEqual(mac.installed, ['openai/tools/tart'])
    assert(!mac.lines().some((line) => /^brew trust (?!--formula)/.test(line)))
    assert(mac.calls.every((call) => call.cwd === mac.home && call.asUser))
  })

  it('U1.6 never trusts a formula from a tap the request did not name, nor beyond ten', async () => {
    const mac = new BrewMac()
    mac.untrusted.add('evil/tap/thing')
    await assert.rejects(
      perform(
        'brew.install',
        { formulae: ['openai/tools/tart'] },
        mac.context(),
      ),
      (error: Error) =>
        error instanceof Refused &&
        /evil\/tap\/thing from the untrusted tap evil\/tap/.test(error.message),
    )
    // A core formula names no tap: nothing is ever trusted for it.
    const core = new BrewMac()
    core.untrusted.add('openai/tools/softnet')
    await assert.rejects(
      perform('brew.install', { formulae: ['jq'] }, core.context()),
      Refused,
    )
    assert.deepEqual(core.trusted, [])

    const endless = new BrewMac()
    const context = endless.context()
    const run = context.run
    let n = 0
    context.run = async (
      command,
      args,
      options,
    ): ReturnType<HelperContext['run']> => {
      if (args[0] === 'install') endless.untrusted.add(`openai/tools/dep${n++}`)
      return await run(command, args, options)
    }
    await assert.rejects(
      perform('brew.install', { formulae: ['openai/tools/tart'] }, context),
      /still refuses formulae from openai\/tools after trusting 10/,
    )
    assert.equal(endless.trusted.length, 10)
  })

  it('U1.7 takes owner/tap/formula names and casks, and refuses three slashes and other failures as they are', async () => {
    const mac = new BrewMac()
    await perform(
      'brew.install',
      { formulae: ['jq', 'openai/tools/tart'], casks: ['owner/tap/app'] },
      mac.context(),
    )
    assert.deepEqual(mac.lines(), [
      'brew --repository',
      'git clone https://github.com/openai/homebrew-tools $PREFIX/Library/Taps/openai/homebrew-tools',
      'brew install jq openai/tools/tart',
      'brew --repository',
      'git clone https://github.com/owner/homebrew-tap $PREFIX/Library/Taps/owner/homebrew-tap',
      'brew install --cask owner/tap/app',
    ])
    for (const bad of ['a/b/c/d', 'a//b', '/jq', 'jq/', 'Owner/tap/x'])
      await assert.rejects(
        perform('brew.install', { formulae: [bad] }, mac.context()),
        /formulae must be a list of package names/,
        bad,
      )
    const broken = new BrewMac()
    const context = broken.context()
    context.run = async (): ReturnType<HelperContext['run']> => {
      throw new Error('Error: No available formula with the name "nope"')
    }
    await assert.rejects(
      perform('brew.install', { formulae: ['nope'] }, context),
      /No available formula/,
    )
    assert.equal(tapOf('jq'), undefined)
    assert.equal(tapOf('openai/tools/tart'), 'openai/tools')
  })

  it('U1.9 picks the newest Command Line Tools in either label form', () => {
    assert.equal(
      newestCommandLineTools(
        [
          'Software Update found the following new or updated software:',
          '* Label: Command Line Tools for Xcode 26.5-26.5',
          '\tTitle: Command Line Tools for Xcode 26.5, Version: 26.5',
          '* Label: Command Line Tools for Xcode 26.10-26.10',
          '* Label: Command Line Tools for Xcode 26.6-26.6',
          '* Label: macOS Tahoe 26.7.3-25G342',
        ].join('\n'),
      ),
      'Command Line Tools for Xcode 26.10-26.10',
    )
    assert.equal(
      newestCommandLineTools('* Label: Command Line Tools for Xcode-16.4\n'),
      'Command Line Tools for Xcode-16.4',
    )
    assert.equal(newestCommandLineTools('* Label: Safari27.2\n'), undefined)
  })

  it('U1.10 installs Tart on a Mac without Homebrew: Homebrew first, softnet trusted, then openai/tools/tart', async () => {
    const mac = new BrewMac()
    mac.clt = true
    mac.untrusted.add('openai/tools/softnet')
    const result = await perform('tart.install', {}, mac.context())
    assert.deepEqual(result, {
      tartVersion: '2.43.0',
      homebrew: '7.0.20',
      homebrewInstalled: true,
      steps: [
        'Trusted openai/tools/softnet',
        `Tapped openai/tools: git clone https://github.com/openai/homebrew-tools ${mac.repository}/Library/Taps/openai/homebrew-tools`,
        'Installed openai/tools/tart',
        `Installed softnet 0.26.0 in ${mac.softnetDir}, set-user-ID root`,
      ],
    })
    const lines = mac.lines()
    const at = (pattern: RegExp): number =>
      lines.findIndex((line) => pattern.test(line))
    assert(at(/^git clone/) < at(/trust --formula openai\/tools\/softnet$/))
    assert(
      at(/trust --formula openai\/tools\/softnet$/) <
        at(/install .*openai\/tools\/tart/),
    )
    assert(at(/^\$PREFIX\/bin\/tart --version$/) < at(/^tar -xzof /))
    assert.deepEqual(mac.installed, ['openai/tools/tart'])
    assert(
      mac.calls
        .slice(at(/^git clone/))
        .every(
          (call) =>
            call.asUser ||
            call.command === 'chown' ||
            call.command === 'chmod' ||
            call.command === 'tar',
        ),
    )
  })

  it('U1.11 installs Tart with Homebrew already there, and reports a Tart that does not run', async () => {
    const mac = new BrewMac()
    mkdirSync(path.join(mac.prefix, 'bin'), { recursive: true })
    writeFileSync(path.join(mac.prefix, 'bin', 'brew'), '')
    // The tap is not tapped yet: softnet is trusted when the install is refused.
    mac.untrusted.add('openai/tools/softnet')
    const context0 = mac.context()
    const run0 = context0.run
    let untapped = true
    context0.run = async (
      command,
      args,
      options,
    ): ReturnType<HelperContext['run']> => {
      if (untapped && args[0] === 'trust') {
        untapped = false
        throw Object.assign(new Error('Command failed'), {
          stdout: '',
          stderr: 'Error: No available tap openai/tools.',
        })
      }
      return await run0(command, args, options)
    }
    const result = await perform('tart.install', {}, context0)
    assert.deepEqual(result, {
      tartVersion: '2.43.0',
      homebrew: '7.0.20',
      homebrewInstalled: false,
      steps: [
        'Could not trust openai/tools/softnet yet: Error: No available tap openai/tools.',
        `Tapped openai/tools: git clone https://github.com/openai/homebrew-tools ${mac.repository}/Library/Taps/openai/homebrew-tools`,
        'Trusted openai/tools/softnet, which Homebrew refused untrusted',
        'Installed openai/tools/tart',
        `Installed softnet 0.26.0 in ${mac.softnetDir}, set-user-ID root`,
      ],
    })
    // The only git command is the helper's clone of the missing tap.
    assert.deepEqual(
      mac.lines().filter((line) => line.startsWith('git ')),
      [
        'git clone https://github.com/openai/homebrew-tools $PREFIX/Library/Taps/openai/homebrew-tools',
      ],
    )
    // Off macOS there is no Tart.
    await assert.rejects(
      perform('tart.install', {}, new BrewMac('linux').context()),
      /macOS/,
    )
    // A trust that fails before the tap exists is no failure; a Tart that does not run is.
    const broken = new BrewMac()
    mkdirSync(path.join(broken.prefix, 'bin'), { recursive: true })
    writeFileSync(path.join(broken.prefix, 'bin', 'brew'), '')
    const context = broken.context()
    const run = context.run
    context.run = async (
      command,
      args,
      options,
    ): ReturnType<HelperContext['run']> => {
      if (path.basename(command) === 'brew' && args[0] === 'trust')
        throw Object.assign(new Error('Command failed'), {
          stdout: '',
          stderr: 'tap not tapped',
        })
      if (path.basename(command) === 'brew' && args[0] === 'install')
        return { stdout: '', stderr: '' }
      return await run(command, args, options)
    }
    await assert.rejects(
      perform('tart.install', {}, context),
      /Tart was installed but does not run: .*No such file/,
    )
  })

  it('U1.14 installs softnet set-user-ID in its own directory, keeps it unchanged, and replaces a changed one', async () => {
    const mac = new BrewMac()
    const owner = process.getuid?.() ?? 0
    const program = path.join(mac.softnetDir, 'softnet')
    assert.equal(softnetReady(mac.softnetDir, owner), false)
    assert.equal(
      await installSoftnet(mac.context()),
      `Installed softnet 0.26.0 in ${mac.softnetDir}, set-user-ID root`,
    )
    assert.equal(lstatSync(program).mode & 0o7777, 0o4755)
    assert.equal(softnetReady(mac.softnetDir, owner), true)
    // Root's own elsewhere: another account's program is not ready.
    assert.equal(softnetReady(mac.softnetDir, owner + 1), false)
    assert.equal(
      sha256(readFileSync(program)),
      mac.softnet.release.binarySha256,
    )
    // Its scratch is gone.
    assert.deepEqual(readdirSync(path.join(mac.root, 'work')), [])
    assert.equal(
      await installSoftnet(mac.context()),
      `softnet 0.26.0 is already in ${mac.softnetDir}`,
    )
    assert.equal(mac.softnetFetches, 1)
    // A program changed in place, or without its set-user-ID bit, is installed again.
    writeFileSync(program, 'changed')
    assert.match(await installSoftnet(mac.context()), /^Installed softnet/)
    chmodSync(program, 0o755)
    assert.equal(softnetReady(mac.softnetDir, owner), false)
    assert.match(await installSoftnet(mac.context()), /^Installed softnet/)
    assert.equal(
      sha256(readFileSync(program)),
      mac.softnet.release.binarySha256,
    )
    assert.equal(softnetReady(mac.softnetDir, owner), true)
    assert.equal(mac.softnetFetches, 3)
  })

  it('U1.15 refuses a softnet release or program that does not match the pin, and installs none', async () => {
    const mac = new BrewMac()
    mac.softnetBody = Buffer.from('not the release')
    await assert.rejects(
      installSoftnet(mac.context()),
      /softnet\.tar\.gz does not match Mason's pin: sha256 [0-9a-f]{64}/,
    )
    assert(!mac.lines().some((line) => line.startsWith('tar ')))
    const wrongProgram = new BrewMac()
    const context = wrongProgram.context()
    context.softnetRelease = {
      ...wrongProgram.softnet.release,
      binarySha256: '0'.repeat(64),
    }
    await assert.rejects(
      installSoftnet(context),
      /The softnet program in .* does not match Mason's pin/,
    )
    const unreachable = new BrewMac()
    const offline = unreachable.context()
    offline.fetch = async (): Promise<Response> =>
      new Response('', { status: 503 })
    await assert.rejects(
      installSoftnet(offline),
      /softnet 0\.26\.0 could not be downloaded: .* answered 503/,
    )
    for (const each of [mac, wrongProgram, unreachable]) {
      assert(!existsSync(path.join(each.softnetDir, 'softnet')))
      assert.deepEqual(readdirSync(each.softnetDir), [])
      assert.deepEqual(readdirSync(path.join(each.root, 'work')), [])
    }
  })

  it('U1.16 refuses a softnet directory that is a link or another account can change', async () => {
    const linked = new BrewMac()
    const elsewhere = path.join(linked.root, 'elsewhere')
    // Its parent is in order whatever the umask, so the link is what is refused.
    mkdirSync(path.dirname(linked.softnetDir), { mode: 0o755 })
    mkdirSync(elsewhere)
    symlinkSync(elsewhere, linked.softnetDir)
    await assert.rejects(
      installSoftnet(linked.context()),
      /softnet is not root's own directory/,
    )
    assert.deepEqual(readdirSync(elsewhere), [])
    const writable = new BrewMac()
    mkdirSync(path.dirname(writable.softnetDir))
    chmodSync(path.dirname(writable.softnetDir), 0o777)
    await assert.rejects(
      installSoftnet(writable.context()),
      /support is not root's own directory/,
    )
    assert(!existsSync(writable.softnetDir))
    assert.equal(linked.softnetFetches + writable.softnetFetches, 0)
  })
})

describe('Helper commands ignore the service user’s git config', () => {
  const PAIR = { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' }
  const TAP_CLONE =
    'git clone https://github.com/openai/homebrew-tools $PREFIX/Library/Taps/openai/homebrew-tools'

  it('U8.1 every command as the service user reads no git config and sends no analytics; a caller’s env adds its keys', async () => {
    const mac = new BrewMac()
    mac.untrusted.add('openai/tools/softnet')
    await perform('tart.install', {}, mac.context())
    const lines = mac.lines()
    // Homebrew's ls-remote and clone, the tap clone, brew install, the softnet trust.
    for (const pattern of [
      /^git ls-remote /,
      /^git clone .*Homebrew\/brew/,
      /^git clone https:\/\/github\.com\/openai\/homebrew-tools /,
      /^\$PREFIX\/bin\/brew install /,
      /^\$PREFIX\/bin\/brew trust --formula openai\/tools\/softnet$/,
    ])
      assert(
        lines.some((line) => pattern.test(line)),
        String(pattern),
      )
    const asUser = mac.calls.filter((call) => call.asUser)
    assert(asUser.length > 0)
    for (const call of asUser)
      assert.deepEqual(
        call.env,
        { HOMEBREW_NO_ANALYTICS: '1', ...PAIR },
        [call.command, ...call.args].join(' '),
      )
    assert.deepEqual(asServiceUser(mac.context(), { LANG: 'C' }), {
      asUser: true,
      cwd: mac.home,
      env: { HOMEBREW_NO_ANALYTICS: '1', ...PAIR, LANG: 'C' },
    })
  })

  it('U8.4 clones a missing tap itself before brew install, once per tap, and none for a core formula, an API tap or a tap that is there', async () => {
    const mac = new BrewMac()
    // A fixture `brew --repository` apart from the prefix.
    mac.repository = path.join(mac.root, 'repository')
    await perform(
      'brew.install',
      { formulae: ['openai/tools/tart', 'openai/tools/softnet', 'jq'] },
      mac.context(),
    )
    const tapDir = path.join(
      mac.repository,
      'Library',
      'Taps',
      'openai',
      'homebrew-tools',
    )
    assert.deepEqual(mac.lines(), [
      'brew --repository',
      `git clone https://github.com/openai/homebrew-tools ${tapDir}`,
      'brew install openai/tools/tart openai/tools/softnet jq',
    ])
    const clone = mac.calls[1]!
    assert.equal(clone.asUser, true)
    assert.equal(clone.cwd, mac.home)
    assert.equal(clone.env?.GIT_CONFIG_NOSYSTEM, '1')
    assert.equal(clone.env?.GIT_CONFIG_GLOBAL, '/dev/null')
    assert(existsSync(tapDir))

    // The tap is there now: no clone the second time.
    mac.calls.length = 0
    await perform(
      'brew.install',
      { formulae: ['openai/tools/tart'] },
      mac.context(),
    )
    assert.deepEqual(mac.lines(), [
      'brew --repository',
      'brew install openai/tools/tart',
    ])

    // A core formula names no tap: no brew --repository, no clone.
    const core = new BrewMac()
    await perform('brew.install', { formulae: ['jq'] }, core.context())
    assert.deepEqual(core.lines(), ['brew install jq'])

    // Homebrew's API taps are never cloned: brew install resolves them.
    const api = new BrewMac()
    await perform(
      'brew.install',
      {
        formulae: ['homebrew/core/wget', 'homebrew/homebrew-core/jq'],
        casks: ['homebrew/cask/firefox'],
      },
      api.context(),
    )
    assert.deepEqual(api.lines(), [
      'brew install homebrew/core/wget homebrew/homebrew-core/jq',
      'brew install --cask homebrew/cask/firefox',
    ])

    // Two taps are each cloned once, `homebrew-` named or not; an empty
    // `brew --repository` falls back to the prefix.
    const two = new BrewMac()
    two.repository = ''
    await perform(
      'brew.install',
      {
        formulae: [
          'openai/tools/tart',
          'owner/homebrew-extra/one',
          'owner/homebrew-extra/two',
        ],
      },
      two.context(),
    )
    assert.deepEqual(
      two.lines().filter((line) => line.startsWith('git ')),
      [
        TAP_CLONE,
        'git clone https://github.com/owner/homebrew-extra $PREFIX/Library/Taps/owner/homebrew-extra',
      ],
    )
  })

  it('falls back to brew tap when its clone fails, and refuses an install whose tap neither can make, before brew install', async () => {
    const mac = new BrewMac()
    const context = mac.context()
    const run = context.run
    // What brew tap fails with, when it does.
    const brewTap: { error?: string } = {}
    context.run = async (
      command,
      args,
      options,
    ): ReturnType<HelperContext['run']> => {
      if (command === 'git' && args[0] === 'clone')
        throw Object.assign(new Error('Command failed'), {
          stderr: 'fatal: could not read Username for https://github.com\n',
        })
      if (path.basename(command) === 'brew' && args[0] === 'tap') {
        mac.calls.push({
          command: 'brew',
          args,
          asUser: options?.asUser === true,
        })
        if (brewTap.error != null)
          throw Object.assign(new Error('Command failed'), {
            stderr: brewTap.error,
          })
        return { stdout: '', stderr: '' }
      }
      return await run(command, args, options)
    }
    // A private tap: brew's own tap reads the user's credential helper.
    await perform('brew.install', { formulae: ['owner/private/tool'] }, context)
    assert.deepEqual(mac.lines(), [
      'brew --repository',
      'brew tap owner/private',
      'brew install owner/private/tool',
    ])
    assert.equal(mac.calls[1]!.asUser, true)
    // Neither: refused, naming both, and nothing installed.
    mac.calls.length = 0
    brewTap.error = 'Error: Failure while executing; git clone exited 128\n'
    await assert.rejects(
      perform('brew.install', { formulae: ['openai/tools/tart'] }, context),
      (error: Error) =>
        error instanceof Refused &&
        error.message ===
          'Could not tap openai/tools: fatal: could not read Username for https://github.com; brew tap openai/tools: Error: Failure while executing; git clone exited 128',
    )
    assert(!mac.lines().some((line) => line.includes(' install ')))
  })

  it('U8.2 U8.3 a real git with that environment keeps a public GitHub URL the user’s insteadOf rewrites, and leaves the user’s file as it was', async () => {
    const mac = new BrewMac()
    await perform(
      'brew.install',
      { formulae: ['openai/tools/tart'] },
      mac.context(),
    )
    const clone = mac.calls.find((call) => call.args[0] === 'clone')!
    const env = clone.env!
    const gitconfig = path.join(mac.home, '.gitconfig')
    writeFileSync(
      gitconfig,
      '[url "git@github.com:"]\n\tinsteadOf = https://github.com/\n',
    )
    const before = readFileSync(gitconfig)
    const url = 'https://github.com/openai/homebrew-tools'
    const getUrl = (extra: Record<string, string>): string =>
      execFileSync('git', ['ls-remote', '--get-url', url], {
        cwd: mac.home,
        env: {
          PATH: process.env.PATH ?? '/usr/bin:/bin',
          HOME: mac.home,
          XDG_CONFIG_HOME: path.join(mac.home, '.config'),
          ...extra,
        },
        encoding: 'utf8',
      }).trim()
    assert.equal(getUrl(env), url)
    // Without the pair the user's rewrite applies.
    const { GIT_CONFIG_NOSYSTEM, GIT_CONFIG_GLOBAL, ...rest } = env
    assert.deepEqual(
      [GIT_CONFIG_NOSYSTEM, GIT_CONFIG_GLOBAL],
      ['1', '/dev/null'],
    )
    assert.equal(getUrl(rest), 'git@github.com:openai/homebrew-tools')
    assert(readFileSync(gitconfig).equals(before))
  })
})
