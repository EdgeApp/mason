import assert from 'node:assert/strict'
import {
  spawn as spawnProcess,
  type ChildProcess,
  type SpawnOptions,
} from 'node:child_process'
import { EventEmitter, once } from 'node:events'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { createServer, type Server } from 'node:http'
import { homedir, hostname } from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { beforeEach, describe, it } from 'mocha'
import { Agent, fetch } from 'undici'
import { asNodeInfo, type NodeInfo } from '../shared/api/node.js'
import { cluster } from '../test/cluster.js'
import {
  addFakeAuditRecords,
  setFakeAuditSpool,
  FAKE_ENGINE_VERSION,
  fakeAdminRequests,
  fakeAuditAcks,
  fakeEngineBinary,
  fakeEngineLogLimits,
  fakeEngineRunsAs,
  fakeEngineStarts,
  scriptEngineEvents,
  type FakeAdminRequest,
  setFakeAuditMode,
} from '../test/fakeEngine.js'
import { FakeOpenSearch } from '../test/fakeOpenSearch.js'
import { localOperator } from '../master/roles.js'
import { parseRoleCommand } from './args.js'
import { controlSocketPath } from './control.js'
import { meshRelaySocket } from './mesh.js'
import {
  ENGINE_ENV,
  EngineSupervisor,
  FAILED_EXIT_MS,
  KILL_AFTER_MS,
  engineHome,
  engineInfo,
  enginePaths,
  findEngine,
  restartDelay,
  nodeName,
  type EngineClock,
  type EngineEvent,
  type EngineOptions,
  type EngineSpawn,
} from './engine.js'
import { engineLine, nodeMain, type MainIO } from './main.js'
import { defaultPorts, startNode, type RunningNode } from './serve.js'
import { isolatedEngineEnv } from '../test/cluster.js'
import type { ServiceSystem } from './service.js'

let root: string
const insecure = new Agent({ connect: { rejectUnauthorized: false } })

/** Timers that run only when the test moves the clock. */
class FakeClock implements EngineClock {
  time = 0
  private timers: Array<{ at: number; run: () => void; id: number }> = []
  private next = 1
  now(): number {
    return this.time
  }
  setTimeout(run: () => void, ms: number): unknown {
    const id = this.next++
    this.timers.push({ at: this.time + ms, run, id })
    return id
  }
  clearTimeout(handle: unknown): void {
    this.timers = this.timers.filter((timer) => timer.id !== handle)
  }
  /** The waits pending, soonest first, relative to now. */
  pending(): number[] {
    return this.timers
      .map((timer) => timer.at - this.time)
      .sort((a, b) => a - b)
  }
  advance(ms: number): void {
    const end = this.time + ms
    for (;;) {
      const due = this.timers
        .filter((timer) => timer.at <= end)
        .sort((a, b) => a.at - b.at || a.id - b.id)[0]
      if (due == null) break
      this.timers = this.timers.filter((timer) => timer !== due)
      this.time = due.at
      due.run()
    }
    this.time = end
  }
}

/** A child process the test drives: it records kills and exits when told. */
class FakeChild extends EventEmitter {
  stdin = new PassThrough()
  stdout = new PassThrough()
  stderr = new PassThrough()
  exitCode: number | null = null
  signalCode: NodeJS.Signals | null = null
  kills: string[] = []
  constructor(
    readonly pid: number | undefined,
    readonly args: readonly string[],
    readonly options: SpawnOptions,
    private readonly onKill?: (signal: string, child: FakeChild) => void,
  ) {
    super()
  }
  kill(signal: NodeJS.Signals = 'SIGTERM'): boolean {
    this.kills.push(signal)
    this.onKill?.(signal, this)
    return true
  }
  line(text: string): void {
    this.stdout.write(text + '\n')
  }
  exit(code: number | null, signal: NodeJS.Signals | null = null): void {
    this.exitCode = code
    this.signalCode = signal
    this.emit('exit', code, signal)
    // As a process does, 'close' follows once its streams are done.
    setImmediate(() => this.emit('close', code, signal))
  }
}

/**
 * A spawn that hands out fake children: `--version` answers at once, and
 * by default a child ends on any signal.
 */
function fakeSpawn(
  onKill: (signal: string, child: FakeChild) => void = (signal, child) =>
    setImmediate(() => child.exit(null, signal as NodeJS.Signals)),
): EngineSpawn & { children: FakeChild[]; versions: number } {
  let pid = 1000
  const children: FakeChild[] = []
  const spawn = ((
    _command: string,
    args: readonly string[],
    options: SpawnOptions,
  ) => {
    const child = new FakeChild(pid++, args, options, onKill)
    if (args[0] === '--version') {
      spawn.versions++
      setImmediate(() => {
        child.stdout.end('mason-engine version 4.0.0\nmore\n')
        child.exit(0)
      })
    } else children.push(child)
    return child as unknown as ChildProcess
  }) as EngineSpawn & { children: FakeChild[]; versions: number }
  spawn.children = children
  spawn.versions = 0
  return spawn
}

const until = async <T>(
  check: () => T | undefined | false,
  ms = 10000,
  label = 'condition',
): Promise<T> => {
  const deadline = Date.now() + ms
  for (;;) {
    const value = check()
    if (value !== undefined && value !== false) return value
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

const tick = (): Promise<void> =>
  new Promise((resolve) => setImmediate(resolve))

/** A supervisor over `<root>/<name>` with a log it keeps. */
function supervisor(
  name: string,
  options: EngineOptions,
): { engine: EngineSupervisor; lines: string[]; dir: string } {
  const dir = path.join(root, name)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const lines: string[] = []
  const engine = new EngineSupervisor(
    dir,
    { home: path.join(root, `${name}-home`), ...options },
    (line) => lines.push(line),
  )
  return { engine, lines, dir }
}

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/** A MainIO that records output and stops when told to. */
function roleIO(extra: Partial<MainIO> = {}): MainIO & {
  lines: string[]
  errors: string[]
  stop: () => void
  node: Promise<RunningNode>
} {
  let stop!: () => void
  const stopping = new Promise<void>((resolve) => (stop = resolve))
  let started!: (node: RunningNode) => void
  const node = new Promise<RunningNode>((resolve) => (started = resolve))
  const lines: string[] = []
  const errors: string[] = []
  return {
    lines,
    errors,
    stop,
    node,
    out: (line) => lines.push(line),
    err: (line) => errors.push(line),
    system: (): ServiceSystem => {
      throw new Error('No system in tests')
    },
    stopped: () => stopping,
    program: () => ['/usr/bin/node', '/opt/mason/lib/cli.js'],
    started,
    ...extra,
  }
}

describe('mason-engine supervision', function () {
  this.timeout(60000)

  beforeEach(() => {
    root = mkdtempSync(
      path.join(realpathSync(process.env.MASON_TEST_ROOT!), 'engine-'),
    )
  })

  describe('lookup', () => {
    const exe = (file: string): string => {
      mkdirSync(path.dirname(file), { recursive: true })
      writeFileSync(file, '#!/bin/sh\n')
      chmodSync(file, 0o755)
      return file
    }

    it('takes MASON_ENGINE_BIN, then the release, then the checkout, and never an npm package', () => {
      const app = path.join(root, 'app')
      mkdirSync(app, { recursive: true })
      writeFileSync(path.join(app, 'package.json'), '{"name":"app"}\n')
      assert.deepEqual(findEngine({}, app), {
        found: false,
        message:
          'mason-engine not found (set MASON_ENGINE_BIN, or run make engine-build)',
      })
      // The retired npm platform package is not consulted, even with its binary.
      const pkg = path.join(
        app,
        'node_modules',
        '@edge.app',
        `mason-${process.platform}-${process.arch}`,
      )
      mkdirSync(pkg, { recursive: true })
      writeFileSync(
        path.join(pkg, 'package.json'),
        JSON.stringify({ name: `@edge.app/mason-${process.platform}` }),
      )
      exe(path.join(pkg, 'bin', 'mason-engine'))
      assert.equal(findEngine({}, app).found, false)
      const checkout = exe(
        path.join(app, 'dist', 'engine', 'bin', 'mason-engine'),
      )
      assert.deepEqual(findEngine({}, app), { found: true, binary: checkout })
      const release = exe(path.join(app, 'bin', 'mason-engine'))
      assert.deepEqual(findEngine({}, app), { found: true, binary: release })
      const set = exe(path.join(root, 'elsewhere', 'mason-engine'))
      assert.deepEqual(findEngine({ MASON_ENGINE_BIN: set }, app), {
        found: true,
        binary: set,
      })
      // An empty MASON_ENGINE_BIN is unset.
      assert.deepEqual(findEngine({ MASON_ENGINE_BIN: '' }, app), {
        found: true,
        binary: release,
      })
      // Not executable, or a directory: not the engine.
      const plain = path.join(root, 'plain')
      writeFileSync(plain, '')
      for (const bad of [plain, root])
        assert.deepEqual(findEngine({ MASON_ENGINE_BIN: bad }, app), {
          found: false,
          message: `mason-engine not found at ${bad} (MASON_ENGINE_BIN)`,
        })
    })

    it('says once that a set MASON_ENGINE_BIN is missing, spawns nothing, and the node still runs', async () => {
      const app = path.join(root, 'app')
      exe(path.join(app, 'dist', 'engine', 'bin', 'mason-engine'))
      const spawn = fakeSpawn()
      const lines: string[] = []
      const set = path.join(root, 'none', 'mason-engine')
      const node = await startNode(
        {
          role: 'master',
          data: path.join(root, 'master'),
          port: 0,
          listen: '127.0.0.1',
          engine: {
            env: isolatedEngineEnv(root, 'master', { MASON_ENGINE_BIN: set }),
            appRoot: app,
            spawn,
          },
        },
        (line) => lines.push(line),
      )
      try {
        assert.deepEqual(
          lines.filter((line) => line.startsWith('engine:')),
          [`engine: mason-engine not found at ${set} (MASON_ENGINE_BIN)`],
        )
        assert.equal(spawn.children.length + spawn.versions, 0)
        assert.equal(node.status().engine?.state, 'missing')
        const info = await fetch(
          node.web!.url.replace(/\/\/[^:]+:/, '//127.0.0.1:') + '/api/v2/node',
          { dispatcher: insecure },
        )
        assert.equal(info.status, 200)
        assert.deepEqual(((await info.json()) as NodeInfo).engine, {
          state: 'missing',
          restarts: 0,
        })
      } finally {
        await node.close()
      }
      assert.equal(node.engine?.status().state, 'missing')
    })

    it('finds nothing in an empty application root', () => {
      const { engine, lines } = supervisor('empty', {
        env: {},
        appRoot: path.join(root, 'nothing'),
      })
      engine.start()
      assert.equal(engine.status().state, 'missing')
      assert.deepEqual(lines, [
        'engine: mason-engine not found (set MASON_ENGINE_BIN, or run make engine-build)',
      ])
    })
  })

  describe('spawn', () => {
    it('runs serve with the home, both sockets, the key, the name and only the listed environment', async () => {
      const spawn = fakeSpawn()
      const clock = new FakeClock()
      const env: NodeJS.ProcessEnv = {
        PATH: '/usr/bin:/bin',
        HOME: '/home/node-user',
        MASON_DAEMON_HOME: path.join(root, 'daemon-home'),
        MASON_API_KEY: 'secret-key',
        GITHUB_TOKEN: 'secret-token',
        // WebDriverAgent's team comes from the master's configuration.
        MAESTRO_TEAM_ID: 'ABCDE12345',
        MAESTRO_D_MOCK_DEVICES: 'mock-1,mock-2',
        MASON_ENGINE_DISCOVERY: 'mock',
        // Device Farm's fake and its short timings reach the engine; an AWS key never does.
        MAESTRO_D_DEVICEFARM_ENDPOINT: 'http://127.0.0.1:19710',
        MAESTRO_D_TEST_FAST_CLOUD: '1',
        // The preparation timing overrides reach it too.
        MASON_ENGINE_ADDRESS_STALE_SEC: '120',
        MASON_ENGINE_PREPARE_RETRY_SEC: '60',
        // So does the code-sign copies' directory of a test.
        MAESTRO_D_CODE_SIGN_CLONE_ROOT: '/scratch/clones',
        AWS_ACCESS_KEY_ID: 'AKIAIOSFODNN7EXAMPLE',
        AWS_SECRET_ACCESS_KEY: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
      }
      const dir = path.join(root, 'spawned')
      mkdirSync(dir, { mode: 0o700 })
      const lines: string[] = []
      const engine = new EngineSupervisor(
        dir,
        {
          binary: '/opt/mason-engine',
          spawn,
          env,
          clock,
          random: (): number => 0.5,
        },
        (line) => lines.push(line),
      )
      engine.start()
      const child = spawn.children[0]!
      const paths = enginePaths(dir)
      assert.deepEqual(child.args, [
        'serve',
        '--home',
        path.join(root, 'daemon-home'),
        '--admin-socket',
        paths.admin,
        '--front-socket',
        paths.front,
        '--principal-key-file',
        path.join(dir, 'engine', 'principal.key'),
        '--name',
        nodeName(),
        '--exit-with-stdin',
        '--mesh-relay-socket',
        meshRelaySocket(dir),
      ])
      // It shares only what config.json lists: no --share-local.
      assert(!child.args.includes('--share-local'))
      assert.equal(paths.admin, controlSocketPath(paths.dir, 'admin'))
      assert.equal(paths.front, controlSocketPath(paths.dir, 'front'))
      assert.deepEqual(child.options.stdio, ['pipe', 'pipe', 'pipe'])
      assert.deepEqual(child.options.env, {
        PATH: '/usr/bin:/bin',
        HOME: '/home/node-user',
        MAESTRO_D_MOCK_DEVICES: 'mock-1,mock-2',
        MASON_ENGINE_DISCOVERY: 'mock',
        MAESTRO_D_DEVICEFARM_ENDPOINT: 'http://127.0.0.1:19710',
        MAESTRO_D_TEST_FAST_CLOUD: '1',
        MASON_ENGINE_ADDRESS_STALE_SEC: '120',
        MASON_ENGINE_PREPARE_RETRY_SEC: '60',
        MAESTRO_D_CODE_SIGN_CLONE_ROOT: '/scratch/clones',
      })
      for (const name of Object.keys(child.options.env!))
        assert((ENGINE_ENV as readonly string[]).includes(name))
      // The key: 32 bytes, 0600, in a 0700 directory, never in the log.
      const key = readFileSync(paths.key)
      assert.equal(key.length, 32)
      assert.equal(statSync(paths.key).mode & 0o777, 0o600)
      assert.equal(statSync(paths.dir).mode & 0o777, 0o700)
      child.line(
        `READY socket=${paths.admin} front=${paths.front} pid=${child.pid}`,
      )
      await until(() => engine.status().state === 'running', 2000, 'running')
      assert(!existsSync(paths.key), 'the key file goes after READY')
      assert.deepEqual(engine.principalKey(), key)
      await until(() => engine.status().version, 2000, 'version')
      assert.deepEqual(engine.status(), {
        state: 'running',
        pid: child.pid,
        version: '4.0.0',
        restarts: 0,
      })
      // A restart gets a new key, and the version is read once per binary.
      child.exit(1)
      assert.equal(engine.principalKey(), undefined)
      assert.equal(engine.status().state, 'restarting')
      assert.deepEqual(clock.pending(), [1000])
      clock.advance(1000)
      assert.equal(spawn.children.length, 2)
      const second = readFileSync(paths.key)
      assert.notDeepEqual(second, key)
      assert.equal(spawn.versions, 1)
      await engine.stop()
      for (const text of [key, second])
        for (const encoding of ['hex', 'base64', 'base64url'] as const)
          assert(
            !lines.some((line) => line.includes(text.toString(encoding))),
            'no key in the log',
          )
    })

    it('names the node from its host name as the Go engine does, so a mixed-case host still matches its own ids', () => {
      const fixture = JSON.parse(
        readFileSync('engine/pkg/masonengine/testdata/nodenames.json', 'utf8'),
      ) as { names: Array<{ host: string; name: string }> }
      assert.ok(fixture.names.some(({ host }) => host !== host.toLowerCase()))
      for (const { host, name } of fixture.names) {
        assert.equal(nodeName(host), name, host)
        assert.match(name, /^[a-z0-9-]{1,32}$/)
      }
      assert.equal(nodeName(), nodeName(hostname()))
    })

    it('takes the daemon home from MASON_DAEMON_HOME, else ~/.mason/daemon, and long data paths use the socket fallback', () => {
      assert.equal(engineHome({ MASON_DAEMON_HOME: '/d' }), '/d')
      assert.equal(
        engineHome({ MASON_DAEMON_HOME: '' }),
        path.join(homedir(), '.mason', 'daemon'),
      )
      assert.equal(engineHome({}), path.join(homedir(), '.mason', 'daemon'))
      const spawn = fakeSpawn()
      const long = path.join(root, 'x'.repeat(100))
      mkdirSync(long, { mode: 0o700 })
      const engine = new EngineSupervisor(
        long,
        { binary: '/opt/mason-engine', spawn, env: {} },
        () => undefined,
      )
      assert.equal(engine.home, path.join(homedir(), '.mason', 'daemon'))
      assert.equal(engine.name, nodeName())
      engine.start()
      const args = spawn.children[0]!.args
      const admin = args[args.indexOf('--admin-socket') + 1]!
      const front = args[args.indexOf('--front-socket') + 1]!
      assert.match(admin, /\/mason-control-\d+\/[0-9a-f]{24}-admin\.sock$/)
      assert.match(front, /\/mason-control-\d+\/[0-9a-f]{24}-front\.sock$/)
      assert.equal(statSync(path.dirname(admin)).mode & 0o777, 0o700)
      assert.equal(
        args[args.indexOf('--principal-key-file') + 1],
        path.join(long, 'engine', 'principal.key'),
      )
      void engine.stop()
    })

    it('reads the version a --version child writes after it has exited', async () => {
      const spawn: EngineSpawn = (_command, args, options) => {
        const child = new FakeChild(3000, args, options)
        if (args[0] === '--version')
          setImmediate(() => {
            // The exit comes first; the output and 'close' after it.
            child.stdout.on('end', () => child.emit('close', 0, null))
            child.emit('exit', 0, null)
            child.stdout.end('mason-engine version 4.0.1\n')
          })
        return child as unknown as ChildProcess
      }
      const { engine } = supervisor('late-version', {
        binary: '/opt/mason-engine',
        spawn,
      })
      engine.start()
      assert.equal(
        await until(() => engine.status().version, 2000, 'version'),
        '4.0.1',
      )
      void engine.stop()
    })

    it('restarts when the spawn itself throws, or the program cannot run', async () => {
      const clock = new FakeClock()
      let throws = true
      const children: FakeChild[] = []
      const spawn: EngineSpawn = (_command, args, options) => {
        if (args[0] === '--version') throw new Error('no version')
        if (throws) throw new Error('spawn EACCES')
        const child = new FakeChild(undefined, args, options)
        children.push(child)
        return child as unknown as ChildProcess
      }
      const { engine, lines } = supervisor('throws', {
        binary: '/opt/mason-engine',
        spawn,
        clock,
        random: () => 0.5,
      })
      engine.start()
      assert.equal(engine.status().state, 'failed')
      assert(
        lines.includes(
          'engine: could not start /opt/mason-engine: spawn EACCES',
        ),
      )
      assert(lines.includes('engine: did not start; restarting in 1000 ms'))
      throws = false
      clock.advance(1000)
      // A child without a PID: the program could not run.
      children[0]!.emit('error', new Error('spawn ENOENT'))
      assert(lines.includes('engine: spawn ENOENT'))
      assert.equal(engine.status().state, 'failed')
      assert.equal(engine.status().lastExit, 'spawn ENOENT')
      assert(
        lines.includes('engine: exited (spawn ENOENT); restarting in 2000 ms'),
      )
      assert.deepEqual(clock.pending(), [2000])
      await engine.stop()
      assert.equal(engine.status().state, 'stopped')
      assert.deepEqual(clock.pending(), [])
    })

    it('says so when <data>/engine cannot be made, and tries again', async () => {
      const clock = new FakeClock()
      const spawn = fakeSpawn()
      const { engine, lines, dir } = supervisor('blocked', {
        binary: '/opt/mason-engine',
        spawn,
        clock,
        random: () => 0.5,
      })
      writeFileSync(path.join(dir, 'engine'), 'not a directory')
      engine.start()
      assert.equal(engine.status().state, 'failed')
      assert.match(lines[0]!, /^engine: could not prepare .*engine: /)
      assert.equal(spawn.children.length, 0)
      await engine.stop()
    })
  })

  describe('the cluster mesh', () => {
    it('U4.10 passes --mesh-relay-socket with meshRelaySocket(data) on every role: <data>/mesh/relay.sock, the /tmp fallback for a long data directory', () => {
      for (const role of ['master', 'worker', 'host'])
        for (const dir of [
          path.join(root, `relay-${role}`),
          path.join(root, `relay-${role}-${'x'.repeat(100)}`),
        ]) {
          mkdirSync(dir, { recursive: true, mode: 0o700 })
          const spawn = fakeSpawn()
          const engine = new EngineSupervisor(
            dir,
            {
              binary: '/opt/mason-engine',
              spawn,
              env: {},
              meshListen: '127.0.0.1:19390',
            },
            () => undefined,
          )
          engine.start()
          const args = spawn.children[0]!.args
          const socket = args[args.indexOf('--mesh-relay-socket') + 1]!
          assert.equal(socket, meshRelaySocket(dir))
          if (dir.length < 60)
            assert.equal(socket, path.join(dir, 'mesh', 'relay.sock'))
          else
            assert.match(
              socket,
              /\/mason-control-\d+\/[0-9a-f]{24}-relay\.sock$/,
            )
          void engine.stop()
        }
    })

    it('adds --mesh-listen and --mason-version; restartAs stops the engine and starts it at once under the new name, calling onReady at each READY', async () => {
      const spawn = fakeSpawn()
      const clock = new FakeClock()
      let ready = 0
      const { engine, lines } = supervisor('meshed', {
        binary: '/opt/mason-engine',
        spawn,
        clock,
        random: () => 0.5,
        name: 'alpha',
        meshListen: '127.0.0.1:19390',
        masonVersion: '2.1.0',
        onReady: (): void => {
          ready++
        },
      })
      // Without a running engine the next start takes the name.
      engine.restartAs('alpha')
      engine.start()
      const first = spawn.children[0]!
      assert.deepEqual(first.args.slice(-8), [
        'alpha',
        '--exit-with-stdin',
        '--mesh-listen',
        '127.0.0.1:19390',
        '--mesh-relay-socket',
        meshRelaySocket(path.join(root, 'meshed')),
        '--mason-version',
        '2.1.0',
      ])
      first.line('READY socket=a front=b pid=1')
      await until(() => engine.status().state === 'running')
      assert.equal(ready, 1)
      engine.restartAs('bravo')
      assert.equal(engine.name, 'bravo')
      // Not running under the new name until the next READY: the old
      // engine, stopping, is not it, and its key signs nothing more.
      assert.equal(engine.status().state, 'restarting')
      assert.equal(engine.principalKey(), undefined)
      assert.deepEqual(first.kills, ['SIGTERM'])
      await until(() => spawn.children.length === 2)
      const second = spawn.children[1]!
      assert.equal(second.args[second.args.indexOf('--name') + 1], 'bravo')
      // No backoff: started at once, counted as a restart.
      assert.deepEqual(
        clock.pending().filter((ms) => ms > 30_000),
        [],
      )
      assert.equal(engine.status().restarts, 1)
      second.line('READY socket=a front=b pid=2')
      await until(() => ready === 2)
      assert.equal(engine.status().state, 'running')
      assert(lines.includes('engine: restarting as bravo'))
      // The same name does nothing; with no child, only the name changes.
      engine.restartAs('bravo')
      assert.deepEqual(second.kills, [])
      await engine.stop()
      engine.restartAs('charlie')
      assert.equal(spawn.children.length, 2)
      assert.equal(engine.name, 'charlie')
    })

    it('an adb directory goes first on the engine PATH: set before a start it waits, set with a restart it restarts the engine once', async () => {
      const spawn = fakeSpawn()
      const clock = new FakeClock()
      const { engine, lines } = supervisor('adb', {
        binary: '/opt/mason-engine',
        spawn,
        clock,
        random: () => 0.5,
        env: { PATH: '/usr/bin:/bin', HOME: '/home/node-user' },
      })
      // Before the first start: the start takes it, nothing restarts.
      engine.setPathPrefix('/opt/adb', true)
      assert.equal(engine.pathFirst, '/opt/adb')
      engine.start()
      const first = spawn.children[0]!
      assert.equal(first.options.env!.PATH, '/opt/adb:/usr/bin:/bin')
      first.line('READY socket=a front=b pid=1')
      await until(() => engine.status().state === 'running')
      // The same directory does nothing; another restarts once, at once.
      engine.setPathPrefix('/opt/adb', true)
      assert.deepEqual(first.kills, [])
      engine.setPathPrefix('/srv/adb-stub', true)
      assert.deepEqual(first.kills, ['SIGTERM'])
      await until(() => spawn.children.length === 2)
      const second = spawn.children[1]!
      assert.equal(second.options.env!.PATH, '/srv/adb-stub:/usr/bin:/bin')
      assert.equal(engine.status().restarts, 1)
      assert(
        lines.includes('engine: restarting with /srv/adb-stub first on PATH'),
      )
      second.line('READY socket=a front=b pid=2')
      await until(() => engine.status().state === 'running')
      // Without a restart the next start takes it; none clears it.
      engine.setPathPrefix(undefined, false)
      assert.deepEqual(second.kills, [])
      assert.equal(engine.pathFirst, undefined)
      await engine.stop()
      // Stopped: a change restarts nothing.
      engine.setPathPrefix('/opt/adb', true)
      assert.equal(spawn.children.length, 2)
      // An environment with no PATH gets the directory alone.
      const { engine: bare } = supervisor('adb-bare', {
        binary: '/opt/mason-engine',
        spawn,
        clock,
        env: {},
      })
      bare.setPathPrefix('/opt/adb', false)
      bare.start()
      assert.equal(spawn.children[2]!.options.env!.PATH, '/opt/adb')
      await bare.stop()
    })

    it('a READY read after its engine exited leaves the next engine alone: its key stays and it is not counted as running', async () => {
      // The stopped engine's last line reaches masond after its exit.
      const spawn = fakeSpawn((_signal, child) => {
        child.exit(0)
        child.line('READY socket=a front=b pid=1')
      })
      let ready = 0
      const { engine, lines } = supervisor('late', {
        binary: '/opt/mason-engine',
        spawn,
        clock: new FakeClock(),
        random: () => 0.5,
        name: 'alpha',
        onReady: (): void => {
          ready++
        },
      })
      engine.start()
      engine.restartAs('bravo')
      await until(() => spawn.children.length === 2)
      await until(() => lines.includes('engine: READY socket=a front=b pid=1'))
      assert.equal(engine.status().state, 'starting')
      assert.equal(ready, 0)
      assert(existsSync(engine.paths.key), 'the new engine’s key is kept')
      spawn.children[1]!.line('READY socket=a front=b pid=2')
      await until(() => engine.status().state === 'running')
      assert.equal(ready, 1)
      await engine.stop()
    })

    it('events follows GET /v1/events?scope=local: after=0 for each engine process, Last-Event-ID within one, and nothing after its stop', async () => {
      const binary = fakeEngineBinary(path.join(root, 'bin'))
      const { engine } = supervisor('events', { binary })
      const home = path.join(root, 'events-home')
      const seen: EngineEvent[] = []
      const stop = engine.events((event) => seen.push(event))
      try {
        // A second follower that stops at once reads nothing.
        engine.events(() => assert.fail('a stopped follower read'))()
        engine.start()
        scriptEngineEvents(home, [
          {
            type: 'device.created',
            device: 'df-1',
            cloud: { provider: 'devicefarm', ref: 'arn:1' },
          },
          { drop: true },
          {
            type: 'device.released',
            device: 'df-1',
            cloud: { provider: 'devicefarm', ref: 'arn:1' },
          },
        ])
        await until(() => seen.length === 2, 10_000, 'both events')
        const pid = engine.status().pid!
        const reads = (): FakeAdminRequest[] =>
          fakeAdminRequests(home).filter((entry) =>
            entry.url.startsWith('/v1/events'),
          )
        assert.deepEqual(
          reads().map((entry) => [entry.url, entry.lastEventId, entry.pid]),
          [
            ['/v1/events?scope=local&after=0', undefined, pid],
            ['/v1/events?scope=local', '1', pid],
          ],
        )
        // The merged stream refuses a resume, as the engine's router does.
        const merged = await engine.admin('GET', '/v1/events?after=0')
        assert.equal(merged.status, 400)
        assert.match(
          merged.body,
          /the merged event stream of a hub cannot be resumed/,
        )
        // A new process starts at 1 again: read from after=0, the script again.
        process.kill(pid, 'SIGKILL')
        await until(() => seen.length === 4, 20_000, 'the replay')
        assert.deepEqual(
          seen.map((event) => event.type),
          [
            'device.created',
            'device.released',
            'device.created',
            'device.released',
          ],
        )
        assert(
          reads().some(
            (entry) =>
              entry.pid !== pid &&
              entry.url === '/v1/events?scope=local&after=0',
          ),
        )
        // Every read but the test's own merged request names the scope.
        for (const entry of reads())
          if (entry.url !== '/v1/events?after=0')
            assert.match(entry.url, /^\/v1\/events\?scope=local(&after=0)?$/)
        stop()
        scriptEngineEvents(home, [{ type: 'device.attached', device: 'm-1' }])
        await new Promise((resolve) => setTimeout(resolve, 300))
        assert.equal(seen.length, 4)
      } finally {
        await engine.stop()
      }
    })

    it('meshEvents follows the merged GET /v1/events with no scope and no resume, calls onOpen at each connect, and reads nothing after its stop', async () => {
      const binary = fakeEngineBinary(path.join(root, 'bin'))
      const { engine, lines } = supervisor('mesh-events', { binary })
      const home = path.join(root, 'mesh-events-home')
      const seen: EngineEvent[] = []
      let opens = 0
      const stop = engine.meshEvents(
        (event) => seen.push(event),
        () => {
          opens++
        },
      )
      try {
        // Before the engine runs, nothing connects.
        await new Promise((resolve) => setTimeout(resolve, 100))
        assert.equal(opens, 0)
        engine.start()
        scriptEngineEvents(home, [
          { type: 'lease.granted', device: 'browser-generic-1@web-1' },
          { drop: true },
          { type: 'lease.released', device: 'browser-generic-1@web-1' },
        ])
        // The drop ends the first stream; the next connects from now, and
        // the fake's merged stream sends its script from the start again.
        await until(() => seen.length === 3, 10_000, 'the events')
        assert.equal(opens, 2)
        assert.deepEqual(
          seen.map((event) => [event.type, event.device]),
          [
            ['lease.granted', 'browser-generic-1@web-1'],
            ['lease.granted', 'browser-generic-1@web-1'],
            ['lease.released', 'browser-generic-1@web-1'],
          ],
        )
        const reads = fakeAdminRequests(home).filter((entry) =>
          entry.url.startsWith('/v1/events'),
        )
        assert.deepEqual(
          reads.map((entry) => [entry.url, entry.lastEventId]),
          [
            ['/v1/events', undefined],
            ['/v1/events', undefined],
          ],
        )
        // A new engine process connects again, and says so.
        process.kill(engine.status().pid!, 'SIGKILL')
        await until(() => opens === 3, 20_000, 'the connect to the new engine')
        // An onOpen that throws is logged, and the stream still reads.
        const thrown: EngineEvent[] = []
        const stopThrown = engine.meshEvents(
          (event) => thrown.push(event),
          () => {
            throw new Error('the refresh failed')
          },
        )
        await until(() => thrown.length >= 2, 10_000, 'the throwing follower')
        assert(
          lines.includes(
            "engine: the event stream's open was not handled: the refresh failed",
          ),
          lines.join('\n'),
        )
        stopThrown()
        stop()
        const count = seen.length
        scriptEngineEvents(home, [
          { type: 'lease.granted', device: 'browser-generic-2@web-1' },
        ])
        await new Promise((resolve) => setTimeout(resolve, 300))
        assert.equal(seen.length, count)
      } finally {
        await engine.stop()
      }
    })

    it('admin sends a JSON body', async () => {
      const binary = fakeEngineBinary(path.join(root, 'bin'))
      const { engine } = supervisor('admin-body', { binary })
      engine.start()
      await until(() => engine.status().state === 'running')
      const answer = await engine.admin('PUT', '/v1/hub/cluster', {
        body: { name: 'x' },
      })
      assert.equal(answer.status, 200)
      await engine.stop()
    })

    it('--audit-dir names an owner-only directory, and the fake engine answers audit reads and acks as the engine does', async () => {
      const binary = fakeEngineBinary(path.join(root, 'bin'))
      const name = 'audited'
      const auditDir = path.join(root, name, 'engine', 'audit')
      const { engine } = supervisor(name, { binary, auditDir })
      engine.start()
      await until(() => engine.status().state === 'running')
      const home = path.join(root, `${name}-home`)
      const argv = fakeEngineStarts(home).at(-1)!.argv
      assert.deepEqual(argv.slice(-2), ['--audit-dir', auditDir])
      assert.equal(statSync(auditDir).mode & 0o777, 0o700)
      // With nothing spooled, a read waits, then answers none.
      const empty = await engine.admin('GET', '/v1/audit?after=0&wait=0')
      assert.equal(empty.status, 200)
      assert.deepEqual(JSON.parse(empty.body), {
        records: [],
        last: 0,
        spool: 'fakespool0000000',
      })
      setFakeAuditSpool(home, 's')
      addFakeAuditRecords(home, [
        { seq: 1, id: 's:1' },
        { seq: 2, id: 's:2' },
      ])
      const read = await engine.admin('GET', '/v1/audit?after=1&limit=5&wait=1')
      assert.deepEqual(JSON.parse(read.body), {
        records: [{ seq: 2, id: 's:2' }],
        last: 2,
        spool: 's',
      })
      const ack = await engine.admin('POST', '/v1/audit/ack', {
        body: { seq: 2 },
      })
      assert.deepEqual(JSON.parse(ack.body), { ok: true })
      assert.deepEqual(fakeAuditAcks(home), [2])
      setFakeAuditMode(home, '503')
      assert.equal((await engine.admin('GET', '/v1/audit')).status, 503)
      setFakeAuditMode(home, 'drop')
      await assert.rejects(engine.admin('GET', '/v1/audit'))
      setFakeAuditMode(home, undefined)
      assert.equal((await engine.admin('GET', '/v1/audit')).status, 200)
      await engine.stop()
    })

    it('--mesh-port parses and passes to an installed service; defaultPorts.mesh is 9330', () => {
      assert.equal(defaultPorts.mesh, 9330)
      const parsed = parseRoleCommand('worker', ['--mesh-port', '19391'])
      assert.equal(parsed.options.meshPort, 19391)
      assert.deepEqual(parsed.serviceArgs, ['--mesh-port', '19391'])
      assert.throws(
        () => parseRoleCommand('worker', ['--mesh-port', 'x']),
        /--mesh-port must be a port number/,
      )
    })
  })

  describe('--forward-ports', () => {
    it('U47 masond master --worker and worker --forward-ports parse, reach the engine’s serve arguments and the installed service’s; a malformed range is refused; without it the engine gets none', async () => {
      const master = parseRoleCommand('master', [
        '--worker',
        '--forward-ports',
        '42000-42099',
      ])
      assert.equal(master.options.forwardPorts, '42000-42099')
      assert.deepEqual(master.serviceArgs, [
        '--forward-ports',
        '42000-42099',
        '--worker',
      ])
      const worker = parseRoleCommand('worker', [
        '--forward-ports',
        '1024-65535',
        '--install',
      ])
      assert.equal(worker.options.forwardPorts, '1024-65535')
      assert.deepEqual(worker.serviceArgs, ['--forward-ports', '1024-65535'])
      assert.equal(
        parseRoleCommand('worker', ['--forward-ports', '41000-41000']).options
          .forwardPorts,
        '41000-41000',
      )
      const none = parseRoleCommand('worker', [])
      assert.equal(none.options.forwardPorts, undefined)
      assert.deepEqual(none.serviceArgs, [])
      for (const bad of [
        '42000',
        '42000-',
        '-42099',
        'a-b',
        '42000:42099',
        '42099-42000',
        '1023-2000',
        '60000-65536',
        '0-100',
        ' 42000-42099',
        '42000-42099-42100',
        '420000-420001',
      ])
        assert.throws(
          () => parseRoleCommand('worker', ['--forward-ports', bad]),
          /--forward-ports must be a range <lo>-<hi> with 1024 ≤ lo ≤ hi ≤ 65535/,
          bad,
        )
      assert.throws(
        () => parseRoleCommand('worker', ['--forward-ports']),
        /--forward-ports needs a value/,
      )
      assert.throws(
        () =>
          parseRoleCommand('worker', [
            '--forward-ports',
            '42000-42099',
            '--forward-ports',
            '43000-43099',
          ]),
        /--forward-ports may be given once/,
      )
      assert.throws(
        () => parseRoleCommand('host', ['--forward-ports', '42000-42099']),
        /--forward-ports is for a master or a worker/,
      )

      // The supervisor adds --forward-ports only when given.
      const withRange = fakeSpawn()
      const ranged = new EngineSupervisor(
        path.join(root, 'ranged'),
        {
          binary: '/opt/mason-engine',
          spawn: withRange,
          env: {},
          forwardPorts: '42000-42099',
        },
        () => undefined,
      )
      ranged.start()
      assert.deepEqual(withRange.children[0]!.args.slice(-2), [
        '--forward-ports',
        '42000-42099',
      ])
      await ranged.stop()
      const without = fakeSpawn()
      const plain = new EngineSupervisor(
        path.join(root, 'unranged'),
        { binary: '/opt/mason-engine', spawn: without, env: {} },
        () => undefined,
      )
      plain.start()
      assert(!without.children[0]!.args.includes('--forward-ports'))
      await plain.stop()

      // A node started from the parsed options passes it to its engine.
      for (const [name, parsed] of [
        ['master', master],
        ['worker', worker],
        ['none', none],
      ] as const) {
        const spawn = fakeSpawn()
        const node = await startNode(
          {
            ...parsed.options,
            data: path.join(root, `forward-${name}`),
            port: 0,
            linkPort: 0,
            meshPort: 0,
            listen: '127.0.0.1',
            ...(parsed.options.role === 'worker'
              ? { webPlain: true, webOrigin: 'https://w.example.test' }
              : {}),
            engine: {
              binary: '/opt/mason-engine',
              env: isolatedEngineEnv(root, name),
              spawn,
            },
          },
          () => undefined,
        )
        try {
          const args = (await until(() => spawn.children[0]))!.args
          const at = args.indexOf('--forward-ports')
          if (name === 'none') assert.equal(at, -1)
          else assert.equal(args[at + 1], parsed.options.forwardPorts, name)
        } finally {
          await node.close()
        }
      }
    })
  })

  describe('restarts', () => {
    it('backs off 1 s, 2 s, 4 s … to 60 s, jittered, and resets after 60 s running', async () => {
      assert.deepEqual(
        [1, 2, 3, 4, 5, 6, 7, 8, 20].map((n) => restartDelay(n, () => 0.5)),
        [1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000, 60000],
      )
      assert.equal(
        restartDelay(1, () => 0),
        750,
      )
      assert.equal(
        restartDelay(1, () => 1),
        1250,
      )
      assert.equal(
        restartDelay(3, () => 0),
        3000,
      )
      assert.equal(
        restartDelay(3, () => 1),
        5000,
      )
      assert.equal(
        restartDelay(8, () => 1),
        60000,
      )
      const between = restartDelay(2)
      assert(between >= 1500 && between <= 2500)

      const clock = new FakeClock()
      const spawn = fakeSpawn()
      const { engine, lines } = supervisor('backoff', {
        binary: '/opt/mason-engine',
        spawn,
        clock,
        random: () => 0.5,
      })
      engine.start()
      // The version is read and its child gone.
      await until(() => engine.status().version)
      const delays: number[] = []
      for (let n = 0; n < 8; n++) {
        const child = spawn.children.at(-1)!
        child.exit(3)
        assert.equal(engine.status().state, 'failed')
        const delay = clock.pending().at(-1)!
        delays.push(delay)
        assert(
          lines.includes(`engine: exited (code 3); restarting in ${delay} ms`),
        )
        clock.advance(delay)
        assert.equal(spawn.children.length, n + 2)
      }
      assert.deepEqual(
        delays,
        [1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000],
      )
      assert.equal(engine.status().restarts, 8)
      // A start that says READY and runs 60 s resets the curve.
      const steady = spawn.children.at(-1)!
      steady.line('READY socket=a front=b pid=1')
      await until(() => engine.status().state === 'running')
      clock.advance(60_000)
      steady.exit(null, 'SIGKILL')
      assert.equal(engine.status().state, 'restarting')
      assert.equal(engine.status().lastExit, 'signal SIGKILL')
      assert(
        lines.includes(
          'engine: exited (signal SIGKILL); restarting in 1000 ms',
        ),
      )
      // One that runs less does not. The reset is the backoff's only:
      // restarts counts every one since masond started.
      clock.advance(1000)
      assert.equal(engine.status().restarts, 9)
      const brief = spawn.children.at(-1)!
      brief.line('READY socket=a front=b pid=1')
      await until(() => engine.status().state === 'running')
      clock.advance(5000)
      brief.exit(0)
      assert(lines.includes('engine: exited (code 0); restarting in 2000 ms'))
      await engine.stop()
    })

    it('a FAILED line fails the start and schedules a restart; with no READY in 30 s it is stopped', async () => {
      const clock = new FakeClock()
      const spawn = fakeSpawn((signal, child) => {
        if (signal === 'SIGKILL')
          setImmediate(() => child.exit(null, 'SIGKILL'))
      })
      const { engine, lines } = supervisor('failed', {
        binary: '/opt/mason-engine',
        spawn,
        clock,
        random: () => 0.5,
      })
      engine.start()
      await until(() => engine.status().version)
      const first = spawn.children[0]!
      first.line('FAILED code=HUB_RUNNING a hub is already running in /h')
      await until(() => engine.status().state === 'failed')
      assert(
        lines.includes(
          'engine: FAILED code=HUB_RUNNING a hub is already running in /h',
        ),
      )
      first.exit(1)
      assert.equal(engine.status().state, 'failed')
      // The FAILED line's code and message outlive the exit, and
      // HUB_RUNNING says what to do about the shared home.
      const hubRunning =
        'code=HUB_RUNNING a hub is already running in /h: give each masond node on this computer its own MASON_DAEMON_HOME'
      assert.equal(engine.status().lastExit, hubRunning)
      assert.equal(
        engineLine(engine.status()),
        `failed (restarts 0, last exit ${hubRunning}, mason-engine 4.0.0)`,
      )
      assert(
        lines.includes(`engine: exited (${hubRunning}); restarting in 1000 ms`),
      )
      assert.deepEqual(clock.pending(), [1000])
      clock.advance(1000)
      const second = spawn.children[1]!
      assert.equal(engine.status().state, 'starting')
      // A READY after the timeout is too late.
      clock.advance(30_000)
      assert.deepEqual(second.kills, ['SIGTERM'])
      assert(lines.includes('engine: no READY in 30 s; stopping it'))
      second.line('READY socket=a front=b pid=1')
      await tick()
      assert.notEqual(engine.status().state, 'running')
      clock.advance(10_000)
      assert.deepEqual(second.kills, ['SIGTERM', 'SIGKILL'])
      await until(() => engine.status().lastExit === 'signal SIGKILL')
      assert.equal(engine.status().state, 'failed')
      assert(
        lines.includes(
          'engine: exited (signal SIGKILL); restarting in 2000 ms',
        ),
      )
      await engine.stop()
    })

    it('a FAILED start that never exits is stopped after 10 s, SIGKILL 10 s later, and restarted', async () => {
      const clock = new FakeClock()
      // It ignores SIGTERM: its teardown hangs.
      const spawn = fakeSpawn((signal, child) => {
        if (signal === 'SIGKILL')
          setImmediate(() => child.exit(null, 'SIGKILL'))
      })
      const { engine, lines } = supervisor('failed-stays', {
        binary: '/opt/mason-engine',
        spawn,
        clock,
        random: () => 0.5,
      })
      engine.start()
      await until(() => engine.status().version)
      const first = spawn.children[0]!
      first.line('FAILED code=x fake failure')
      await until(() => engine.status().state === 'failed')
      assert.deepEqual(clock.pending(), [FAILED_EXIT_MS])
      clock.advance(FAILED_EXIT_MS - 1)
      assert.deepEqual(first.kills, [])
      clock.advance(1)
      assert.deepEqual(first.kills, ['SIGTERM'])
      assert(
        lines.includes('engine: still running 10 s after FAILED; stopping it'),
      )
      clock.advance(KILL_AFTER_MS)
      assert.deepEqual(first.kills, ['SIGTERM', 'SIGKILL'])
      // The kill does not replace the FAILED line's reason.
      await until(() => spawn.children[0]!.signalCode === 'SIGKILL')
      await until(() => engine.status().lastExit === 'code=x fake failure')
      assert.equal(engine.status().state, 'failed')
      assert(
        lines.includes(
          'engine: exited (code=x fake failure); restarting in 1000 ms',
        ),
      )
      clock.advance(1000)
      assert.equal(spawn.children.length, 2)
      assert.equal(engine.status().state, 'starting')
      // This one ignores SIGTERM too: stop's SIGKILL ends it.
      const stopped = engine.stop()
      clock.advance(KILL_AFTER_MS)
      await stopped
    })

    it('a restart that cannot start after an exit says so, not the earlier exit again', async () => {
      const clock = new FakeClock()
      let throws = false
      const children: FakeChild[] = []
      const spawn: EngineSpawn = (_command, args, options) => {
        if (args[0] === '--version') throw new Error('no version')
        if (throws) throw new Error('spawn EACCES')
        const child = new FakeChild(2000 + children.length, args, options)
        children.push(child)
        return child as unknown as ChildProcess
      }
      const { engine, lines, dir } = supervisor('restart-fails', {
        binary: '/opt/mason-engine',
        spawn,
        clock,
        random: () => 0.5,
      })
      engine.start()
      children[0]!.exit(1)
      assert.equal(engine.status().lastExit, 'code 1')
      assert(lines.includes('engine: exited (code 1); restarting in 1000 ms'))
      // The restart cannot make <data>/engine.
      rmSync(path.join(dir, 'engine'), { recursive: true, force: true })
      writeFileSync(path.join(dir, 'engine'), 'not a directory')
      clock.advance(1000)
      assert.equal(children.length, 1)
      assert.match(engine.status().lastExit!, /^could not prepare: /)
      assert(lines.includes('engine: did not start; restarting in 2000 ms'))
      // The next cannot spawn.
      rmSync(path.join(dir, 'engine'), { force: true })
      throws = true
      clock.advance(2000)
      assert.equal(engine.status().lastExit, 'could not start: spawn EACCES')
      assert(lines.includes('engine: did not start; restarting in 4000 ms'))
      assert.equal(
        lines.filter((line) => line.startsWith('engine: exited (code 1)'))
          .length,
        1,
      )
      assert.equal(engine.status().state, 'failed')
      assert.equal(engine.status().restarts, 2)
      await engine.stop()
    })
  })

  describe('with the fake engine', () => {
    it('re-creates <data>/engine 0700 with a new key after the engine removed it, three times in a row', async () => {
      const clock = new FakeClock()
      const binary = fakeEngineBinary(path.join(root, 'bin'), {
        mode: 'ready,failed:x,ready,ready',
        rmdirOnExit: true,
      })
      const { engine, lines, dir } = supervisor('rmdir', {
        binary,
        clock,
        random: () => 0.5,
      })
      const home = path.join(root, 'rmdir-home')
      engine.start()
      await until(() => engine.status().state === 'running', 10000, 'first')
      const engineDir = path.join(dir, 'engine')
      process.kill(engine.status().pid!, 'SIGTERM')
      await until(() => engine.status().state === 'restarting')
      assert(!existsSync(engineDir), 'the fake removed the directory')
      clock.advance(1000)
      await until(
        () =>
          engine.status().state === 'failed' &&
          engine.status().lastExit === 'code=x fake failure',
      )
      assert(!existsSync(engineDir))
      clock.advance(2000)
      await until(() => engine.status().state === 'running', 10000, 'third')
      process.kill(engine.status().pid!, 'SIGTERM')
      await until(() => engine.status().state === 'restarting')
      assert(!existsSync(engineDir))
      clock.advance(4000)
      await until(() => engine.status().state === 'running', 10000, 'fourth')
      assert.equal(engine.status().restarts, 3)
      assert.equal(statSync(engineDir).mode & 0o777, 0o700)
      const starts = fakeEngineStarts(home)
      assert.equal(starts.length, 4)
      for (const start of starts) {
        assert.equal(start.key?.bytes, 32)
        assert.equal(start.key?.mode, 0o600)
        assert.equal(start.key?.dirMode, 0o700)
        assert.equal(start.stdin, true)
      }
      assert.equal(new Set(starts.map((start) => start.key?.sha256)).size, 4)
      assert(
        !lines.some((line) => /could not|key/.test(line)),
        lines.join('\n'),
      )
      // stdout and stderr lines are logged with the prefix, partial lines joined.
      assert(lines.includes('engine: fake engine starting 0'))
      assert(lines.includes('engine: fake engine stderr 0'))
      assert(lines.includes('engine: FAILED code=x fake failure'))
      await engine.stop()
      assert.equal(engine.status().state, 'stopped')
    })

    it('a HUB_RUNNING start is retried and the next one runs', async () => {
      const clock = new FakeClock()
      const binary = fakeEngineBinary(path.join(root, 'bin'), {
        mode: 'failed:HUB_RUNNING,ready',
      })
      const { engine } = supervisor('locked', {
        binary,
        clock,
        random: () => 0.5,
      })
      engine.start()
      await until(
        () =>
          engine.status().lastExit ===
          'code=HUB_RUNNING fake failure: give each masond node on this computer its own MASON_DAEMON_HOME',
      )
      assert.equal(engine.status().state, 'failed')
      clock.advance(1000)
      await until(() => engine.status().state === 'running')
      await until(() => engine.status().version)
      assert.equal(engine.status().version, FAKE_ENGINE_VERSION)
      assert.equal((await engine.admin('GET', '/v1/status')).status, 200)
      assert.equal((await engine.admin('GET', '/elsewhere')).status, 404)
      await engine.stop()
    })

    it('three missed health checks stop the engine (SIGKILL after 10 s) and restart it; a slow one is left alone', async () => {
      const clock = new FakeClock()
      const binary = fakeEngineBinary(path.join(root, 'bin'), {
        mode: 'mute,slow:150',
        ignoreTerm: true,
      })
      const { engine, lines } = supervisor('health', {
        binary,
        clock,
        random: () => 0.5,
      })
      engine.start()
      await until(() => engine.status().state === 'running')
      const pid = engine.status().pid!
      for (let n = 1; n <= 3; n++) {
        clock.advance(15_000)
        await until(() =>
          lines.includes(`engine: health check missed (status 503), ${n} of 3`),
        )
      }
      assert(lines.includes('engine: not answering; stopping it'))
      // It ignores SIGTERM; 10 s later it is killed.
      await new Promise((resolve) => setTimeout(resolve, 200))
      assert(alive(pid))
      clock.advance(10_000)
      await until(() => engine.status().lastExit === 'signal SIGKILL')
      assert.equal(engine.status().state, 'restarting')
      clock.advance(1000)
      await until(() => engine.status().state === 'running')
      for (let n = 0; n < 4; n++) {
        const before = lines.length
        clock.advance(15_000)
        await new Promise((resolve) => setTimeout(resolve, 300))
        assert.equal(engine.status().state, 'running')
        assert(
          !lines.slice(before).some((line) => line.includes('missed')),
          lines.slice(before).join('\n'),
        )
      }
      assert.equal(engine.status().restarts, 1)
      const stopping = engine.stop()
      await new Promise((resolve) => setTimeout(resolve, 100))
      clock.advance(10_000)
      await stopping
    })

    it('a missing admin socket counts as a miss', async () => {
      const clock = new FakeClock()
      const spawn = fakeSpawn((signal, child) => {
        if (signal === 'SIGTERM') setImmediate(() => child.exit(0))
      })
      const { engine, lines } = supervisor('nosocket', {
        binary: '/opt/mason-engine',
        spawn,
        clock,
        random: () => 0.5,
      })
      engine.start()
      spawn.children[0]!.line('READY socket=a front=b pid=1')
      await until(() => engine.status().state === 'running')
      for (let n = 1; n <= 3; n++) {
        clock.advance(15_000)
        await until(() =>
          lines.some(
            (line) =>
              line.startsWith('engine: health check missed (') &&
              line.endsWith(`), ${n} of 3`),
          ),
        )
      }
      await until(() => engine.status().state === 'restarting')
      await engine.stop()
    })

    it('a health check that does not answer in 5 s is a miss', async () => {
      const clock = new FakeClock()
      const spawn = fakeSpawn()
      const { engine, lines } = supervisor('hung', {
        binary: '/opt/mason-engine',
        spawn,
        clock,
        random: () => 0.5,
      })
      const paths = engine.paths
      engine.start()
      // A server on the admin socket that never answers.
      const server: Server = createServer(() => undefined)
      await new Promise<void>((resolve) =>
        server.listen(paths.admin, () => resolve()),
      )
      try {
        spawn.children[0]!.line('READY socket=a front=b pid=1')
        await until(() => engine.status().state === 'running')
        clock.advance(15_000)
        await new Promise((resolve) => setTimeout(resolve, 100))
        clock.advance(5_000)
        await until(() =>
          lines.includes(
            'engine: health check missed (The engine did not answer), 1 of 3',
          ),
        )
      } finally {
        server.closeAllConnections()
        server.close()
      }
      await engine.stop()
    })

    it('stops with the node: the web listener closes first, then SIGTERM, SIGKILL after 10 s, and nothing after', async () => {
      const clock = new FakeClock()
      const binary = fakeEngineBinary(path.join(root, 'bin'), {
        ignoreTerm: true,
      })
      const events: Array<[string, boolean]> = []
      const holder: { node?: RunningNode } = {}
      let spawned = 0
      const spawn: EngineSpawn = (command, args, options) => {
        const child = spawnProcess(command, args, options)
        if (args[0] === 'serve') spawned++
        const kill = child.kill.bind(child)
        child.kill = (signal?: NodeJS.Signals | number): boolean => {
          events.push([
            String(signal),
            holder.node?.web?.server.listening ?? true,
          ])
          return kill(signal)
        }
        return child
      }
      const node = await startNode(
        {
          role: 'master',
          data: path.join(root, 'master'),
          port: 0,
          listen: '127.0.0.1',
          engine: {
            binary,
            spawn,
            clock,
            home: path.join(root, 'master-daemon'),
            env: isolatedEngineEnv(root, 'master'),
          },
        },
        () => undefined,
      )
      holder.node = node
      await until(() => node.engine!.status().state === 'running')
      const home = path.join(root, 'master-daemon')
      // The tail is on: the limit is sent and the trim timer is set.
      node.localTail!.apply({ system: true, tailMb: 4 })
      await until(() => fakeEngineLogLimits(home).length === 1)
      assert(node.localTail!.trimming())
      const pid = node.engine!.status().pid!
      const closing = node.close()
      await until(() => events.length === 1)
      assert.deepEqual(events, [['SIGTERM', false]])
      assert(alive(pid))
      assert(!node.localTail!.trimming())
      // Nothing reaches the engine after its SIGTERM.
      node.localTail!.apply({ system: false, tailMb: 4 })
      node.localTail!.engineReady()
      await node.localTail!.settled()
      clock.advance(10_000)
      await closing
      assert.deepEqual(events, [
        ['SIGTERM', false],
        ['SIGKILL', false],
      ])
      assert(!alive(pid))
      assert.equal(node.engine!.status().state, 'stopped')
      clock.advance(600_000)
      await tick()
      assert.equal(spawned, 1)
      assert.deepEqual(clock.pending(), [])
      assert.deepEqual(
        fakeEngineLogLimits(home).map((limit) => limit.body),
        [{ maxBytes: 2 * 1024 * 1024 }],
      )
    })

    it('a node whose tail is on sends the log limit again at each READY, after a kill too, and the mesh and the caller still hear each READY', async () => {
      const clock = new FakeClock()
      const binary = fakeEngineBinary(path.join(root, 'bin'))
      const home = path.join(root, 'tail-daemon')
      let readies = 0
      const node = await startNode(
        {
          role: 'master',
          data: path.join(root, 'tail'),
          port: 0,
          listen: '127.0.0.1',
          engine: {
            binary,
            clock,
            random: () => 0.5,
            home,
            onReady: (): void => {
              readies++
            },
          },
        },
        () => undefined,
      )
      try {
        await until(() => node.engine!.status().state === 'running')
        assert.equal(readies, 1)
        // Before apply, a READY sends nothing.
        assert.deepEqual(fakeEngineLogLimits(home), [])
        let meshReadies = 0
        const meshReady = node.mesh.ready.bind(node.mesh)
        node.mesh.ready = (): void => {
          meshReadies++
          meshReady()
        }
        node.localTail!.apply({ system: true, tailMb: 2 })
        await until(() => fakeEngineLogLimits(home).length === 1)
        const first = node.engine!.status().pid!
        for (let kill = 1; kill <= 2; kill++) {
          process.kill(node.engine!.status().pid!, 'SIGKILL')
          await until(() => node.engine!.status().state === 'restarting')
          clock.advance(1000 * 2 ** (kill - 1))
          await until(
            () => fakeEngineLogLimits(home).length === kill + 1,
            10_000,
            `the limit after restart ${kill}`,
          )
        }
        const limits = fakeEngineLogLimits(home)
        assert.deepEqual(
          limits.map((limit) => limit.body),
          [
            { maxBytes: 1024 * 1024 },
            { maxBytes: 1024 * 1024 },
            { maxBytes: 1024 * 1024 },
          ],
        )
        assert.equal(limits[0]!.pid, first)
        assert.equal(new Set(limits.map((limit) => limit.pid)).size, 3)
        assert.equal(readies, 3)
        assert.equal(meshReadies, 2)
      } finally {
        await node.close()
      }
    })

    it('the master’s own tail follows LogShipping: the limit at the swap to OpenSearch, 0 after the local store', async () => {
      const fake = new FakeOpenSearch({ password: 'tail-test-opensearch-pw' })
      await fake.start()
      const binary = fakeEngineBinary(path.join(root, 'bin'))
      const home = path.join(root, 'shipping-daemon')
      const node = await startNode(
        {
          role: 'master',
          data: path.join(root, 'shipping'),
          port: 0,
          listen: '127.0.0.1',
          testEndpoints: true,
          engine: { binary, clock: new FakeClock(), home },
        },
        () => undefined,
      )
      try {
        await until(() => node.engine!.status().state === 'running')
        const master = node.master!
        await master.settings.set(localOperator, 'logShipping', {
          store: 'opensearch',
          url: fake.url,
          username: fake.username,
          password: fake.password,
          caCertificate: fake.ca,
        })
        await until(
          () => master.logShipping.status().switch?.phase === 'done',
          10_000,
          'the switch',
        )
        await until(() => fakeEngineLogLimits(home).length === 1)
        assert.deepEqual(fakeEngineLogLimits(home)[0]!.body, {
          maxBytes: 2097152,
        })
        await master.settings.set(localOperator, 'logShipping', {
          store: 'local',
        })
        await until(() => fakeEngineLogLimits(home).length === 2)
        assert.deepEqual(fakeEngineLogLimits(home)[1]!.body, { maxBytes: 0 })
        assert(!node.localTail!.trimming())
      } finally {
        await node.close()
        await fake.close()
      }
    })

    for (const how of ['SIGKILL', 'exit 75'] as const)
      it(`the engine ends when masond does (${how})`, async () => {
        const binary = fakeEngineBinary(path.join(root, 'bin'))
        const serve = new URL('./serve.js', import.meta.url).href
        const script = path.join(root, 'masond.mjs')
        writeFileSync(
          script,
          `import { startNode } from ${JSON.stringify(serve)}
const node = await startNode({
  role: 'master',
  data: ${JSON.stringify(path.join(root, 'master'))},
  port: 0,
  listen: '127.0.0.1',
  engine: { binary: ${JSON.stringify(binary)}, home: ${JSON.stringify(path.join(root, 'daemon'))}, env: { ...process.env, MAESTRO_D_HOME: ${JSON.stringify(path.join(root, 'master-maestro-d'))} } },
}, () => undefined)
const wait = setInterval(() => {
  const status = node.engine.status()
  if (status.state !== 'running') return
  clearInterval(wait)
  console.log('engine ' + status.pid)
  // The restore path leaves this way, without the node's cleanup, once the
  // test has seen the engine alive.
  if (process.argv[2] === 'exit')
    process.stdin.once('data', () => process.exit(75))
}, 20)
`,
        )
        const child = spawnProcess(
          process.execPath,
          [script, ...(how === 'exit 75' ? ['exit'] : [])],
          { stdio: ['pipe', 'pipe', 'inherit'] },
        )
        let out = ''
        child.stdout.setEncoding('utf8')
        child.stdout.on('data', (chunk: string) => (out += chunk))
        const pid = Number(
          (
            await until(
              () => /engine (\d+)/.exec(out) ?? undefined,
              20000,
              'engine',
            )
          )[1],
        )
        assert(alive(pid))
        if (how === 'SIGKILL') child.kill('SIGKILL')
        else child.stdin.write('exit\n')
        const [code, signal] = (await once(child, 'exit')) as [
          number | null,
          string | null,
        ]
        if (how === 'SIGKILL') assert.equal(signal, 'SIGKILL')
        else assert.equal(code, 75)
        await until(() => !alive(pid), 10000, 'the engine to exit')
      })
  })

  describe('roles', () => {
    it('parseRoleCommand gives every role the default engine', () => {
      for (const role of ['master', 'worker', 'host'] as const)
        assert.deepEqual(parseRoleCommand(role, []).options.engine, {})
      assert.deepEqual(
        parseRoleCommand('master', ['--worker']).options.engine,
        {},
      )
    })

    const roleArgs = {
      master: ['master', '--port', '0', '--listen', '127.0.0.1'],
      coWorker: ['master', '--worker', '--port', '0', '--listen', '127.0.0.1'],
      worker: [
        'worker',
        '--port',
        '0',
        '--link-port',
        '0',
        '--listen',
        '127.0.0.1',
      ],
      host: [
        'host',
        '--port',
        '0',
        '--link-port',
        '0',
        '--listen',
        '127.0.0.1',
      ],
    }

    for (const [name, argv] of Object.entries(roleArgs))
      it(`a ${name} started by masond runs one engine`, async () => {
        const binary = fakeEngineBinary(path.join(root, 'bin'))
        const home = path.join(root, `${name}-daemon`)
        const io = roleIO({ engine: { binary, home } })
        const data = path.join(root, name)
        const done = nodeMain([...argv, '--data', data], io)
        const node = await io.node
        await until(() => node.engine?.status().state === 'running')
        await until(() => node.engine?.status().version)
        assert.equal(fakeEngineStarts(home).length, 1)
        // masond status prints the engine line.
        const status = roleIO()
        assert.equal(await nodeMain(['status', '--data', data], status), 0)
        const pid = node.engine!.status().pid!
        assert(
          status.lines.includes(
            `Engine: running (PID ${pid}, restarts 0, mason-engine ${FAKE_ENGINE_VERSION})`,
          ),
          status.lines.join('\n'),
        )
        io.stop()
        assert.equal(await done, 0)
        assert.equal(node.engine!.status().state, 'stopped')
        await until(() => !alive(pid), 10000, 'the engine to stop')
        // A stopped node prints no engine line.
        const stopped = roleIO()
        assert.equal(await nodeMain(['status', '--data', data], stopped), 0)
        assert(!stopped.lines.some((line) => line.startsWith('Engine:')))
      })

    it('with io.engine false none starts; unset, the lookup runs', async () => {
      const off = roleIO({ engine: false })
      const offDone = nodeMain(
        [...roleArgs.worker, '--data', path.join(root, 'off')],
        off,
      )
      const offNode = await off.node
      assert.equal(offNode.engine, undefined)
      assert.equal(offNode.status().engine, undefined)
      off.stop()
      assert.equal(await offDone, 0)

      const missing = path.join(root, 'no', 'mason-engine')
      const saved = process.env.MASON_ENGINE_BIN
      process.env.MASON_ENGINE_BIN = missing
      try {
        const io = roleIO()
        const done = nodeMain(
          [...roleArgs.worker, '--data', path.join(root, 'default')],
          io,
        )
        const node = await io.node
        assert.equal(node.engine?.status().state, 'missing')
        assert(
          io.lines.includes(
            `engine: mason-engine not found at ${missing} (MASON_ENGINE_BIN)`,
          ),
        )
        io.stop()
        assert.equal(await done, 0)
      } finally {
        if (saved == null) delete process.env.MASON_ENGINE_BIN
        else process.env.MASON_ENGINE_BIN = saved
      }
    })
  })

  describe('node info', () => {
    it('GET /api/v2/node carries the engine on master and host; a cluster runs one per node', async () => {
      const binary = fakeEngineBinary(path.join(root, 'bin'))
      const c = await cluster(path.join(root, 'cluster'), {
        engine: { binary },
        workers: [{ name: 'w1' }],
      })
      try {
        const host = await c.startHost('h1')
        // Each engine runs under its node's mesh name: the master's is its
        // host name's, and the nodes on the same computer took -2 and -3,
        // so their engines restarted once under them.
        // The engine's name changes before the old child exits: wait for
        // the running child to be the start under the mesh name.
        for (const [name, node] of [
          ['master', c.master],
          ['w1', c.workers.get('w1')!],
          ['h1', host],
        ] as const)
          await until(
            () =>
              fakeEngineRunsAs(
                path.join(root, 'cluster', `${name}-daemon`),
                node.engine,
                node.mesh.saved()?.name,
              ),
            30_000,
          ).catch((error: unknown) => {
            const state = node.engine?.status()
            throw new Error(
              `${name}: ${(error as Error).message}: engine ${state?.state} as ${node.engine?.name} (restarts ${state?.restarts}, last exit ${state?.lastExit}), saved ${node.mesh.saved()?.name}, push refused ${node.mesh.status()}`,
            )
          })
        // The last start runs under the mesh name (a first start stopped
        // at once for its new name may not have recorded itself).
        for (const [name, node] of [
          ['master', c.master],
          ['w1', c.workers.get('w1')!],
          ['h1', host],
        ] as const) {
          const starts = fakeEngineStarts(
            path.join(root, 'cluster', `${name}-daemon`),
          )
          assert(starts.length <= (name === 'master' ? 1 : 2), name)
          const argv = starts.at(-1)!.argv
          assert.equal(argv[argv.indexOf('--name') + 1], node.engine!.name)
        }
        for (const node of [c.master, host]) {
          await until(() => node.engine?.status().version)
          const response = await fetch(
            node.web!.url.replace(/\/\/[^:]+:/, '//127.0.0.1:') +
              '/api/v2/node',
            { dispatcher: insecure },
          )
          const info = asNodeInfo(await response.json())
          assert.deepEqual(info.engine, {
            state: 'running',
            restarts: node === host ? 1 : 0,
            version: FAKE_ENGINE_VERSION,
          })
        }
      } finally {
        await c.close()
      }
      // By default the cluster runs none.
      const plain = await cluster(path.join(root, 'plain'))
      try {
        assert.equal(plain.master.engine, undefined)
        assert.equal(plain.master.status().engine, undefined)
      } finally {
        await plain.close()
      }
    })

    it('asNodeInfo reads an answer with and without the engine; the status line and engineInfo', () => {
      const base = {
        role: 'master',
        version: '1.2.3',
        setupNeeded: false,
        signIn: { password: true, providers: [] },
        state: 'ok',
        testEndpoints: false,
      }
      assert.equal(asNodeInfo(base).engine, undefined)
      assert.deepEqual(
        asNodeInfo({ ...base, engine: { state: 'failed', restarts: 2 } })
          .engine,
        { state: 'failed', restarts: 2, version: undefined },
      )
      assert.throws(() =>
        asNodeInfo({ ...base, engine: { state: 'odd', restarts: 0 } }),
      )
      assert.deepEqual(engineInfo(undefined), {})
      assert.deepEqual(
        engineInfo({
          state: 'running',
          pid: 7,
          restarts: 1,
          lastExit: 'code 1',
          version: '4.0.0',
        }),
        { engine: { state: 'running', restarts: 1, version: '4.0.0' } },
      )
      assert.equal(
        engineLine({
          state: 'running',
          pid: 4242,
          restarts: 0,
          version: '4.0.0',
        }),
        'running (PID 4242, restarts 0, mason-engine 4.0.0)',
      )
      assert.equal(
        engineLine({
          state: 'restarting',
          restarts: 2,
          lastExit: 'signal SIGKILL',
        }),
        'restarting (restarts 2, last exit signal SIGKILL)',
      )
      assert.equal(
        engineLine({ state: 'missing', restarts: 0 }),
        'missing (restarts 0)',
      )
    })
  })
})
