import assert from 'node:assert/strict'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, it } from 'mocha'
import {
  copyDrivers,
  engineVersion,
  goBuild,
  goTarget,
  macHelpers,
  type ExecFile,
} from './goBuild.js'

const repo = fileURLToPath(new URL('../..', import.meta.url))
const scratch = (): string =>
  mkdtempSync(path.join(process.env.MASON_TEST_ROOT!, 'gobuild-'))

interface Call {
  file: string
  args: string[]
  cwd: string | undefined
  env: NodeJS.ProcessEnv | undefined
}

/** A checkout with an engine version and drivers, and nothing else. */
function checkout(version = '4.0.0'): string {
  const dir = scratch()
  mkdirSync(path.join(dir, 'engine', 'pkg', 'version'), { recursive: true })
  writeFileSync(
    path.join(dir, 'engine', 'pkg', 'version', 'version.go'),
    `package version\n\nvar (\n\tVersion   = "${version}"\n\tCommit    = "unknown"\n)\n`,
  )
  mkdirSync(path.join(dir, 'engine', 'drivers', 'ios'), { recursive: true })
  writeFileSync(path.join(dir, 'engine', 'drivers', 'embed.go'), 'package x\n')
  writeFileSync(path.join(dir, 'engine', 'drivers', 'ios', 'a.swift'), 'a\n')
  return dir
}

/**
 * Records each call; `go` writes its -o file, unless `fail` names the
 * platform, and `xcrun` writes its own, unless `failClang` is set.
 */
function recorder(
  calls: Call[],
  options: { fail?: string; git?: string | Error; failClang?: boolean } = {},
): ExecFile {
  return async (file, args, opts) => {
    calls.push({ file, args, cwd: opts.cwd, env: opts.env })
    if (file === 'git') {
      if (options.git instanceof Error) throw options.git
      return { stdout: options.git ?? 'abc1234\n', stderr: '' }
    }
    if (file === 'xcrun') {
      if (options.failClang === true)
        throw Object.assign(new Error('Command failed: xcrun clang'), {
          stderr: 'usbReenumerate.c:1:1: error: unknown type name\n',
        })
      writeFileSync(args[args.indexOf('-o') + 1]!, 'helper')
      return { stdout: '', stderr: '' }
    }
    const platform = `${opts.env!.GOOS}-${opts.env!.GOARCH}`
    if (options.fail === platform)
      throw Object.assign(new Error('Command failed: go build'), {
        stderr: 'cmd/mason: undefined: x\n',
      })
    writeFileSync(args[args.indexOf('-o') + 1]!, 'binary')
    return { stdout: '', stderr: '' }
  }
}

describe('goBuild', () => {
  it('builds mason and mason-engine per platform with CGO off and both versions stamped, and copies the drivers without embed.go', async () => {
    const dir = checkout()
    const out = path.join(dir, 'out')
    const calls: Call[] = []
    const logged: string[] = []
    assert.equal(
      await goBuild({
        repo: dir,
        version: '2.0.0-p2.1',
        out,
        platforms: ['darwin-arm64', 'linux-x64'],
        execFile: recorder(calls),
        now: () => new Date('2026-11-30T01:02:03.456Z'),
        log: (text) => logged.push(text),
      }),
      out,
    )
    assert.deepEqual(calls[0], {
      file: 'git',
      args: ['rev-parse', '--short', 'HEAD'],
      cwd: dir,
      env: undefined,
    })
    const builds = calls.filter((call) => call.file === 'go')
    assert.deepEqual(
      builds.map((call) => [
        call.env!.GOOS,
        call.env!.GOARCH,
        call.env!.CGO_ENABLED,
        call.args.at(-1),
        path.relative(out, call.args[call.args.indexOf('-o') + 1]!),
      ]),
      [
        ['darwin', 'arm64', '0', './cmd/mason', 'darwin-arm64/mason'],
        [
          'darwin',
          'arm64',
          '0',
          './cmd/mason-engine',
          'darwin-arm64/mason-engine',
        ],
        ['linux', 'amd64', '0', './cmd/mason', 'linux-x64/mason'],
        ['linux', 'amd64', '0', './cmd/mason-engine', 'linux-x64/mason-engine'],
      ],
    )
    for (const call of builds) {
      assert.equal(call.file, 'go')
      assert.equal(call.cwd, path.join(dir, 'engine'))
      assert.deepEqual(call.args.slice(0, 3), [
        'build',
        '-trimpath',
        '-ldflags',
      ])
      assert.equal(
        call.args[3],
        [
          '-s -w',
          '-X github.com/devicelab-dev/maestro-runner/pkg/version.Version=4.0.0',
          '-X github.com/devicelab-dev/maestro-runner/pkg/version.Commit=abc1234',
          '-X github.com/devicelab-dev/maestro-runner/pkg/version.BuildDate=2026-11-30T01:02:03Z',
          '-X github.com/devicelab-dev/maestro-runner/pkg/mason.Version=2.0.0-p2.1',
        ].join(' '),
      )
    }
    assert(existsSync(path.join(out, 'linux-x64', 'mason-engine')))
    assert.equal(
      readFileSync(path.join(out, 'drivers', 'ios', 'a.swift'), 'utf8'),
      'a\n',
    )
    assert(!existsSync(path.join(out, 'drivers', 'embed.go')))
    assert.equal(logged[0], '$ go build mason for darwin-arm64\n')
  })

  it('compiles mason-usb-reenumerate for darwin-arm64 only, beside mason-engine', async () => {
    assert.deepEqual(macHelpers, { 'darwin-arm64': ['mason-usb-reenumerate'] })
    const dir = checkout()
    const out = path.join(dir, 'out')
    const calls: Call[] = []
    const logged: string[] = []
    await goBuild({
      repo: dir,
      version: '2.0.0',
      out,
      platforms: ['darwin-arm64', 'darwin-x64', 'linux-x64', 'linux-arm64'],
      execFile: recorder(calls),
      log: (text) => logged.push(text),
    })
    const clang = calls.filter((call) => call.file === 'xcrun')
    assert.deepEqual(clang, [
      {
        file: 'xcrun',
        args: [
          'clang',
          '-arch',
          'arm64',
          '-O2',
          '-Wall',
          '-Werror',
          '-mmacosx-version-min=12.0',
          '-framework',
          'IOKit',
          '-framework',
          'CoreFoundation',
          '-o',
          path.join(out, 'darwin-arm64', 'mason-usb-reenumerate'),
          'native/usbReenumerate/usbReenumerate.c',
        ],
        cwd: path.join(dir, 'engine'),
        env: undefined,
      },
    ])
    // It follows darwin-arm64's Go programs, before the next platform's.
    const order = calls.map((call) => `${call.file} ${call.args.at(-1)}`)
    assert.equal(
      order.indexOf('xcrun native/usbReenumerate/usbReenumerate.c'),
      order.indexOf('go ./cmd/mason-engine') + 1,
    )
    assert(existsSync(path.join(out, 'darwin-arm64', 'mason-usb-reenumerate')))
    for (const platform of ['darwin-x64', 'linux-x64', 'linux-arm64'])
      assert(!existsSync(path.join(out, platform, 'mason-usb-reenumerate')))
    assert(
      logged.includes('$ xcrun clang mason-usb-reenumerate for darwin-arm64\n'),
    )
  })

  it('compiles no helper where nothing runs it: the npm packages build only mason', async () => {
    const dir = checkout()
    const calls: Call[] = []
    for (const platforms of [
      ['darwin-x64', 'linux-x64', 'linux-arm64'],
      ['darwin-arm64'],
    ] as const) {
      await goBuild({
        repo: dir,
        version: '2.0.0',
        out: path.join(dir, 'out'),
        platforms,
        commands: platforms.length === 1 ? ['mason'] : undefined,
        execFile: recorder(calls),
      })
    }
    assert.deepEqual(
      calls.filter((call) => call.file === 'xcrun'),
      [],
    )
  })

  it('fails naming mason-usb-reenumerate when clang fails', async () => {
    const dir = checkout()
    await assert.rejects(
      goBuild({
        repo: dir,
        version: '2.0.0',
        out: path.join(dir, 'out'),
        platforms: ['darwin-arm64'],
        execFile: recorder([], { failClang: true }),
      }),
      /^Error: xcrun clang of mason-usb-reenumerate for darwin-arm64 failed: usbReenumerate\.c:1:1: error: unknown type name$/,
    )
    // An error without stderr is named by its message.
    const bare: ExecFile = async (file, args) => {
      if (file === 'xcrun') throw new Error('spawn xcrun ENOENT')
      if (file === 'go') writeFileSync(args[args.indexOf('-o') + 1]!, 'binary')
      return { stdout: '', stderr: '' }
    }
    await assert.rejects(
      goBuild({
        repo: dir,
        version: '2.0.0',
        out: path.join(dir, 'out'),
        platforms: ['darwin-arm64'],
        execFile: bare,
      }),
      /xcrun clang of mason-usb-reenumerate for darwin-arm64 failed: spawn xcrun ENOENT/,
    )
  })

  it('builds only the commands asked for, stripped', async () => {
    const dir = checkout()
    const out = path.join(dir, 'out')
    const calls: Call[] = []
    await goBuild({
      repo: dir,
      version: '2.0.0',
      out,
      platforms: ['darwin-arm64', 'linux-x64'],
      commands: ['mason'],
      execFile: recorder(calls),
    })
    const builds = calls.filter((call) => call.file === 'go')
    assert.deepEqual(
      builds.map((call) => [call.env!.GOOS, call.args.at(-1)]),
      [
        ['darwin', './cmd/mason'],
        ['linux', './cmd/mason'],
      ],
    )
    for (const call of builds)
      assert.match(call.args[call.args.indexOf('-ldflags') + 1]!, /^-s -w -X /)
    assert(existsSync(path.join(out, 'linux-x64', 'mason')))
    assert(!existsSync(path.join(out, 'linux-x64', 'mason-engine')))
  })

  it('fails naming the platform and command when go fails, and stamps commit none without git', async () => {
    const dir = checkout()
    const calls: Call[] = []
    await assert.rejects(
      goBuild({
        repo: dir,
        version: '2.0.0',
        out: path.join(dir, 'out'),
        platforms: ['darwin-arm64', 'linux-arm64'],
        execFile: recorder(calls, {
          fail: 'linux-arm64',
          git: new Error('not a git repository'),
        }),
      }),
      /^Error: go build of mason for linux-arm64 failed: cmd\/mason: undefined: x$/,
    )
    assert.match(calls[1]!.args[3]!, /version\.Commit=none /)
    // An error without stderr is named by its message; an empty git answer is none.
    const bare: ExecFile = async (file) => {
      if (file === 'git') return { stdout: '\n', stderr: '' }
      throw new Error('spawn go ENOENT')
    }
    await assert.rejects(
      goBuild({
        repo: dir,
        version: '2.0.0',
        out: path.join(dir, 'out'),
        platforms: ['darwin-x64'],
        execFile: bare,
      }),
      /go build of mason for darwin-x64 failed: spawn go ENOENT/,
    )
  })

  it('reads the engine version, maps platforms to GOOS and GOARCH, and copies the real drivers', () => {
    assert.match(engineVersion(repo), /^\d+\.\d+\.\d+/)
    const empty = checkout()
    writeFileSync(
      path.join(empty, 'engine', 'pkg', 'version', 'version.go'),
      'package version\n',
    )
    assert.throws(() => engineVersion(empty), /names no Version/)
    assert.deepEqual(goTarget('darwin-x64'), {
      GOOS: 'darwin',
      GOARCH: 'amd64',
    })
    assert.deepEqual(goTarget('linux-arm64'), {
      GOOS: 'linux',
      GOARCH: 'arm64',
    })
    const drivers = scratch()
    copyDrivers(path.join(repo, 'engine', 'drivers'), drivers)
    assert(existsSync(path.join(drivers, 'ios')))
    assert(!existsSync(path.join(drivers, 'embed.go')))
  })
})
