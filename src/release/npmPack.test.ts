import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFile, execFileSync } from 'node:child_process'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  truncateSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { before, describe, it } from 'mocha'
import type { ExecFile } from './goBuild.js'
import {
  npmPack,
  npmPackMain,
  npmPlatforms,
  npmTarballLimit,
  stamp,
  type NpmPackOptions,
} from './npmPack.js'

const repo = fileURLToPath(new URL('../..', import.meta.url))
const run = promisify(execFile)
const scratch = (name: string): string =>
  mkdtempSync(path.join(process.env.MASON_TEST_ROOT!, name))

const write = (file: string, text: string, mode?: number): void => {
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, text, mode == null ? {} : { mode })
}

/** A build script that writes its outputs and records the directory it ran in. */
const buildScript = (outputs: string[]): string =>
  [
    "import { mkdirSync, writeFileSync } from 'node:fs'",
    "import path from 'node:path'",
    `for (const file of ${JSON.stringify(outputs)}) {`,
    '  mkdirSync(path.dirname(file), { recursive: true })',
    "  writeFileSync(file, '// ' + file + '\\n')",
    '}',
    "writeFileSync('built-cwd.txt', process.cwd())",
    "writeFileSync('built-version.txt', process.env.MASON_PACKAGE_VERSION)",
  ].join('\n') + '\n'

/**
 * A Mason checkout in miniature, committed to git: a fake types package, and
 * npm/mason with the real package.json (its build, prepack and development
 * dependencies swapped for fakes) and the real bin/ scripts, plus the legal
 * files and the engine's drivers.
 */
async function checkout(): Promise<string> {
  const dir = scratch('npmpack-')
  write(
    path.join(dir, 'package.json'),
    JSON.stringify(
      { name: 'mason-distribution', version: '0.9.0', private: true },
      null,
      2,
    ),
  )
  const types = path.join(dir, 'types', 'mason')
  write(
    path.join(types, 'package.json'),
    JSON.stringify({
      name: '@edge.app/mason-types',
      version: '0.9.0',
      files: ['index.d.ts', 'dist/'],
      scripts: { build: 'node build.mjs', prepack: 'exit 1' },
    }),
  )
  write(path.join(types, 'index.d.ts'), 'export interface Setup {}\n')
  write(path.join(types, 'testing', 'types.ts'), 'export {}\n')
  write(
    path.join(types, 'build.mjs'),
    buildScript(['dist/testing/esm/index.js']),
  )
  const client = path.join(dir, 'npm', 'mason')
  const real = JSON.parse(
    readFileSync(path.join(repo, 'npm', 'mason', 'package.json'), 'utf8'),
  ) as Record<string, unknown>
  delete real.devDependencies
  write(
    path.join(client, 'package.json'),
    JSON.stringify(
      {
        ...real,
        version: '0.9.0',
        scripts: { build: 'node build.mjs', prepack: 'exit 1' },
      },
      null,
      2,
    ),
  )
  for (const file of ['mason.js', 'run.js'])
    write(
      path.join(client, 'bin', file),
      readFileSync(path.join(repo, 'npm', 'mason', 'bin', file), 'utf8'),
    )
  write(path.join(client, 'src', 'index.ts'), 'export {}\n')
  write(path.join(client, 'test', 'a.test.mjs'), '\n')
  write(
    path.join(client, 'build.mjs'),
    buildScript(['dist/esm/index.js', 'dist/cjs/binary.js']),
  )
  for (const name of ['LICENSE', 'NOTICE'])
    copyFileSync(path.join(repo, name), path.join(dir, name))
  write(
    path.join(dir, 'engine', 'pkg', 'version', 'version.go'),
    'package version\n\nvar (\n\tVersion = "4.0.0"\n)\n',
  )
  write(path.join(dir, 'engine', 'drivers', 'ios', 'wda.txt'), 'wda\n')
  write(path.join(dir, 'engine', 'drivers', 'embed.go'), 'package drivers\n')
  write(path.join(dir, '.gitignore'), 'node_modules/\ndist/\nbuilt-*.txt\n')
  // The file: spec resolves, so these lockfiles need no registry.
  for (const pkg of [types, client])
    await run('npm', ['install', '--package-lock-only', '--ignore-scripts'], {
      cwd: pkg,
    })
  await run('git', ['init', '-q'], { cwd: dir })
  await run('git', ['add', '-A'], { cwd: dir })
  await run(
    'git',
    ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'fixture'],
    { cwd: dir },
  )
  return dir
}

/** Fake Go binaries for the bundled platforms, and drivers with the Go file that embeds them. */
function binaries(): string {
  const dir = scratch('npmpack-bin-')
  for (const platform of npmPlatforms)
    write(
      path.join(dir, platform, 'mason'),
      `#!/bin/sh\necho mason ${platform}\n`,
      0o644,
    )
  write(path.join(dir, 'drivers', 'ios', 'wda.txt'), 'wda\n')
  write(path.join(dir, 'drivers', 'android', 'apk.txt'), 'apk\n')
  write(path.join(dir, 'drivers', 'embed.go'), 'package drivers\n')
  return dir
}

interface Call {
  file: string
  args: string[]
  cwd: string
}

/** Runs every command for real and records it. */
function recorder(calls: Call[]): ExecFile {
  const real = promisify(execFile)
  return async (file, args, options) => {
    calls.push({ file, args, cwd: options.cwd! })
    return real(file, args, options)
  }
}

const packageJson = (tarball: string): Record<string, unknown> =>
  JSON.parse(
    execFileSync('tar', ['-xzOf', tarball, 'package/package.json'], {
      encoding: 'utf8',
    }),
  ) as Record<string, unknown>

const listing = (tarball: string): string[] =>
  execFileSync('tar', ['-tzf', tarball], { encoding: 'utf8' })
    .split('\n')
    .filter((line) => line !== '')

const sha256 = (file: string): string =>
  createHash('sha256').update(readFileSync(file)).digest('hex')

describe('npm packages (npmPack)', function () {
  this.timeout(180000)
  let dir: string
  let bins: string
  let out: string
  let tarballs: string[]
  const calls: Call[] = []
  const version = '0.9.0-test.1'
  const masonTarball = (): string =>
    tarballs.find((file) => path.basename(file).startsWith('edge.app-mason-0'))!

  before(async () => {
    dir = await checkout()
    bins = binaries()
    out = scratch('npmpack-out-')
    const logged: string[] = []
    tarballs = await npmPack({
      repo: dir,
      out,
      version,
      binaries: bins,
      execFile: recorder(calls),
      log: (text) => logged.push(text),
    })
    assert.match(
      logged.join(''),
      /Packed edge\.app-mason-types-0\.9\.0-test\.1\.tgz \(0\.0 MiB\)/,
    )
  })

  it('packs exactly two tarballs, types first, with SHA256SUMS.npm matching them', () => {
    assert.deepEqual(
      tarballs.map((file) => path.basename(file)),
      [`edge.app-mason-types-${version}.tgz`, `edge.app-mason-${version}.tgz`],
    )
    assert.deepEqual(readdirSync(path.join(out, 'npm')).sort(), [
      'SHA256SUMS.npm',
      `edge.app-mason-${version}.tgz`,
      `edge.app-mason-types-${version}.tgz`,
    ])
    assert.equal(
      readFileSync(path.join(out, 'npm', 'SHA256SUMS.npm'), 'utf8'),
      tarballs
        .map((file) => `${sha256(file)}  ${path.basename(file)}\n`)
        .join(''),
    )
    for (const tarball of tarballs)
      assert.equal(packageJson(tarball).version, version)
  })

  it('makes no service or platform package', () => {
    for (const name of readdirSync(path.join(out, 'npm')))
      assert.doesNotMatch(name, /mason-cli|darwin|linux/, name)
    assert.deepEqual(readdirSync(path.join(out, 'stage')).sort(), [
      'mason',
      'mason-types',
    ])
  })

  it('gives @edge.app/mason bin.mason, an exact @edge.app/mason-types pin, and no optionalDependencies, scripts or file: specs', () => {
    const manifest = packageJson(masonTarball())
    assert.equal(manifest.name, '@edge.app/mason')
    assert.deepEqual(manifest.bin, { mason: 'bin/mason.js' })
    assert.deepEqual(manifest.dependencies, {
      '@edge.app/mason-types': version,
    })
    assert.equal(manifest.optionalDependencies, undefined)
    assert.equal(manifest.scripts, undefined)
    assert.equal(manifest.devDependencies, undefined)
    assert.equal(manifest.os, undefined)
    assert.equal(manifest.cpu, undefined)
    assert.doesNotMatch(JSON.stringify(manifest), /file:/)
    const types = packageJson(tarballs[0]!)
    assert.equal(types.name, '@edge.app/mason-types')
    assert.equal(types.scripts, undefined)
  })

  it('bundles both binaries at mode 755, one drivers/ without embed.go, dist/ and the legal files', () => {
    const tarball = masonTarball()
    const modes = execFileSync('tar', ['-tvzf', tarball], { encoding: 'utf8' })
    for (const platform of npmPlatforms) {
      assert.match(
        modes,
        new RegExp(`^-rwxr-xr-x .* package/bin/mason-${platform}$`, 'm'),
      )
      assert.equal(
        execFileSync(
          'tar',
          ['-xzOf', tarball, `package/bin/mason-${platform}`],
          { encoding: 'utf8' },
        ),
        `#!/bin/sh\necho mason ${platform}\n`,
      )
    }
    const files = listing(tarball)
    for (const file of [
      'package/bin/mason.js',
      'package/bin/run.js',
      'package/dist/esm/index.js',
      'package/dist/cjs/binary.js',
      'package/drivers/ios/wda.txt',
      'package/drivers/android/apk.txt',
      'package/LICENSE',
      'package/NOTICE',
    ])
      assert(files.includes(file), `${file} is packed`)
    for (const file of files) {
      assert.doesNotMatch(file, /embed\.go|node_modules|built-/, file)
      assert.doesNotMatch(file, /\/src\/|\/test\//, file)
      assert.doesNotMatch(file, /drivers\/.*drivers\//, file)
    }
  })

  it('builds each package in its own directory before staging, and packs with no scripts', () => {
    const builds = calls.filter(
      (call) => call.file === 'npm' && call.args[0] !== 'pack',
    )
    const types = path.join(dir, 'types', 'mason')
    const client = path.join(dir, 'npm', 'mason')
    assert.deepEqual(
      builds.map((call) => [call.cwd, call.args.join(' ')]),
      [types, client].flatMap((cwd) => [
        [cwd, 'ci --no-audit --no-fund'],
        [cwd, 'run build'],
      ]),
    )
    for (const cwd of [types, client]) {
      assert.equal(readFileSync(path.join(cwd, 'built-cwd.txt'), 'utf8'), cwd)
      // The packed version, not the 0.9.0 of the checkout's package.json.
      assert.equal(
        readFileSync(path.join(cwd, 'built-version.txt'), 'utf8'),
        version,
      )
    }
    const stage = path.join(out, 'stage')
    for (const name of readdirSync(stage)) {
      const staged = path.join(stage, name)
      assert(!existsSync(path.join(staged, 'node_modules')), name)
      assert(!existsSync(path.join(staged, 'src')), name)
      assert(!existsSync(path.join(staged, 'test')), name)
    }
    // npm pack ran in the stage with no scripts (the fakes' prepack fails).
    const packs = calls.filter((c) => c.args[0] === 'pack')
    assert.equal(packs.length, 2)
    for (const call of packs) {
      assert(call.cwd.startsWith(stage), call.cwd)
      assert(call.args.includes('--ignore-scripts'))
    }
  })

  it('leaves the tracked files unchanged', async () => {
    const status = await run('git', ['status', '--porcelain'], { cwd: dir })
    assert.equal(status.stdout, '')
  })

  it('packs one binary for --platform linux-x64', async () => {
    const where = scratch('npmpack-one-')
    const [, mason] = await npmPack({
      repo: dir,
      out: where,
      version,
      binaries: bins,
      platforms: ['linux-x64'],
    })
    const files = listing(mason!).filter((f) => f.startsWith('package/bin/'))
    assert.deepEqual(files.sort(), [
      'package/bin/mason-linux-x64',
      'package/bin/mason.js',
      'package/bin/run.js',
    ])
  })

  it(`refuses a @edge.app/mason tarball over ${npmTarballLimit / 1048576} MiB, naming its size`, async () => {
    const where = scratch('npmpack-big-')
    // A stub npm: builds succeed, and pack writes a sparse tarball whose
    // size it was told.
    const stub: ExecFile = async (file, args) => {
      if (file !== 'npm' || args[0] !== 'pack')
        return { stdout: '', stderr: '' }
      const destination = args[args.indexOf('--pack-destination') + 1]!
      const name = `stub-${readdirSync(destination).length}.tgz`
      const tarball = path.join(destination, name)
      writeFileSync(tarball, '')
      truncateSync(
        tarball,
        name === 'stub-0.tgz' ? 1024 : npmTarballLimit + 3 * 1048576,
      )
      return { stdout: JSON.stringify([{ filename: name }]), stderr: '' }
    }
    // The fixture's packages are already built in place, so staging finds dist/.
    await assert.rejects(
      npmPack({ repo: dir, out: where, binaries: bins, execFile: stub }),
      /stub-1\.tgz is 73\.0 MiB: over the 70 MiB npm limit/,
    )
  })

  it('builds only mason for the chosen platforms when no binaries are given, and stops at an unbuilt package', async () => {
    const fresh = await checkout()
    const recorded: Call[] = []
    const noop: ExecFile = async (file, args, options) => {
      recorded.push({ file, args, cwd: options.cwd! })
      return { stdout: '', stderr: '' }
    }
    const where = scratch('npmpack-nogo-')
    await assert.rejects(
      npmPack({
        repo: fresh,
        out: where,
        platforms: ['linux-x64'],
        execFile: noop,
      }),
      /types\/mason\/dist is missing: build the package first/,
    )
    const go = recorded.filter((call) => call.file === 'go')
    assert.deepEqual(
      go.map((call) => call.args.at(-1)),
      ['./cmd/mason'],
    )
    assert(go[0]!.args.includes(path.join(where, 'go', 'linux-x64', 'mason')))
    // The version defaults to the root package.json's.
    assert(go[0]!.args.join(' ').includes('mason.Version=0.9.0'))
  })

  it('refuses a version that is not semver, a missing binary and a failed npm command', async () => {
    await assert.rejects(
      npmPack({ repo: dir, out: scratch('npmpack-bad-'), version: 'v1' }),
      /v1 is not a semver version/,
    )
    const empty = scratch('npmpack-empty-')
    mkdirSync(path.join(empty, 'drivers'))
    await assert.rejects(
      npmPack({
        repo: dir,
        out: scratch('npmpack-nobin-'),
        binaries: empty,
        platforms: ['darwin-arm64'],
        execFile: async () => ({ stdout: '', stderr: '' }),
      }),
      /has no darwin-arm64 mason/,
    )
    await assert.rejects(
      npmPack({
        repo: dir,
        out: scratch('npmpack-fail-'),
        binaries: bins,
        execFile: async () => {
          throw Object.assign(new Error('Command failed: npm ci'), {
            stderr: 'npm ERR! missing lockfile\n',
          })
        },
      }),
      /npm ci --no-audit --no-fund in .*types\/mason failed: npm ERR! missing lockfile/,
    )
    await assert.rejects(
      npmPack({
        repo: dir,
        out: scratch('npmpack-fail2-'),
        binaries: bins,
        execFile: async () => {
          throw new Error('spawn npm ENOENT')
        },
      }),
      /failed: spawn npm ENOENT/,
    )
  })

  it('stamps only @edge.app file: specs, and refuses any other file: dependency', () => {
    assert.deepEqual(
      stamp(
        {
          name: '@edge.app/x',
          version: '0.0.0',
          scripts: { build: 'tsc' },
          devDependencies: { typescript: '5.9.3' },
          dependencies: {
            '@edge.app/mason-types': 'file:../../types/mason',
            acorn: '8.19.0',
          },
        },
        '1.0.0',
      ),
      {
        name: '@edge.app/x',
        version: '1.0.0',
        dependencies: { '@edge.app/mason-types': '1.0.0', acorn: '8.19.0' },
      },
    )
    assert.throws(
      () =>
        stamp(
          {
            name: '@edge.app/x',
            version: '0.0.0',
            optionalDependencies: { local: 'file:../local' },
          },
          '1.0.0',
        ),
      /@edge\.app\/x depends on local as file:\.\.\/local/,
    )
  })

  it('reads its arguments in npm run pack:npm', async () => {
    const seen: NpmPackOptions[] = []
    const pack = async (options: NpmPackOptions): Promise<string[]> => {
      seen.push(options)
      options.log?.('')
      return ['a.tgz']
    }
    const quiet = <T>(fn: () => Promise<T>): Promise<T> => {
      const log = console.log
      const error = console.error
      console.log = (): void => undefined
      console.error = (): void => undefined
      return fn().finally(() => {
        console.log = log
        console.error = error
      })
    }
    assert.equal(await quiet(() => npmPackMain([], dir, pack)), 2)
    assert.equal(
      await quiet(() =>
        npmPackMain(
          [
            '--out',
            'packs',
            '--version',
            '2.0.0-p.1',
            '--platform',
            'darwin-arm64',
            '--platform',
            'linux-x64',
            '--binaries',
            'bins',
          ],
          dir,
          pack,
        ),
      ),
      0,
    )
    assert.equal(seen[0]!.repo, dir)
    assert.equal(seen[0]!.out, 'packs')
    assert.equal(seen[0]!.version, '2.0.0-p.1')
    assert.deepEqual(seen[0]!.platforms, ['darwin-arm64', 'linux-x64'])
    assert.equal(seen[0]!.binaries, path.resolve('bins'))
    assert.equal(await quiet(() => npmPackMain(['--out', 'o'], dir, pack)), 0)
    assert.equal(seen[1]!.platforms, undefined)
    assert.equal(seen[1]!.version, undefined)
    assert.equal(seen[1]!.binaries, undefined)
    await assert.rejects(
      npmPackMain(['--out', 'o', '--platform', 'linux-arm64'], dir, pack),
      /linux-arm64 is not one of darwin-arm64, linux-x64/,
    )
  })
})
