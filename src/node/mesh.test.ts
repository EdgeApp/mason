import assert from 'node:assert/strict'
import { createPublicKey } from 'node:crypto'
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  statSync,
} from 'node:fs'
import path from 'node:path'
import { beforeEach, describe, it } from 'mocha'
import type { MeshUpdate } from '../shared/api/mesh.js'
import {
  fakeClusterPushes,
  fakeEngineBinary,
  fakeEngineStarts,
  refuseClusterPushes,
} from '../test/fakeEngine.js'
import { version } from '../version.js'
import { isolatedEngineEnv } from '../test/cluster.js'
import type { ServiceSystem } from './service.js'
import { nodeMain, type MainIO } from './main.js'
import {
  meshStatePath,
  MeshMember,
  MESH_PORT_HINT,
  savedMeshName,
} from './mesh.js'
import {
  defaultPorts,
  engineListing,
  startNode,
  type RunningNode,
} from './serve.js'
import {
  createMeshCa,
  issueMeshLeaf,
  meshKey,
  newEcKey,
  spkiBase64,
} from './x509.js'

let root: string
const HOUR = 3_600_000

const until = async <T>(
  check: () => T | undefined | false,
  ms = 15_000,
  label = 'condition',
): Promise<T> => {
  const deadline = Date.now() + ms
  for (;;) {
    const value = check()
    if (value !== undefined && value !== false) return value
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`)
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

const ca = createMeshCa('Mason mesh CA test', Date.now())
const otherCa = createMeshCa('Mason mesh CA other', Date.now())

/** An update for the node in `dir` named `name`, its certificate from `from`. */
function updateFor(
  dir: string,
  name: string,
  options: { from?: typeof ca; certName?: string; key?: string } = {},
): MeshUpdate {
  const from = options.from ?? ca
  const key =
    options.key == null
      ? createPublicKey(meshKey(dir))
      : createPublicKey({
          key: Buffer.from(options.key, 'base64'),
          format: 'der',
          type: 'spki',
        })
  const now = Date.now()
  return {
    name,
    ca: ca.certificate,
    certificate: issueMeshLeaf(
      from,
      options.certName ?? name,
      key,
      now - 5 * 60_000,
      now + 72 * HOUR,
    ).certificate,
    peers: [
      { name: 'main', addr: 'https://192.0.2.1:9330', version, via: 'direct' },
    ],
    revoked: ['5ab'],
  }
}

/** A MainIO that keeps what `masond status` prints. */
function statusIO(): MainIO & { lines: string[] } {
  const lines: string[] = []
  return {
    lines,
    out: (line) => lines.push(line),
    err: (line) => lines.push(line),
    system: (): ServiceSystem => {
      throw new Error('No system in tests')
    },
    stopped: () => new Promise<void>(() => undefined),
    program: () => ['/usr/bin/node', '/opt/mason/lib/cli.js'],
  }
}

/** A worker with a fake engine, never paired: updates are applied by hand. */
async function worker(
  name: string,
  lines: string[],
): Promise<{ node: RunningNode; home: string; data: string }> {
  const home = path.join(root, `${name}-daemon`)
  const data = path.join(root, name)
  const node = await startNode(
    {
      role: 'worker',
      data,
      port: 0,
      linkPort: 0,
      listen: '127.0.0.1',
      engine: {
        binary: fakeEngineBinary(path.join(root, 'bin')),
        home,
        env: isolatedEngineEnv(root, name),
      },
    },
    (line) => lines.push(line),
  )
  await until(() => node.engine!.status().state === 'running')
  return { node, home, data }
}

describe('The node’s member of the cluster mesh', function () {
  this.timeout(60_000)
  beforeEach(() => {
    root = mkdtempSync(
      path.join(realpathSync(process.env.MASON_TEST_ROOT!), 'node-mesh-'),
    )
  })

  it('mesh.key makes <data>/mesh/key.pem 0600 once and answers the same key, the mesh port, and later the held certificate', () => {
    const dir = path.join(root, 'n')
    const member = new MeshMember({
      dir,
      engine: (): undefined => undefined,
      port: 19390,
      log: (): void => undefined,
    })
    const first = member.key()
    assert.equal(first.port, 19390)
    assert.equal(first.certificate, undefined)
    const file = path.join(dir, 'mesh', 'key.pem')
    assert.equal(statSync(file).mode & 0o777, 0o600)
    assert.equal(statSync(path.dirname(file)).mode & 0o777, 0o700)
    const before = readFileSync(file, 'utf8')
    assert.deepEqual(member.key(), first)
    assert.equal(readFileSync(file, 'utf8'), before)
    assert.equal(first.publicKey, spkiBase64(meshKey(dir)))
    const update = updateFor(dir, 'alpha')
    member.apply(update)
    assert.equal(member.key().certificate, update.certificate)
    // The link methods answer the same.
    const methods = member.methods()
    assert.deepEqual(
      (methods.requests!['mesh.key'] as (p: unknown) => unknown)({}),
      member.key(),
    )
  })

  it('an update whose certificate holds another key, names another node or is from another CA is refused and not saved', () => {
    const dir = path.join(root, 'n')
    const lines: string[] = []
    const member = new MeshMember({
      dir,
      engine: (): undefined => undefined,
      port: defaultPorts.mesh,
      log: (line): void => {
        lines.push(line)
      },
    })
    const cases: Array<[MeshUpdate | unknown, RegExp]> = [
      [
        updateFor(dir, 'alpha', { key: spkiBase64(newEcKey().privateKey) }),
        /holds another key/,
      ],
      [updateFor(dir, 'alpha', { certName: 'bravo' }), /does not name alpha/],
      [updateFor(dir, 'alpha', { from: otherCa }), /not the cluster CA/],
      [{ name: 'alpha' }, /./],
    ]
    for (const [update, why] of cases) {
      lines.length = 0
      member.apply(update)
      assert.equal(lines.length, 1)
      assert.match(lines[0]!, /^mesh: refused an update: /)
      assert.match(lines[0]!, why)
      assert(!existsSync(meshStatePath(dir)))
      assert.equal(member.saved(), undefined)
    }
  })

  it('pushes the update to its engine on update and after every READY; a new name restarts it under that name first; state.json holds no key; a restart starts under the saved name; removal clears it', async () => {
    const lines: string[] = []
    const { node, home, data } = await worker('w', lines)
    const engine = node.engine!
    const first = fakeEngineStarts(home)[0]!.argv
    // The engine's mesh listener: the link listener's address and the mesh port; and the Mason version.
    assert.equal(
      first[first.indexOf('--mesh-listen') + 1],
      `127.0.0.1:${defaultPorts.mesh}`,
    )
    assert.equal(first[first.indexOf('--mason-version') + 1], version)
    const same = updateFor(data, engine.name)
    node.mesh.apply(same)
    await until(() => fakeClusterPushes(home).length === 1)
    const pushed = fakeClusterPushes(home)[0]!
    assert.equal(pushed.key, true)
    assert.deepEqual(pushed.body, same)
    // state.json: the update, owner-only, and no private key.
    const state = readFileSync(meshStatePath(data), 'utf8')
    assert.equal(statSync(meshStatePath(data)).mode & 0o777, 0o600)
    assert.deepEqual(JSON.parse(state), same)
    assert(!state.includes('PRIVATE KEY'))
    // The same update again: nothing new for the engine.
    node.mesh.apply(same)
    await new Promise((resolve) => setTimeout(resolve, 200))
    assert.equal(fakeClusterPushes(home).length, 1)

    // A new name: the engine restarts with --name alpha, then gets the push.
    const renamed = updateFor(data, 'alpha')
    node.mesh.apply(renamed)
    await until(() =>
      fakeClusterPushes(home).some((push) => push.body.name === 'alpha'),
    )
    assert.equal(engine.name, 'alpha')
    const starts = fakeEngineStarts(home)
    const last = starts.at(-1)!.argv
    assert.equal(last[last.indexOf('--name') + 1], 'alpha')
    for (const push of fakeClusterPushes(home))
      assert.equal(push.engine, push.body.name)
    assert(lines.includes('engine: restarting as alpha'))

    // Every READY pushes again: the engine killed, restarted, pushed.
    const count = fakeClusterPushes(home).length
    process.kill(engine.status().pid!, 'SIGKILL')
    await until(() => fakeClusterPushes(home).length === count + 1, 20_000)
    assert.deepEqual(fakeClusterPushes(home).at(-1)!.body, renamed)

    // masond restarted with its master away: the engine starts under the
    // saved name and gets the saved state at READY.
    await node.close()
    assert.equal(savedMeshName(data), 'alpha')
    const again = await startNode(
      {
        role: 'worker',
        data,
        port: 0,
        linkPort: 0,
        listen: '127.0.0.1',
        engine: {
          binary: fakeEngineBinary(path.join(root, 'bin')),
          home,
          env: isolatedEngineEnv(root, 'alpha-again'),
        },
      },
      () => undefined,
    )
    try {
      await until(
        () => fakeClusterPushes(home).length === count + 2,
        20_000,
        'the push at READY',
      )
      const argv = fakeEngineStarts(home).at(-1)!.argv
      assert.equal(argv[argv.indexOf('--name') + 1], 'alpha')
      assert.deepEqual(fakeClusterPushes(home).at(-1)!.body, renamed)
      // Removed: <data>/mesh goes and the engine is pushed {}.
      again.mesh.clear()
      await until(() => fakeClusterPushes(home).length === count + 3)
      assert.deepEqual(fakeClusterPushes(home).at(-1)!.body, {})
      assert.equal(fakeClusterPushes(home).at(-1)!.key, false)
      assert(!existsSync(path.join(data, 'mesh')))
    } finally {
      await again.close()
    }
  })

  it('refused cluster push: the state is saved, the reason logged once, shown by masond status, retried at the next update and READY, and cleared by an accepted push', async () => {
    const lines: string[] = []
    const { node, home, data } = await worker('busy', lines)
    try {
      const reason = 'mesh listener 127.0.0.1:9330: address already in use'
      refuseClusterPushes(home, reason)
      const update = updateFor(data, node.engine!.name)
      node.mesh.apply(update)
      await until(() => node.mesh.status() === reason)
      assert(existsSync(meshStatePath(data)))
      node.mesh.apply(update)
      await until(() => fakeClusterPushes(home).length === 2)
      await new Promise((resolve) => setTimeout(resolve, 100))
      assert.deepEqual(
        lines.filter((line) => line.startsWith('mesh: ')),
        [`mesh: the engine refused the cluster: ${reason}`],
      )
      const io = statusIO()
      assert.equal(await nodeMain(['status', '--data', data], io), 0)
      assert(
        io.lines.includes(`Mesh: not joined: ${reason}; ${MESH_PORT_HINT}`),
        io.lines.join('\n'),
      )
      assert.equal(
        MESH_PORT_HINT,
        'give each masond node on this computer its own --mesh-port',
      )
      // The next READY retries.
      process.kill(node.engine!.status().pid!, 'SIGKILL')
      await until(() => fakeClusterPushes(home).length === 3, 20_000)
      assert.equal(fakeClusterPushes(home).at(-1)!.refused, reason)
      // Accepted: the line goes.
      refuseClusterPushes(home, undefined)
      node.mesh.apply(update)
      await until(() => node.mesh.status() == null)
      const clear = statusIO()
      assert.equal(await nodeMain(['status', '--data', data], clear), 0)
      assert(!clear.lines.some((line) => line.startsWith('Mesh:')))
    } finally {
      await node.close()
    }
  })

  it('engineListing: the ids and leased devices the engine lists on its admin socket; none without a running engine or a good answer', async () => {
    const { node } = await worker('lister', [])
    try {
      const name = node.engine!.name
      assert.deepEqual(await engineListing(node.engine), {
        devices: [`mock-1@${name}`, `mock-2@${name}`],
        leases: [`mock-1@${name}`],
      })
      assert.equal(await engineListing(undefined), undefined)
      const failing = {
        status: (): { state: string } => ({ state: 'running' }),
        admin: async (): Promise<{ status: number; body: string }> => ({
          status: 404,
          body: '',
        }),
      }
      assert.equal(await engineListing(failing as never), undefined)
      const throwing = {
        ...failing,
        admin: async (): Promise<never> => {
          throw new Error('gone')
        },
      }
      assert.equal(await engineListing(throwing as never), undefined)
    } finally {
      await node.close()
    }
  })

  it('an engine that does not answer the push: the error is the reason; no engine or one not running: nothing is pushed', async () => {
    const lines: string[] = []
    const dir = path.join(root, 'quiet')
    const member = new MeshMember({
      dir,
      engine: (): undefined => undefined,
      port: defaultPorts.mesh,
      log: (line): void => {
        lines.push(line)
      },
    })
    member.apply(updateFor(dir, 'alpha'))
    await member.push()
    assert.equal(member.status(), undefined)
    const engine = {
      name: 'alpha',
      status: (): { state: 'running'; restarts: number } => ({
        state: 'running',
        restarts: 0,
      }),
      admin: async (): Promise<never> => {
        throw new Error('connect ENOENT admin.sock')
      },
      restartAs: (): void => undefined,
    }
    const broken = new MeshMember({
      dir,
      engine: (): never => engine as never,
      port: defaultPorts.mesh,
      log: (line): void => {
        lines.push(line)
      },
    })
    await broken.push()
    assert.equal(broken.status(), 'connect ENOENT admin.sock')
    assert(
      lines.includes(
        'mesh: the engine refused the cluster: connect ENOENT admin.sock',
      ),
    )
    // A non-JSON refusal names its status.
    const plain = new MeshMember({
      dir,
      engine: (): never =>
        ({
          ...engine,
          admin: async (): Promise<{ status: number; body: string }> => ({
            status: 503,
            body: 'busy',
          }),
        }) as never,
      port: defaultPorts.mesh,
      log: (): void => undefined,
    })
    await plain.push()
    assert.equal(plain.status(), 'status 503')
  })
})
