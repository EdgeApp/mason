import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import './cloneRoot.mjs'
import * as client from '../dist/esm/index.js'

const { binaryPath, BUNDLED_TARGETS, isMasonError, Mason, PACKAGE_NAME } =
  client
const target = `${process.platform}-${process.arch}`
const bundles = BUNDLED_TARGETS.includes(target)
const launcher = fileURLToPath(new URL('../bin/mason.js', import.meta.url))

/** A scratch directory, the cwd and argv[1] inside it, PATH only it, and no MASON_CLI_BIN, all restored after. */
function scratch(t, prefix) {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)))
  const cwd = process.cwd()
  const entry = process.argv[1]
  const old = {
    path: process.env.PATH,
    bin: process.env.MASON_CLI_BIN,
    home: process.env.MASON_DAEMON_HOME,
  }
  t.after(() => {
    process.argv[1] = entry
    process.chdir(cwd)
    process.env.PATH = old.path
    for (const [key, value] of [
      ['MASON_CLI_BIN', old.bin],
      ['MASON_DAEMON_HOME', old.home],
    ]) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    fs.rmSync(tmp, { recursive: true, force: true })
  })
  process.argv[1] = path.join(tmp, 'entry.js')
  process.chdir(tmp)
  process.env.PATH = tmp
  delete process.env.MASON_CLI_BIN
  return tmp
}

/**
 * Installs a fake @edge.app/mason under <dir>/node_modules, its manifest
 * exporting ./package.json as the real one does, with this script as
 * bin/mason-<target>. Returns the binary's path.
 */
function installed(dir, script, mode = 0o755) {
  const root = path.join(dir, 'node_modules', PACKAGE_NAME)
  fs.mkdirSync(path.join(root, 'bin'), { recursive: true })
  fs.writeFileSync(
    path.join(root, 'package.json'),
    JSON.stringify({
      name: PACKAGE_NAME,
      exports: { './package.json': './package.json' },
    }),
  )
  const bin = path.join(root, 'bin', `mason-${target}`)
  fs.writeFileSync(bin, script, { mode })
  return bin
}

/** Pretends to run on another architecture until the test ends. */
function onArch(t, arch) {
  const real = Object.getOwnPropertyDescriptor(process, 'arch')
  Object.defineProperty(process, 'arch', { ...real, value: arch })
  t.after(() => Object.defineProperty(process, 'arch', real))
}

test('the package bundles mason for darwin-arm64 and linux-x64 only, and exports no per-platform package map', () => {
  assert.deepEqual([...BUNDLED_TARGETS], ['darwin-arm64', 'linux-x64'])
  assert.equal(PACKAGE_NAME, '@edge.app/mason')
  assert.equal('PACKAGE_BY_TARGET' in client, false)
  assert.equal('hubBinary' in client, false)
})

test('binaryPath resolves MASON_CLI_BIN, the bundled binary and PATH in order', (t) => {
  if (!bundles) return t.skip(`nothing is bundled for ${target}`)
  const tmp = scratch(t, 'mason-binary-')
  const bin = path.join(tmp, 'mason')
  const override = path.join(tmp, 'override')
  assert.throws(
    () => binaryPath(),
    (e) =>
      isMasonError(e, 'DAEMON_UNAVAILABLE') &&
      e.message.includes(`bin/mason-${target} is missing`) &&
      /MASON_CLI_BIN/.test(e.message),
  )
  fs.writeFileSync(bin, '', { mode: 0o755 })
  assert.equal(binaryPath(), bin)
  const bundled = installed(tmp, '')
  assert.equal(binaryPath(), bundled)
  process.env.MASON_CLI_BIN = override
  assert.throws(() => binaryPath(), /MASON_CLI_BIN/)
  fs.writeFileSync(override, '', { mode: 0o755 })
  assert.equal(binaryPath(), override)
  assert.equal(binaryPath(bin), bin)
})

test('binaryPath passes over a bundled file that is not executable', (t) => {
  if (!bundles) return t.skip(`nothing is bundled for ${target}`)
  const tmp = scratch(t, 'mason-noexec-')
  installed(tmp, '', 0o644)
  const bin = path.join(tmp, 'mason')
  fs.writeFileSync(bin, '', { mode: 0o755 })
  assert.equal(binaryPath(), bin)
})

test('binaryPath finds the bundled binary from a symlinked argv[1] when the cwd has none', (t) => {
  if (!bundles) return t.skip(`nothing is bundled for ${target}`)
  const tmp = scratch(t, 'mason-global-')
  // <prefix>/bin/mason → <prefix>/lib/node_modules/@edge.app/mason/bin/mason.js
  const lib = path.join(tmp, 'lib')
  const bundled = installed(lib, '')
  const entry = path.join(lib, 'node_modules', PACKAGE_NAME, 'bin', 'mason.js')
  fs.writeFileSync(entry, '')
  fs.mkdirSync(path.join(tmp, 'bin'))
  fs.symlinkSync(entry, path.join(tmp, 'bin', 'mason'))
  const elsewhere = path.join(tmp, 'elsewhere')
  fs.mkdirSync(elsewhere)
  process.chdir(elsewhere)
  process.argv[1] = path.join(tmp, 'bin', 'mason')
  assert.equal(binaryPath(), bundled)
})

test("binaryPath prefers the entry script's package to the one the cwd reaches", (t) => {
  if (!bundles) return t.skip(`nothing is bundled for ${target}`)
  const tmp = scratch(t, 'mason-entry-first-')
  // A global mason run inside a project that installs another version.
  const global = path.join(tmp, 'global')
  const own = installed(global, '')
  const entry = path.join(
    global,
    'node_modules',
    PACKAGE_NAME,
    'bin',
    'mason.js',
  )
  fs.writeFileSync(entry, '')
  const project = path.join(tmp, 'project')
  const other = installed(project, '')
  process.chdir(project)
  process.argv[1] = entry
  assert.equal(binaryPath(), own)
  // With no package reachable from the entry, the cwd's is used.
  process.argv[1] = path.join(tmp, 'entry.js')
  assert.equal(binaryPath(), other)
})

test("pathBinary passes over another copy's bin/mason.js on PATH", (t) => {
  const tmp = scratch(t, 'mason-launchers-')
  onArch(t, 'mips')
  // Another install's launcher, linked onto PATH as npm does.
  const launcherDir = path.join(tmp, 'other', 'bin')
  fs.mkdirSync(launcherDir, { recursive: true })
  const other = path.join(launcherDir, 'mason.js')
  fs.writeFileSync(other, '', { mode: 0o755 })
  const linkDir = path.join(tmp, 'links')
  fs.mkdirSync(linkDir)
  fs.symlinkSync(other, path.join(linkDir, 'mason'))
  const realDir = path.join(tmp, 'real')
  fs.mkdirSync(realDir)
  const real = path.join(realDir, 'mason')
  fs.writeFileSync(real, '', { mode: 0o755 })
  process.env.PATH = [linkDir, realDir].join(path.delimiter)
  assert.equal(binaryPath(), real)
  process.env.PATH = linkDir
  assert.throws(
    () => binaryPath(),
    (e) => isMasonError(e, 'DAEMON_UNAVAILABLE'),
  )
})

test('on a platform with no bundled binary and nothing on PATH, binaryPath names both platforms and MASON_CLI_BIN', (t) => {
  const tmp = scratch(t, 'mason-ia32-')
  onArch(t, 'ia32')
  // Even a bundled file of that name is not looked for.
  installed(tmp, '')
  assert.throws(
    () => binaryPath(),
    (e) =>
      isMasonError(e, 'DAEMON_UNAVAILABLE') &&
      e.message.includes('darwin-arm64 and linux-x64 only') &&
      e.message.includes(`not ${process.platform}-ia32`) &&
      e.message.includes('go build -o mason ./cmd/mason') &&
      /MASON_CLI_BIN/.test(e.message),
  )
  const bin = path.join(tmp, 'mason')
  fs.writeFileSync(bin, '', { mode: 0o755 })
  assert.equal(binaryPath(), bin)
})

test('Mason.connect() spawns the bundled mason as `mason daemon serve` in MASON_DAEMON_HOME', async (t) => {
  if (!bundles) return t.skip(`nothing is bundled for ${target}`)
  const tmp = scratch(t, 'mason-spawn-')
  const record = path.join(tmp, 'spawned.txt')
  // The fake daemon records its argv and home, then exits without serving.
  installed(
    tmp,
    `#!/bin/sh\nprintf '%s\\n' "$*" "$MASON_DAEMON_HOME" > '${record}'\nexit 1\n`,
  )
  const home = path.join(tmp, 'home')
  process.env.MASON_DAEMON_HOME = home
  await assert.rejects(
    () => Mason.connect({ daemon: 'spawned', startTimeout: 5000 }),
    (e) => isMasonError(e, 'DAEMON_UNAVAILABLE'),
  )
  assert.deepEqual(fs.readFileSync(record, 'utf8').split('\n'), [
    'daemon serve --daemon spawned',
    home,
    '',
  ])
  assert.ok(fs.existsSync(path.join(home, 'run', 'spawned', 'startup.log')))
})

test('Mason.connect() with no bundled binary and no mason on PATH throws DAEMON_UNAVAILABLE', async (t) => {
  const tmp = scratch(t, 'mason-none-')
  process.env.MASON_DAEMON_HOME = path.join(tmp, 'home')
  await assert.rejects(
    () => Mason.connect({ daemon: 'none' }),
    (e) =>
      isMasonError(e, 'DAEMON_UNAVAILABLE') && /MASON_CLI_BIN/.test(e.message),
  )
})

test('bin/mason.js runs MASON_CLI_BIN, then the bundled binary, then PATH, passing the exit code and signal through', (t) => {
  const tmp = scratch(t, 'mason-launcher-')
  const run = (env, args = []) =>
    spawnSync(process.execPath, [launcher, ...args], {
      cwd: tmp,
      env: { PATH: tmp, ...env },
      encoding: 'utf8',
    })
  const fake = (file, name) => {
    fs.writeFileSync(
      file,
      `#!/bin/sh\necho "${name} $*"\ncase "$1" in exit) exit "$2";; kill) kill -"$2" $$;; esac\n`,
      { mode: 0o755 },
    )
    return file
  }
  const none = run({})
  assert.equal(none.status, 3)
  assert.match(none.stderr, /^mason: .*MASON_CLI_BIN/)

  fake(path.join(tmp, 'mason'), 'path')
  assert.equal(run({}, ['--version']).stdout, 'path --version\n')
  // MASON_BIN, install.sh's link directory, is never a binary to run.
  fs.mkdirSync(path.join(tmp, 'linkdir'))
  assert.equal(
    run({ MASON_BIN: path.join(tmp, 'linkdir') }, ['x']).stdout,
    'path x\n',
  )
  if (bundles) {
    installed(
      tmp,
      fs.readFileSync(path.join(tmp, 'mason'), 'utf8').replace('path', 'pkg'),
    )
    assert.equal(run({}, ['x']).stdout, 'pkg x\n')
  }
  const override = fake(path.join(tmp, 'override'), 'override')
  const chosen = run({ MASON_CLI_BIN: override }, ['exit', '7'])
  assert.equal(chosen.stdout, 'override exit 7\n')
  assert.equal(chosen.status, 7)
  const killed = run({ MASON_CLI_BIN: override }, ['kill', 'TERM'])
  assert.equal(killed.status, 128 + os.constants.signals.SIGTERM)
  const broken = run({ MASON_CLI_BIN: path.join(tmp, 'missing') })
  assert.equal(broken.status, 3)
  assert.match(broken.stderr, /MASON_CLI_BIN .*missing is not an executable/)
})

test('bin/mason.js runs the binary with argv0 mason', (t) => {
  const tmp = scratch(t, 'mason-argv0-')
  // sh -c reports its own argv[0] as $0, so it shows what the child saw.
  const result = spawnSync(
    process.execPath,
    [launcher, '-c', 'printf "%s\\n" "$0"'],
    {
      cwd: tmp,
      env: { PATH: tmp, MASON_CLI_BIN: '/bin/sh' },
      encoding: 'utf8',
    },
  )
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout, 'mason\n')
})

test('bin/mason.js names itself and its caller to the binary', (t) => {
  const tmp = scratch(t, 'mason-caller-')
  const result = spawnSync(
    process.execPath,
    [launcher, '-c', 'printf "%s %s" "$PPID" "$MASON_LAUNCHER"'],
    {
      cwd: tmp,
      env: { PATH: tmp, MASON_CLI_BIN: '/bin/sh' },
      encoding: 'utf8',
    },
  )
  assert.equal(result.status, 0, result.stderr)
  const [parent, named] = result.stdout.split(' ')
  assert.equal(named, `${parent}:${process.pid}`)
})
