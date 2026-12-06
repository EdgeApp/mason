import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { before, describe, it } from 'mocha'
import { platforms } from './build.js'
import type { ExecFile } from './goBuild.js'
import {
  npmPack,
  npmPackMain,
  npmTarget,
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
  ].join('\n') + '\n'

/**
 * A Mason checkout in miniature, committed to git: the real
 * `npm/mason/package.json`, fake types and CLI packages whose builds record
 * where they ran, a root whose build writes `lib/` with tests and web
 * sources in it, the legal files, assets and the Profile Service roots.
 */
async function checkout(): Promise<string> {
  const dir = scratch('npmpack-')
  const rootManifest = JSON.parse(
    readFileSync(path.join(repo, 'package.json'), 'utf8'),
  ) as Record<string, unknown>
  write(
    path.join(dir, 'package.json'),
    JSON.stringify(
      {
        name: 'mason-distribution',
        version: '0.9.0',
        license: 'Apache-2.0',
        repository: rootManifest.repository,
        private: true,
        type: 'module',
        scripts: { build: 'node build.mjs' },
        dependencies: rootManifest.dependencies,
      },
      null,
      2,
    ),
  )
  write(
    path.join(dir, 'build.mjs'),
    buildScript([
      'lib/cli.js',
      'lib/cli.test.js',
      'lib/master/master.js',
      'lib/master/master.test.js.map',
      'lib/test/fixture.js',
      'lib/web/bundles/index.html',
      'lib/web/pages/page.js',
    ]),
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
  const cli = path.join(dir, 'npm', 'mason-cli')
  write(
    path.join(cli, 'package.json'),
    JSON.stringify({
      name: '@edge.app/mason-cli',
      version: '0.9.0',
      bin: { mason: 'bin/mason.js' },
      files: ['bin/', 'dist/'],
      scripts: { build: 'node build.mjs', prepack: 'exit 1' },
      dependencies: { '@edge.app/mason-types': 'file:../../types/mason' },
      devDependencies: { typescript: '5.9.3' },
    }),
  )
  write(
    path.join(cli, 'bin', 'mason.js'),
    "#!/usr/bin/env node\nconsole.log('mason-cli', process.argv.slice(2).join(' '))\n",
  )
  write(path.join(cli, 'src', 'index.ts'), 'export {}\n')
  write(path.join(cli, 'test', 'a.test.mjs'), '\n')
  write(path.join(cli, 'build.mjs'), buildScript(['dist/esm/index.js']))
  for (const file of ['package.json', path.join('bin', 'mason.js')])
    write(
      path.join(dir, 'npm', 'mason', file),
      readFileSync(path.join(repo, 'npm', 'mason', file), 'utf8'),
    )
  for (const name of ['LICENSE', 'NOTICE'])
    copyFileSync(path.join(repo, name), path.join(dir, name))
  write(path.join(dir, 'assets', 'logo.svg'), '<svg/>\n')
  write(path.join(dir, 'src', 'devices', 'apple-roots.pem'), 'PEM\n')
  write(path.join(dir, 'src', 'devices', 'profile.ts'), 'export {}\n')
  write(
    path.join(dir, 'engine', 'pkg', 'version', 'version.go'),
    'package version\n\nvar (\n\tVersion = "4.0.0"\n)\n',
  )
  write(path.join(dir, 'engine', 'drivers', 'ios', 'wda.txt'), 'wda\n')
  write(path.join(dir, 'engine', 'drivers', 'embed.go'), 'package drivers\n')
  write(
    path.join(dir, '.gitignore'),
    'node_modules/\ndist/\n/lib/\nbuilt-cwd.txt\n',
  )
  // The file: spec resolves, so these lockfiles need no registry.
  for (const pkg of [types, cli])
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

/** Fake Go binaries for every platform, and drivers with the Go file that embeds them. */
function binaries(): string {
  const dir = scratch('npmpack-bin-')
  for (const platform of platforms)
    for (const command of ['mason', 'mason-engine'])
      write(
        path.join(dir, platform, command),
        `#!/bin/sh\necho ${command} ${platform}\n`,
        0o644,
      )
  write(path.join(dir, 'drivers', 'ios', 'wda.txt'), 'wda\n')
  write(path.join(dir, 'drivers', 'embed.go'), 'package drivers\n')
  return dir
}

interface Call {
  file: string
  args: string[]
  cwd: string
}

/**
 * Runs every command for real and records it, except the root's `npm ci`,
 * whose registry dependencies a test cannot install.
 */
function recorder(calls: Call[], root: string): ExecFile {
  const real = promisify(execFile)
  return async (file, args, options) => {
    calls.push({ file, args, cwd: options.cwd! })
    if (file === 'npm' && args[0] === 'ci' && options.cwd === root)
      return { stdout: '', stderr: '' }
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

describe('npm packages (npmPack)', function () {
  this.timeout(180000)
  let dir: string
  let bins: string
  let out: string
  let tarballs: string[]
  const calls: Call[] = []
  const version = '0.9.0-test.1'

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
      execFile: recorder(calls, dir),
      log: (text) => logged.push(text),
    })
    assert.match(
      logged.join(''),
      /Packed edge\.app-mason-types-0\.9\.0-test\.1\.tgz/,
    )
  })

  it('packs eleven tarballs, named and versioned as stamped', () => {
    assert.equal(tarballs.length, 11)
    const names = tarballs.map((file) => path.basename(file)).sort()
    assert.deepEqual(
      names,
      [
        'mason',
        'mason-cli',
        'mason-types',
        ...platforms.flatMap((p) => [`mason-${p}`, `mason-cli-${p}`]),
      ]
        .map((name) => `edge.app-${name}-${version}.tgz`)
        .sort(),
    )
    assert.deepEqual(readdirSync(path.join(out, 'npm')).sort(), names)
    for (const tarball of tarballs) {
      const manifest = packageJson(tarball)
      assert.equal(manifest.version, version)
      assert.equal(
        `edge.app-${String(manifest.name).slice('@edge.app/'.length)}-${version}.tgz`,
        path.basename(tarball),
      )
    }
  })

  it('pins every dependency between the packages exactly, with no file: spec and no scripts', () => {
    for (const tarball of tarballs) {
      const manifest = packageJson(tarball)
      assert.doesNotMatch(JSON.stringify(manifest), /file:/, tarball)
      assert.equal(manifest.scripts, undefined, tarball)
      assert.equal(manifest.devDependencies, undefined, tarball)
      for (const field of ['dependencies', 'optionalDependencies'])
        for (const [name, spec] of Object.entries(
          (manifest[field] ?? {}) as Record<string, string>,
        ))
          if (name.startsWith('@edge.app/')) assert.equal(spec, version, name)
    }
    const byName = (name: string): Record<string, unknown> =>
      packageJson(
        tarballs.find((file) => path.basename(file).startsWith(`${name}-0`))!,
      )
    const cli = byName('edge.app-mason-cli')
    assert.deepEqual(cli.dependencies, { '@edge.app/mason-types': version })
    assert.deepEqual(
      cli.optionalDependencies,
      Object.fromEntries(
        platforms.map((p) => [`@edge.app/mason-cli-${p}`, version]),
      ),
    )
    const service = byName('edge.app-mason')
    assert.deepEqual(
      service.optionalDependencies,
      Object.fromEntries(
        platforms.map((p) => [`@edge.app/mason-${p}`, version]),
      ),
    )
  })

  it('makes @edge.app/mason the service: bin.masond, lib/ without tests, assets, the Profile Service roots and the root runtime dependencies', () => {
    const tarball = tarballs.find((file) =>
      path.basename(file).startsWith('edge.app-mason-0'),
    )!
    const manifest = packageJson(tarball)
    assert.deepEqual(manifest.bin, {
      masond: 'lib/cli.js',
      mason: 'bin/mason.js',
    })
    assert.equal(manifest.type, 'module')
    const rootDeps = (
      JSON.parse(readFileSync(path.join(repo, 'package.json'), 'utf8')) as {
        dependencies: Record<string, string>
      }
    ).dependencies
    assert.deepEqual(manifest.dependencies, {
      ...rootDeps,
      '@edge.app/mason-cli': version,
    })
    const files = listing(tarball)
    for (const file of [
      'package/lib/cli.js',
      'package/lib/master/master.js',
      'package/lib/web/bundles/index.html',
      'package/src/devices/apple-roots.pem',
      'package/assets/logo.svg',
      'package/bin/mason.js',
      'package/LICENSE',
      'package/NOTICE',
    ])
      assert(files.includes(file), `${file} is packed`)
    for (const file of files) {
      assert.doesNotMatch(file, /\.test\.js|\/test\/|web\/pages|\.ts$/, file)
      assert.doesNotMatch(file, /node_modules|built-cwd/, file)
    }
  })

  it("gives @edge.app/mason a mason bin that runs @edge.app/mason-cli's, as a global install links only the package's own bins", () => {
    const modules = path.join(scratch('npmpack-install-'), 'node_modules')
    for (const [name, prefix] of [
      ['mason', 'edge.app-mason-0'],
      ['mason-cli', 'edge.app-mason-cli-0'],
    ] as const) {
      const into = path.join(modules, '@edge.app', name)
      mkdirSync(into, { recursive: true })
      const tarball = tarballs.find((file) =>
        path.basename(file).startsWith(prefix),
      )!
      execFileSync('tar', ['-xzf', tarball, '-C', into, '--strip-components=1'])
    }
    assert.equal(
      execFileSync(
        process.execPath,
        [
          path.join(modules, '@edge.app', 'mason', 'bin', 'mason.js'),
          '--version',
        ],
        { encoding: 'utf8' },
      ),
      'mason-cli --version\n',
    )
  })

  it('makes each platform package with os, cpu, an executable binary and the drivers', () => {
    for (const platform of platforms)
      for (const [name, command] of [
        ['mason-cli', 'mason'],
        ['mason', 'mason-engine'],
      ] as const) {
        const tarball = path.join(
          out,
          'npm',
          `edge.app-${name}-${platform}-${version}.tgz`,
        )
        const manifest = packageJson(tarball)
        assert.equal(manifest.name, `@edge.app/${name}-${platform}`)
        assert.deepEqual(manifest.os, [npmTarget(platform).os])
        assert.deepEqual(manifest.cpu, [npmTarget(platform).cpu])
        assert.equal(manifest.preferUnplugged, true)
        const modes = execFileSync('tar', ['-tvzf', tarball], {
          encoding: 'utf8',
        })
        assert.match(
          modes,
          new RegExp(`^-rwxr-xr-x .* package/bin/${command}$`, 'm'),
        )
        const files = listing(tarball)
        assert(files.includes('package/drivers/ios/wda.txt'), tarball)
        assert(!files.includes('package/drivers/embed.go'), tarball)
        assert(files.includes('package/LICENSE'), tarball)
        assert.equal(
          execFileSync('tar', ['-xzOf', tarball, `package/bin/${command}`], {
            encoding: 'utf8',
          }),
          `#!/bin/sh\necho ${command} ${platform}\n`,
        )
      }
  })

  it('builds each package in its own directory before staging, and stages built output only', () => {
    const builds = calls.filter(
      (call) => call.file === 'npm' && call.args[0] !== 'pack',
    )
    const types = path.join(dir, 'types', 'mason')
    const cli = path.join(dir, 'npm', 'mason-cli')
    assert.deepEqual(
      builds.map((call) => [call.cwd, call.args.join(' ')]),
      [types, cli, dir].flatMap((cwd) => [
        [cwd, 'ci --no-audit --no-fund'],
        [cwd, 'run build'],
      ]),
    )
    for (const cwd of [types, cli, dir])
      assert.equal(
        readFileSync(path.join(cwd, 'built-cwd.txt'), 'utf8'),
        cwd,
        `${cwd}'s build ran there`,
      )
    // The CLI's build saw the types' build output through its file: link.
    assert(
      existsSync(
        path.join(
          cli,
          'node_modules',
          '@edge.app',
          'mason-types',
          'dist',
          'testing',
          'esm',
          'index.js',
        ),
      ),
    )
    const stage = path.join(out, 'stage')
    for (const name of readdirSync(stage)) {
      const staged = path.join(stage, name)
      assert(!existsSync(path.join(staged, 'node_modules')), name)
      assert(!existsSync(path.join(staged, 'src', 'index.ts')), name)
      assert(!existsSync(path.join(staged, 'test')), name)
      const manifest = JSON.parse(
        readFileSync(path.join(staged, 'package.json'), 'utf8'),
      ) as Record<string, unknown>
      assert.equal(manifest.scripts, undefined, name)
    }
    // npm pack ran in the stage with no scripts (the fakes' prepack fails).
    for (const call of calls.filter((c) => c.args[0] === 'pack')) {
      assert(call.cwd.startsWith(stage), call.cwd)
      assert(call.args.includes('--ignore-scripts'))
    }
  })

  it('leaves the tracked files unchanged', async () => {
    const status = await run('git', ['status', '--porcelain'], { cwd: dir })
    assert.equal(status.stdout, '')
  })

  it('builds the Go binaries for the chosen platforms when none are given, and stops at an unbuilt package', async () => {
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
      ['./cmd/mason', './cmd/mason-engine'],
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
            'darwin-arm64,linux-x64',
            '--platform',
            'linux-arm64',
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
    assert.deepEqual(seen[0]!.platforms, [
      'darwin-arm64',
      'linux-x64',
      'linux-arm64',
    ])
    assert.equal(seen[0]!.binaries, path.resolve('bins'))
    assert.equal(await quiet(() => npmPackMain(['--out', 'o'], dir, pack)), 0)
    assert.equal(seen[1]!.platforms, undefined)
    assert.equal(seen[1]!.version, undefined)
    assert.equal(seen[1]!.binaries, undefined)
    await assert.rejects(
      npmPackMain(['--out', 'o', '--platform', 'windows-x64'], dir, pack),
      /Unknown platform windows-x64/,
    )
  })
})
