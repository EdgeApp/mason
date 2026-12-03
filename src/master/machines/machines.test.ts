import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { connect, createServer, type Socket } from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'
import { afterEach, describe, it } from 'mocha'
import { FakeMachine } from '../../test/fakeMachine.js'
import type { CloudAccount } from '../cloud/accounts.js'
import {
  ProviderError,
  type CloudProvider,
  type MachineSpec,
  type ProviderMachine,
} from '../cloud/digitalocean.js'
import { MasterDatabase } from '../database.js'
import ssh2, { type Client as SshClient } from 'ssh2'
import {
  OnwardConnections,
  OnwardError,
  sshKeyPair,
  type OnwardTarget,
} from '../relay/onward.js'
import { localOperator, type Actor } from '../roles.js'
import {
  machineId,
  machineRequest,
  MachineRefusal,
  OUTPUT_BYTES,
  OUTPUT_CUT,
  TestMachines,
  undialable,
  type MachineRow,
  type TestMachinesOptions,
} from './machines.js'
import {
  MachineProviders,
  type MachineProvider,
  type PlatformCatalog,
  type PlatformOffer,
} from './providers.js'
import type { TestMachinesSetting } from './settings.js'
import { CloudSpend } from './spend.js'

const lease: Actor = {
  role: 'manager',
  label: 'key:k1',
  keyId: 'k1',
  creator: 7,
  permissions: ['testMachines.lease'],
}
const other: Actor = { ...lease, label: 'key:k2', keyId: 'k2' }
const manage: Actor = { role: 'admin', label: 'key:k3', keyId: 'k3' }

const offer = (overrides: Partial<PlatformOffer> = {}): PlatformOffer => ({
  os: 'ubuntu',
  version: '24.04',
  arch: 'x64',
  lts: true,
  image: 'ubuntu-24-04-x64',
  region: 'nyc3',
  sizes: [
    {
      slug: 's-1vcpu-1gb',
      cores: 1,
      memoryGb: 1,
      diskGb: 25,
      priceHourly: 0.01,
    },
  ],
  capabilities: { publicIp: true, addressPair: false, snapshot: false },
  reach: 'inbound',
  ...overrides,
})

const body = (
  extra: Record<string, unknown> = {},
): Record<string, unknown> => ({
  platform: { os: 'ubuntu', version: '>=24.04' },
  ttlMinutes: 30,
  purpose: 'a test',
  ...extra,
})

/** A provider over one fake machine, counting its calls. */
class FakeProvider implements MachineProvider {
  name = 'fixture'
  account?: string
  creates: MachineSpec[] = []
  destroyed: string[] = []
  offers = [offer()]
  hold = false
  createError: Error | undefined
  address: string | undefined = '127.0.0.1'
  port: number
  constructor(readonly machine: FakeMachine) {
    this.port = machine.port
  }
  platforms = async (): Promise<{ offers: PlatformOffer[]; skipped: number }> =>
    await Promise.resolve({ offers: this.offers, skipped: 0 })
  create = async (spec: MachineSpec): Promise<ProviderMachine> => {
    this.creates.push(spec)
    if (this.createError != null) throw this.createError
    this.machine.bootstrap(spec.userData, { hold: this.hold })
    await Promise.resolve()
    return {
      id: 'p-1',
      name: spec.name,
      status: 'active',
      tags: spec.tags,
      ...(this.address == null ? {} : { address: this.address }),
      port: this.port,
    }
  }
  get = async (): Promise<ProviderMachine | undefined> =>
    await Promise.resolve(undefined)
  destroy = async (id: string): Promise<void> => {
    this.destroyed.push(id)
    await delay(5)
  }
  priceHourly = async (): Promise<number> => await Promise.resolve(0.01)
  list = async (): Promise<[]> => await Promise.resolve([])
}

interface Rig {
  machines: TestMachines
  provider: FakeProvider
  machine: FakeMachine
  database: MasterDatabase
  spend: CloudSpend
  clock: { now: number }
  edits: number
}

const rigs: Rig[] = []
afterEach(async () => {
  for (const rig of rigs.splice(0)) {
    await rig.machines.stop()
    await rig.machine.close()
  }
})

async function rig(
  options: Partial<TestMachinesOptions> & {
    dollars?: number
    onSleep?: (clock: { now: number }) => void
  } = {},
): Promise<Rig> {
  const clock = { now: Date.UTC(2026, 11, 2, 12) }
  const database = new MasterDatabase(
    new DatabaseSync(':memory:'),
    () => clock.now,
  )
  const machine = new FakeMachine()
  await machine.start()
  const provider = new FakeProvider(machine)
  const spend = new CloudSpend({ now: (): number => clock.now })
  const machines = new TestMachines({
    database,
    providers: new MachineProviders({
      fixture: (): FakeProvider => provider,
      accounts: (): [] => [],
      setting: (): undefined => undefined,
      providerOf: (): undefined => undefined,
    }),
    setting: (): undefined => undefined,
    budget: (): number => options.dollars ?? 200,
    spend,
    onward: new OnwardConnections(),
    masterId: 'm0',
    sleep: async (ms): Promise<void> => {
      clock.now += ms
      options.onSleep?.(clock)
      await delay(1)
    },
    ...options,
  })
  spend.register(machines.spendSource())
  const out: Rig = {
    machines,
    provider,
    machine,
    database,
    spend,
    clock,
    edits: 0,
  }
  database.edits.add(() => out.edits++)
  rigs.push(out)
  return out
}

async function until(
  check: () => boolean,
  what: string,
  ms = 20_000,
): Promise<void> {
  const end = Date.now() + ms
  while (!check()) {
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`)
    await delay(10)
  }
}

const state = (r: Rig, id: string): MachineRow => r.machines.row(id)!

const output = (r: Rig, id: string): string =>
  r.machines
    .logs(localOperator, id, 0)
    .chunks.map((chunk) => chunk.data)
    .join('')

/** A machine bootstrapped with fresh keys, and the onward target that reaches it. */
async function onwardMachine(): Promise<{
  machine: FakeMachine
  target: OnwardTarget
}> {
  const machine = new FakeMachine()
  await machine.start()
  const host = sshKeyPair()
  const key = sshKeyPair()
  machine.bootstrap(
    `cat > /etc/ssh/ssh_host_ed25519_key <<'EOF'\n${host.private.trim()}\nEOF\n` +
      `cat > /root/.ssh/authorized_keys <<'EOF'\n${key.public.trim()}\nEOF\n`,
  )
  return {
    machine,
    target: {
      id: 'tm-onward',
      reach: { kind: 'inbound', host: '127.0.0.1', port: machine.port },
      hostKey: host.public,
      machineKey: key.private,
    },
  }
}

/** Runs a command on a connection: its output, once its channel closes. */
const run = async (client: SshClient, command: string): Promise<string> =>
  await new Promise((resolve, reject) => {
    client.exec(command, (error, stream) => {
      if (error != null) {
        reject(error)
        return
      }
      let out = ''
      stream.on('data', (data: Buffer) => (out += data.toString()))
      stream.stderr.resume()
      stream.on('close', () => resolve(out))
    })
  })

describe('Test machines', function () {
  this.timeout(60_000)

  it('makes key pairs ssh2 reads back, past its generator’s dropped leading zero', () => {
    const { generateKeyPairSync } = ssh2.utils
    let short = 0
    for (let i = 0; i < 2000; i++) {
      const pair = sshKeyPair(i % 2 === 0 ? `tm-${i}` : undefined)
      assert(!(ssh2.utils.parseKey(pair.public) instanceof Error), pair.public)
      assert(!(ssh2.utils.parseKey(pair.private) instanceof Error))
      // The generator's own pairs fail now and then: the case retried.
      if (
        ssh2.utils.parseKey(generateKeyPairSync('ed25519').public) instanceof
        Error
      )
        short++
    }
    assert(short < 100, `${short} short keys in 2000`)
  })

  it('counts a user that takes a connection in the turn its last user finishes', async () => {
    const { machine, target } = await onwardMachine()
    const onward = new OnwardConnections()
    try {
      // The second user begins 0 to 5 turns after the first one's body
      // settles, so one of them lands between its settling and its release.
      for (let turns = 0; turns < 6; turns++) {
        let finish!: () => void
        const held = new Promise<void>((resolve) => (finish = resolve))
        let started = false
        const first = onward.use(target, async () => {
          started = true
          await held
        })
        await until(() => started, 'the first user')
        finish()
        for (let turn = 0; turn < turns; turn++) await Promise.resolve()
        const second = onward.use(
          target,
          async (client) => await run(client, 'echo second'),
        )
        await first
        assert.equal(await second, 'second\n', `after ${turns} turns`)
      }
      assert.equal(onward.has('tm-onward'), false)
    } finally {
      onward.closeAll()
      await machine.close()
    }
  })

  it('ends an inbound connection whose machine goes silent, and its sessions with it', async () => {
    const { machine, target: direct } = await onwardMachine()
    // A proxy that stops passing bytes, as a hung or partitioned machine does.
    const sockets: Socket[] = []
    let silent = false
    const proxy = createServer((socket) => {
      const up = connect(machine.port, '127.0.0.1')
      sockets.push(socket, up)
      for (const side of [socket, up]) side.on('error', () => undefined)
      socket.on('data', (data) => silent || up.write(data))
      up.on('data', (data) => silent || socket.write(data))
    })
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve))
    const target: OnwardTarget = {
      ...direct,
      reach: {
        kind: 'inbound',
        host: '127.0.0.1',
        port: (proxy.address() as { port: number }).port,
      },
    }
    const onward = new OnwardConnections({ keepaliveMs: 100 })
    try {
      const started = Date.now()
      const out = await onward.use(
        target,
        async (client) =>
          await new Promise<string>((resolve, reject) => {
            client.exec('echo up; sleep 60', (error, stream) => {
              if (error != null) {
                reject(error)
                return
              }
              let out = ''
              stream.on('data', (data: Buffer) => {
                out += data.toString()
                silent = true
              })
              stream.stderr.resume()
              stream.on('close', () => resolve(out))
            })
          }),
      )
      assert.equal(out, 'up\n')
      assert(Date.now() - started < 10_000, 'ended past 10 s')
      assert.equal(onward.has('tm-onward'), false)
    } finally {
      onward.closeAll()
      for (const socket of sockets) socket.destroy()
      await new Promise((resolve) => proxy.close(resolve))
      await machine.close()
    }
  })

  describe('requests', () => {
    it('refuses each invalid field with its sentence', () => {
      const cases: Array<[Record<string, unknown>, RegExp]> = [
        [
          body({ ttlMinutes: 4 }),
          /ttlMinutes is a whole number of minutes from 5 to 10080/,
        ],
        [body({ ttlMinutes: 10081 }), /from 5 to 10080/],
        [body({ ttlMinutes: 5.5 }), /ttlMinutes/],
        [body({ purpose: '' }), /purpose is 1 to 200 characters/],
        [body({ purpose: 'x'.repeat(201) }), /purpose is 1 to 200 characters/],
        [body({ labels: ['bad label'] }), /labels are at most 10/],
        [
          body({ labels: Array.from({ length: 11 }, (_, i) => `l${i}`) }),
          /labels are at most 10/,
        ],
        [body({ labels: ['x'.repeat(61)] }), /labels are at most 10/],
        [
          body({ labels: ['ci', 'mason-pool-m0'] }),
          /The label mason-pool-m0 starts with mason-, which Mason keeps for its own tags/,
        ],
        [body({ labels: ['MASON-tm-other'] }), /starts with mason-/],
        [body({ initScript: 'echo hi' }), /The init script starts with #!/],
        [body({ initScript: 7 }), /initScript is the script/],
        [body({ minCores: 0 }), /minCores is a positive whole number/],
        [body({ publicIp: 'yes' }), /publicIp is true or false/],
        [body({ other: 1 }), /no field other/],
        [
          body({ platform: { os: 'Ubuntu' } }),
          /platform.os is a platform name/,
        ],
        [
          body({ platform: { os: 'ubuntu', version: 'latest' } }),
          /Version range latest is invalid/,
        ],
        [
          body({ platform: { os: 'ubuntu', version: 3 } }),
          /platform.version is a version range/,
        ],
        [body({ platform: { os: 'ubuntu', arch: 'X' } }), /platform.arch/],
        [
          body({ platform: { os: 'ubuntu', lts: 1 } }),
          /platform.lts is true or false/,
        ],
        [
          body({ platform: { os: 'ubuntu', size: 1 } }),
          /platform has no field size/,
        ],
        [body({ platform: 'ubuntu' }), /platform is \{os/],
        [[] as unknown as Record<string, unknown>, /is a JSON object/],
      ]
      for (const [input, sentence] of cases)
        assert.throws(() => machineRequest(input, 10080), sentence)
    })

    it('takes a script of exactly 1 MiB and answers 413 one byte past it', () => {
      const fitted = ('#!/bin/bash\ntrue\n' + '#\n'.repeat(600_000)).slice(
        0,
        1_048_576,
      )
      assert.equal(Buffer.byteLength(fitted), 1_048_576)
      assert.equal(
        machineRequest(body({ initScript: fitted }), 10080).initScript,
        fitted,
      )
      assert.throws(
        () => machineRequest(body({ initScript: fitted + 'x' }), 10080),
        (error: unknown) =>
          error instanceof MachineRefusal &&
          error.status === 413 &&
          error.message === 'The init script is over 1 MiB',
      )
    })

    it('reads the defaults, the flags and the minimums', () => {
      assert.deepEqual(
        machineRequest(
          body({
            platform: { os: 'ubuntu', arch: 'x64', lts: true },
            minCores: 2,
            minMemoryGb: 4,
            minDiskGb: 20,
            labels: ['a', 'a', 'b:c'],
            publicIp: true,
            addressPair: false,
            snapshot: true,
          }),
          600,
        ),
        {
          os: 'ubuntu',
          version: '*',
          arch: 'x64',
          lts: true,
          minCores: 2,
          minMemoryGb: 4,
          minDiskGb: 20,
          ttlMinutes: 30,
          purpose: 'a test',
          labels: ['a', 'b:c'],
          publicIp: true,
          addressPair: false,
          snapshot: true,
        },
      )
    })

    it('makes unguessable ids', () => {
      const ids = new Set(Array.from({ length: 200 }, () => machineId()))
      assert.equal(ids.size, 200)
      for (const id of ids) assert.match(id, /^tm-[a-z2-7]{10}$/)
    })
  })

  describe('create', () => {
    it('writes the row with the resolution, both key pairs and the script hash, and answers none of them', async () => {
      const r = await rig()
      r.provider.hold = true
      const answer = await r.machines.create(
        lease,
        body({ initScript: '#!/bin/bash\necho hi\n', labels: ['ci'] }),
      )
      assert.equal(answer.state, 'creating')
      const row = state(r, answer.id)
      assert.equal(row.owner, 'key:k1')
      assert.equal(row.creator_account, 7)
      assert.equal(row.version, '24.04')
      assert.equal(row.size, 's-1vcpu-1gb')
      assert.equal(row.region, 'nyc3')
      assert.equal(row.price_hourly, 0.01)
      assert.match(row.host_key, /^ssh-ed25519 /)
      assert.match(row.machine_key, /OPENSSH PRIVATE KEY/)
      assert.match(row.init_sha256!, /^[0-9a-f]{64}$/)
      assert.equal(row.reach_token_hash, null)
      const text = JSON.stringify(answer)
      assert(!text.includes('PRIVATE'))
      assert(!text.includes('echo hi'))
      assert(!text.includes(row.host_key.split(' ')[1]!))
      assert.deepEqual(Object.keys(answer).sort(), [
        'capabilities',
        'cores',
        'createdAt',
        'diskGb',
        'expiresAt',
        'id',
        'initSha256',
        'labels',
        'memoryGb',
        'owner',
        'platform',
        'provider',
        'purpose',
        'region',
        'state',
      ])
      assert.equal(answer.expiresAt, answer.createdAt + 30 * 60_000)
      const audit = r.database.db
        .prepare(
          "SELECT action,target,via FROM audit WHERE action LIKE 'testMachine.%'",
        )
        .all()
      assert.deepEqual(
        audit.map((entry) => ({ ...entry })),
        [{ action: 'testMachine.create', target: answer.id, via: 'key:k1' }],
      )
      assert.equal(r.edits, 0)
      await until(() => r.provider.creates.length === 1, 'the provider')
      const spec = r.provider.creates[0]!
      assert.equal(spec.name, answer.id)
      assert.deepEqual(spec.tags, ['mason-tm', 'mason-tm-m0', 'ci'])
      assert.match(spec.userData, /^#!\/bin\/bash\n/)
    })

    it('refuses once the budget is spent, at 0 and at the budget', async () => {
      const zero = await rig({ dollars: 0 })
      await assert.rejects(
        zero.machines.create(lease, body()),
        /The monthly cloud budget of \$0 is spent/,
      )
      const r = await rig({ dollars: 5 })
      r.spend.register({
        kind: 'later',
        spends: () => true,
        rows: async () => {
          await delay(5)
          return [{ kind: 'later', owner: 'x', dollars: 5 }]
        },
      })
      await assert.rejects(
        r.machines.create(lease, body()),
        /The monthly cloud budget of \$5 is spent/,
      )
      assert.equal(r.provider.creates.length, 0)
    })

    it('refuses with 503 while a spend source cannot be read', async () => {
      const r = await rig({ dollars: 5 })
      r.spend.register({
        kind: 'pools',
        spends: () => true,
        rows: async () =>
          await Promise.reject(new Error('DigitalOcean has no size s-old')),
      })
      await assert.rejects(r.machines.create(lease, body()), (error) => {
        assert(error instanceof MachineRefusal)
        assert.equal(error.status, 503)
        assert.equal(
          error.message,
          'The monthly cloud budget cannot be checked: The cloud spend of pools (DigitalOcean has no size s-old) could not be read',
        )
        return true
      })
      assert.equal(r.provider.creates.length, 0)
    })

    it('answers 422 with the failed providers, and 502 when none answered', async () => {
      const r = await rig()
      await assert.rejects(
        r.machines.create(lease, body({ platform: { os: 'debian' } })),
        (error: unknown) =>
          error instanceof MachineRefusal &&
          error.status === 422 &&
          /No platform satisfies debian@\*/.test(error.message),
      )
      r.provider.platforms = async (): Promise<PlatformCatalog> =>
        await Promise.reject(new ProviderError('down', 'unavailable'))
      await assert.rejects(
        r.machines.create(lease, body()),
        (error: unknown) =>
          error instanceof MachineRefusal &&
          error.status === 502 &&
          error.message ===
            'No test-machine provider answered: fixture: down' &&
          error.failed?.[0]?.kind === 'unavailable',
      )
      assert.equal(
        r.database.db.prepare('SELECT count(*) AS n FROM test_machines').get()!
          .n,
        0,
      )
    })

    it('refuses an outbound machine with 502 when its agent has no https origin to dial', async () => {
      assert.equal(undialable('https://mason.example.test:9300'), undefined)
      assert.equal(undialable('https://10.0.0.1:19401'), undefined)
      const cases: Array<[string | undefined, string]> = [
        [undefined, 'the master knows no origin for it'],
        ['', 'the master knows no origin for it'],
        ['not a url', 'not a url is not an origin'],
        ['http://mason:9300', 'http://mason:9300 is not an https origin'],
        [
          'https://0.0.0.0:9300',
          'https://0.0.0.0:9300 names no host a machine can reach',
        ],
        [
          'https://[::]:9300',
          'https://[::]:9300 names no host a machine can reach',
        ],
      ]
      for (const [origin, why] of cases) {
        const r = await rig(
          origin == null
            ? {}
            : {
                outbound: (): { origin: string; pin: string } => ({
                  origin,
                  pin: '',
                }),
              },
        )
        r.provider.offers = [offer({ reach: 'outbound' })]
        await assert.rejects(r.machines.create(lease, body()), (error) => {
          assert(error instanceof MachineRefusal)
          assert.equal(error.status, 502)
          assert.equal(
            error.message,
            `An outbound machine's agent cannot dial the master: ${why}`,
          )
          return true
        })
        assert.equal(r.provider.creates.length, 0)
        assert.equal(
          r.database.db
            .prepare('SELECT count(*) AS n FROM test_machines')
            .get()!.n,
          0,
        )
      }
    })
  })

  describe('states', () => {
    it('is ready without a script', async () => {
      const r = await rig()
      const { id } = await r.machines.create(lease, body())
      await until(() => state(r, id).state === 'ready', 'ready')
      assert.equal(state(r, id).ready_at, r.clock.now)
      assert.equal(r.machines.logs(lease, id, 0).done, true)
    })

    it('runs the script: initializing, its output, then ready; the script is gone from the machine', async () => {
      const r = await rig()
      const { id } = await r.machines.create(
        lease,
        body({ initScript: '#!/bin/bash\necho one\necho two\necho three\n' }),
      )
      await until(() => state(r, id).state === 'ready', 'ready')
      assert.equal(output(r, id), 'one\ntwo\nthree\n')
      assert.equal(state(r, id).init_exit, 0)
      assert(
        r.machine.commands.some((command) =>
          command.includes('cat > /root/.mason-init'),
        ),
      )
      assert(r.machine.commands.includes("bash -l -c '/root/.mason-init'"))
      assert(r.machine.commands.includes('rm -f /root/.mason-init'))
      const logs = r.machines.logs(lease, id, 1)
      assert(logs.chunks.every((chunk) => chunk.seq > 1))
      assert.equal(logs.done, true)
    })

    it('is init-failed on a non-zero exit, keeps the output and the machine', async () => {
      const r = await rig()
      const { id } = await r.machines.create(
        lease,
        body({ initScript: '#!/bin/bash\necho failing >&2\nexit 3\n' }),
      )
      await until(() => state(r, id).state === 'init-failed', 'init-failed')
      assert.equal(state(r, id).init_exit, 3)
      assert.equal(state(r, id).reason, 'the init script exited 3')
      assert.equal(output(r, id), 'failing\n')
      assert.deepEqual(r.provider.destroyed, [])
      assert.equal(r.machines.get(lease, id).initExit, 3)
    })

    it('is init-failed when the script runs past its time', async () => {
      const r = await rig({ initTimeoutMs: 300 })
      const { id } = await r.machines.create(
        lease,
        body({ initScript: '#!/bin/bash\necho start\nsleep 30\n' }),
      )
      await until(() => state(r, id).state === 'init-failed', 'init-failed')
      assert.match(state(r, id).reason!, /ran past/)
      assert.equal(state(r, id).init_exit, null)
    })

    it('cuts output past 4 MiB with one line', async () => {
      const r = await rig()
      const { id } = await r.machines.create(
        lease,
        body({
          initScript: "#!/bin/bash\nhead -c 5000000 /dev/zero | tr '\\0' a\n",
        }),
      )
      await until(() => state(r, id).state === 'ready', 'ready')
      const chunks = r.database.db
        .prepare(
          'SELECT data FROM test_machine_output WHERE machine=? ORDER BY seq',
        )
        .all(id) as Array<{ data: string }>
      assert.equal(chunks.at(-1)!.data, OUTPUT_CUT)
      const kept = chunks
        .slice(0, -1)
        .reduce((sum, chunk) => sum + chunk.data.length, 0)
      assert(
        kept <= OUTPUT_BYTES && kept > OUTPUT_BYTES - 200_000,
        String(kept),
      )
    })

    it('retries a host key that is not yet the pinned one every 5 s, then initializes', async () => {
      let start = 0
      const r = await rig({
        onSleep: (clock) => {
          if (clock.now - start >= 30_000) r.machine.release()
        },
      })
      start = r.clock.now
      r.provider.hold = true
      const { id } = await r.machines.create(
        lease,
        body({ initScript: '#!/bin/bash\necho up\n' }),
      )
      await until(() => state(r, id).state === 'ready', 'ready')
      assert.equal(r.clock.now - start, 30_000)
      assert.equal(output(r, id), 'up\n')
    })

    it('destroys as stuck at 15 minutes when the host key never matches', async () => {
      const r = await rig({ retryMs: 60_000 })
      r.provider.hold = true
      const { id } = await r.machines.create(lease, body())
      await until(() => state(r, id).state === 'destroyed', 'destroyed')
      assert.equal(
        state(r, id).reason,
        'stuck: the host key never matched the pinned key',
      )
      assert.equal(state(r, id).destroyed_at, r.clock.now)
      assert.equal(r.clock.now - state(r, id).created_at, 15 * 60_000)
      assert.deepEqual(r.provider.destroyed, ['p-1'])
      const via = r.database.db
        .prepare("SELECT via FROM audit WHERE action='testMachine.destroy'")
        .get()
      assert.equal(via!.via, 'reaper stuck')
    })

    it('destroys as stuck when nothing answers SSH in 15 minutes, and waits for an address first', async () => {
      const r = await rig({ retryMs: 120_000 })
      r.provider.address = undefined
      r.provider.get = async (): Promise<ProviderMachine> =>
        await Promise.resolve({
          id: 'p-1',
          name: 'x',
          status: 'new' as const,
          tags: [],
        })
      const { id } = await r.machines.create(lease, body())
      await until(() => state(r, id).state === 'destroyed', 'destroyed')
      assert.equal(
        state(r, id).reason,
        'stuck: the provider has not started it',
      )
    })

    it('takes the address once the provider reports the machine active', async () => {
      const r = await rig()
      r.provider.address = undefined
      let asked = 0
      r.provider.get = async (): Promise<ProviderMachine> => {
        asked++
        return await Promise.resolve(
          asked < 2
            ? { id: 'p-1', name: 'x', status: 'new' as const, tags: [] }
            : {
                id: 'p-1',
                name: 'x',
                status: 'active' as const,
                tags: [],
                address: '127.0.0.1',
                port: r.machine.port,
              },
        )
      }
      const { id } = await r.machines.create(lease, body())
      await until(() => state(r, id).state === 'ready', 'ready')
      assert.equal(state(r, id).address, '127.0.0.1')
    })

    it('destroys as create-failed on a provider error', async () => {
      const r = await rig()
      r.provider.createError = new ProviderError('no capacity', 'capacity')
      const { id } = await r.machines.create(lease, body())
      await until(() => state(r, id).state === 'destroyed', 'destroyed')
      assert.equal(state(r, id).reason, 'create-failed: no capacity')
      const via = r.database.db
        .prepare("SELECT via FROM audit WHERE action='testMachine.destroy'")
        .get()
      assert.equal(via!.via, 'master create-failed')
    })

    it('after the first authentication, another host key destroys the machine as host-key-mismatch', async () => {
      const r = await rig()
      const { id } = await r.machines.create(lease, body())
      await until(() => state(r, id).state === 'ready', 'ready')
      assert.equal(
        await r.machines.connect(id, async () => await Promise.resolve('ok')),
        'ok',
      )
      r.machine.rekey()
      await assert.rejects(
        r.machines.connect(id, async () => await Promise.resolve('no')),
        (error: unknown) =>
          error instanceof OnwardError && error.kind === 'host-key',
      )
      await until(() => state(r, id).state === 'destroyed', 'destroyed')
      assert.equal(state(r, id).reason, 'host-key-mismatch')
      await assert.rejects(
        r.machines.connect(id, async () => await Promise.resolve(1)),
        /is not ready/,
      )
    })
  })

  describe('access, destroy and spend', () => {
    it('shows a machine to its owner and to manage, and 404 to another lease holder for any id', async () => {
      const r = await rig()
      const { id } = await r.machines.create(lease, body())
      assert.equal(r.machines.get(lease, id).owner, 'key:k1')
      assert.equal(r.machines.get(manage, id).id, id)
      assert.throws(
        () => r.machines.get(other, id),
        new RegExp(`^Error: No test machine ${id}$`),
      )
      assert.throws(
        () => r.machines.get(other, 'tm-aaaaaaaaaa'),
        /No test machine tm-aaaaaaaaaa/,
      )
      assert.throws(() => r.machines.logs(other, id, 0), /No test machine/)
      assert.deepEqual(r.machines.list(other, false), [])
      assert.equal(r.machines.list(lease, false).length, 1)
      assert.equal(r.machines.list(manage, true).length, 1)
      r.database.db
        .prepare(
          "INSERT INTO accounts(id,name,email,role,permission_version,created_at) VALUES(4,'Sam','sam@example.com','manager',0,0)",
        )
        .run()
      const session: Actor = {
        role: 'manager',
        label: 'account:4',
        accountId: 4,
      }
      const own = await r.machines.create(session, body())
      assert.equal(r.machines.row(own.id)!.owner, 'account:4')
      assert.equal(r.machines.row(own.id)!.creator_account, 4)
      assert.equal(r.machines.get({ ...session }, own.id).id, own.id)
      const local = await r.machines.create(localOperator, body())
      assert.equal(local.owner, 'local operator')
    })

    it('destroys once: destroying, then destroyed with the script deleted and its hash kept, even when calls race', async () => {
      const r = await rig()
      const { id } = await r.machines.create(
        lease,
        body({ initScript: '#!/bin/bash\ntrue\n' }),
      )
      await until(() => state(r, id).state === 'ready', 'ready')
      const [first] = await Promise.all([
        r.machines.destroy(lease, id),
        r.machines.destroy({ role: 'admin', label: 'reaper ttl' }, id, 'ttl'),
      ])
      assert.equal(first.state, 'destroying')
      await r.machines.settled(id)
      const row = state(r, id)
      assert.equal(row.state, 'destroyed')
      assert.equal(row.init_script, null)
      assert.match(row.init_sha256!, /^[0-9a-f]{64}$/)
      assert.equal(row.reason, null)
      assert.deepEqual(r.provider.destroyed, ['p-1'])
      const audit = r.database.db
        .prepare("SELECT via FROM audit WHERE action='testMachine.destroy'")
        .all()
      assert.deepEqual(
        audit.map((entry) => entry.via),
        ['key:k1'],
      )
      assert.equal(r.edits, 0)
      assert.equal((await r.machines.destroy(lease, id)).state, 'destroyed')
    })

    it('names the machines an account holds until each is destroyed', async () => {
      const r = await rig({ log: (): void => undefined })
      r.provider.account = 'do-test'
      const { id } = await r.machines.create(lease, body())
      assert.deepEqual(r.machines.usedBy('do-test'), [`test machine ${id}`])
      assert.deepEqual(r.machines.usedBy('do-other'), [])
      await until(() => state(r, id).state === 'ready', 'ready')
      r.provider.destroy = async (): Promise<void> =>
        await Promise.reject(new Error('teardown failed on purpose'))
      await r.machines.destroy(lease, id)
      await r.machines.settled(id)
      // A failed teardown still needs the account.
      assert.equal(state(r, id).state, 'destroying')
      assert.deepEqual(r.machines.usedBy('do-test'), [`test machine ${id}`])
      r.provider.destroy = async (): Promise<void> => await Promise.resolve()
      const teardown = r.machines
        .reapSources()
        .find((source) => source.kind === 'testMachines teardown')!
      for (const item of await teardown.due(r.clock.now))
        await teardown.reap(item)
      assert.equal(state(r, id).state, 'destroyed')
      assert.deepEqual(r.machines.usedBy('do-test'), [])
    })

    it('destroys a machine in an account the setting no longer names', async () => {
      const cloud: { provider?: FakeProvider } = {}
      const setting: TestMachinesSetting = {}
      const account = (id: string): CloudAccount => ({
        id,
        name: id,
        provider: 'digitalocean',
        key: `key-${id}`,
      })
      const r = await rig({
        providers: new MachineProviders({
          accounts: (): CloudAccount[] => [account('do-a'), account('do-b')],
          setting: (): TestMachinesSetting => setting,
          providerOf: (id): CloudProvider | undefined =>
            id === 'do-a'
              ? (cloud.provider as unknown as CloudProvider)
              : undefined,
        }),
      })
      cloud.provider = r.provider
      const { id } = await r.machines.create(lease, body())
      await until(() => state(r, id).state === 'ready', 'ready')
      assert.equal(state(r, id).account, 'do-a')
      // New machines go to do-b only; the one in do-a is still torn down there.
      setting.accounts = ['do-b']
      await r.machines.destroy(lease, id)
      await r.machines.settled(id)
      assert.equal(state(r, id).state, 'destroyed')
      assert.deepEqual(r.provider.destroyed, ['p-1'])
    })

    it('destroys a machine whose provider call was still running', async () => {
      const r = await rig()
      let release!: () => void
      const create = r.provider.create
      r.provider.create = async (spec): Promise<ProviderMachine> => {
        await new Promise<void>((resolve) => (release = resolve))
        return await create(spec)
      }
      const { id } = await r.machines.create(lease, body())
      await until(() => release != null, 'the provider call')
      assert.equal((await r.machines.destroy(lease, id)).state, 'destroying')
      await delay(20)
      // The teardown waits for the provider's answer before it ends.
      assert.equal(state(r, id).state, 'destroying')
      assert.deepEqual(r.provider.destroyed, [])
      release()
      await r.machines.settled(id)
      assert.equal(state(r, id).state, 'destroyed')
      assert.deepEqual(r.provider.destroyed, ['p-1'])
      assert.equal(state(r, id).provider_id, 'p-1')
    })

    it('logs a teardown whose provider fails and leaves it destroying, with no unhandled rejection', async () => {
      const unhandled: unknown[] = []
      const listen = (reason: unknown): void => {
        unhandled.push(reason)
      }
      const before = process.listeners('unhandledRejection')
      process.removeAllListeners('unhandledRejection')
      process.on('unhandledRejection', listen)
      try {
        const lines: string[] = []
        const r = await rig({ log: (line) => lines.push(line) })
        const { id } = await r.machines.create(lease, body())
        await until(() => state(r, id).state === 'ready', 'ready')
        r.provider.destroy = async (): Promise<void> =>
          await Promise.reject(new Error('reset failed on purpose'))
        assert.equal((await r.machines.destroy(lease, id)).state, 'destroying')
        await r.machines.settled(id)
        await delay(20)
        assert.deepEqual(unhandled, [])
        assert.deepEqual(lines, [
          'A test machine task failed: reset failed on purpose',
        ])
        assert.equal(state(r, id).state, 'destroying')
        // The reaper's teardown source takes the row up again.
        const teardown = r.machines
          .reapSources()
          .find((source) => source.kind === 'testMachines teardown')!
        assert.deepEqual(await teardown.due(r.clock.now), [id])
      } finally {
        process.off('unhandledRejection', listen)
        for (const listener of before)
          process.on('unhandledRejection', listener)
      }
    })

    it('reports hours inside the month only, by key and by project', async () => {
      const r = await rig()
      const source = r.machines.spendSource()
      assert.equal(source.spends(0), false)
      const insert = (
        id: string,
        owner: string,
        project: string | null,
        from: number,
        to: number | null,
      ): void => {
        r.database.db
          .prepare(
            `INSERT INTO test_machines(id,owner,project,purpose,labels,request,os,version,arch,provider,region,size,cores,memory_gb,disk_gb,price_hourly,capabilities,reach,host_key,machine_key,state,created_at,expires_at,destroyed_at)
             VALUES(?,?,?,'p','[]','{}','ubuntu','24.04','x64','fixture','nyc3','s',1,1,1,0.5,'{}','inbound','k','k',?,?,?,?)`,
          )
          .run(
            id,
            owner,
            project,
            to == null ? 'ready' : 'destroyed',
            from,
            from + 1e10,
            to,
          )
      }
      const dec1 = Date.UTC(2026, 11, 1)
      insert(
        'tm-aaaaaaaaaa',
        'key:k1',
        null,
        dec1 - 2 * 3_600_000,
        dec1 + 3 * 3_600_000,
      )
      insert(
        'tm-bbbbbbbbbb',
        'key:k1',
        'web',
        dec1 + 3_600_000,
        dec1 + 5 * 3_600_000,
      )
      insert('tm-cccccccccc', 'key:k2', 'web', dec1 - 9e9, dec1 - 3_600_000)
      insert('tm-dddddddddd', 'key:k2', null, r.clock.now - 3_600_000, null)
      const byKey = await r.machines.spend(manage, 'key', undefined)
      assert.deepEqual(byKey, {
        month: '2026-12',
        by: 'key',
        rows: [
          { key: 'key:k1', machines: 2, hours: 7, dollars: 3.5 },
          { key: 'key:k2', machines: 1, hours: 1, dollars: 0.5 },
        ],
        total: 4,
      })
      assert.deepEqual(
        (await r.machines.spend(lease, 'project', '2026-12')).rows,
        [
          { project: 'none', machines: 1, hours: 3, dollars: 1.5 },
          { project: 'web', machines: 1, hours: 4, dollars: 2 },
        ],
      )
      assert.deepEqual(
        (await r.machines.spend(manage, 'key', '2026-11')).rows,
        [
          { key: 'key:k1', machines: 1, hours: 2, dollars: 1 },
          { key: 'key:k2', machines: 1, hours: 719, dollars: 359.5 },
        ],
      )
      await assert.rejects(
        r.machines.spend(manage, 'key', '2026-13'),
        /month is YYYY-MM/,
      )
      assert.equal(await r.spend.total(), 4)
      // Something spent this month: a live machine, or one destroyed in it.
      assert.equal(r.spend.spends(), true)
      assert.equal(source.spends(r.clock.now + 1), true)
      r.database.db
        .prepare(
          "UPDATE test_machines SET destroyed_at=? WHERE id='tm-dddddddddd'",
        )
        .run(r.clock.now)
      assert.equal(source.spends(dec1), true)
      assert.equal(source.spends(r.clock.now), false)
    })
  })

  describe('the reaper sources', () => {
    it('ends machines past their TTL and stuck ones, and finishes a failed teardown', async () => {
      const r = await rig()
      const sources = r.machines.reapSources()
      const ttl = sources.find((source) => source.kind === 'testMachines ttl')!
      const stuck = sources.find(
        (source) => source.kind === 'testMachines stuck',
      )!
      const teardown = sources.find(
        (source) => source.kind === 'testMachines teardown',
      )!
      const { id } = await r.machines.create(lease, body({ ttlMinutes: 5 }))
      await until(() => state(r, id).state === 'ready', 'ready')
      assert.deepEqual(await ttl.due(r.clock.now), [])
      r.clock.now += 5 * 60_000
      const due = await ttl.due(r.clock.now)
      assert.deepEqual(due, [id])
      for (const item of due) await ttl.reap(item)
      await r.machines.settled(id)
      assert.equal(state(r, id).reason, 'ttl')
      assert.equal(
        r.database.db
          .prepare("SELECT via FROM audit WHERE action='testMachine.destroy'")
          .get()!.via,
        'reaper ttl',
      )
      const insert = (
        id: string,
        value: string,
        providerId: string | null,
      ): void => {
        r.database.db
          .prepare(
            `INSERT INTO test_machines(id,owner,purpose,labels,request,os,version,arch,provider,region,size,cores,memory_gb,disk_gb,price_hourly,capabilities,reach,host_key,machine_key,state,provider_id,created_at,expires_at)
             VALUES(?,'key:k1','p','[]','{}','ubuntu','24.04','x64','fixture','nyc3','s',1,1,1,0,'{}','inbound','k','k',?,?,?,?)`,
          )
          .run(id, value, providerId, r.clock.now, r.clock.now + 3_600_000)
      }
      insert('tm-ssssssssss', 'creating', 'p-2')
      assert.deepEqual(await stuck.due(r.clock.now), [])
      r.clock.now += 15 * 60_000
      const late = await stuck.due(r.clock.now)
      assert.deepEqual(late, ['tm-ssssssssss'])
      r.provider.destroy = async (): Promise<void> =>
        await Promise.reject(new Error('provider down'))
      for (const item of late) await stuck.reap(item)
      await r.machines.settled('tm-ssssssssss')
      assert.equal(state(r, 'tm-ssssssssss').state, 'destroying')
      assert.equal(
        state(r, 'tm-ssssssssss').reason,
        'stuck: the machine never answered over SSH',
      )
      r.provider.destroy = async (): Promise<void> => await Promise.resolve()
      const left = await teardown.due(r.clock.now)
      assert.deepEqual(left, ['tm-ssssssssss'])
      for (const item of left) await teardown.reap(item)
      assert.equal(state(r, 'tm-ssssssssss').state, 'destroyed')
    })
  })

  describe('a restart', () => {
    it('logs a machine whose provider is gone at start, with no unhandled rejection', async () => {
      const unhandled: unknown[] = []
      const listen = (reason: unknown): void => {
        unhandled.push(reason)
      }
      const before = process.listeners('unhandledRejection')
      process.removeAllListeners('unhandledRejection')
      process.on('unhandledRejection', listen)
      try {
        const lines: string[] = []
        const r = await rig({ log: (line) => lines.push(line) })
        r.database.db
          .prepare(
            `INSERT INTO test_machines(id,owner,purpose,labels,request,os,version,arch,provider,account,region,size,cores,memory_gb,disk_gb,price_hourly,capabilities,reach,host_key,machine_key,state,provider_id,created_at,expires_at)
             VALUES('tm-cccccccccc','key:k1','p','[]','{}','ubuntu','24.04','x64','digitalocean','gone','nyc3','s',1,1,1,0,'{}','inbound','k','k','creating','d-9',?,?)`,
          )
          .run(r.clock.now, r.clock.now + 3_600_000)
        r.machines.start()
        await r.machines.settled('tm-cccccccccc')
        await delay(20)
        assert.deepEqual(unhandled, [])
        assert.equal(lines.length, 1)
        assert.match(
          lines[0]!,
          /tm-cccccccccc's provider .* is gone; destroy d-9 by hand/,
        )
        assert.equal(state(r, 'tm-cccccccccc').state, 'destroying')
        assert.match(
          state(r, 'tm-cccccccccc').reason!,
          /^create-failed: the provider digitalocean gone is gone; destroy d-9 by hand$/,
        )
      } finally {
        process.off('unhandledRejection', listen)
        for (const listener of before)
          process.on('unhandledRejection', listener)
      }
    })

    it('loses a running script as init-failed, and destroys a machine the provider never got', async () => {
      const r = await rig()
      const insert = (
        id: string,
        value: string,
        providerId: string | null,
      ): void => {
        r.database.db
          .prepare(
            `INSERT INTO test_machines(id,owner,purpose,labels,request,os,version,arch,provider,region,size,cores,memory_gb,disk_gb,price_hourly,capabilities,reach,host_key,machine_key,state,provider_id,created_at,expires_at)
             VALUES(?,'key:k1','p','[]','{}','ubuntu','24.04','x64','fixture','nyc3','s',1,1,1,0,'{}','inbound','k','k',?,?,?,?)`,
          )
          .run(id, value, providerId, r.clock.now, r.clock.now + 3_600_000)
      }
      insert('tm-aaaaaaaaaa', 'initializing', 'p-1')
      insert('tm-bbbbbbbbbb', 'creating', null)
      r.machines.start()
      assert.equal(state(r, 'tm-aaaaaaaaaa').state, 'init-failed')
      assert.equal(
        state(r, 'tm-aaaaaaaaaa').reason,
        'the master restarted while the init script ran',
      )
      await r.machines.settled('tm-bbbbbbbbbb')
      assert.equal(state(r, 'tm-bbbbbbbbbb').state, 'destroyed')
      assert.match(
        state(r, 'tm-bbbbbbbbbb').reason!,
        /^create-failed: the master restarted/,
      )
    })
  })
})
