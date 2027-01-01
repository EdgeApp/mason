import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { createServer as createHttpsServer } from 'node:https'
import {
  createServer as createNetServer,
  getDefaultAutoSelectFamilyAttemptTimeout,
  setDefaultAutoSelectFamilyAttemptTimeout,
  type AddressInfo,
} from 'node:net'
import { hostname } from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, it } from 'mocha'
import { Agent, fetch } from 'undici'
import { isLegacyCommand, retiredCommand, run } from '../cli.js'
import { localOperator } from '../master/roles.js'
import { parseArgs, parseRoleCommand, port, single } from './args.js'
import { createCertificate, publicKeyPin } from './certificate.js'
import { controlRequest } from './control.js'
import { parsePairingKey } from './identity.js'
import { nodeMain, processIO, type MainIO } from './main.js'
import { asPin, pinnedAgent, pinnedFetch } from './pinnedFetch.js'
import {
  databaseFiles,
  defaultPorts,
  masterConfigured,
  nodeStatus,
  reachableAddresses,
  webAddress,
  startNode,
  statusFromFiles,
  webPortFor,
  workerWebNotice,
  type NodeOptions,
  type RunningNode,
} from './serve.js'
import {
  hostSystem,
  installProblem,
  installService,
  serviceDataDir,
  uninstallService,
  type ServiceSystem,
} from './service.js'
import { hasUpdater } from './update.js'
import { isLoopback, webCertificate } from './web.js'
import { ENGINE_ENV } from './engine.js'
import { cluster } from '../test/cluster.js'
import { quietMac } from '../test/fakeMac.js'
import { deploymentFixture } from '../test/deployment.js'
import { DEFAULT_PASSWORD_COSTS } from '../auth/passwordProtocol.js'
import { PENDING_RESTORE } from '../master/backup.js'
import type { NodeRecord } from '../master/nodes.js'
import { setupCommand, type SetupIO } from '../setup/cli.js'
import { masterRecordsWorker, recordMasterWorker } from './masterWorker.js'
import {
  fakeAdminRequests,
  fakeCloudPushes,
  fakeEngineBinary,
  fakeEngineStarts,
} from '../test/fakeEngine.js'
import { canHostVms } from '../vmhost/host.js'
import { isProxmoxNode } from '../vmhost/proxmox.js'

let root: string
const cli = new URL('../cli.js', import.meta.url).pathname
const insecure = new Agent({ connect: { rejectUnauthorized: false } })

/** A MainIO that records output and stops when told to. */
function testIO(extra: Partial<MainIO> = {}): MainIO & {
  lines: string[]
  errors: string[]
  stop: () => void
  node: Promise<RunningNode>
} {
  let stop!: () => void
  const stopping = new Promise<void>((resolve) => {
    stop = resolve
  })
  let started!: (node: RunningNode) => void
  const node = new Promise<RunningNode>((resolve) => {
    started = resolve
  })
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
    // No role command here runs a device engine (engine.test.ts does).
    engine: false,
    ...extra,
  }
}

/** A fake operating system recording what service installation does. */
function fakeSystem(
  options: Partial<ServiceSystem> & {
    users?: Record<string, { uid: number; gid: number; home: string }>
  } = {},
): ServiceSystem & {
  files: Map<string, { content: string; uid: number; mode: number }>
  commands: string[]
  created: string[]
  dirs: string[]
} {
  const files = new Map<
    string,
    { content: string; uid: number; mode: number }
  >()
  const commands: string[] = []
  const created: string[] = []
  const dirs: string[] = []
  const users = { ...(options.users ?? {}) }
  return {
    platform: 'darwin',
    euid: 0,
    env: {},
    user: (name) => users[name],
    createSystemUser(name, home, groups): void {
      created.push(`${name} ${home} ${groups.join(',')}`)
      users[name] = { uid: 998, gid: 998, home }
    },
    groupExists: () => false,
    writeFile: (file, content, owner, mode) =>
      files.set(file, { content, uid: owner.uid, mode }),
    removeFile: (file): void => {
      files.delete(file)
    },
    makeDirectory: (dir, owner, mode) =>
      dirs.push(`${dir} ${owner.uid} ${mode.toString(8)}`),
    run: (command, args) => commands.push([command, ...args].join(' ')),
    changeable: () => undefined,
    files,
    commands,
    created,
    dirs,
    ...options,
  }
}

async function get(
  url: string,
  pin?: string,
): Promise<{ status: number; body: string }> {
  const response =
    pin == null
      ? await fetch(url, { dispatcher: insecure })
      : await pinnedFetch(url, {}, pin)
  return { status: response.status, body: await response.text() }
}

describe('Configuration-free nodes', function () {
  this.timeout(30000)
  beforeEach(() => {
    process.umask(0o077)
    root = mkdtempSync(path.join(process.env.MASON_TEST_ROOT!, 'node-'))
  })
  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  it('parses role commands, their options and service arguments', () => {
    const parsed = parseRoleCommand('master', [
      '--worker',
      '--data',
      'd',
      '--port',
      '9501',
      '--listen',
      '127.0.0.1',
      '--link-listen',
      '0.0.0.0',
      '--web-plain',
      '--test-endpoints',
      '--new-key',
    ])
    assert.equal(parsed.options.data, path.resolve('d'))
    assert.equal(parsed.dataFlag, 'd')
    assert.equal(parsed.options.coWorker, true)
    assert.equal(parsed.options.port, 9501)
    assert.equal(parsed.options.webPlain, true)
    assert.equal(parsed.options.newKey, true)
    assert.equal(parsed.options.linkListen, '0.0.0.0')
    assert.deepEqual(parsed.serviceArgs, [
      '--port',
      '9501',
      '--listen',
      '127.0.0.1',
      '--link-listen',
      '0.0.0.0',
      '--web-plain',
      '--test-endpoints',
      '--worker',
    ])
    const worker = parseRoleCommand('worker', [
      '--link-port',
      '9511',
      '--web-cert',
      'c',
      '--web-key',
      'k',
      '--install',
      '--user',
      'paul',
    ])
    assert.equal(worker.options.linkPort, 9511)
    assert.equal(worker.options.webCert, 'c')
    assert.equal(worker.install, true)
    assert.equal(worker.user, 'paul')
    const vmHost = parseRoleCommand('worker', ['--vm-host', '--install'])
    assert.equal(vmHost.options.vmHostOnly, true)
    assert.deepEqual(vmHost.serviceArgs, ['--vm-host'])
    assert.equal(parseRoleCommand('host', []).dataFlag, undefined)
    for (const [role, argv, message] of [
      ['worker', ['--worker'], /only for a master/],
      ['master', ['--vm-host'], /--vm-host is for a worker/],
      ['master', ['--install', '--uninstall'], /Choose/],
      ['master', ['--user', 'paul'], /only for --install/],
      ['master', ['extra'], /Unexpected argument/],
      ['master', ['--port', 'x'], /port number/],
      ['master', ['--port', '70000'], /port number/],
      ['master', ['--port'], /needs a value/],
      ['master', ['--port', '--data'], /needs a value/],
      ['master', ['--bogus'], /Unknown option/],
      ['master', ['--data', 'a', '--data', 'b'], /once/],
    ] as const)
      assert.throws(() => parseRoleCommand(role, [...argv]), message)
    const args = parseArgs(
      ['a', '--x', '1', '--x', '2', '--y'],
      ['--x'],
      ['--y'],
    )
    assert.deepEqual(args.positional, ['a'])
    assert.deepEqual(args.values.get('--x'), ['1', '2'])
    assert(args.flags.has('--y'))
    assert.equal(single(args, '--z'), undefined)
    assert.equal(port(undefined, '--p'), undefined)
  })

  it('starts a master that prints its setup code, serves HTTPS with its own certificate and stops cleanly', async () => {
    const io = testIO()
    const done = nodeMain(
      ['--data', path.join(root, 'm'), '--port', '0', '--listen', '127.0.0.1'],
      io,
    )
    const node = await io.node
    assert.deepEqual(databaseFiles('master'), ['master.sqlite'])
    const code = readFileSync(path.join(node.dir, 'setup-code'), 'utf8').trim()
    assert.equal(
      statSync(path.join(node.dir, 'setup-code')).mode & 0o777,
      0o600,
    )
    assert(
      io.lines.some(
        (line) =>
          line ===
          `Setup code: ${code}  (enter it on the setup page, or run mason setup)`,
      ),
    )
    assert(io.lines.includes(`Fingerprint: ${node.identity.fingerprint}`))
    assert(io.lines.some((line) => line.includes(`pin: ${node.identity.pin}`)))
    assert(existsSync(path.join(node.dir, 'master.sqlite')))
    const url = node.web!.url.replace(/\/\/[^:]+:/, '//127.0.0.1:')
    assert.match(node.web!.url, /^https:/)
    const health = await get(url + '/health', node.identity.pin)
    assert.equal(health.status, 200)
    assert.deepEqual(JSON.parse(health.body), {
      status: 'ready',
      role: 'master',
    })
    // First-run setup is the web app's.
    const home = await get(url + '/', node.identity.pin)
    assert.match(home.body, /<div id="root"><\/div>/)
    assert.match(
      (await get(url + '/api/v2/node', node.identity.pin)).body,
      /"setupNeeded":true/,
    )
    // Before setup every address opens first-run setup, the web app's.
    const setup = await get(url + '/missing', node.identity.pin)
    assert.equal(setup.status, 200)
    assert.match(setup.body, /<div id="root"><\/div>/)
    assert.equal(
      (await get(url + '/assets/style.css', node.identity.pin)).status,
      404,
    )
    const status = (await controlRequest(node.dir, 'status')) as Record<
      string,
      unknown
    >
    assert.equal(status.state, 'running')
    assert.equal(status.setup, 'waiting')
    assert.equal(status.pin, node.identity.pin)
    // Configuring the master (an account, from M4) changes what it reports.
    const db = node.databases.get('master.sqlite')!
    assert.equal(masterConfigured(db), false)
    db.exec(
      "INSERT INTO accounts(name,username,password,role,created_at) VALUES('x','x','{}','admin',1)",
    )
    assert.equal(masterConfigured(db), true)
    // Signed out, it opens the web app's sign-in.
    assert.match(
      (await get(url + '/', node.identity.pin)).body,
      /<div id="root"><\/div>/,
    )
    assert.match(
      (await get(url + '/api/v2/node', node.identity.pin)).body,
      /"setupNeeded":false/,
    )
    io.stop()
    assert.equal(await done, 0)
    assert(!existsSync(path.join(node.dir, 'lock.pid')))
    // Restarting a configured master prints no setup code and removes the file.
    const second = testIO()
    const again = nodeMain(
      ['--data', node.dir, '--port', '0', '--listen', '127.0.0.1'],
      second,
    )
    await second.node
    assert(!second.lines.some((line) => line.startsWith('Setup code')))
    assert(!existsSync(path.join(node.dir, 'setup-code')))
    second.stop()
    assert.equal(await again, 0)
    assert.equal(statusFromFiles(node.dir).setup, 'configured')
  })

  it('starts workers and hosts that print the same pairing key until they are paired', async () => {
    const data = path.join(root, 'w')
    const keys: string[] = []
    for (let i = 0; i < 2; i++) {
      const io = testIO()
      const done = nodeMain(
        [
          'worker',
          '--data',
          data,
          '--port',
          '0',
          '--link-port',
          '0',
          '--listen',
          '127.0.0.1',
        ],
        io,
      )
      const node = await io.node
      const key = io.lines
        .find((line) => line.startsWith('Pairing key: '))!
        .slice(13)
      keys.push(key)
      assert.equal(parsePairingKey(key).fingerprint, node.identity.fingerprint)
      assert.equal(
        parsePairingKey(key).certificateHash,
        node.identity.certificateHash,
      )
      assert.equal(await controlRequest(node.dir, 'pairing'), key)
      assert(io.lines.includes(`Link: 127.0.0.1:${node.link!.port}`))
      // A worker serves its own web listener, on the ephemeral --port 0.
      assert.match(node.web!.url, /^https:\/\/127\.0\.0\.1:\d+$/)
      assert.notEqual(new URL(node.web!.url).port, String(node.link!.port))
      assert(io.lines.includes(`Web: ${node.web!.url}`))
      // The link listener speaks TLS 1.3 with the hybrid group only.
      const response = await fetch(`https://127.0.0.1:${node.link!.port}/`, {
        dispatcher: insecure,
      })
      assert.equal(response.status, 426)
      const status = (await controlRequest(node.dir, 'status')) as Record<
        string,
        unknown
      >
      assert.equal(status.pairing, 'waiting')
      assert.equal(status.role, 'worker')
      io.stop()
      assert.equal(await done, 0)
    }
    assert.equal(keys[0], keys[1])
    const renewed = testIO()
    const done = nodeMain(
      [
        'worker',
        '--data',
        data,
        '--port',
        '0',
        '--link-port',
        '0',
        '--listen',
        '127.0.0.1',
        '--new-key',
      ],
      renewed,
    )
    await renewed.node
    assert.notEqual(
      renewed.lines.find((line) => line.startsWith('Pairing key: ')),
      `Pairing key: ${keys[0]}`,
    )
    renewed.stop()
    await done

    const hostIO = testIO()
    const hostDone = nodeMain(
      [
        'host',
        '--data',
        path.join(root, 'h'),
        '--port',
        '0',
        '--link-port',
        '0',
        '--listen',
        '127.0.0.1',
        '--test-endpoints',
      ],
      hostIO,
    )
    const host = await hostIO.node
    assert.deepEqual(databaseFiles('host'), ['host-cache.sqlite'])
    assert(hostIO.lines.some((line) => line.startsWith('Pairing key: ')))
    assert(hostIO.lines.includes('Test endpoints are enabled.'))
    const page = await get(
      host.web!.url.replace(/\/\/[^:]+:/, '//127.0.0.1:') + '/',
      host.identity.pin,
    )
    // The web app's shell, which reads the host's state from /api/v2/node.
    assert.equal(page.status, 503)
    assert.match(page.body, /<div id="root"><\/div>/)
    const info = JSON.parse(
      (
        await get(
          host.web!.url.replace(/\/\/[^:]+:/, '//127.0.0.1:') + '/api/v2/node',
          host.identity.pin,
        )
      ).body,
    ) as { state: string; testEndpoints: boolean }
    assert.deepEqual(
      [info.state, info.testEndpoints],
      ['waitingForMaster', true],
    )
    hostIO.stop()
    assert.equal(await hostDone, 0)
  })

  it('keeps a worker and its link running when its web port is taken, and says so in its status', async () => {
    const holder = createNetServer()
    await new Promise<void>((resolve) =>
      holder.listen(0, '127.0.0.1', () => resolve()),
    )
    const taken = (holder.address() as AddressInfo).port
    try {
      const data = path.join(root, 'busy')
      const io = testIO()
      const done = nodeMain(
        [
          'worker',
          '--data',
          data,
          '--port',
          String(taken),
          '--link-port',
          '0',
          '--listen',
          '127.0.0.1',
        ],
        io,
      )
      const node = await io.node
      const notice = workerWebNotice(taken, { code: 'EADDRINUSE' })
      assert.match(notice, new RegExp(`port ${taken} is in use`))
      assert.match(notice, /Restart the worker with --port/)
      assert(io.lines.includes(notice))
      assert.equal(node.web, undefined)
      assert(!io.lines.some((line) => line.startsWith('Web: ')))
      // The link still answers, and the worker still prints its pairing key.
      assert(io.lines.some((line) => line.startsWith('Pairing key: ')))
      const response = await fetch(`https://127.0.0.1:${node.link!.port}/`, {
        dispatcher: insecure,
      })
      assert.equal(response.status, 426)
      const status = testIO()
      assert.equal(await nodeMain(['status', '--data', data], status), 0)
      assert(status.lines.includes(`Notice: ${notice}`))
      assert(!status.lines.some((line) => line.startsWith('Web: ')))
      io.stop()
      assert.equal(await done, 0)
    } finally {
      holder.close()
    }
    assert.match(
      workerWebNotice(9320, new Error('listen EACCES')),
      /did not start \(listen EACCES\)/,
    )
  })

  it('a node gives each address of a name three seconds to accept a connection', async () => {
    const before = getDefaultAutoSelectFamilyAttemptTimeout()
    setDefaultAutoSelectFamilyAttemptTimeout(250)
    try {
      const node = await startNode(
        {
          role: 'worker',
          data: path.join(root, 'connects'),
          port: 0,
          linkPort: 0,
          listen: '127.0.0.1',
        },
        () => undefined,
      )
      await node.close()
      assert.equal(getDefaultAutoSelectFamilyAttemptTimeout(), 3000)
    } finally {
      setDefaultAutoSelectFamilyAttemptTimeout(before)
    }
  })

  it('runs a master with a worker in one process and keeps a data directory to one role', async () => {
    assert.deepEqual(databaseFiles('master', true), [
      'master.sqlite',
      'worker.sqlite',
    ])
    assert.deepEqual(databaseFiles('worker'), ['worker.sqlite'])
    const io = testIO()
    const data = path.join(root, 'mw')
    const done = nodeMain(
      [
        'master',
        '--worker',
        '--data',
        data,
        '--port',
        '0',
        '--listen',
        '127.0.0.1',
      ],
      io,
    )
    // The node stops even when an assert fails, so the run never hangs.
    try {
      const node = await io.node
      assert(existsSync(path.join(data, 'worker.sqlite')))
      assert.equal(node.link, undefined)
      // The master's own lines (its mesh CA among them) may come first.
      assert(
        io.lines.includes(
          `Mason ${node.status().version} master with a worker`,
        ),
        io.lines.join('\n'),
      )
      assert.deepEqual(node.status().roles, ['master', 'worker'])
    } finally {
      io.stop()
      await done
    }
    const wrong = testIO()
    assert.equal(
      await nodeMain(
        ['worker', '--data', data, '--port', '0', '--link-port', '0'],
        wrong,
      ),
      1,
    )
    assert.match(
      wrong.errors[0]!,
      /belongs to a master; use another --data for a worker/,
    )
    await assert.rejects(
      startNode({ role: 'worker', coWorker: true, data: path.join(root, 'x') }),
      /only for a master/,
    )
  })

  it('keeps logs.sqlite beside each role’s database, owner-only, and says when its outbox is over its bound', async () => {
    // The databases a role lists are unchanged: logs.sqlite is not one of them.
    assert.deepEqual(databaseFiles('master'), ['master.sqlite'])
    assert.deepEqual(databaseFiles('host'), ['host-cache.sqlite'])
    const logTables = [
      'device_commands',
      'ssh_sessions',
      'log_outbox',
      'log_meta',
    ]
    const tablesIn = (file: string): string[] => {
      const db = new DatabaseSync(file, { readOnly: true })
      try {
        return (
          db
            .prepare("SELECT name FROM sqlite_master WHERE type='table'")
            .all() as Array<{ name: string }>
        ).map((row) => row.name)
      } finally {
        db.close()
      }
    }
    for (const [role, database, tables] of [
      ['master', 'master.sqlite', logTables],
      ['worker', 'worker.sqlite', ['log_outbox', 'log_meta']],
      ['host', 'host-cache.sqlite', ['log_outbox', 'log_meta']],
    ] as const) {
      const data = path.join(root, `logs-${role}`)
      const node = await startNode(
        {
          role,
          data,
          port: 0,
          linkPort: 0,
          listen: '127.0.0.1',
          logOutboxBound: 10,
        },
        () => undefined,
      )
      try {
        const file = path.join(data, 'logs.sqlite')
        assert.equal(statSync(file).mode & 0o777, 0o600, role)
        assert.deepEqual(
          tablesIn(file)
            .filter((name) => !name.startsWith('sqlite_'))
            .sort(),
          [...tables].sort(),
          role,
        )
        if (existsSync(path.join(data, database)))
          assert.deepEqual(
            tablesIn(path.join(data, database)).filter((name) =>
              logTables.includes(name),
            ),
            [],
            database,
          )
        const before = node.status().notices ?? []
        assert(!before.some((notice) => notice.startsWith('log outbox')))
        node.logOutbox.enqueue([
          { stream: 'device_command', id: 'big', at: 1, data: 'x'.repeat(20) },
        ])
        // The master's own outbox has no bound.
        assert.deepEqual(
          node.status().notices ?? [],
          role === 'master'
            ? before
            : [...before, 'log outbox over its bound with 0 MB of records'],
          role,
        )
      } finally {
        await node.close()
      }
    }
  })

  it('refuses a second process on a data directory and frees it after a failed start', async () => {
    const io = testIO()
    const data = path.join(root, 'busy')
    const done = nodeMain(
      [
        'worker',
        '--data',
        data,
        '--port',
        '0',
        '--link-port',
        '0',
        '--listen',
        '127.0.0.1',
      ],
      io,
    )
    const node = await io.node
    const second = testIO()
    assert.equal(
      await nodeMain(['host', '--data', data, '--link-port', '0'], second),
      1,
    )
    assert.match(second.errors[0]!, new RegExp(`PID ${process.pid}`))
    // A listener that cannot bind releases the lock it took.
    const port = node.link!.port
    io.stop()
    await done
    const blocker = testIO()
    const blocked = nodeMain(
      [
        'worker',
        '--data',
        path.join(root, 'other'),
        '--port',
        '0',
        '--link-port',
        String(port),
        '--listen',
        '127.0.0.1',
      ],
      blocker,
    )
    await blocker.node
    const clash = testIO()
    assert.equal(
      await nodeMain(
        [
          'worker',
          '--data',
          data,
          '--port',
          '0',
          '--link-port',
          String(port),
          '--listen',
          '127.0.0.1',
        ],
        clash,
      ),
      1,
    )
    assert.match(clash.errors[0]!, /EADDRINUSE/)
    blocker.stop()
    await blocked
    const after = testIO()
    const ok = nodeMain(
      [
        'worker',
        '--data',
        data,
        '--port',
        '0',
        '--link-port',
        '0',
        '--listen',
        '127.0.0.1',
      ],
      after,
    )
    await after.node
    after.stop()
    assert.equal(await ok, 0)
  })

  it('prints a master’s backups on a Backup line once they are configured: the last push, then unchanged', async () => {
    const data = path.join(root, 'bm')
    const bare = path.join(root, 'backup.git')
    execFileSync('git', ['init', '-q', '--bare', bare])
    const io = testIO()
    const done = nodeMain(
      [
        '--data',
        data,
        '--port',
        '0',
        '--link-port',
        '0',
        '--listen',
        '127.0.0.1',
      ],
      io,
    )
    const node = await io.node
    const master = node.master!
    const backupLines = async (): Promise<string[]> => {
      const out = testIO()
      assert.equal(await nodeMain(['status', '--data', data], out), 0)
      return out.lines.filter((line) => line.startsWith('Backup'))
    }
    try {
      // Not configured: no Backup line.
      assert.deepEqual(await backupLines(), [])
      assert.equal(node.status().backup, undefined)
      await master.settings.set(localOperator, 'backup', {
        repository: bare,
        branch: 'backups',
      })
      // The save that made the deploy key backs up on Back up now.
      assert.equal(master.backups.status().nextAt, undefined)
      // The master's own worker reports itself as it starts, and what VMs
      // it can host once it has looked, which a backup holds: both come first.
      const hosts = canHostVms() || isProxmoxNode()
      const reported = (): boolean => {
        const own = master.scheduler.inventoryOf(node.identity.fingerprint)
        return own != null && (!hosts || own.vmHost != null)
      }
      const deadline = Date.now() + 8000
      while (!reported() && Date.now() < deadline)
        await new Promise((resolve) => setTimeout(resolve, 25))
      assert(reported())
      const pushed = (await master.backups.backup()).lastSuccess!
      const at = new Date(pushed.at).toISOString()
      const sha = pushed.commit.slice(0, 8)
      assert.deepEqual(await backupLines(), [
        `Backup: last pushed ${at} (${sha})`,
      ])
      // Nothing changed since: the next backup pushes nothing.
      const quiet = await master.backups.backup()
      assert.equal(quiet.lastSuccess?.commit, pushed.commit)
      const unchanged = new Date(quiet.lastUnchanged!.at).toISOString()
      assert.deepEqual(await backupLines(), [
        `Backup: unchanged as of ${unchanged}, last pushed ${at} (${sha})`,
      ])
      const json = testIO()
      assert.equal(
        await nodeMain(['status', '--data', data, '--json'], json),
        0,
      )
      assert.equal(
        JSON.parse(json.lines[0]!).backup,
        `unchanged as of ${unchanged}, last pushed ${at} (${sha})`,
      )
    } finally {
      io.stop()
      assert.equal(await done, 0)
    }
  })

  it('U5 prints a master’s cloud spend and what is left of the budget once something is spent, and neither while it cannot be read', async () => {
    const data = path.join(root, 'budget')
    const io = testIO()
    const done = nodeMain(
      [
        '--data',
        data,
        '--port',
        '0',
        '--link-port',
        '0',
        '--listen',
        '127.0.0.1',
      ],
      io,
    )
    const master = (await io.node).master!
    let dollars = 0
    let broken = false
    master.cloudSpend.register({
      kind: 'testMachines',
      spends: () => true,
      rows: async () => {
        await Promise.resolve()
        if (broken) throw new Error('the meter is down')
        return [
          {
            kind: 'testMachines',
            account: 'do',
            category: 'testMachines',
            owner: 'key:k1',
            dollars,
          },
        ]
      },
    })
    /** The status's lines about the budget, and `--json`'s field, after a pass. */
    const budget = async (): Promise<{ lines: string[]; json: unknown }> => {
      // One under way may have read the spend before the change.
      await master.pools.tick()
      await master.pools.tick()
      const out = testIO()
      assert.equal(await nodeMain(['status', '--data', data], out), 0)
      const json = testIO()
      assert.equal(
        await nodeMain(['status', '--data', data, '--json'], json),
        0,
      )
      return {
        lines: out.lines.filter((line) => /cloud budget/i.test(line)),
        json: JSON.parse(json.lines[0]!).cloudBudget,
      }
    }
    try {
      await master.settings.set(localOperator, 'cloud', {
        monthlyBudget: 1000,
        pools: [],
      })
      assert.deepEqual(await budget(), { lines: [], json: undefined })
      dollars = 412.4
      const under = '$412.40 of $1000 spent this month, $587.60 left'
      assert.deepEqual(await budget(), {
        lines: [`Cloud budget: ${under}`],
        json: under,
      })
      dollars = 1012
      const over = '$1012.00 of $1000 spent this month, $12.00 over'
      const past = await budget()
      assert.equal(past.json, over)
      assert.equal(past.lines[0], `Cloud budget: ${over}`)
      assert.match(
        past.lines[1]!,
        /^Notice: The monthly cloud budget of \$1000 is spent\. It resets on /,
      )
      broken = true
      assert.deepEqual(await budget(), {
        lines: [
          'Notice: The monthly cloud budget cannot be checked: The cloud spend of testMachines (the meter is down) could not be read',
        ],
        json: undefined,
      })
    } finally {
      io.stop()
      assert.equal(await done, 0)
    }
    // A stopped master has no pass to print.
    assert.equal(statusFromFiles(data).cloudBudget, undefined)
  })

  it('reports status from a running node, from a stopped one, and without secrets', async () => {
    const data = path.join(root, 'w')
    const io = testIO()
    const done = nodeMain(
      [
        'worker',
        '--data',
        data,
        '--port',
        '0',
        '--link-port',
        '0',
        '--listen',
        '127.0.0.1',
      ],
      io,
    )
    const node = await io.node
    const key = io.lines.find((line) => line.startsWith('Pairing key: '))!
    const running = testIO()
    assert.equal(await nodeMain(['status', '--data', data], running), 0)
    assert(running.lines.includes('Role: worker'))
    assert(running.lines.includes(`State: running (PID ${process.pid})`))
    assert(running.lines.includes(`Fingerprint: ${node.identity.fingerprint}`))
    assert(running.lines.includes('Pairing: waiting'))
    assert(!running.lines.some((line) => line.startsWith('Cloud budget')))
    assert(
      !running.lines.join('\n').includes(parsePairingKey(key.slice(13)).secret),
    )
    const json = testIO()
    assert.equal(await nodeMain(['status', '--data', data, '--json'], json), 0)
    assert.equal(JSON.parse(json.lines[0]!).state, 'running')
    // While the control socket is gone the lock still shows the node running.
    await node.control.close()
    const viaLock = await nodeStatus(data, (command) =>
      controlRequest(data, command),
    )
    assert.equal(viaLock.state, 'running')
    assert.equal(viaLock.pid, process.pid)
    io.stop()
    await done
    const stopped = testIO()
    assert.equal(await nodeMain(['status', '--data', data], stopped), 0)
    assert(stopped.lines.includes('State: stopped'))
    assert(stopped.lines.includes(`Pin: ${node.identity.pin}`))
    writeFileSync(path.join(data, 'master.json'), '{}', { mode: 0o600 })
    assert.equal(statusFromFiles(data).pairing, 'paired')
    const missing = testIO()
    assert.equal(
      await nodeMain(['status', '--data', path.join(root, 'none')], missing),
      1,
    )
    assert.match(missing.errors[0]!, /No Mason data directory/)
    assert.equal(await nodeMain(['status', 'extra'], testIO()), 1)
    const fresh = path.join(root, 'fresh')
    mkdirSync(fresh, { mode: 0o700 })
    assert.deepEqual(
      {
        role: statusFromFiles(fresh).role,
        setup: statusFromFiles(fresh).setup,
        fingerprint: statusFromFiles(fresh).fingerprint,
      },
      { role: 'master', setup: 'waiting', fingerprint: undefined },
    )
    const help = testIO()
    assert.equal(await nodeMain(['help'], help), 0)
    assert.match(help.lines[0]!, /^Usage:/)
    for (const argv of [
      ['--help'],
      ['-h'],
      ['setup', '--help'],
      ['update', '--help'],
      ['status', '-h'],
      ['worker', '--data', root, '--help'],
    ]) {
      const asked = testIO()
      assert.equal(await nodeMain(argv, asked), 0, argv.join(' '))
      assert.match(asked.lines[0]!, /^Usage:/)
      assert.deepEqual(asked.errors, [])
    }
    const unknown = testIO()
    assert.equal(await nodeMain(['frobnicate'], unknown), 1)
    assert.match(unknown.errors[0]!, /^Usage:/)
  })

  it('lists only the lifecycle commands in its help', async () => {
    const help = testIO()
    assert.equal(await nodeMain(['help'], help), 0)
    const text = help.lines.join('\n')
    for (const command of [
      'masond status',
      'masond setup',
      'masond update',
      'masond host import',
    ])
      assert(text.includes(command), command)
    for (const command of [
      'keys create',
      'nodes add',
      'runs list',
      'cluster check [',
      'apple sign-in',
      'releases list',
      'backup  ',
      'api <',
    ])
      assert(!text.includes(command), command)
  })

  it('names mason for every moved command and runs none of them', async () => {
    const moved: Array<[string[], string]> = [
      ...[
        'keys',
        'projects',
        'runs',
        'nodes',
        'cluster',
        'cloud',
        'people',
        'groups',
        'settings',
        'releases',
        'apple',
        'recover',
        'api',
        'backup',
      ].map((command): [string[], string] => [[command], command]),
      [['host', 'trust-root', '--file', 'x'], 'host trust-root'],
    ]
    for (const [argv, name] of moved) {
      const io = testIO()
      assert.equal(await nodeMain(argv, io), 1, name)
      assert.deepEqual(io.errors, [
        `\`${name}\` is a mason command now: run \`mason ${name} …\``,
      ])
      assert.deepEqual(io.lines, [])
    }
    // host import is still the node's own: its usage, not the moved message.
    const hostImport = testIO()
    assert.equal(await nodeMain(['host', 'import'], hostImport), 1)
    assert.equal(hostImport.errors.length, 1)
    assert(
      hostImport.errors[0]!.startsWith('Usage: mason host import'),
      hostImport.errors[0],
    )
  })

  it('serves the web listener with --web-cert, or plain HTTP only on loopback', async () => {
    const certificate = createCertificate(['127.0.0.1'])
    writeFileSync(path.join(root, 'web.crt'), certificate.cert)
    writeFileSync(path.join(root, 'web.key'), certificate.key)
    const io = testIO()
    const done = nodeMain(
      [
        'host',
        '--data',
        path.join(root, 'h'),
        '--port',
        '0',
        '--link-port',
        '0',
        '--listen',
        '127.0.0.1',
        '--web-cert',
        path.join(root, 'web.crt'),
        '--web-key',
        path.join(root, 'web.key'),
      ],
      io,
    )
    const node = await io.node
    const pin = publicKeyPin(certificate.cert)
    assert.equal(node.web!.certificate!.pin, pin)
    assert.notEqual(pin, node.identity.pin)
    assert.equal((await get(node.web!.url + '/health', pin)).status, 200)
    io.stop()
    await done
    const plain = testIO()
    const plainDone = nodeMain(
      [
        '--data',
        path.join(root, 'p'),
        '--port',
        '0',
        '--listen',
        '127.0.0.1',
        '--web-plain',
      ],
      plain,
    )
    const plainNode = await plain.node
    assert.match(plainNode.web!.url, /^http:\/\/127\.0\.0\.1:/)
    assert.equal(plainNode.web!.certificate, undefined)
    assert.equal((await fetch(plainNode.web!.url + '/health')).status, 200)
    plain.stop()
    await plainDone
    // A host behind a local terminator: plain web on loopback, the link on
    // its own address.
    const split = testIO()
    const splitDone = nodeMain(
      [
        'host',
        '--data',
        path.join(root, 'split'),
        '--port',
        '0',
        '--link-port',
        '0',
        '--listen',
        '127.0.0.1',
        '--web-plain',
        '--link-listen',
        '::1',
      ],
      split,
    )
    const splitNode = await split.node
    assert.match(splitNode.web!.url, /^http:\/\/127\.0\.0\.1:/)
    assert.equal(
      (splitNode.link!.server.address() as AddressInfo).address,
      '::1',
    )
    assert(split.lines.includes(`Link: [::1]:${splitNode.link!.port}`))
    split.stop()
    await splitDone
    const refused = testIO()
    assert.equal(
      await nodeMain(
        ['--data', path.join(root, 'q'), '--port', '0', '--web-plain'],
        refused,
      ),
      1,
    )
    assert.match(refused.errors[0]!, /loopback --listen/)
    const identity = plainNode.identity
    assert.throws(
      () =>
        webCertificate(identity, {
          port: 0,
          listen: '10.0.0.1',
          webPlain: true,
        }),
      /loopback/,
    )
    assert.throws(
      () =>
        webCertificate(identity, {
          port: 0,
          listen: '127.0.0.1',
          webPlain: true,
          webCert: 'x',
        }),
      /cannot be combined/,
    )
    assert.throws(
      () => webCertificate(identity, { port: 0, webCert: 'x' }),
      /go together/,
    )
    assert(
      isLoopback('localhost') && isLoopback('::1') && isLoopback('127.0.0.2'),
    )
    assert(!isLoopback('10.0.0.1') && !isLoopback('::'))
    const v6 = testIO()
    const v6Done = nodeMain(
      ['--data', path.join(root, 'v6'), '--port', '0', '--listen', '::1'],
      v6,
    )
    const v6Node = await v6.node
    assert.match(v6Node.web!.url, /^https:\/\/\[::1\]:/)
    v6.stop()
    await v6Done
  })

  it('names a web listener by its address, or by the host name for a wildcard bind', () => {
    assert.equal(webAddress('https', '10.0.0.5', 9320), 'https://10.0.0.5:9320')
    assert.equal(webAddress('http', '::1', 9320), 'http://[::1]:9320')
    for (const listen of [undefined, '0.0.0.0', '::'])
      assert.equal(
        webAddress('https', listen, 9320),
        `https://${hostname()}:9320`,
      )
  })

  it('takes a worker’s --web-origin as an https origin and passes it on to its service', () => {
    const parsed = parseRoleCommand('worker', [
      '--listen',
      '127.0.0.1',
      '--web-plain',
      '--web-origin',
      'https://worker.example.test/',
    ])
    assert.equal(parsed.options.webOrigin, 'https://worker.example.test')
    assert.deepEqual(parsed.serviceArgs, [
      '--listen',
      '127.0.0.1',
      '--web-origin',
      'https://worker.example.test/',
      '--web-plain',
    ])
    assert.equal(
      parseRoleCommand('worker', [
        '--web-origin',
        'https://w.example.test:8443',
      ]).options.webOrigin,
      'https://w.example.test:8443',
    )
    // Without an https origin a plain worker would send browsers to http,
    // where its Secure session cookie is dropped.
    assert.throws(
      () =>
        parseRoleCommand('worker', ['--listen', '127.0.0.1', '--web-plain']),
      /--web-plain on a worker needs --web-origin/,
    )
    for (const value of [
      'http://w.example.test',
      'https://w.example.test/path',
      'https://w.example.test/?q',
      'https://user@w.example.test',
      'w.example.test',
    ])
      assert.throws(
        () => parseRoleCommand('worker', ['--web-origin', value]),
        /--web-origin must be an https origin/,
        value,
      )
    for (const role of ['master', 'host'] as const)
      assert.throws(
        () =>
          parseRoleCommand(role, ['--web-origin', 'https://w.example.test']),
        /--web-origin is for a worker/,
      )
  })

  it('lists reachable addresses without link-local IPv6 ones', () => {
    assert.deepEqual(reachableAddresses(9311, '10.0.0.5'), ['10.0.0.5:9311'])
    assert.deepEqual(reachableAddresses(9311, '::1'), ['[::1]:9311'])
    const all = reachableAddresses(9310)
    assert(all.length >= 1)
    assert(
      all.every((entry) => entry.endsWith(':9310') && !/^\[fe80:/i.test(entry)),
    )
    assert.deepEqual(defaultPorts, {
      master: 9300,
      host: 9200,
      link: 9310,
      worker: 9320,
      mesh: 9330,
    })
  })

  it('chooses each role’s web port without binding it', () => {
    assert.equal(webPortFor('worker'), 9320)
    assert.equal(webPortFor('worker', 0), 0)
    assert.equal(webPortFor('worker', 19233), 19233)
    assert.equal(webPortFor('host'), 9200)
    assert.equal(webPortFor('master'), 9300)
    // A master with a co-worker is a master.
    assert.equal(
      parseRoleCommand('master', ['--worker']).options.role,
      'master',
    )
    assert.equal(webPortFor('master', undefined), 9300)
  })

  it('installs a per-user LaunchAgent on macOS for the sudo user', () => {
    const system = fakeSystem({
      env: { SUDO_USER: 'builder' },
      users: { builder: { uid: 501, gid: 20, home: '/Users/builder' } },
    })
    const request = {
      role: 'worker' as const,
      program: ['/opt/mason/0.1.0/bin/node', '/opt/mason/0.1.0/lib/cli.js'],
      args: ['--link-port', '9410'],
    }
    const installed = installService(request, system)
    assert.equal(installed.label, 'app.mason.worker')
    assert.equal(
      installed.file,
      '/Users/builder/Library/LaunchAgents/app.mason.worker.plist',
    )
    assert.equal(installed.data, '/Users/builder/.mason')
    const file = system.files.get(installed.file)!
    assert.equal(file.uid, 501)
    assert.equal(file.mode, 0o644)
    assert.match(
      file.content,
      /<string>worker<\/string>\s*<string>--data<\/string>\s*<string>\/Users\/builder\/.mason<\/string>\s*<string>--link-port<\/string>\s*<string>9410<\/string>/,
    )
    assert.match(file.content, /<key>RunAtLoad<\/key><true\/>/)
    assert(system.dirs.includes('/Users/builder/.mason 501 700'))
    assert.deepEqual(system.commands, [
      'launchctl bootout gui/501/app.mason.worker',
      'launchctl enable gui/501/app.mason.worker',
      'launchctl bootstrap gui/501 /Users/builder/Library/LaunchAgents/app.mason.worker.plist',
    ])
    // Installing again rewrites the same file and reloads it.
    installService(request, system)
    assert.equal(system.files.size, 1)
    assert.equal(system.commands.length, 6)
    const master = installService(
      {
        role: 'master',
        coWorker: true,
        data: '/Users/builder/.mason-worker & co',
        program: ['mason'],
        args: ['--worker', '--port', '9400'],
      },
      system,
    )
    const content = system.files.get(master.file)!.content
    assert.match(
      content,
      /<string>master<\/string>\s*<string>--worker<\/string>/,
    )
    assert.equal((content.match(/--worker/g) ?? []).length, 1)
    assert.match(content, /&amp; co/)
    const removed = uninstallService({ role: 'worker' }, system)
    assert.equal(removed.file, installed.file)
    assert(!system.files.has(installed.file))
    assert.equal(
      system.commands.at(-1),
      'launchctl bootout gui/501/app.mason.worker',
    )
  })

  it('U13 installs a macOS host’s updater job: root’s for a program outside the home, the user’s for one inside it', () => {
    const system = fakeSystem({
      env: { SUDO_USER: 'ada' },
      users: { ada: { uid: 501, gid: 20, home: '/Users/ada' } },
    })
    const daemon = '/Library/LaunchDaemons/app.mason.host-update-501.plist'
    const agent =
      '/Users/ada/Library/LaunchAgents/app.mason.host-update-501.plist'
    const request = {
      role: 'host' as const,
      data: '/Users/ada/a & b',
      program: ['/opt/mason/current/bin/masond'],
      args: ['--port', '9200'],
    }
    installService(request, system)
    const root = system.files.get(daemon)!
    assert.equal(root.uid, 0)
    assert.equal(root.mode, 0o644)
    assert(!system.files.has(agent))
    assert.match(
      root.content,
      /<array>\s*<string>\/opt\/mason\/current\/bin\/masond<\/string>\s*<string>update<\/string>\s*<string>--request<\/string>\s*<string>\/Users\/ada\/a &amp; b\/update-request\.json<\/string>\s*<\/array>/,
    )
    assert.match(
      root.content,
      /<key>PathState<\/key>\s*<dict>\s*<key>\/Users\/ada\/a &amp; b\/update-request\.json<\/key><true\/>/,
    )
    assert.match(root.content, /<key>SUDO_UID<\/key><string>501<\/string>/)
    assert.match(root.content, /\/Library\/Logs\/mason-host-update-501\.log/)
    assert.doesNotMatch(root.content, /RunAtLoad/)
    assert.deepEqual(system.commands, [
      'launchctl bootout gui/501/app.mason.host',
      'launchctl enable gui/501/app.mason.host',
      'launchctl bootstrap gui/501 /Users/ada/Library/LaunchAgents/app.mason.host.plist',
      'launchctl bootout system/app.mason.host-update-501',
      'launchctl bootout gui/501/app.mason.host-update-501',
      'launchctl enable system/app.mason.host-update-501',
      `launchctl bootstrap system ${daemon}`,
    ])
    // A program the user can write is never root's: root's job goes.
    system.commands.length = 0
    installService(
      { ...request, program: ['/Users/ada/.mason/app/current/bin/masond'] },
      system,
    )
    assert(!system.files.has(daemon))
    const own = system.files.get(agent)!
    assert.equal(own.uid, 501)
    assert.equal(own.mode, 0o644)
    assert.doesNotMatch(own.content, /SUDO_UID|\/Library\/Logs/)
    assert.match(own.content, /\/Users\/ada\/a &amp; b\/host-update\.log/)
    assert(system.commands.includes(`launchctl bootstrap gui/501 ${agent}`))
    assert(
      system.commands.includes(
        'launchctl bootout system/app.mason.host-update-501',
      ),
    )
    // Removing the host removes both.
    system.files.set(daemon, root)
    system.commands.length = 0
    uninstallService({ role: 'host' }, system)
    assert.equal(system.files.size, 0)
    assert.deepEqual(system.commands, [
      'launchctl bootout system/app.mason.host-update-501',
      'launchctl bootout gui/501/app.mason.host-update-501',
      'launchctl bootout gui/501/app.mason.host',
    ])
    // The other roles have none.
    installService({ ...request, role: 'worker' }, system)
    installService({ ...request, role: 'master' }, system)
    assert.deepEqual(
      [...system.files.keys()].filter((file) => file.includes('update')),
      [],
    )
  })

  it('U13 gives each account of a Mac its own updater', () => {
    const system = fakeSystem({
      users: {
        ada: { uid: 501, gid: 20, home: '/Users/ada' },
        bob: { uid: 502, gid: 20, home: '/Users/bob' },
      },
    })
    const program = ['/opt/mason/current/bin/masond']
    const updaters = (): string[] =>
      [...system.files.keys()].filter((file) => file.includes('host-update'))
    const daemon = (uid: number): string =>
      `/Library/LaunchDaemons/app.mason.host-update-${uid}.plist`
    for (const user of ['ada', 'bob'])
      installService({ role: 'host', user, program, args: [] }, system)
    assert.deepEqual(updaters(), [daemon(501), daemon(502)])
    const readFile = (file: string): string | undefined =>
      system.files.get(file)?.content
    for (const [uid, home] of [
      [501, '/Users/ada'],
      [502, '/Users/bob'],
    ] as const)
      assert(
        hasUpdater(
          path.join(home, '.mason'),
          'host',
          { platform: 'darwin', readFile },
          { uid, home },
        ),
      )
    system.commands.length = 0
    uninstallService({ role: 'host', user: 'bob' }, system)
    assert.deepEqual(updaters(), [daemon(501)])
    assert(!system.commands.some((command) => command.includes('501')))
  })

  it('U13 writes no updater that root would run from files another account can change, and says what to do', () => {
    const users = { ada: { uid: 501, gid: 20, home: '/Users/ada' } }
    const install = (
      platform: 'darwin' | 'linux',
      program: string,
      found: ReturnType<ServiceSystem['changeable']>,
    ): ReturnType<typeof fakeSystem> & { notice?: string } => {
      const system = fakeSystem({ platform, users, changeable: () => found })
      // One an earlier install left goes.
      const left =
        platform === 'darwin'
          ? '/Library/LaunchDaemons/app.mason.host-update-501.plist'
          : '/etc/systemd/system/mason-host-update.path'
      system.files.set(left, { content: '', uid: 0, mode: 0o644 })
      const { notice } = installService(
        { role: 'host', user: 'ada', program: [program], args: [] },
        system,
      )
      return { ...system, ...(notice == null ? {} : { notice }) }
    }
    for (const platform of ['darwin', 'linux'] as const)
      for (const [program, file, uid, renewable, says] of [
        [
          '/opt/mason/current/bin/masond',
          '/opt/mason/2.18.0/bin',
          501,
          true,
          /user 501 can change \/opt\/mason\/2\.18\.0\/bin\. Run sudo mason update, .* then this command again\.$/,
        ],
        [
          '/Users/bob/.mason/app/current/bin/masond',
          '/Users/bob',
          502,
          false,
          /user 502 can change \/Users\/bob\. Install Mason with install\.sh as root, without --user/,
        ],
        [
          '/srv/mason/current/bin/masond',
          '/srv/mason',
          0,
          false,
          /other accounts can change \/srv\/mason\. Make it root’s: sudo chown root \/srv\/mason && sudo chmod go-w \/srv\/mason, then run this command again\.$/,
        ],
      ] as const) {
        const system = install(platform, program, { file, uid, renewable })
        assert.match(system.notice!, /^The host runs, but has no updater: /)
        assert.match(system.notice!, says)
        assert.deepEqual(
          [...system.files.keys()].filter((name) => name.includes('update')),
          [],
        )
        assert(
          system.commands.includes(
            platform === 'darwin'
              ? 'launchctl bootstrap gui/501 /Users/ada/Library/LaunchAgents/app.mason.host.plist'
              : 'systemctl restart mason-host',
          ),
        )
      }
    // The user's own job on macOS is not root's, so its files are the user's.
    const own = install('darwin', '/Users/ada/.mason/app/current/bin/masond', {
      file: '/Users/ada',
      uid: 501,
      renewable: false,
    })
    assert.equal(own.notice, undefined)
  })

  it('U13 a host that runs from a source checkout gets no updater, in the home or not', () => {
    const users = { ada: { uid: 501, gid: 20, home: '/Users/ada' } }
    for (const [platform, repo] of [
      ['darwin', '/Users/ada/mason'],
      ['darwin', '/opt/src'],
      ['linux', '/opt/src'],
    ] as const) {
      const system = fakeSystem({ platform, users })
      const { notice } = installService(
        {
          role: 'host',
          user: 'ada',
          program: ['/usr/bin/node', `${repo}/lib/cli.js`],
          args: [],
        },
        system,
      )
      assert.equal(
        notice,
        'The host runs, but has no updater. This Mason runs from a source checkout; update it with git.',
      )
      assert(![...system.files.keys()].some((file) => file.includes('update')))
    }
  })

  it('U16 worker --install adds no helper that root would run from files another account can change, and renews them first', async () => {
    const helpers = {
      darwin: '/Library/LaunchDaemons/app.mason.helper.plist',
      linux: '/etc/systemd/system/mason-helper.service',
    }
    const made = createCertificate(['helper'])
    const install = async (
      platform: 'darwin' | 'linux',
      found: NonNullable<ReturnType<ServiceSystem['changeable']>>,
      renews: boolean,
    ): Promise<{ text: string; helper: boolean; commands: string[] }> => {
      let renewed = false
      const system = fakeSystem({
        platform,
        users: { ada: { uid: 501, gid: 20, home: '/Users/ada' } },
        changeable: () => (renewed ? undefined : found),
      })
      // An earlier install's helper.
      system.files.set(helpers[platform], { content: 'old', uid: 0, mode: 0 })
      const pairing = path.join(root, 'helper-pairing.json')
      writeFileSync(
        pairing,
        JSON.stringify({
          cert: made.cert,
          key: made.key,
          secret: 'p'.repeat(43),
        }),
      )
      const io = testIO({
        program: () => ['/opt/mason/current/bin/masond'],
        install: () => ({
          kind: 'system',
          appRoot: '/opt/mason/2.17.0',
          prefix: '/opt/mason',
        }),
        renew: async () => {
          if (!renews)
            throw new Error('/opt/mason/2.17.0/release has no tarball')
          renewed = true
        },
        system: () => system,
      })
      const data = path.join(root, 'helper data')
      const args = ['--user', 'ada', '--data', data, '--pairing-file', pairing]
      assert.equal(await nodeMain(['worker', '--install', ...args], io), 0)
      const text = [...io.lines, ...io.errors].join('\n')
      assert.match(text, /Installed (app\.mason\.|mason-)worker for ada/)
      const helper = system.files.get(helpers[platform])
      return {
        text,
        helper: helper != null && helper.content !== 'old',
        commands: system.commands,
      }
    }
    const builders = {
      file: '/opt/mason/2.17.0/bin',
      uid: 501,
      renewable: true,
    }
    for (const platform of ['darwin', 'linux'] as const) {
      const done = await install(platform, builders, true)
      assert(done.helper)
      assert.match(done.text, /again as root’s\.[^]*Installed .*helper/)
      const failed = await install(platform, builders, false)
      assert(!failed.helper)
      assert.match(
        failed.text,
        /The worker runs, but without its privileged helper: root runs Mason only from files that root alone can change, and user 501 can change \/opt\/mason\/2\.17\.0\/bin\. Without the helper, it installs no Xcode, .* Run sudo mason update, .* then this command again\./,
      )
      assert(
        failed.commands.includes(
          platform === 'darwin'
            ? 'launchctl bootout system/app.mason.helper'
            : 'systemctl disable --now mason-helper',
        ),
        'the earlier helper stops',
      )
      const prefix = { file: '/opt/mason', uid: 501, renewable: false }
      const above = await install(platform, prefix, true)
      assert(!above.helper)
      assert.match(
        above.text,
        /without its privileged helper: .*Make it root’s: sudo chown root \/opt\/mason && sudo chmod go-w \/opt\/mason, then run this command again\./,
      )
    }
  })

  it('U16 a worker reports files that are not root’s only when the installed helper runs from them', () => {
    const program = ['/opt/mason/current/bin/masond']
    const found = { file: '/opt/mason/2.17.0/bin', uid: 501, renewable: true }
    const ask = (
      unit: string | undefined,
      changeable: ServiceSystem['changeable'],
    ): ReturnType<typeof installProblem> =>
      installProblem(program, {
        platform: 'linux',
        readFile: (file) =>
          file === '/etc/systemd/system/mason-helper.service'
            ? unit
            : undefined,
        changeable,
      })
    const unit = `ExecStart=${program[0]!} helper --user ada\n`
    assert.deepEqual(
      ask(unit, () => found),
      {
        renewable: true,
        problem:
          'root runs Mason only from files that root alone can change, and user 501 can change /opt/mason/2.17.0/bin. Run sudo mason update on it, which installs the files again as root',
      },
    )
    assert.match(
      ask(unit, () => ({ file: '/opt', uid: 0, renewable: false }))!.problem,
      /other accounts can change \/opt\. Make it root’s: .*, then run sudo mason update$/,
    )
    for (const none of [
      ask(undefined, () => found),
      ask('ExecStart=/srv/other/bin/masond helper', () => found),
      ask(unit, () => undefined),
      ask(unit, () => {
        throw new Error('EACCES')
      }),
    ])
      assert.equal(none, undefined)
  })

  it('U16 a helper started from files that are not root’s installs them again and starts anew, or serves and says what to do', async () => {
    const run = async (
      renews: boolean,
    ): Promise<{ lines: string[]; served: boolean }> => {
      let renewed = false
      const socket = path.join(root, `h${renews ? 1 : 0}`, 'h.sock')
      const io = testIO({
        program: () => ['/opt/mason/current/bin/masond'],
        install: () => ({
          kind: 'system',
          appRoot: '/opt/mason/2.17.0',
          prefix: '/opt/mason',
        }),
        renew: async () => {
          if (!renews) throw new Error('no tarball')
          renewed = true
        },
        system: () =>
          fakeSystem({
            users: { ada: { uid: 501, gid: 20, home: root } },
            readFile: () => '<string>/opt/mason/current/bin/masond</string>',
            changeable: () =>
              renewed
                ? undefined
                : { file: '/opt/mason/2.17.0', uid: 501, renewable: true },
          }),
      })
      const helping = nodeMain(
        ['helper', '--user', 'ada', '--socket', socket],
        io,
      )
      if (!renews) io.stop()
      assert.equal(await helping, 0, io.errors.join('\n'))
      return {
        lines: io.lines,
        served: io.lines.includes('Mason helper serving ada'),
      }
    }
    const renewed = await run(true)
    assert(!renewed.served)
    assert.match(renewed.lines.at(-1)!, /^Starting again/)
    const kept = await run(false)
    assert(kept.served)
    assert.match(kept.lines.join('\n'), /Notice: .*Run sudo mason update on it/)
  })

  it('U13 a host whose updater launchd refuses still runs, and says so', () => {
    const commands: string[] = []
    const system = fakeSystem({
      env: { SUDO_USER: 'ada' },
      users: { ada: { uid: 501, gid: 20, home: '/Users/ada' } },
      run: (command, args) => {
        const line = [command, ...args].join(' ')
        commands.push(line)
        if (/bootstrap system /.test(line))
          throw new Error('Bootstrap failed: 5')
      },
    })
    const { notice, file } = installService(
      { role: 'host', program: ['/opt/mason/current/bin/masond'], args: [] },
      system,
    )
    assert.match(
      notice!,
      /^The host runs, but has no updater: Bootstrap failed: 5\. Run this command again/,
    )
    assert(commands.includes(`launchctl bootstrap gui/501 ${file}`))
    assert.deepEqual([...system.files.keys()], [file])
  })

  it('U13 host --install unpacks a system install again as root’s before it writes the updater', async () => {
    const data = path.join(root, 'renew')
    const made = createCertificate(['renewed'])
    const run = async (
      renew: (prefix: string) => Promise<void>,
      kind: 'system' | 'user' = 'system',
    ): Promise<string> => {
      let renewed = false
      const io = testIO({
        program: () => ['/x/current/bin/masond'],
        install: () => ({ kind, appRoot: '/x/1', prefix: '/x', bindir: '/b' }),
        renew: async (prefix) => {
          await renew(prefix)
          renewed = true
        },
        system: () =>
          fakeSystem({
            platform: 'linux',
            users: { ada: { uid: 501, gid: 20, home: '/Users/ada' } },
            changeable: () =>
              renewed
                ? undefined
                : { file: '/x/1/bin', uid: 501, renewable: true },
          }),
      })
      const pairing = path.join(root, 'pairing.json')
      writeFileSync(
        pairing,
        JSON.stringify({
          cert: made.cert,
          key: made.key,
          secret: 'p'.repeat(43),
        }),
      )
      await nodeMain(
        [
          'host',
          '--install',
          '--user',
          'ada',
          '--data',
          data,
          '--pairing-file',
          pairing,
        ],
        io,
      )
      return [...io.lines, ...io.errors].join('\n')
    }
    const done = await run(async (prefix) => assert.equal(prefix, '/x'))
    assert.match(done, /Installed the files in \/x again as root’s\./)
    assert.doesNotMatch(done, /no updater/)
    const failed = await run(async () => {
      throw new Error('No tarball')
    })
    assert.match(failed, /Could not install .* as root’s: No tarball\./)
    assert.match(failed, /has no updater: .*Run sudo mason update/)
    assert.match(
      await run(
        async () => assert.fail('a user install is not root’s'),
        'user',
      ),
      /has no updater/,
    )
  })

  it('U13 the remedy a node gives its master installs the same service, with its updater', async () => {
    const data = path.join(root, 'remedy data')
    const args = [
      '--port',
      '0',
      '--link-port',
      '0',
      '--listen',
      '127.0.0.1',
      '--web-plain',
    ]
    const service = testIO({ program: () => ['/srv/my mason/bin/masond'] })
    const running = nodeMain(['host', '--data', data, ...args], service)
    const node = await service.node
    const master = await startNode(
      {
        role: 'master',
        data: path.join(root, 'remedy-master'),
        port: 0,
        listen: '127.0.0.1',
      },
      () => undefined,
    )
    let refusal = ''
    try {
      const { registry } = master.master!
      const { fingerprint } = await registry.add(
        `127.0.0.1:${node.link!.port}`,
        node.pairing!.key()!,
      )
      await assert.rejects(
        registry.link(fingerprint)!.request('node.update', {
          version: '99.0.0',
        }),
        (error: Error) => {
          refusal = error.message
          return true
        },
      )
    } finally {
      await master.close()
      service.stop()
      await running
    }
    const remedy =
      /its service has no updater\. Run this on it once: (sudo '\/srv\/my mason\/bin\/masond' host --install .*)$/.exec(
        refusal,
      )?.[1]
    assert(remedy != null, refusal)
    const words = [...remedy.matchAll(/'([^']*)'|(\S+)/g)].map(
      (match) => match[1] ?? match[2]!,
    )
    const command = parseRoleCommand('host', words.slice(3))
    const user = command.user ?? 'mason'
    for (const platform of ['linux', 'darwin'] as const) {
      const install = (
        given: string[],
        extra: object,
      ): Map<string, unknown> => {
        const system = fakeSystem({
          platform,
          users: { [user]: { uid: 501, gid: 20, home: '/srv/ada' } },
        })
        installService(
          {
            role: 'host',
            user,
            program: ['/opt/mason/current/bin/masond'],
            args: given,
            ...extra,
          },
          system,
        )
        return system.files
      }
      const again = install(command.serviceArgs, { data: command.dataFlag! })
      assert.deepEqual(again, install(args, { data: node.dir }))
      assert([...again.keys()].some((file) => file.includes('host-update')))
    }
  })

  it('U47 writes --forward-ports into the installed service’s arguments for master --worker and worker', () => {
    const system = fakeSystem({
      env: { SUDO_USER: 'builder' },
      users: { builder: { uid: 501, gid: 20, home: '/srv/builder' } },
    })
    const master = parseRoleCommand('master', [
      '--worker',
      '--forward-ports',
      '42000-42099',
      '--install',
    ])
    const plist = system.files.get(
      installService(
        {
          role: 'master',
          coWorker: true,
          program: ['mason'],
          args: master.serviceArgs,
        },
        system,
      ).file,
    )!.content
    assert.match(
      plist,
      /<string>master<\/string>\s*<string>--worker<\/string>\s*<string>--data<\/string>\s*<string>[^<]+<\/string>\s*<string>--forward-ports<\/string>\s*<string>42000-42099<\/string>/,
    )
    const linux = fakeSystem({
      platform: 'linux',
      env: { SUDO_USER: 'deploy' },
      users: { deploy: { uid: 1000, gid: 1000, home: '/srv/deploy' } },
    })
    const worker = parseRoleCommand('worker', [
      '--forward-ports',
      '42000-42099',
      '--install',
    ])
    const unit = installService(
      {
        role: 'worker',
        program: ['/opt/mason/bin/mason'],
        args: worker.serviceArgs,
      },
      linux,
    )
    assert.match(
      linux.files.get(unit.file)!.content,
      /^ExecStart=\/opt\/mason\/bin\/mason worker --data \/srv\/deploy\/.mason --forward-ports 42000-42099$/m,
    )
    // Without the flag the service gets none.
    const plain = installService(
      {
        role: 'worker',
        program: ['/opt/mason/bin/mason'],
        args: parseRoleCommand('worker', ['--install']).serviceArgs,
      },
      linux,
    )
    assert.doesNotMatch(linux.files.get(plain.file)!.content, /forward-ports/)
  })

  it('installs a systemd service on Linux, creating the mason user when only root exists', () => {
    const users = { deploy: { uid: 1000, gid: 1000, home: '/home/deploy' } }
    const sudo = fakeSystem({
      platform: 'linux',
      env: { SUDO_USER: 'deploy' },
      users,
    })
    const unit = installService(
      {
        role: 'host',
        program: ['/opt/mason/bin/mason'],
        args: ['--port', '9200', '--web-plain', '--listen', '127.0.0.1'],
      },
      sudo,
    )
    assert.equal(unit.file, '/etc/systemd/system/mason-host.service')
    const content = sudo.files.get(unit.file)!.content
    assert.match(content, /^User=deploy$/m)
    assert.match(content, /^OOMPolicy=continue$/m)
    assert.match(
      content,
      /^ExecStart=\/opt\/mason\/bin\/mason host --data \/home\/deploy\/.mason --port 9200 --web-plain --listen 127.0.0.1$/m,
    )
    assert.equal(sudo.files.get(unit.file)!.uid, 0)
    // The updater: a root oneshot started when the node writes its request.
    const path = sudo.files.get('/etc/systemd/system/mason-host-update.path')!
    assert.equal(path.uid, 0)
    assert.match(
      path.content,
      /^PathExists=\/home\/deploy\/.mason\/update-request.json$/m,
    )
    assert.match(path.content, /^Unit=mason-host-update.service$/m)
    const updater = sudo.files.get(
      '/etc/systemd/system/mason-host-update.service',
    )!
    assert.equal(updater.uid, 0)
    assert.match(updater.content, /^Type=oneshot$/m)
    assert.doesNotMatch(updater.content, /^User=/m)
    assert.match(
      updater.content,
      /^ExecStart=\/opt\/mason\/bin\/mason update --request \/home\/deploy\/.mason\/update-request.json$/m,
    )
    assert.deepEqual(sudo.commands, [
      'systemctl daemon-reload',
      'systemctl enable mason-host',
      'systemctl enable --now mason-host-update.path',
      'systemctl restart mason-host',
    ])
    for (const env of [{}, { SUDO_USER: 'root' }]) {
      const rootOnly = fakeSystem({
        platform: 'linux',
        env,
        groupExists: (name) => name === 'docker',
      })
      const installed = installService(
        {
          role: 'worker',
          program: ['/opt/mason/bin/mason', 'with space'],
          args: [],
        },
        rootOnly,
      )
      assert.equal(installed.user, 'mason')
      assert.equal(installed.data, '/var/lib/mason/.mason')
      assert.deepEqual(rootOnly.created, ['mason /var/lib/mason docker'])
      assert.match(
        rootOnly.files.get(installed.file)!.content,
        /^ExecStart=\/opt\/mason\/bin\/mason "with space" worker/m,
      )
      installService({ role: 'worker', program: ['mason'], args: [] }, rootOnly)
      assert.equal(rootOnly.created.length, 1)
    }
    const explicit = fakeSystem({
      platform: 'linux',
      env: { SUDO_USER: 'deploy' },
      users: { ...users, ci: { uid: 1001, gid: 1001, home: '/srv/ci' } },
    })
    assert.equal(
      installService(
        {
          role: 'worker',
          user: 'ci',
          data: '/srv/ci/data',
          program: ['mason'],
          args: [],
        },
        explicit,
      ).data,
      '/srv/ci/data',
    )
    const removed = uninstallService({ role: 'host' }, sudo)
    assert.equal(removed.label, 'mason-host')
    assert(!sudo.files.has(unit.file))
    assert(!sudo.files.has('/etc/systemd/system/mason-host-update.path'))
    assert(!sudo.files.has('/etc/systemd/system/mason-host-update.service'))
    assert.deepEqual(sudo.commands.slice(-3), [
      'systemctl disable --now mason-host-update.path',
      'systemctl disable --now mason-host',
      'systemctl daemon-reload',
    ])
  })

  it('refuses services without root, as root on macOS, and for missing users', () => {
    const request = { role: 'worker' as const, program: ['mason'], args: [] }
    assert.throws(
      () => installService(request, fakeSystem({ euid: 501 })),
      /needs root/,
    )
    assert.throws(
      () => uninstallService(request, fakeSystem({ euid: 501 })),
      /needs root/,
    )
    assert.throws(
      () => installService(request, fakeSystem({ env: {} })),
      /pass --user/,
    )
    assert.throws(
      () => installService(request, fakeSystem({ env: { SUDO_USER: 'root' } })),
      /pass --user/,
    )
    assert.throws(
      () => uninstallService(request, fakeSystem({ env: {} })),
      /pass --user/,
    )
    assert.throws(
      () =>
        installService(request, fakeSystem({ env: { SUDO_USER: 'ghost' } })),
      /No user named ghost/,
    )
    assert.throws(
      () =>
        uninstallService(request, fakeSystem({ env: { SUDO_USER: 'ghost' } })),
      /No user named ghost/,
    )
    assert.throws(
      () =>
        installService(
          { ...request, user: 'admin' },
          fakeSystem({
            users: { admin: { uid: 0, gid: 0, home: '/var/root' } },
          }),
        ),
      /never runs as root/,
    )
    const broken = fakeSystem({
      platform: 'linux',
      createSystemUser: () => undefined,
    })
    assert.throws(() => installService(request, broken), /Could not create/)
  })

  it('reads users and runs commands through the real system adapter', () => {
    assert.throws(() => hostSystem('win32'), /macOS and Linux/)
    const calls: string[] = []
    const exec = (command: string, args: string[]): string => {
      calls.push([command, ...args].join(' '))
      if (command === 'id') return args[0] === '-u' ? '501\n' : '20\n'
      if (command === 'dscl') return 'NFSHomeDirectory: /Users/builder\n'
      if (command === 'getent' && args[0] === 'passwd')
        return 'deploy:x:1000:1000::/home/deploy:/bin/bash\n'
      if (command === 'getent' && args[1] === 'docker') return 'docker:x:999:\n'
      if (command === 'false' || command === 'getent') throw new Error('exit 2')
      return ''
    }
    const mac = hostSystem('darwin', exec)
    assert.deepEqual(mac.user('builder'), {
      uid: 501,
      gid: 20,
      home: '/Users/builder',
    })
    assert.equal(mac.user('bad name!'), undefined)
    const linux = hostSystem('linux', exec)
    assert.deepEqual(linux.user('deploy'), {
      uid: 501,
      gid: 20,
      home: '/home/deploy',
    })
    assert.equal(linux.groupExists('docker'), true)
    assert.equal(linux.groupExists('wheel'), false)
    linux.createSystemUser('mason', '/var/lib/mason', ['docker'])
    linux.createSystemUser('mason', '/var/lib/mason', [])
    assert(
      calls.includes(
        'useradd --system --create-home --home-dir /var/lib/mason --shell /usr/sbin/nologin --groups docker mason',
      ),
    )
    assert(
      calls.includes(
        'useradd --system --create-home --home-dir /var/lib/mason --shell /usr/sbin/nologin mason',
      ),
    )
    linux.run('false', [], true)
    assert.throws(() => linux.run('false', []), /^Error: false failed: exit 2$/)
    linux.run('true', [])
    // A failure carries the command's own error output.
    const refusing = hostSystem('darwin', () => {
      throw Object.assign(new Error('Command failed'), {
        stderr: 'Bootstrap failed: 5: Input/output error\n',
      })
    })
    assert.throws(
      () => refusing.run('launchctl', ['bootstrap', 'gui/501', 'x.plist']),
      /^Error: launchctl bootstrap gui\/501 x\.plist failed: Bootstrap failed: 5: Input\/output error$/,
    )
    // bootout waits until launchd has let the job go, also when it fails.
    for (const fails of [false, true]) {
      const asked: string[] = []
      const ending = hostSystem('darwin', (command, args) => {
        asked.push([command, ...args].join(' '))
        if (args[0] === 'bootout' ? fails : asked.length > 3)
          throw new Error('exit 113')
        return ''
      })
      ending.run('launchctl', ['bootout', 'gui/501/x'], true)
      assert.deepEqual(asked, [
        'launchctl bootout gui/501/x',
        ...Array(3).fill('launchctl print gui/501/x'),
      ])
    }
    const failing = hostSystem('linux', (command) => {
      if (command === 'id') throw new Error('no such user')
      return ''
    })
    assert.equal(failing.user('nobody-here'), undefined)
    const homeless = hostSystem('linux', (command) =>
      command === 'getent' ? 'x:x:1:1::' : '1',
    )
    assert.equal(homeless.user('x'), undefined)
    const uid = process.getuid!()
    const gid = process.getgid!()
    const real = hostSystem()
    const dir = path.join(root, 'made')
    real.makeDirectory(dir, { uid, gid }, 0o700)
    real.makeDirectory(dir, { uid, gid }, 0o700)
    assert.equal(statSync(dir).mode & 0o777, 0o700)
    real.writeFile(path.join(dir, 'f'), 'x', { uid, gid }, 0o644)
    assert.equal(statSync(path.join(dir, 'f')).mode & 0o777, 0o644)
    real.removeFile(path.join(dir, 'f'))
    assert(!existsSync(path.join(dir, 'f')))
    assert.equal(processIO.program().length, 2)
  })

  it('installs and removes a service from the command line', async () => {
    const system = fakeSystem({
      env: { SUDO_USER: 'builder' },
      users: { builder: { uid: 501, gid: 20, home: root } },
    })
    const data = path.join(root, '.mason')
    // The fake service is started by hand so the command finds its socket.
    const service = testIO()
    const running = nodeMain(
      [
        'worker',
        '--data',
        data,
        '--port',
        '0',
        '--link-port',
        '0',
        '--listen',
        '127.0.0.1',
      ],
      service,
    )
    await service.node
    const io = testIO({ system: () => system })
    assert.equal(
      await nodeMain(['worker', '--install', '--link-port', '9410'], io),
      0,
    )
    assert.match(io.lines[0]!, /Installed app\.mason\.worker for builder/)
    // A worker's install adds the privileged helper's root service too.
    assert.match(io.lines[1]!, /Installed app\.mason\.helper/)
    assert.equal(
      io.lines[2],
      service.lines.find((line) => line.startsWith('Pairing key: ')),
    )
    const removal = testIO({ system: () => system })
    assert.equal(await nodeMain(['worker', '--uninstall'], removal), 0)
    assert.match(removal.lines[0]!, /Removed app\.mason\.worker/)
    assert.match(
      removal.lines[1]!,
      /Removed app\.mason\.helper .* and its master key/,
    )
    service.stop()
    await running
    const masterData = path.join(root, 'm')
    const masterService = testIO()
    const masterRunning = nodeMain(
      ['--data', masterData, '--port', '0', '--listen', '127.0.0.1'],
      masterService,
    )
    await masterService.node
    const masterIO = testIO({ system: () => system })
    assert.equal(
      await nodeMain(['master', '--install', '--data', masterData], masterIO),
      0,
    )
    // That foreground start made a new installation, which runs its own
    // worker: the install adds the helper as `--worker` does.
    assert.match(masterIO.lines[1]!, /Installed app\.mason\.helper/)
    assert.equal(
      masterIO.lines[2],
      `Setup code: ${readFileSync(path.join(masterData, 'setup-code'), 'utf8').trim()}`,
    )
    masterService.stop()
    await masterRunning
    // Under sudo on Linux HOME is root's; the service user's directory decides.
    const linux = fakeSystem({
      platform: 'linux',
      env: { SUDO_USER: 'builder', HOME: '/root' },
      users: { builder: { uid: 501, gid: 20, home: root } },
    })
    const masterRemoval = testIO({ system: () => linux })
    assert.equal(
      await nodeMain(
        ['master', '--uninstall', '--data', masterData],
        masterRemoval,
      ),
      0,
      masterRemoval.errors.join('\n'),
    )
    assert.match(masterRemoval.lines[0]!, /Removed mason-master/)
    assert.match(
      masterRemoval.lines[1]!,
      /Removed mason-helper .* and its master key/,
    )
    // Without that --data the master's directory is not found: the helper
    // stays, and the output says so and how to remove it.
    const elsewhere = fakeSystem({
      platform: 'linux',
      env: { SUDO_USER: 'builder', HOME: '/root' },
      users: {
        builder: { uid: 501, gid: 20, home: path.join(root, 'nobody') },
      },
    })
    elsewhere.files.set('/etc/systemd/system/mason-helper.service', {
      content: '',
      uid: 0,
      mode: 0o644,
    })
    elsewhere.exists = (file): boolean => elsewhere.files.has(file)
    const leftRemoval = testIO({ system: () => elsewhere })
    assert.equal(await nodeMain(['master', '--uninstall'], leftRemoval), 0)
    assert.match(leftRemoval.lines[0]!, /Removed mason-master/)
    assert.match(
      leftRemoval.lines[1]!,
      /^Left the privileged helper \(\/etc\/systemd\/system\/mason-helper\.service\) and its master key: .*nobody\/\.mason holds no master that runs its own worker\..* run this again with --data <that directory>/,
    )
    assert(elsewhere.files.has('/etc/systemd/system/mason-helper.service'))
    // As root, --new-key makes the helper forget the master's key.
    const euid = process.geteuid
    process.geteuid = (): number => 0
    try {
      const rekey = testIO({ system: () => linux })
      assert.equal(
        await nodeMain(['master', '--new-key', '--data', masterData], rekey),
        0,
      )
      assert.match(rekey.lines[0]!, /The helper forgot the master key/)
    } finally {
      process.geteuid = euid
    }
  })

  it('U11.3 moves a cloud machine’s pairing file into its data directory, owner-only, and prints no pairing key', async () => {
    const made = createCertificate(['mason-linux-cloud-9'])
    const secret = 'p'.repeat(43)
    const file = path.join(root, 'pairing.json')
    writeFileSync(
      file,
      JSON.stringify({ cert: made.cert, key: made.key, secret }),
    )
    const system = fakeSystem({
      env: { SUDO_USER: 'builder' },
      users: { builder: { uid: 501, gid: 20, home: root } },
    })
    const io = testIO({ system: () => system })
    assert.equal(
      await nodeMain(
        [
          'worker',
          '--install',
          '--pairing-file',
          file,
          '--link-port',
          '9310',
          '--listen',
          '0.0.0.0',
        ],
        io,
      ),
      0,
      io.errors.join('\n'),
    )
    assert(!existsSync(file))
    const moved = system.files.get(
      path.join(root, '.mason', 'pairing-file.json'),
    )!
    assert.equal(moved.mode, 0o600)
    assert.equal(moved.uid, 501)
    assert.equal(JSON.parse(moved.content).secret, secret)
    assert(io.lines.some((line) => /Moved the pairing file/.test(line)))
    assert(!io.lines.some((line) => line.startsWith('Pairing key:')))
    // In the foreground the worker takes it on start: the master's certificate, its own new key.
    writeFileSync(
      file,
      JSON.stringify({ cert: made.cert, key: made.key, secret }),
    )
    const data = path.join(root, 'machine')
    // As on a machine restored from a snapshot: its predecessor was removed.
    mkdirSync(data, { mode: 0o700 })
    writeFileSync(path.join(data, 'removed'), 'Removed\n', { mode: 0o600 })
    const service = testIO()
    const running = nodeMain(
      [
        'worker',
        '--data',
        data,
        '--port',
        '0',
        '--link-port',
        '0',
        '--listen',
        '127.0.0.1',
        '--pairing-file',
        file,
      ],
      service,
    )
    const node = await service.node
    assert(!existsSync(file))
    assert(!existsSync(path.join(data, 'pairing-file.json')))
    assert.equal(
      node.identity.certificateHash,
      (await import('./certificate.js')).certificateHash(made.cert),
    )
    assert.equal(node.pairing!.key(), undefined)
    assert(!node.pairing!.removed())
    assert(!service.lines.some((line) => line.startsWith('Pairing key:')))
    service.stop()
    await running
    writeFileSync(
      file,
      JSON.stringify({
        cert: made.cert,
        key: createCertificate(['x']).key,
        secret,
      }),
    )
    const refused = testIO()
    assert.equal(
      await nodeMain(
        ['worker', '--data', path.join(root, 'other'), '--pairing-file', file],
        refused,
      ),
      1,
    )
    assert.match(refused.errors.join('\n'), /does not match its key/)
    // U4.5 a host takes a pairing file too; other roles still refuse one.
    const host = testIO()
    assert.equal(
      await nodeMain(
        ['host', '--data', path.join(root, 'host'), '--pairing-file', file],
        host,
      ),
      1,
    )
    assert.match(host.errors.join('\n'), /does not match its key/)
    const master = testIO()
    assert.equal(await nodeMain(['master', '--pairing-file', file], master), 1)
    assert.match(
      master.errors.join('\n'),
      /--pairing-file is for a worker or a host/,
    )
    writeFileSync(
      file,
      JSON.stringify({ cert: made.cert, key: made.key, secret }),
    )
    const hostData = path.join(root, 'paired-host')
    const served = testIO()
    const runningHost = nodeMain(
      [
        'host',
        '--data',
        hostData,
        '--port',
        '0',
        '--link-port',
        '0',
        '--listen',
        '127.0.0.1',
        '--pairing-file',
        file,
      ],
      served,
    )
    const hostNode = await served.node
    assert(!existsSync(file))
    assert.equal(
      hostNode.identity.certificateHash,
      (await import('./certificate.js')).certificateHash(made.cert),
    )
    assert.equal(hostNode.pairing!.key(), undefined)
    served.stop()
    await runningHost
  })

  it('trusts a server by public-key pin and sends nothing to the wrong one', async () => {
    const good = createCertificate(['127.0.0.1'])
    const other = createCertificate(['127.0.0.1'])
    let requests = 0
    const server = createHttpsServer(
      { cert: good.cert, key: good.key },
      (_req, res) => {
        requests++
        res.end('ok')
      },
    ).listen(0, '127.0.0.1')
    await once(server, 'listening')
    const url = `https://127.0.0.1:${(server.address() as AddressInfo).port}/`
    let applicationBytes = 0
    server.on('secureConnection', (socket) =>
      socket.on('data', (chunk: Buffer) => (applicationBytes += chunk.length)),
    )
    try {
      const response = await pinnedFetch(url, {}, publicKeyPin(good.cert))
      assert.equal(await response.text(), 'ok')
      assert.equal(
        pinnedAgent(publicKeyPin(good.cert)),
        pinnedAgent(publicKeyPin(good.cert)),
      )
      const before = applicationBytes
      await assert.rejects(
        pinnedFetch(url, {}, publicKeyPin(other.cert)),
        (error: Error) => {
          assert.match(
            String(
              (error.cause as Error | undefined)?.message ?? error.message,
            ),
            /does not match the pin/,
          )
          return true
        },
      )
      assert.equal(applicationBytes, before)
      assert.equal(requests, 1)
      await assert.rejects(pinnedFetch(url, {}), /fetch failed/)
      await assert.rejects(
        pinnedFetch(
          url.replace('https:', 'http:'),
          {},
          publicKeyPin(good.cert),
        ),
        /fetch failed/,
      )
      await assert.rejects(
        pinnedFetch('https://127.0.0.1:1/', {}, publicKeyPin(other.cert)),
        /fetch failed/,
      )
      assert.throws(() => asPin('sha256//short'), /Expected a pin/)
      assert.throws(() => asPin(42), /Expected a pin/)
    } finally {
      server.close()
    }
  })

  it('keeps the legacy commands on their old paths', async () => {
    assert(isLegacyCommand(['status', '--config', 'x']))
    // The standalone builder and distribution server are retired.
    assert(!isLegacyCommand(['builder', 'serve']))
    assert.throws(() => run(['serve', '--config', 'x']), /Usage/)
    assert(isLegacyCommand(['devices-inspect']))
    // So are the upload keys their upload API took.
    assert(!isLegacyCommand(['keys', 'import', '--file', 'f']))
    assert(!isLegacyCommand(['keys', 'create', '--role', 'developer']))
    assert(!isLegacyCommand(['status']))
    assert(!isLegacyCommand([]))
    assert(!isLegacyCommand(['worker', '--data', 'd']))
    assert.throws(() => run(['status', '--config']), /Usage/)
    const runCli = async (
      args: string[],
    ): Promise<{ code: number; out: string; err: string }> => {
      const child = spawn(process.execPath, [cli, ...args], {
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      let out = ''
      let err = ''
      child.stdout.on('data', (chunk: Buffer) => (out += chunk))
      child.stderr.on('data', (chunk: Buffer) => (err += chunk))
      const [code] = (await once(child, 'exit')) as [number]
      return { code, out, err }
    }
    const missing = path.join(root, 'missing.json')
    for (const command of ['devices-inspect']) {
      const result = await runCli([command, '--config', missing])
      assert.equal(result.code, 1)
      assert.match(result.err, /failed/)
    }
    assert.match(
      (await runCli(['status', '--config', missing])).err,
      /Mason command failed/,
    )
    for (const [args, name] of [
      [['serve', '--config', missing], 'mason serve --config'],
      [['builder'], 'mason builder'],
      [['keys', 'list', '--config', missing], 'mason keys --config'],
      [['keys', 'import', '--file', missing], 'mason keys import'],
    ] as const) {
      const result = await runCli([...args])
      assert.equal(result.code, 1)
      assert(result.err.includes(`\`${name}\` is retired`), result.err)
      assert.match(result.err, /Migrating from the standalone server/)
    }
    // The node's own keys command keeps its name.
    assert.equal(retiredCommand(['keys', 'list', '--data', root]), undefined)
    assert.equal(retiredCommand(['serve']), undefined)
    const help = await runCli(['help'])
    assert.equal(help.code, 0)
    assert.match(help.out, /masond worker/)
    const status = await runCli([
      'status',
      '--data',
      path.join(root, 'nothing'),
    ])
    assert.equal(status.code, 1)
    assert.match(status.err, /No Mason data directory/)
  })
})

describe('Device Farm credentials by role', function () {
  this.timeout(120_000)
  it('only the master pushes PUT /v1/cloud/devicefarm to its own engine after READY; host and worker engines get no /v1/cloud request; no file under --data and no engine environment holds the secret; the co-worker adds no push', async () => {
    const dir = mkdtempSync(
      path.join(process.env.MASON_TEST_ROOT!, 'df-roles-'),
    )
    const secret = 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY'
    const c = await cluster(dir, {
      coWorker: true,
      workers: [{ name: 'w1' }],
      engine: { binary: fakeEngineBinary(path.join(dir, 'bin')) },
    })
    try {
      const host = await c.startHost('h1')
      for (const node of [c.master, host, c.workers.get('w1')!])
        await c.until(() => node.engine?.status().state === 'running')
      const master = c.master.master!
      await master.settings.set(localOperator, 'cloudAccounts', {
        accounts: [
          {
            id: 'df',
            name: 'Device Farm',
            provider: 'aws',
            key: secret,
            accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
          },
        ],
      })
      await master.changeDeviceFarm(localOperator, { account: 'df' })
      const masterHome = path.join(dir, 'master-daemon')
      await c.until(
        () => fakeCloudPushes(masterHome).length === 1,
        20_000,
        'the master’s push',
      )
      assert.deepEqual(
        {
          method: fakeCloudPushes(masterHome)[0]!.method,
          route: fakeCloudPushes(masterHome)[0]!.path,
        },
        { method: 'PUT', route: '/v1/cloud/devicefarm' },
      )
      assert.equal(
        fakeCloudPushes(masterHome)[0]!.body!.secretAccessKey,
        secret,
      )
      // A new master engine is pushed again at its READY.
      const pid = c.master.engine!.status().pid!
      process.kill(pid, 'SIGKILL')
      await c.until(
        () =>
          fakeCloudPushes(masterHome).length === 2 &&
          fakeCloudPushes(masterHome)[1]!.pid !== pid,
        30_000,
        'the push at the next READY',
      )
      await new Promise((resolve) => setTimeout(resolve, 500))
      // One engine on the master, the co-worker's too: two pushes in all.
      assert.equal(fakeCloudPushes(masterHome).length, 2)
      for (const name of ['h1', 'w1']) {
        const home = path.join(dir, `${name}-daemon`)
        assert.deepEqual(fakeCloudPushes(home), [], name)
        assert(
          !fakeAdminRequests(home).some((entry) =>
            entry.url.startsWith('/v1/cloud'),
          ),
          name,
        )
      }
      const walk = (at: string): string[] =>
        readdirSync(at).flatMap((name) => {
          const file = path.join(at, name)
          const stat = statSync(file)
          return stat.isDirectory() ? walk(file) : stat.isFile() ? [file] : []
        })
      for (const name of ['master', 'h1', 'w1'])
        for (const file of walk(path.join(dir, name)))
          if (!/master\.sqlite/.test(path.basename(file)))
            assert(
              !readFileSync(file).includes(secret),
              `${file} holds the secret`,
            )
      for (const name of ['master', 'h1', 'w1'])
        for (const start of fakeEngineStarts(
          path.join(dir, `${name}-daemon`),
        )) {
          assert(
            !start.envText.includes(secret),
            `${name}'s engine environment`,
          )
          assert(
            !start.argv.join(' ').includes(secret),
            `${name}'s engine argv`,
          )
          for (const variable of start.env)
            assert(
              (ENGINE_ENV as readonly string[]).includes(variable),
              variable,
            )
        }
    } finally {
      await c.close()
    }
  })
})

describe('M9 a new installation’s master is also a worker', function () {
  this.timeout(60000)
  beforeEach(() => {
    process.umask(0o077)
    root = mkdtempSync(path.join(process.env.MASON_TEST_ROOT!, 'own-worker-'))
  })
  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  const lines: string[] = []
  const start = async (
    name: string,
    extra: Partial<NodeOptions> = {},
  ): Promise<RunningNode> => {
    lines.length = 0
    return await startNode(
      {
        role: 'master',
        data: path.join(root, name),
        port: 0,
        listen: '127.0.0.1',
        heartbeatMs: 0,
        workerOptions: { systemRun: quietMac(), vmHost: null },
        ...extra,
      },
      (line) => lines.push(line),
    )
  }
  const recorded = (node: RunningNode): boolean =>
    node.databases
      .get('master.sqlite')!
      .prepare("SELECT value FROM meta WHERE key='master_worker'")
      .get()?.value === '1'
  const own = (node: RunningNode): NodeRecord | undefined =>
    node.master!.registry.list().find((entry) => entry.host === 'in-process')
  const ownRow = async (node: RunningNode): Promise<NodeRecord> => {
    const end = Date.now() + 10_000
    while (Date.now() < end) {
      const found = own(node)
      if (found != null) return found
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    throw new Error('No in-process worker')
  }
  const kind = (record: NodeRecord): unknown => [record.type, record.labels]
  const banner = (): string | undefined =>
    lines.find((line) => line.startsWith('Mason '))

  it('parses every master as defaulting to its own worker, --worker as before', () => {
    const plain = parseRoleCommand('master', []).options
    assert.equal(plain.defaultWorker, true)
    assert.equal(plain.coWorker, undefined)
    const flagged = parseRoleCommand('master', ['--worker']).options
    assert.deepEqual([flagged.defaultWorker, flagged.coWorker], [true, true])
    for (const role of ['worker', 'host'] as const) {
      const options = parseRoleCommand(role, []).options
      assert.deepEqual(
        [options.defaultWorker, options.coWorker],
        [undefined, undefined],
      )
    }
  })

  it('records its worker on a new data directory, runs it on every start, and keeps its stored labels', async () => {
    let node = await start('new', { defaultWorker: true })
    try {
      assert(recorded(node))
      assert(node.databases.has('worker.sqlite'))
      assert.deepEqual(node.status().roles, ['master', 'worker'])
      assert.match(banner()!, /master with a worker$/)
      const row = await ownRow(node)
      assert.deepEqual(kind(row), ['on-prem', ['builder', 'setup']])
      await node.master!.registry.assign(row.fingerprint, {
        labels: ['setup'],
      })
    } finally {
      await node.close()
    }
    // Restarted without --worker: the record runs it again, labels kept.
    node = await start('new', { defaultWorker: true })
    try {
      assert.deepEqual(node.status().roles, ['master', 'worker'])
      assert.match(banner()!, /master with a worker$/)
      assert.deepEqual(kind(await ownRow(node)), ['on-prem', ['setup']])
    } finally {
      await node.close()
    }
  })

  it('leaves an existing master as it was: no record, a worker only with --worker, labelled setup', async () => {
    let node = await start('old')
    await node.close()
    node = await start('old', { defaultWorker: true })
    try {
      assert(!recorded(node))
      assert(!node.databases.has('worker.sqlite'))
      assert(!existsSync(path.join(root, 'old', 'worker.sqlite')))
      assert.deepEqual(node.status().roles, ['master'])
      assert.match(banner()!, /master$/)
      assert.equal(own(node), undefined)
    } finally {
      await node.close()
    }
    node = await start('old', { defaultWorker: true, coWorker: true })
    try {
      assert(!recorded(node))
      assert.deepEqual(node.status().roles, ['master', 'worker'])
      assert.deepEqual(kind(await ownRow(node)), ['', ['setup']])
    } finally {
      await node.close()
    }
  })

  it('counts a restore applied at start as an existing database', async () => {
    const made = await start('source')
    await made.close()
    const dir = path.join(root, 'restored')
    mkdirSync(dir, { mode: 0o700 })
    const restore = new DatabaseSync(path.join(root, 'source', 'master.sqlite'))
    restore.exec(`VACUUM INTO '${path.join(dir, PENDING_RESTORE)}'`)
    restore.close()
    const node = await start('restored', { defaultWorker: true })
    try {
      assert(!existsSync(path.join(dir, PENDING_RESTORE)))
      assert(!recorded(node))
      assert.deepEqual(node.status().roles, ['master'])
    } finally {
      await node.close()
    }
  })

  it('writes no record and runs no worker without defaultWorker, as the tests’ own masters start', async () => {
    const node = await start('plain')
    try {
      assert(!recorded(node))
      assert.deepEqual(node.status().roles, ['master'])
      assert(!masterRecordsWorker(path.join(root, 'plain')))
    } finally {
      await node.close()
    }
  })

  it('reads the record without writing it, false with no database or no meta table', () => {
    assert.equal(masterRecordsWorker(path.join(root, 'none')), false)
    const dir = path.join(root, 'bare')
    mkdirSync(dir)
    const bare = new DatabaseSync(path.join(dir, 'master.sqlite'))
    bare.exec('CREATE TABLE other(x)')
    bare.close()
    assert.equal(masterRecordsWorker(dir), false)
    const check = new DatabaseSync(path.join(dir, 'master.sqlite'))
    assert.equal(
      check.prepare("SELECT 1 FROM sqlite_master WHERE name='meta'").get(),
      undefined,
      'reading made no meta table',
    )
    check.exec(
      'CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT',
    )
    check.close()
    assert.equal(masterRecordsWorker(dir), false)
    const write = new DatabaseSync(path.join(dir, 'master.sqlite'))
    recordMasterWorker(write)
    write.close()
    assert.equal(masterRecordsWorker(dir), true)
  })

  it('records the worker on a stopped setup of a new directory, never on an existing one or an import', async () => {
    const setupIO = (): SetupIO & { lines: string[] } => {
      const out: string[] = []
      return {
        lines: out,
        out: (line) => out.push(line),
        stdin: async () => 'Correct-Horse-9\n',
        costs: DEFAULT_PASSWORD_COSTS,
      }
    }
    const fresh = path.join(root, 'set-up')
    assert.equal(
      await setupCommand(
        ['--data', fresh, '--username', 'paul', '--password-stdin'],
        setupIO(),
      ),
      0,
    )
    assert(masterRecordsWorker(fresh))
    const node = await start('set-up', { defaultWorker: true })
    try {
      assert.deepEqual(node.status().roles, ['master', 'worker'])
      assert.deepEqual(kind(await ownRow(node)), [
        'on-prem',
        ['builder', 'setup'],
      ])
    } finally {
      await node.close()
    }
    const made = await start('set-up-old')
    await made.close()
    assert.equal(
      await setupCommand(
        [
          '--data',
          path.join(root, 'set-up-old'),
          '--username',
          'paul',
          '--password-stdin',
        ],
        setupIO(),
      ),
      0,
    )
    assert(!masterRecordsWorker(path.join(root, 'set-up-old')))
    const fixture = deploymentFixture(root)
    const imported = path.join(root, 'imported')
    assert.equal(
      await nodeMain(
        [
          'import',
          '--data',
          imported,
          '--distribution',
          fixture.distribution,
          '--builder',
          fixture.builder,
        ],
        testIO(),
      ),
      0,
    )
    assert(existsSync(path.join(imported, 'master.sqlite')))
    assert(!masterRecordsWorker(imported))
  })

  it('resolves a service’s data directory as installService does, without making a user', () => {
    const linux = fakeSystem({
      platform: 'linux',
      env: { SUDO_USER: 'builder', HOME: '/root' },
      users: { builder: { uid: 501, gid: 20, home: '/home/builder' } },
    })
    assert.equal(serviceDataDir({ data: 'rel' }, linux), path.resolve('rel'))
    assert.equal(
      serviceDataDir({ user: 'builder' }, linux),
      '/home/builder/.mason',
    )
    assert.equal(serviceDataDir({}, linux), '/home/builder/.mason')
    assert.throws(() => serviceDataDir({ user: 'nobody' }, linux), /No user/)
    const rootOnly = fakeSystem({ platform: 'linux', env: {} })
    assert.equal(serviceDataDir({}, rootOnly), '/var/lib/mason/.mason')
    assert.deepEqual(rootOnly.created, [], 'no user is made')
    assert.equal(
      serviceDataDir(
        {},
        fakeSystem({ platform: 'linux', env: { SUDO_USER: 'root' } }),
      ),
      '/var/lib/mason/.mason',
    )
    assert.throws(
      () => serviceDataDir({}, fakeSystem({ platform: 'darwin', env: {} })),
      /On macOS Mason runs in a logged-in account/,
    )
    assert.equal(
      installService(
        { role: 'master', program: ['/usr/bin/node', 'cli.js'], args: [] },
        linux,
      ).data,
      '/home/builder/.mason',
    )
  })

  it('installs the helper for a master on a new data directory, not for an existing database without the record', async () => {
    const system = fakeSystem({
      env: { SUDO_USER: 'builder' },
      users: { builder: { uid: 501, gid: 20, home: root } },
    })
    const plist = path.join(
      root,
      'Library',
      'LaunchAgents',
      'app.mason.master.plist',
    )
    // The service starts after the install decides; it is started by hand.
    const installAndServe = async (data: string): Promise<string[]> => {
      const io = testIO({ system: () => system })
      const installing = nodeMain(['master', '--install', '--data', data], io)
      const service = testIO()
      const running = nodeMain(
        ['--data', data, '--port', '0', '--listen', '127.0.0.1'],
        service,
      )
      await service.node
      assert.equal(await installing, 0, io.errors.join('\n'))
      service.stop()
      await running
      return io.lines
    }
    const fresh = await installAndServe(path.join(root, 'fresh'))
    assert.match(fresh[0]!, /Installed app\.mason\.master for builder/)
    assert.match(fresh[1]!, /Installed app\.mason\.helper/)
    const args = system.files.get(plist)!.content
    assert.match(args, /<string>master<\/string>/)
    assert.doesNotMatch(args, /--worker/)
    assert(masterRecordsWorker(path.join(root, 'fresh')))
    const old = await start('existing')
    await old.close()
    const existing = await installAndServe(path.join(root, 'existing'))
    assert.match(existing[0]!, /Installed app\.mason\.master for builder/)
    assert(!existing.some((line) => /app\.mason\.helper/.test(line)))
  })
})
