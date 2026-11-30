import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import * as client from '../dist/esm/index.js'

const { binaryPath, isMasonError, Mason, PACKAGE_BY_TARGET } = client
const target = `${process.platform}-${process.arch}`
const pkg = PACKAGE_BY_TARGET[target]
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

/** Installs a fake platform package under <dir>/node_modules with this script as bin/mason. */
function platformPackage(dir, script) {
  const root = path.join(dir, 'node_modules', pkg)
  fs.mkdirSync(path.join(root, 'bin'), { recursive: true })
  fs.writeFileSync(
    path.join(root, 'package.json'),
    JSON.stringify({ name: pkg }),
  )
  const bin = path.join(root, 'bin', 'mason')
  fs.writeFileSync(bin, script, { mode: 0o755 })
  return bin
}

test('the platform packages are @edge.app/mason-cli-<os>-<arch>, and there is no hubBinary', () => {
  assert.deepEqual(PACKAGE_BY_TARGET, {
    'darwin-arm64': '@edge.app/mason-cli-darwin-arm64',
    'darwin-x64': '@edge.app/mason-cli-darwin-x64',
    'linux-arm64': '@edge.app/mason-cli-linux-arm64',
    'linux-x64': '@edge.app/mason-cli-linux-x64',
  })
  assert.equal('hubBinary' in client, false)
})

test('binaryPath resolves MASON_CLI_BIN, the platform package and PATH in order', (t) => {
  const tmp = scratch(t, 'mason-binary-')
  const bin = path.join(tmp, 'mason')
  const override = path.join(tmp, 'override')
  assert.throws(
    () => binaryPath(),
    (e) =>
      isMasonError(e, 'DAEMON_UNAVAILABLE') && /MASON_CLI_BIN/.test(e.message),
  )
  fs.writeFileSync(bin, '', { mode: 0o755 })
  assert.equal(binaryPath(), bin)
  if (pkg) {
    const bundled = platformPackage(tmp, '')
    assert.equal(binaryPath(), bundled)
  }
  process.env.MASON_CLI_BIN = override
  assert.throws(() => binaryPath(), /MASON_CLI_BIN/)
  fs.writeFileSync(override, '', { mode: 0o755 })
  assert.equal(binaryPath(), override)
  assert.equal(binaryPath(bin), bin)
})

test('Mason.connect() spawns the platform package mason as `mason daemon serve` in MASON_DAEMON_HOME', async (t) => {
  if (!pkg) return t.skip(`no platform package for ${target}`)
  const tmp = scratch(t, 'mason-spawn-')
  const record = path.join(tmp, 'spawned.txt')
  // The fake daemon records its argv and home, then exits without serving.
  platformPackage(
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

test('Mason.connect() with no platform package and no mason on PATH throws DAEMON_UNAVAILABLE', async (t) => {
  const tmp = scratch(t, 'mason-none-')
  process.env.MASON_DAEMON_HOME = path.join(tmp, 'home')
  await assert.rejects(
    () => Mason.connect({ daemon: 'none' }),
    (e) =>
      isMasonError(e, 'DAEMON_UNAVAILABLE') && /MASON_CLI_BIN/.test(e.message),
  )
})

test('bin/mason.js runs MASON_CLI_BIN, then the platform package, then PATH, passing the exit code and signal through', (t) => {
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
  if (pkg) {
    platformPackage(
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
