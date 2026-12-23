import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { connect, createServer, type Socket } from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'
import { afterEach, describe, it } from 'mocha'
import { FakeMachine } from '../../test/fakeMachine.js'
import type { CloudAccount } from '../cloud/accounts.js'
import { FakeCloud } from '../../test/fakeCloud.js'
import {
  insertClaim,
  insertMachine,
  seedAccountA,
} from '../../test/addressRig.js'
import { AddressPairs } from '../addresses/pairs.js'
import { addressPairsArea } from '../addresses/settings.js'
import { Settings } from '../settings.js'
import {
  ProviderError,
  type CloudProvider,
  type MachineSpec,
  type ProviderMachine,
} from '../cloud/digitalocean.js'
import { Conflict, NotFound } from '../api.js'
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
import { readinessCommand } from './bootstrap.js'
import {
  MachineProviders,
  type MachineProvider,
  type PlatformCatalog,
  type PlatformOffer,
} from './providers.js'
import type { TestMachinesSetting } from './settings.js'
import { BudgetRefusal, CloudSpend } from './spend.js'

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
      cpuClass: 'regular',
    },
  ],
  capabilities: { publicIp: true, addressPair: false, snapshot: false },
  reach: 'inbound',
  ...overrides,
})

type ReadyCapsArgument = Parameters<typeof machineRequest>[2]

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
  /** A create waits for this before it answers: a slow image pull. */
  createWaits: Promise<void> | undefined
  createError: Error | undefined
  readinessCheck?: MachineProvider['readinessCheck']
  /** The ids the next creates answer, in turn; `p-1` once none is left. */
  ids: string[] = []
  address: string | undefined = '127.0.0.1'
  port: number
  constructor(readonly machine: FakeMachine) {
    this.port = machine.port
  }
  platforms = async (): Promise<{ offers: PlatformOffer[]; skipped: number }> =>
    await Promise.resolve({ offers: this.offers, skipped: 0 })
  create = async (spec: MachineSpec): Promise<ProviderMachine> => {
    this.creates.push(spec)
    await this.createWaits
    if (this.createError != null) throw this.createError
    this.machine.bootstrap(spec.userData, { hold: this.hold })
    await Promise.resolve()
    return {
      id: this.ids.shift() ?? 'p-1',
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
  list: (tag: string) => Promise<ProviderMachine[]> = async () =>
    await Promise.resolve([])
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

/**
 * The reaper's stuck source run once, as its tick would: a machine creating
 * past stuckMs is destroyed by it, never by the bring-up.
 */
async function reapStuck(r: Rig): Promise<void> {
  const stuck = r.machines
    .reapSources()
    .find((source) => source.kind === 'testMachines stuck')!
  for (const item of await stuck.due(r.clock.now)) await stuck.reap(item)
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
        [
          body({ addressPairName: '' }),
          /addressPairName is the DNS name of an address pair/,
        ],
        [
          body({ addressPairName: 7 }),
          /addressPairName is the DNS name of an address pair/,
        ],
        [
          body({ addressPairName: 'a.example.com', addressPair: false }),
          /addressPairName needs addressPair/,
        ],
        [[] as unknown as Record<string, unknown>, /is a JSON object/],
      ]
      for (const [input, sentence] of cases)
        assert.throws(() => machineRequest(input, 10080), sentence)
    })

    it('takes fromSnapshot with or without a platform, and still needs a platform without it', () => {
      assert.deepEqual(
        machineRequest(
          { fromSnapshot: 'e3-one', ttlMinutes: 30, purpose: 'a test' },
          10080,
        ),
        {
          fromSnapshot: 'e3-one',
          ttlMinutes: 30,
          purpose: 'a test',
          labels: [],
          readyTimeoutSeconds: 300,
          replaceAttempts: 2,
        },
      )
      assert.deepEqual(
        machineRequest(
          body({
            fromSnapshot: 'ts-abcdefghij',
            platform: { os: 'ubuntu', version: '24.04', lts: true },
          }),
          10080,
        ),
        {
          fromSnapshot: 'ts-abcdefghij',
          os: 'ubuntu',
          version: '24.04',
          lts: true,
          ttlMinutes: 30,
          purpose: 'a test',
          labels: [],
          readyTimeoutSeconds: 300,
          replaceAttempts: 2,
        },
      )
      for (const value of ['', 7, 'x'.repeat(101)])
        assert.throws(
          () => machineRequest(body({ fromSnapshot: value }), 10080),
          /fromSnapshot is a snapshot id or name/,
        )
      // A platform given with it is checked as any other.
      assert.throws(
        () =>
          machineRequest(
            body({ fromSnapshot: 's', platform: { arch: 'x64' } }),
            10080,
          ),
        /platform.os is a platform name/,
      )
      assert.throws(
        () => machineRequest({ ttlMinutes: 30, purpose: 'a test' }, 10080),
        /platform is \{os/,
      )
    })

    it('takes a region slug and keeps it, and refuses one that is not', () => {
      assert.deepEqual(machineRequest(body({ region: 'sfo3' }), 10080), {
        os: 'ubuntu',
        version: '>=24.04',
        region: 'sfo3',
        ttlMinutes: 30,
        purpose: 'a test',
        labels: [],
        readyTimeoutSeconds: 300,
        replaceAttempts: 2,
      })
      assert.equal(
        machineRequest(
          {
            fromSnapshot: 's',
            region: 'fixture-b',
            ttlMinutes: 30,
            purpose: 'p',
          },
          10080,
        ).region,
        'fixture-b',
      )
      assert.equal('region' in machineRequest(body({}), 10080), false)
      for (const value of [
        '',
        'SFO3',
        'sfo 3',
        'a'.repeat(41),
        7,
        true,
        ['sfo3'],
      ])
        assert.throws(
          () => machineRequest(body({ region: value }), 10080),
          (error: Error) =>
            !(error instanceof MachineRefusal) &&
            error.message === 'region is a region slug, as sfo3',
        )
    })

    it('U8.3 takes a known CPU class and keeps it, and refuses an unknown one listing the classes', () => {
      assert.equal(
        machineRequest(body({ cpuClass: 'premium-amd' }), 10080).cpuClass,
        'premium-amd',
      )
      assert.equal('cpuClass' in machineRequest(body({}), 10080), false)
      for (const value of ['fast', 'Premium-AMD', '', 7, ['regular']])
        assert.throws(
          () => machineRequest(body({ cpuClass: value }), 10080),
          (error: Error) =>
            !(error instanceof MachineRefusal) &&
            error.message ===
              'cpuClass is one of regular, premium-amd, premium-intel, cpu-optimized, cpu-optimized-intel, general-purpose, memory-optimized, storage-optimized, gpu, other',
        )
    })

    it('U8.2 resolves within the CPU class asked, and refuses a class with no size before anything is written', async () => {
      const r = await rig()
      r.provider.hold = true
      await assert.rejects(
        r.machines.create(lease, body({ cpuClass: 'premium-amd' })),
        (error: unknown) =>
          error instanceof MachineRefusal &&
          error.status === 422 &&
          error.message === 'No premium-amd size for ubuntu 24.04',
      )
      assert.equal(
        r.database.db.prepare('SELECT count(*) AS n FROM test_machines').get()!
          .n,
        0,
      )
      const made = await r.machines.create(lease, body({ cpuClass: 'regular' }))
      assert.deepEqual([made.size, made.cpuClass], ['s-1vcpu-1gb', 'regular'])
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
          readyTimeoutSeconds: 300,
          replaceAttempts: 2,
        },
      )
    })

    it('reads addressPairName as a pair that implies addressPair', () => {
      for (const extra of [{}, { addressPair: true }])
        assert.deepEqual(
          machineRequest(
            body({ addressPairName: 'pair-1.example.com', ...extra }),
            600,
          ),
          {
            os: 'ubuntu',
            version: '>=24.04',
            ttlMinutes: 30,
            purpose: 'a test',
            labels: [],
            addressPair: true,
            addressPairName: 'pair-1.example.com',
            readyTimeoutSeconds: 300,
            replaceAttempts: 2,
          },
        )
    })

    it('U4.4 reads addressPairLabel as a label that implies addressPair, never beside addressPairName', () => {
      for (const extra of [{}, { addressPair: true }])
        assert.deepEqual(
          machineRequest(body({ addressPairLabel: 'slice-a', ...extra }), 600),
          {
            os: 'ubuntu',
            version: '>=24.04',
            ttlMinutes: 30,
            purpose: 'a test',
            labels: [],
            addressPair: true,
            addressPairLabel: 'slice-a',
            readyTimeoutSeconds: 300,
            replaceAttempts: 2,
          },
        )
      const badLabel =
        'addressPairLabel is an address pair label: 1 to 60 lower-case letters, digits, colons, hyphens or underscores'
      for (const [extra, sentence] of [
        [
          {
            addressPairLabel: 'slice-a',
            addressPairName: 'pair-1.example.com',
          },
          'addressPairName and addressPairLabel cannot both be given',
        ],
        [
          { addressPairLabel: 'slice-a', addressPair: false },
          'addressPairLabel needs addressPair',
        ],
        [{ addressPairLabel: 'Slice' }, badLabel],
        [{ addressPairLabel: 7 }, badLabel],
        [{ addressPairLabel: '' }, badLabel],
      ] as Array<[Record<string, unknown>, string]>)
        assert.throws(
          () => machineRequest(body(extra), 600),
          (error: Error) => error.message === sentence,
        )
    })

    it('U7 reads readyTimeoutSeconds and replaceAttempts, their defaults capped by the setting, and refuses each value past its cap', () => {
      const read = (
        extra: Record<string, unknown>,
        caps = { maxReadyTimeoutSeconds: 900, maxReplaceAttempts: 2 },
      ): [number | undefined, number | undefined] => {
        const out = machineRequest(body(extra), 10080, caps)
        return [out.readyTimeoutSeconds, out.replaceAttempts]
      }
      assert.deepEqual(read({}), [300, 2])
      // Without caps, the setting's defaults: 900 and 2.
      const plain = machineRequest(body({}), 10080)
      assert.deepEqual(
        [plain.readyTimeoutSeconds, plain.replaceAttempts],
        [300, 2],
      )
      assert.deepEqual(
        read({}, { maxReadyTimeoutSeconds: 120, maxReplaceAttempts: 1 }),
        [120, 1],
      )
      assert.deepEqual(
        read({}, { maxReadyTimeoutSeconds: 900, maxReplaceAttempts: 0 }),
        [300, 0],
      )
      assert.deepEqual(
        read({ readyTimeoutSeconds: 60, replaceAttempts: 0 }),
        [60, 0],
      )
      assert.deepEqual(
        read({ readyTimeoutSeconds: 900, replaceAttempts: 2 }),
        [900, 2],
      )
      const timeout = (cap: number): string =>
        `readyTimeoutSeconds is a whole number of seconds from 60 to ${cap}`
      const replace = (cap: number): string =>
        `replaceAttempts is a whole number from 0 to ${cap}`
      const cases: Array<
        [Record<string, unknown>, string, ReadyCapsArgument?]
      > = [
        [{ readyTimeoutSeconds: 59 }, timeout(900)],
        [{ readyTimeoutSeconds: 901 }, timeout(900)],
        [{ readyTimeoutSeconds: 60.5 }, timeout(900)],
        [{ readyTimeoutSeconds: -60 }, timeout(900)],
        [{ readyTimeoutSeconds: '300' }, timeout(900)],
        [
          { readyTimeoutSeconds: 121 },
          timeout(120),
          { maxReadyTimeoutSeconds: 120, maxReplaceAttempts: 2 },
        ],
        [{ replaceAttempts: -1 }, replace(2)],
        [{ replaceAttempts: 3 }, replace(2)],
        [{ replaceAttempts: 1.5 }, replace(2)],
        [{ replaceAttempts: true }, replace(2)],
        [
          { replaceAttempts: 1 },
          replace(0),
          { maxReadyTimeoutSeconds: 900, maxReplaceAttempts: 0 },
        ],
      ]
      for (const [extra, sentence, caps] of cases)
        assert.throws(
          () => read(extra, caps),
          (error: Error) => error.message === sentence,
          JSON.stringify(extra),
        )
      assert.throws(
        () => machineRequest(body({ replaceAttempts: 3 }), 10080),
        (error: Error) => error.message === replace(2),
      )
    })

    it('U7 a create stores the checked values, capped by the testMachines setting, and refuses one past it', async () => {
      const r = await rig({
        setting: (): TestMachinesSetting => ({
          maxReadyTimeoutSeconds: 120,
          maxReplaceAttempts: 0,
        }),
      })
      const { id } = await r.machines.create(lease, body())
      const stored = JSON.parse(state(r, id).request) as Record<string, unknown>
      assert.deepEqual(
        [stored.readyTimeoutSeconds, stored.replaceAttempts],
        [120, 0],
      )
      await assert.rejects(
        r.machines.create(lease, body({ replaceAttempts: 1 })),
        (error: Error) =>
          error.message === 'replaceAttempts is a whole number from 0 to 0',
      )
      await assert.rejects(
        r.machines.create(lease, body({ readyTimeoutSeconds: 300 })),
        (error: Error) =>
          error.message ===
          'readyTimeoutSeconds is a whole number of seconds from 60 to 120',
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
      // U8.5: the size it was made in and its class, from the stored slug.
      assert.equal(answer.size, 's-1vcpu-1gb')
      assert.equal(answer.cpuClass, 'regular')
      assert.deepEqual(Object.keys(answer).sort(), [
        'capabilities',
        'cores',
        'cpuClass',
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
        'size',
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

    it('knows no snapshot while no TestSnapshots is registered', async () => {
      const r = await rig()
      await assert.rejects(
        r.machines.create(lease, {
          fromSnapshot: 'e3-one',
          ttlMinutes: 30,
          purpose: 'a test',
        }),
        (error: Error) =>
          error instanceof NotFound && error.message === 'No snapshot e3-one',
      )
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

    /** An offer whose one size costs `price` an hour. */
    const priced = (price: number): PlatformOffer =>
      offer({
        sizes: [
          {
            slug: 's-1vcpu-1gb',
            cores: 1,
            memoryGb: 1,
            diskGb: 25,
            priceHourly: price,
            cpuClass: 'regular',
          },
        ],
      })
    const pending = async (r: Rig): Promise<number[]> =>
      (await r.spend.month())
        .filter((row) => row.kind === 'pending')
        .map((row) => row.dollars)
    const rows = (r: Rig): number =>
      r.database.db.prepare('SELECT count(*) AS n FROM test_machines').get()!
        .n as number

    it('U3.4 of two concurrent creates under a $1.01 budget at $1 an hour, one is made and one refused', async () => {
      const r = await rig({ dollars: 1.01 })
      r.provider.offers = [priced(1)]
      const results = await Promise.allSettled([
        r.machines.create(lease, body()),
        r.machines.create(lease, body()),
      ])
      const made = results.filter((result) => result.status === 'fulfilled')
      assert.equal(made.length, 1)
      assert.equal(made[0]!.value.state, 'creating')
      const refused = results.find((result) => result.status === 'rejected')
      assert(refused?.reason instanceof BudgetRefusal)
      assert.equal(refused.reason.status, 409)
      assert.equal(
        refused.reason.message,
        'The monthly cloud budget of $1.01 is spent',
      )
      assert.equal(rows(r), 1)
      // The made machine's first hour is held for two minutes.
      assert.deepEqual(await pending(r), [1])
      r.clock.now += 120_000
      assert.deepEqual(await pending(r), [])
    })

    it('U3.5 a create refused after its reservation releases it: a refusal in insert() and a failed insert', async () => {
      const r = await rig({
        outbound: (): { origin: string; pin: string } => ({
          origin: '',
          pin: '',
        }),
      })
      r.provider.offers = [{ ...priced(1), reach: 'outbound' }]
      await assert.rejects(
        r.machines.create(lease, body()),
        (error) => error instanceof MachineRefusal && error.status === 502,
      )
      assert.deepEqual(await pending(r), [])
      assert.equal(await r.spend.total(), 0)
      r.provider.offers = [priced(1)]
      r.database.db.exec(
        "CREATE TRIGGER clash BEFORE INSERT ON test_machines BEGIN SELECT RAISE(ABORT, 'a name clash'); END",
      )
      await assert.rejects(r.machines.create(lease, body()), /a name clash/)
      assert.deepEqual(await pending(r), [])
      assert.equal(rows(r), 0)
      assert.equal(r.provider.creates.length, 0)
    })

    it('U3.6 a create at a spent budget is refused before any provider is asked', async () => {
      const r = await rig({ dollars: 0 })
      let asked = 0
      const platforms = r.provider.platforms
      r.provider.platforms = async (): Promise<{
        offers: PlatformOffer[]
        skipped: number
      }> => {
        asked++
        return await platforms()
      }
      await assert.rejects(r.machines.create(lease, body()), (error) => {
        assert(error instanceof BudgetRefusal)
        assert.equal(error.status, 409)
        assert.equal(error.message, 'The monthly cloud budget of $0 is spent')
        return true
      })
      assert.equal(asked, 0)
      const open = await rig({ dollars: 5 })
      const openPlatforms = open.provider.platforms
      open.provider.platforms = async (): Promise<{
        offers: PlatformOffer[]
        skipped: number
      }> => {
        asked++
        return await openPlatforms()
      }
      await open.machines.create(lease, body())
      assert.equal(asked, 1)
    })

    it('U3.12 writes no row and releases the reservation for a create whose reservation check runs across stop()', async () => {
      const r = await rig({ dollars: 5 })
      const before = await r.spend.total()
      let reads = 0
      let read!: () => void
      const reading = new Promise<void>((resolve) => (read = resolve))
      let asked!: () => void
      const started = new Promise<void>((resolve) => (asked = resolve))
      r.spend.register({
        kind: 'held',
        spends: () => true,
        rows: async () => {
          // The first read is the check before resolution; the second the
          // reservation's.
          if (++reads === 2) {
            asked()
            await reading
          }
          return []
        },
      })
      const creating = r.machines.create(lease, body())
      await started
      await r.machines.stop()
      read()
      await assert.rejects(creating, (error) => {
        assert(error instanceof Conflict)
        assert.equal(
          error.message,
          'The master is stopping; make the machine once it is back',
        )
        return true
      })
      assert.equal(rows(r), 0)
      assert.equal(r.provider.creates.length, 0)
      assert.deepEqual(await pending(r), [])
      assert.equal(await r.spend.total(), before)
    })

    it('U1.6 writes no row for a create whose budget read runs across stop()', async () => {
      const r = await rig({ dollars: 5 })
      let read!: () => void
      const reading = new Promise<void>((resolve) => (read = resolve))
      let asked!: () => void
      const started = new Promise<void>((resolve) => (asked = resolve))
      r.spend.register({
        kind: 'held',
        spends: () => true,
        rows: async () => {
          asked()
          await reading
          return []
        },
      })
      const creating = r.machines.create(lease, body())
      await started
      await r.machines.stop()
      read()
      await assert.rejects(creating, (error) => {
        assert(error instanceof Conflict)
        assert.equal(
          error.message,
          'The master is stopping; make the machine once it is back',
        )
        return true
      })
      assert.equal(
        r.database.db.prepare('SELECT count(*) AS n FROM test_machines').get()!
          .n,
        0,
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
        assert(error instanceof BudgetRefusal)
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

    it('resolves in the region asked, and refuses a region with no offer before anything is written', async () => {
      const r = await rig()
      r.provider.hold = true
      await assert.rejects(
        r.machines.create(lease, body({ region: 'sfo3' })),
        (error: unknown) =>
          error instanceof MachineRefusal &&
          error.status === 422 &&
          error.message === 'No region sfo3 offers ubuntu@>=24.04',
      )
      assert.equal(
        r.database.db.prepare('SELECT count(*) AS n FROM test_machines').get()!
          .n,
        0,
      )
      const made = await r.machines.create(lease, body({ region: 'nyc3' }))
      assert.equal(made.region, 'nyc3')
      assert.equal(state(r, made.id).region, 'nyc3')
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

    it('retries a host key that is not yet the pinned one every 5 s, then passes three checks 5 s apart and initializes', async () => {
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
      assert.equal(r.clock.now - start, 40_000)
      assert.equal(output(r, id), 'up\n')
    })

    it('destroys as unready at its 15-minute ready timeout when the host key never matches', async () => {
      const r: Rig = await rig({
        retryMs: 60_000,
        onSleep: () => void reapStuck(r),
      })
      r.provider.hold = true
      const { id } = await r.machines.create(
        lease,
        body({ readyTimeoutSeconds: 900, replaceAttempts: 0 }),
      )
      await until(() => state(r, id).state === 'destroyed', 'destroyed')
      assert.equal(
        state(r, id).reason,
        'unready: the host key never matched the pinned key (after 1 attempt)',
      )
      assert.equal(state(r, id).destroyed_at, r.clock.now)
      assert.equal(r.clock.now - state(r, id).created_at, 15 * 60_000)
      assert.deepEqual(r.provider.destroyed, ['p-1'])
      const via = r.database.db
        .prepare("SELECT via FROM audit WHERE action='testMachine.destroy'")
        .get()
      assert.equal(via!.via, 'master unready')
    })

    it('destroys as stuck when nothing answers SSH in 15 minutes, and waits for an address first', async () => {
      const r: Rig = await rig({
        retryMs: 120_000,
        onSleep: () => void reapStuck(r),
      })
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

    it('fails a machine whose first-boot script failed at once, without waiting for the stuck window', async () => {
      const r = await rig({ retryMs: 120_000 })
      r.provider.address = undefined
      let asked = 0
      r.provider.get = async (): Promise<ProviderMachine> => {
        asked++
        return await Promise.reject(
          new ProviderError(
            'Its first-boot script exited 1: apt: no git',
            'setup',
          ),
        )
      }
      const { id } = await r.machines.create(lease, body())
      await until(() => state(r, id).state === 'destroyed', 'destroyed')
      assert.equal(
        state(r, id).reason,
        'create-failed: Its first-boot script exited 1: apt: no git',
      )
      assert.equal(asked, 1)
    })

    it('U1.5b counts the stuck window from the provider’s answer, never while it makes the machine', async () => {
      const r = await rig({ retryMs: 1000 })
      const stuckMs = 15 * 60_000
      r.provider.hold = true
      let release!: () => void
      r.provider.createWaits = new Promise((resolve) => (release = resolve))
      const stuck = r.machines
        .reapSources()
        .find((source) => source.kind === 'testMachines stuck')!
      const { id } = await r.machines.create(lease, body())
      await until(() => r.provider.creates.length === 1, 'the create')
      // An hour's pull: past the window, and not stuck.
      r.clock.now += 60 * 60_000
      assert.deepEqual(await stuck.due(r.clock.now), [])
      const answered = r.clock.now
      release()
      await until(() => state(r, id).provider_id != null, 'the answer')
      assert.deepEqual(await stuck.due(answered + stuckMs - 1), [])
      assert.deepEqual(await stuck.due(answered + stuckMs), [id])
    })

    it('U1.5c after a restart, counts the stuck window of a machine the provider made from the restart', async () => {
      const r = await rig({ retryMs: 1000 })
      r.provider.hold = true
      const stuckMs = 15 * 60_000
      // Asked for an hour ago; the provider answered just before the restart.
      r.database.db
        .prepare(
          `INSERT INTO test_machines(id,owner,purpose,labels,request,os,version,arch,provider,region,size,cores,memory_gb,disk_gb,price_hourly,capabilities,reach,host_key,machine_key,state,provider_id,address,port,created_at,expires_at)
           VALUES('tm-dddddddddd','key:k1','p','[]','{}','ubuntu','24.04','x64','fixture','nyc3','s',1,1,1,0,'{}','inbound','k','k','creating','p-1','127.0.0.1',?,?,?)`,
        )
        .run(
          r.provider.port,
          r.clock.now - 60 * 60_000,
          r.clock.now + 3_600_000,
        )
      const restarted = r.clock.now
      r.machines.start()
      const stuck = r.machines
        .reapSources()
        .find((source) => source.kind === 'testMachines stuck')!
      assert.deepEqual(await stuck.due(restarted + stuckMs - 1), [])
      assert.deepEqual(await stuck.due(restarted + stuckMs), ['tm-dddddddddd'])
    })

    it('U1.5 leaves a machine stuck creating to the reaper, which destroys it once', async () => {
      const r = await rig({ retryMs: 60_000 })
      // The provider never reports it running: no ready deadline starts.
      r.provider.address = undefined
      r.provider.get = async (): Promise<ProviderMachine> =>
        await Promise.resolve({
          id: 'p-1',
          name: 'x',
          status: 'new' as const,
          tags: [],
        })
      const { id } = await r.machines.create(lease, body())
      // The bring-up keeps retrying past stuckMs and destroys nothing.
      await until(
        () => r.clock.now - state(r, id).created_at >= 20 * 60_000,
        'twenty minutes of retries',
      )
      assert.equal(state(r, id).state, 'creating')
      assert.deepEqual(r.provider.destroyed, [])
      await reapStuck(r)
      await until(() => state(r, id).state === 'destroyed', 'destroyed')
      await reapStuck(r)
      assert.match(state(r, id).reason!, /^stuck: /)
      assert.deepEqual(r.provider.destroyed, ['p-1'])
      const vias = r.database.db
        .prepare("SELECT via FROM audit WHERE action='testMachine.destroy'")
        .all()
      assert.deepEqual(
        vias.map((row) => row.via),
        ['reaper stuck'],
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

    it('U2.1 answers the public address once the provider gives one; never before, nor for a machine that dials out', async () => {
      const r = await rig()
      r.provider.address = undefined
      let active = false
      r.provider.get = async (): Promise<ProviderMachine> =>
        await Promise.resolve(
          active
            ? {
                id: 'p-1',
                name: 'x',
                status: 'active' as const,
                tags: [],
                address: '127.0.0.1',
                port: r.machine.port,
              }
            : { id: 'p-1', name: 'x', status: 'new' as const, tags: [] },
        )
      const made = await r.machines.create(lease, body())
      assert.equal('address' in made, false)
      await until(() => state(r, made.id).provider_id != null, 'made')
      assert.equal('address' in r.machines.get(lease, made.id), false)
      active = true
      await until(() => state(r, made.id).state === 'ready', 'ready')
      assert.equal(r.machines.get(lease, made.id).address, '127.0.0.1')
      assert.equal(r.machines.list(lease, false)[0]?.address, '127.0.0.1')
      // An outbound machine's row may hold an address; its answer does not.
      r.database.db
        .prepare("UPDATE test_machines SET reach='outbound' WHERE id=?")
        .run(made.id)
      assert.equal('address' in r.machines.get(lease, made.id), false)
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

  describe('the readiness probe', () => {
    /** The check the tests' provider answers: it passes while `probe-ok` is on the machine. */
    const CHECK = 'cat /root/probe-ok'
    const ok = (r: Rig): string => path.join(r.machine.dir, 'probe-ok')
    const checked = (r: Rig, command = CHECK): number =>
      r.machine.commands.filter((ran) => ran === command).length
    const platform = { os: 'ubuntu', version: '24.04', arch: 'x64' }

    /** Each SSH connection a fake machine authenticates, by when it came. */
    const connectionTimes = (machine: FakeMachine): number[] => {
      const times: number[] = []
      let count = machine.connections
      Object.defineProperty(machine, 'connections', {
        get: (): number => count,
        set: (value: number): void => {
          count = value
          times.push(Date.now())
        },
      })
      return times
    }

    it('U1 is creating until three passes, each on its own connection running the check, then ready', async () => {
      let id = ''
      const seen: string[] = []
      const r = await rig({
        onSleep: () => {
          if (id !== '') seen.push(state(r, id).state)
        },
      })
      const calls: Array<[object, string | undefined]> = []
      r.provider.readinessCheck = (asked, address): string => {
        calls.push([asked, address])
        return CHECK
      }
      writeFileSync(ok(r), 'ok\n')
      ;({ id } = await r.machines.create(lease, body()))
      await until(() => state(r, id).state === 'ready', 'ready')
      assert.equal(r.machine.connections, 3)
      assert.equal(checked(r), 3)
      // Two 5 s gaps, and ready_at written after the third pass only.
      assert.deepEqual(seen, ['creating', 'creating'])
      assert.equal(state(r, id).ready_at, state(r, id).created_at + 10_000)
      assert.deepEqual(calls, [
        [platform, '127.0.0.1'],
        [platform, '127.0.0.1'],
        [platform, '127.0.0.1'],
      ])
    })

    it('U2 a check that fails on the second pass starts the count again: ready after three in a row', async () => {
      let sleeps = 0
      const r: Rig = await rig({
        onSleep: () => {
          sleeps++
          if (sleeps === 1) rmSync(ok(r))
          if (sleeps === 2) writeFileSync(ok(r), 'ok\n')
        },
      })
      r.provider.readinessCheck = (): string => CHECK
      writeFileSync(ok(r), 'ok\n')
      const { id } = await r.machines.create(lease, body())
      await until(() => state(r, id).state === 'ready', 'ready')
      // Pass, fail, then three passes: five checks on five connections.
      assert.equal(checked(r), 5)
      assert.equal(r.machine.connections, 5)
      // A gap, the 5 s retry, then two gaps.
      assert.equal(sleeps, 4)
      assert.equal(state(r, id).ready_at, state(r, id).created_at + 20_000)
    })

    it('U2 a check that keeps failing is the last failure: the unready reason names its exit and output', async () => {
      const r = await rig({ retryMs: 60_000 })
      r.provider.readinessCheck = (): string => CHECK
      const { id } = await r.machines.create(
        lease,
        body({ replaceAttempts: 0 }),
      )
      await until(() => state(r, id).state === 'destroyed', 'destroyed')
      assert.match(
        state(r, id).reason!,
        /^unready: the readiness check exited 1: cat: .*probe-ok: No such file or directory \(after 1 attempt\)$/,
      )
      assert.equal(state(r, id).ready_at, null)
    })

    it('U3 a handshake that fails between passes starts the count again, and is the last failure while it fails', async () => {
      let sleeps = 0
      const r: Rig = await rig({
        onSleep: () => {
          sleeps++
          if (sleeps === 1) r.machine.down = true
          if (sleeps === 2) r.machine.down = false
        },
      })
      const { id } = await r.machines.create(lease, body())
      await until(() => state(r, id).state === 'ready', 'ready')
      // One pass, a refused connection, then three passes.
      assert.equal(r.machine.connections, 4)
      assert.equal(checked(r, 'true'), 4)
      assert.equal(state(r, id).ready_at, state(r, id).created_at + 20_000)

      let downAfter = 0
      const s: Rig = await rig({
        retryMs: 60_000,
        onSleep: () => {
          downAfter++
          if (downAfter === 1) s.machine.down = true
        },
      })
      const stuck = await s.machines.create(lease, body({ replaceAttempts: 0 }))
      await until(() => state(s, stuck.id).state === 'destroyed', 'destroyed')
      assert.equal(s.machine.connections, 1)
      assert.match(
        state(s, stuck.id).reason!,
        /^unready: .* \(after 1 attempt\)$/,
      )
      assert.doesNotMatch(state(s, stuck.id).reason!, /readiness check/)
    })

    it('U4 with an init script, the probe passes first, then initializing, then the script on the third pass’s connection', async () => {
      let id = ''
      const seen: string[] = []
      const r = await rig({
        onSleep: () => {
          if (id !== '') seen.push(state(r, id).state)
        },
      })
      r.provider.readinessCheck = (): string => CHECK
      writeFileSync(ok(r), 'ok\n')
      ;({ id } = await r.machines.create(
        lease,
        body({ initScript: '#!/bin/bash\necho up\n' }),
      ))
      await until(() => state(r, id).state === 'ready', 'ready')
      assert.deepEqual(seen, ['creating', 'creating'])
      assert.equal(output(r, id), 'up\n')
      assert.equal(state(r, id).init_exit, 0)
      // The script ran on the third pass's connection: no fourth one.
      assert.equal(r.machine.connections, 3)
      const upload = r.machine.commands.findIndex((ran) =>
        ran.includes('cat > /root/.mason-init'),
      )
      assert.equal(upload, 3)
      assert.deepEqual(r.machine.commands.slice(0, 3), [CHECK, CHECK, CHECK])
    })

    it('U4 a check that never passes never runs the init script', async () => {
      const r = await rig({ retryMs: 60_000 })
      r.provider.readinessCheck = (): string => CHECK
      const { id } = await r.machines.create(
        lease,
        body({ initScript: '#!/bin/bash\necho up\n', replaceAttempts: 0 }),
      )
      await until(() => state(r, id).state === 'destroyed', 'destroyed')
      assert.match(state(r, id).reason!, /^unready: /)
      assert(r.machine.commands.length > 1)
      assert(r.machine.commands.every((ran) => ran === CHECK))
      assert.equal(output(r, id), '')
      assert.equal(state(r, id).init_exit, null)
    })

    it('U5 an outbound machine runs the check three times over its kept link', async () => {
      const r: Rig = await rig({
        outbound: (): { origin: string; pin: string } => ({
          origin: 'https://master.example:9300',
          pin: 'pin',
        }),
        outboundStream: async (): Promise<Socket> => {
          const socket = connect(r.machine.port, '127.0.0.1')
          await new Promise((resolve) => socket.once('connect', resolve))
          return socket
        },
      })
      r.provider.offers = [offer({ reach: 'outbound' })]
      r.provider.readinessCheck = (): string => CHECK
      writeFileSync(ok(r), 'ok\n')
      const { id } = await r.machines.create(lease, body())
      await until(() => state(r, id).state === 'ready', 'ready')
      assert.equal(state(r, id).reach, 'outbound')
      assert.equal(checked(r), 3)
      assert.equal(r.machine.connections, 1)
    })

    it('U5 a provider with no readiness check passes on the handshakes alone', async () => {
      const r = await rig()
      assert.equal(r.provider.readinessCheck, undefined)
      const { id } = await r.machines.create(lease, body())
      await until(() => state(r, id).state === 'ready', 'ready')
      assert.equal(r.machine.connections, 3)
      assert.deepEqual(r.machine.commands, ['true', 'true', 'true'])
    })

    it('U5b each machine waits its own gap: another machine’s destroy or agent leaves it running', async () => {
      const r = await rig({ sleep: undefined, readyGapMs: 200, retryMs: 200 })
      const fleet = await Promise.all(
        [0, 1, 2].map(async () => {
          const machine = new FakeMachine()
          await machine.start()
          return machine
        }),
      )
      try {
        const byName = new Map<string, FakeMachine>()
        const times = new Map<FakeMachine, number[]>(
          fleet.map((machine) => [machine, connectionTimes(machine)]),
        )
        let made = 0
        r.provider.create = async (spec): Promise<ProviderMachine> => {
          const machine = fleet[made++]!
          byName.set(spec.name, machine)
          machine.bootstrap(spec.userData)
          return await Promise.resolve({
            id: `p-${made}`,
            name: spec.name,
            status: 'active',
            tags: spec.tags,
            address: '127.0.0.1',
            port: machine.port,
          })
        }
        const a = await r.machines.create(lease, body())
        const b = await r.machines.create(lease, body())
        const c = await r.machines.create(lease, body())
        const timesOf = (id: string): number[] =>
          times.get(byName.get(id)!) ?? []
        await until(
          () => timesOf(a.id).length >= 1 && timesOf(b.id).length >= 1,
          'the first passes',
        )
        // Inside both gaps: another machine goes, and an unrelated agent connects.
        r.machines.outboundConnected('tm-unrelated')
        await r.machines.destroy(lease, c.id)
        await r.machines.settled(c.id)
        r.machines.outboundConnected('tm-unrelated')
        await until(
          () =>
            state(r, a.id).state === 'ready' &&
            state(r, b.id).state === 'ready',
          'both ready',
        )
        for (const id of [a.id, b.id]) {
          const at = timesOf(id)
          assert.equal(at.length, 3, id)
          for (let pass = 1; pass < at.length; pass++)
            assert(
              at[pass]! - at[pass - 1]! >= 195,
              `${id}: ${at[pass]! - at[pass - 1]!} ms between passes`,
            )
        }
        assert.equal(state(r, c.id).state, 'destroyed')
      } finally {
        await r.machines.stop()
        for (const machine of fleet) await machine.close()
      }
    })

    it('U5b the machine’s own agent connecting, its destroy, and a stop each end its wait at once', async () => {
      const r = await rig({ sleep: undefined, readyGapMs: 60_000 })
      const { id } = await r.machines.create(lease, body())
      const started = Date.now()
      while (state(r, id).state !== 'ready') {
        r.machines.outboundConnected(id)
        await delay(20)
        assert(Date.now() - started < 5000, 'the wait was not cut short')
      }
      assert.equal(r.machine.connections, 3)

      const d = await rig({ sleep: undefined, readyGapMs: 60_000 })
      const going = await d.machines.create(lease, body())
      await until(() => d.machine.connections === 1, 'the first pass')
      await delay(20)
      await d.machines.destroy(lease, going.id)
      await d.machines.settled(going.id)
      assert.equal(state(d, going.id).state, 'destroyed')
      assert.equal(d.machine.connections, 1)

      const s = await rig({ sleep: undefined, readyGapMs: 60_000 })
      const stopping = await s.machines.create(lease, body())
      await until(() => s.machine.connections === 1, 'the first pass')
      await delay(20)
      const before = Date.now()
      await s.machines.stop()
      assert(Date.now() - before < 5000)
      assert.equal(state(s, stopping.id).state, 'creating')
    })

    it('U6 asks the provider’s check with the row’s platform and address, at a create and after a restart', async () => {
      const r = await rig({ retryMs: 60_000 })
      const calls: Array<[object, string | undefined]> = []
      r.provider.readinessCheck = (asked, address): string => {
        calls.push([asked, address])
        return 'false'
      }
      const { id } = await r.machines.create(lease, body())
      await until(() => calls.length >= 1, 'a check')
      await r.machines.stop()
      assert.deepEqual(calls[0], [platform, '127.0.0.1'])
      assert.equal(state(r, id).state, 'creating')
      // A restarted master has the row only: no offer.
      const options = (
        r.machines as unknown as { options: TestMachinesOptions }
      ).options
      const restarted = new TestMachines({
        ...options,
        onward: new OnwardConnections(),
      })
      const after: Array<[object, string | undefined]> = []
      r.provider.readinessCheck = (asked, address): string => {
        after.push([asked, address])
        return 'true'
      }
      try {
        restarted.start()
        await until(() => state(r, id).state === 'ready', 'ready')
      } finally {
        await restarted.stop()
      }
      assert.deepEqual(after, [
        [platform, '127.0.0.1'],
        [platform, '127.0.0.1'],
        [platform, '127.0.0.1'],
      ])
    })
  })

  describe('replacing an unready machine', () => {
    /** The machine refuses every connection until the provider's `n`-th create. */
    const answersFrom = (r: Rig, n: number): void => {
      r.machine.down = true
      const create = r.provider.create
      r.provider.create = async (spec): Promise<ProviderMachine> => {
        const made = await create(spec)
        if (r.provider.creates.length >= n) r.machine.down = false
        return made
      }
    }
    const audits = (r: Rig, action: string): string[] =>
      (
        r.database.db
          .prepare('SELECT via FROM audit WHERE action=? ORDER BY id')
          .all(action) as Array<{ via: string }>
      ).map((row) => row.via)
    /** A creating row a restarted master finds, on attempt `attempt`. */
    const restartRow = (
      r: Rig,
      id: string,
      attempt: number,
      providerId: string | null,
    ): void => {
      r.database.db
        .prepare(
          `INSERT INTO test_machines(id,owner,purpose,labels,request,os,version,arch,provider,region,size,cores,memory_gb,disk_gb,price_hourly,capabilities,reach,host_key,machine_key,state,provider_id,address,port,attempt,created_at,expires_at)
           VALUES(?,'key:k1','p','[]',?,'ubuntu','24.04','x64','fixture','nyc3','s',1,1,1,0,'{}','inbound',?,?,'creating',?,?,?,?,?,?)`,
        )
        .run(
          id,
          JSON.stringify({ readyTimeoutSeconds: 60, replaceAttempts: 2 }),
          sshKeyPair(id).public,
          sshKeyPair(`mason ${id}`).private,
          providerId,
          providerId == null ? null : '127.0.0.1',
          providerId == null ? null : r.provider.port,
          attempt,
          r.clock.now - 10 * 60_000,
          r.clock.now + 3_600_000,
        )
    }

    it('U9 replaces a machine whose first droplet never answers, under the same id, keys and request, once its deadline passes', async () => {
      const lines: string[] = []
      const r = await rig({ log: (line) => lines.push(line) })
      r.provider.ids = ['p-1', 'p-2']
      answersFrom(r, 2)
      const made = await r.machines.create(
        lease,
        body({ readyTimeoutSeconds: 60 }),
      )
      assert.equal('attempt' in made, false)
      const first = state(r, made.id)
      await until(() => state(r, made.id).state === 'ready', 'ready')
      const row = state(r, made.id)
      assert.equal(row.attempt, 2)
      assert.equal(row.provider_id, 'p-2')
      assert.deepEqual(
        [row.host_key, row.machine_key],
        [first.host_key, first.machine_key],
      )
      // The first droplet destroyed, then the same create asked again.
      assert.deepEqual(r.provider.destroyed, ['p-1'])
      assert.equal(r.provider.creates.length, 2)
      assert.equal(r.provider.creates[1]!.name, made.id)
      assert.deepEqual(r.provider.creates[1], r.provider.creates[0])
      assert.deepEqual(audits(r, 'testMachine.replace'), ['master replace'])
      const replacing = lines.filter((line) => line.endsWith('replacing it'))
      assert.equal(replacing.length, 1)
      assert.match(
        replacing[0]!,
        new RegExp(
          `^Test machine ${made.id}: attempt 1 did not pass the readiness probe in 60 s \\(.+\\); replacing it$`,
        ),
      )
      // 60 s of refused connections, then three passes 5 s apart.
      assert.equal(row.ready_at, row.created_at + 70_000)
      assert.equal(r.machines.get(lease, made.id).attempt, 2)
    })

    it('U10 with replaceAttempts 0 the deadline destroys the machine unready after 1 attempt; with 2, after 3', async () => {
      const r = await rig()
      r.machine.down = true
      const { id } = await r.machines.create(
        lease,
        body({ readyTimeoutSeconds: 60, replaceAttempts: 0 }),
      )
      await until(() => state(r, id).state === 'destroyed', 'destroyed')
      assert.match(state(r, id).reason!, /^unready: .+ \(after 1 attempt\)$/)
      assert.equal(state(r, id).destroyed_at, state(r, id).created_at + 60_000)
      assert.equal(r.provider.creates.length, 1)
      assert.deepEqual(r.provider.destroyed, ['p-1'])
      assert.deepEqual(audits(r, 'testMachine.destroy'), ['master unready'])

      const s = await rig()
      s.machine.down = true
      s.provider.ids = ['p-1', 'p-2', 'p-3']
      const again = await s.machines.create(
        lease,
        body({ readyTimeoutSeconds: 60 }),
      )
      await until(() => state(s, again.id).state === 'destroyed', 'destroyed')
      assert.match(
        state(s, again.id).reason!,
        /^unready: .+ \(after 3 attempts\)$/,
      )
      assert.equal(state(s, again.id).attempt, 3)
      assert.equal(s.provider.creates.length, 3)
      assert.deepEqual(s.provider.destroyed, ['p-1', 'p-2', 'p-3'])
      assert.equal(audits(s, 'testMachine.replace').length, 2)
    })

    it('U11 a destroy during a replacement’s create waits for it, then destroys the new droplet once', async () => {
      const r = await rig()
      r.provider.ids = ['p-1', 'p-2']
      r.machine.down = true
      let release!: () => void
      const create = r.provider.create
      r.provider.create = async (spec): Promise<ProviderMachine> => {
        if (r.provider.creates.length === 1)
          r.provider.createWaits = new Promise((resolve) => (release = resolve))
        return await create(spec)
      }
      const { id } = await r.machines.create(
        lease,
        body({ readyTimeoutSeconds: 60 }),
      )
      await until(() => r.provider.creates.length === 2, 'the second create')
      await r.machines.destroy(lease, id)
      await delay(20)
      assert.equal(state(r, id).state, 'destroying')
      assert.deepEqual(r.provider.destroyed, ['p-1'])
      release()
      await r.machines.settled(id)
      assert.equal(state(r, id).state, 'destroyed')
      assert.deepEqual(r.provider.destroyed, ['p-1', 'p-2'])
    })

    it('U11 a destroy between the replacement’s provider destroy and its row update asks for no new droplet and destroys the old one once', async () => {
      const r = await rig()
      r.machine.down = true
      let release!: () => void
      const held = new Promise<void>((resolve) => (release = resolve))
      let asked = false
      const destroy = r.provider.destroy
      r.provider.destroy = async (id): Promise<void> => {
        if (!asked) {
          asked = true
          await held
        }
        await destroy(id)
      }
      const { id } = await r.machines.create(
        lease,
        body({ readyTimeoutSeconds: 60 }),
      )
      await until(() => asked, 'the replacement’s destroy')
      await r.machines.destroy(lease, id)
      release()
      await until(() => state(r, id).state === 'destroyed', 'destroyed')
      await r.machines.settled(id)
      assert.equal(r.provider.creates.length, 1)
      assert.deepEqual(r.provider.destroyed, ['p-1'])
      assert.equal(state(r, id).attempt, 1)
      assert.equal(state(r, id).provider_id, null)
      assert.deepEqual(audits(r, 'testMachine.replace'), [])
    })

    it('U11b at the cap the replacement comes before the stuck reaper', async () => {
      const r: Rig = await rig({ onSleep: () => void reapStuck(r) })
      r.provider.ids = ['p-1', 'p-2']
      r.machine.down = true
      const { id } = await r.machines.create(
        lease,
        body({ readyTimeoutSeconds: 900, replaceAttempts: 1 }),
      )
      await until(() => state(r, id).attempt === 2, 'the replacement', 60_000)
      assert.equal(state(r, id).state, 'creating')
      await until(() => state(r, id).state === 'destroyed', 'destroyed', 60_000)
      assert.match(state(r, id).reason!, /^unready: .+ \(after 2 attempts\)$/)
      assert.deepEqual(audits(r, 'testMachine.destroy'), ['master unready'])
      assert.deepEqual(r.provider.destroyed, ['p-1', 'p-2'])
    })

    it('U11b a bring-up held past its deadline and the 180 s grace is still reaped stuck', async () => {
      let attached: (() => void) | undefined
      const r = await rig({
        addresses: () => ({
          filter: (): undefined => undefined,
          hold: (): void => undefined,
          attach: async (): Promise<void> =>
            await new Promise<void>((resolve) => (attached = resolve)),
          detach: async (): Promise<void> => await Promise.resolve(),
          initEnv: (): undefined => undefined,
          pairOf: (): undefined => undefined,
        }),
      })
      const { id } = await r.machines.create(
        lease,
        body({ readyTimeoutSeconds: 900 }),
      )
      await until(() => attached != null, 'the attach')
      r.clock.now += 900_000 + 180_000 - 1
      await reapStuck(r)
      assert.equal(state(r, id).state, 'creating')
      r.clock.now += 1
      await reapStuck(r)
      assert.match(state(r, id).reason!, /^stuck: /)
      attached!()
      await r.machines.settled(id)
      assert.equal(state(r, id).state, 'destroyed')
    })

    it('U12 a restart during attempt 2 gives it a full window from now, then destroys it unready, asking for no new droplet', async () => {
      const r = await rig()
      r.machine.down = true
      restartRow(r, 'tm-eeeeeeeeee', 2, 'p-2')
      const restarted = r.clock.now
      r.machines.start()
      await until(
        () => state(r, 'tm-eeeeeeeeee').state === 'destroyed',
        'destroyed',
      )
      const row = state(r, 'tm-eeeeeeeeee')
      assert.match(row.reason!, /^unready: .+ \(after 2 attempts\)$/)
      assert.equal(row.destroyed_at, restarted + 60_000)
      assert.equal(r.provider.creates.length, 0)
      assert.deepEqual(r.provider.destroyed, ['p-2'])

      // Between the provider destroy and the new answer: no droplet recorded.
      const s = await rig()
      restartRow(s, 'tm-ffffffffff', 2, null)
      s.machines.start()
      await s.machines.settled('tm-ffffffffff')
      assert.equal(state(s, 'tm-ffffffffff').state, 'destroyed')
      assert.match(
        state(s, 'tm-ffffffffff').reason!,
        /^create-failed: the master restarted before the provider made the machine$/,
      )
      assert.equal(s.provider.creates.length, 0)
    })

    it('U12b a provider that reports the machine new past the timeout starts the window once it is active', async () => {
      const r = await rig()
      r.provider.address = undefined
      let start = 0
      r.provider.get = async (): Promise<ProviderMachine> =>
        await Promise.resolve(
          r.clock.now - start < 120_000
            ? { id: 'p-1', name: 'x', status: 'new' as const, tags: [] }
            : {
                id: 'p-1',
                name: 'x',
                status: 'active' as const,
                tags: [],
                address: '127.0.0.1',
                port: r.provider.port,
              },
        )
      start = r.clock.now
      const { id } = await r.machines.create(
        lease,
        body({ readyTimeoutSeconds: 60 }),
      )
      await until(() => state(r, id).state === 'ready', 'ready')
      assert.equal(state(r, id).attempt, 1)
      assert.equal(r.provider.creates.length, 1)
      assert.deepEqual(r.provider.destroyed, [])
      assert(state(r, id).ready_at! - start >= 120_000)
    })

    it('U15 an attempt’s create retries run from its own start, its backoff is never reaped stuck, and its adoption skips the destroyed droplet', async () => {
      const r: Rig = await rig({ onSleep: () => void reapStuck(r) })
      r.machine.down = true
      const listed: ProviderMachine[] = []
      r.provider.list = async (): Promise<ProviderMachine[]> =>
        await Promise.resolve(listed)
      const create = r.provider.create
      let calls = 0
      r.provider.create = async (spec): Promise<ProviderMachine> => {
        calls++
        // A slow first create: its answer comes a minute after the request.
        if (calls === 1) {
          r.clock.now += 60_000
          return await create(spec)
        }
        if (calls === 2) {
          // The destroyed droplet is still listed under the machine's name.
          listed.push({ id: 'p-1', name: spec.name, status: 'off', tags: [] })
          r.provider.creates.push(spec)
          throw new ProviderError(
            'DigitalOcean POST /droplets: 503 Service unavailable',
            'unavailable',
            undefined,
            503,
          )
        }
        r.provider.ids = ['p-2']
        r.machine.down = false
        return await create(spec)
      }
      const { id } = await r.machines.create(
        lease,
        body({ readyTimeoutSeconds: 900 }),
      )
      await until(() => state(r, id).state === 'ready', 'ready', 60_000)
      const row = state(r, id)
      assert.equal(row.attempt, 2)
      assert.equal(row.provider_id, 'p-2')
      // Attempt 2's create failed more than 15 minutes after the request.
      assert.equal(calls, 3)
      assert(r.clock.now - row.created_at > 15 * 60_000)
      assert.deepEqual(r.provider.destroyed, ['p-1'])
      assert.deepEqual(audits(r, 'testMachine.destroy'), [])

      // A lost answer's droplet, listed beside the destroyed one, is adopted.
      const s = await rig()
      s.machine.down = true
      const both: ProviderMachine[] = []
      s.provider.list = async (): Promise<ProviderMachine[]> =>
        await Promise.resolve(both)
      const made = s.provider.create
      let asked = 0
      s.provider.create = async (spec): Promise<ProviderMachine> => {
        asked++
        if (asked === 1) return await made(spec)
        s.machine.down = false
        s.provider.ids = ['p-9']
        const lost = await made(spec)
        both.push(
          { id: 'p-1', name: spec.name, status: 'off', tags: [] },
          { ...lost },
        )
        throw new ProviderError(
          'DigitalOcean POST /droplets: 503 Service unavailable',
          'unavailable',
          undefined,
          503,
        )
      }
      const adopted = await s.machines.create(
        lease,
        body({ readyTimeoutSeconds: 60 }),
      )
      await until(() => state(s, adopted.id).state === 'ready', 'ready')
      assert.equal(state(s, adopted.id).provider_id, 'p-9')
      assert.equal(asked, 2)
      assert.deepEqual(s.provider.destroyed, ['p-1'])
    })
  })

  describe('create retry on a transient provider error', () => {
    const rate = (retryAfterMs?: number): ProviderError =>
      new ProviderError(
        'DigitalOcean POST /droplets: 429 Too many requests',
        'rate',
        undefined,
        429,
        retryAfterMs,
      )
    const down = (retryAfterMs?: number): ProviderError =>
      new ProviderError(
        'DigitalOcean POST /droplets: 503 Service unavailable',
        'unavailable',
        undefined,
        503,
        retryAfterMs,
      )

    /**
     * The provider's creates fail with `errors` in turn, then make the
     * machine; answers when each create was asked, on the fake clock. With
     * `lost`, a failing create made the machine all the same.
     */
    function failing(r: Rig, errors: Error[], lost = false): number[] {
      const at: number[] = []
      const create = r.provider.create
      r.provider.create = async (spec): Promise<ProviderMachine> => {
        at.push(r.clock.now)
        const error = errors.shift()
        if (error == null) return await create(spec)
        if (lost) await create(spec)
        else r.provider.creates.push(spec)
        throw error
      }
      return at
    }
    const gaps = (at: number[]): number[] =>
      at.slice(1).map((time, i) => time - at[i]!)

    /** A sleep the test ends: `release` resolves every pending one. */
    function gated(): {
      sleep: (ms: number) => Promise<void>
      waiting: () => number
      release: () => void
    } {
      const pending: Array<() => void> = []
      return {
        sleep: async (): Promise<void> =>
          await new Promise<void>((resolve) => pending.push(resolve)),
        waiting: (): number => pending.length,
        release: (): void => {
          for (const resolve of pending.splice(0)) resolve()
        },
      }
    }

    it('U3.2 makes the machine after a 429, waiting the Retry-After, and logs the retry', async () => {
      const lines: string[] = []
      const r = await rig({ log: (line) => lines.push(line) })
      const at = failing(r, [rate(7000)])
      const { id } = await r.machines.create(lease, body())
      await until(() => state(r, id).state === 'ready', 'ready')
      assert.deepEqual(gaps(at), [7000])
      assert.equal(state(r, id).provider_id, 'p-1')
      assert.equal(r.provider.creates.length, 2)
      assert.deepEqual(r.provider.destroyed, [])
      assert.deepEqual(lines, [
        `Test machine ${id}: create attempt 1 failed: DigitalOcean POST /droplets: 429 Too many requests; trying again in 7 s`,
      ])
    })

    it('U3.2 waits the backoff, not at once, after a hint under a second (Retry-After 0, a past date or reset)', async () => {
      const r = await rig()
      const at = failing(r, [rate(0), rate(0), down(500)])
      const { id } = await r.machines.create(lease, body())
      await until(() => state(r, id).state === 'ready', 'ready')
      assert.deepEqual(gaps(at), [5000, 10_000, 20_000])
    })

    it('U3.3 without Retry-After waits 5, 10, 20, 40, 60 and 60 s, and counts a Retry-After wait as an attempt', async () => {
      const r = await rig()
      let lists = 0
      r.provider.list = async (): Promise<[]> => {
        lists++
        return await Promise.resolve([])
      }
      const at = failing(r, [rate(), down(), rate(), down(), rate(), rate()])
      const { id } = await r.machines.create(lease, body())
      await until(() => state(r, id).state === 'ready', 'ready')
      assert.deepEqual(
        gaps(at),
        [5, 10, 20, 40, 60, 60].map((s) => s * 1000),
      )
      // Each retry after a provider failure looks for the droplet first.
      assert.equal(lists, 2)
      assert.equal(r.provider.creates.length, 7)
      const second = await rig()
      const after = failing(second, [rate(3000), down()])
      const made = await second.machines.create(lease, body())
      await until(() => state(second, made.id).state === 'ready', 'ready')
      assert.deepEqual(gaps(after), [3000, 10_000])
    })

    it('U3.4 destroys the machine create-failed after the attempts a retry past the stuck window would follow', async () => {
      const r = await rig({ stuckMs: 60_000 })
      const at = failing(
        r,
        Array.from({ length: 10 }, () => rate()),
      )
      const { id } = await r.machines.create(lease, body())
      await until(() => state(r, id).state === 'destroyed', 'destroyed')
      // 5 + 10 + 20 s waited; another 40 s would start past 60 s.
      assert.deepEqual(gaps(at), [5000, 10_000, 20_000])
      assert.equal(
        state(r, id).reason,
        'create-failed: DigitalOcean POST /droplets: 429 Too many requests (after 4 attempts)',
      )
      const via = r.database.db
        .prepare("SELECT via FROM audit WHERE action='testMachine.destroy'")
        .get()
      assert.equal(via!.via, 'master create-failed')
    })

    it('U3.4 keeps the last retry as the failure a stuck reason names', async () => {
      const r = await rig({ stuckMs: 60_000 })
      failing(r, [down(50_000)])
      // The answer lost, the bring-up sleeps; the reaper finds it stuck.
      const gate = gated()
      ;(
        r.machines as unknown as { options: TestMachinesOptions }
      ).options.sleep = gate.sleep
      const { id } = await r.machines.create(lease, body())
      await until(() => gate.waiting() === 1, 'the backoff')
      r.clock.now += 61_000
      await reapStuck(r)
      await until(() => state(r, id).state === 'destroyed', 'destroyed')
      assert.equal(
        state(r, id).reason,
        'stuck: DigitalOcean POST /droplets: 503 Service unavailable',
      )
      gate.release()
    })

    it('U3.5 destroys the machine create-failed at once on a quota or auth error', async () => {
      for (const error of [
        new ProviderError(
          'DigitalOcean POST /droplets: 422 droplet limit',
          'quota',
        ),
        new ProviderError('DigitalOcean POST /droplets: 401 Unable', 'auth'),
      ]) {
        const r = await rig()
        failing(r, [error])
        const { id } = await r.machines.create(lease, body())
        await until(() => state(r, id).state === 'destroyed', 'destroyed')
        assert.equal(state(r, id).reason, `create-failed: ${error.message}`)
        assert.equal(r.provider.creates.length, 1)
      }
    })

    it('U3.6 adopts the droplet an unanswered create made, found under the master’s tag by the machine’s id; no second create', async () => {
      const lines: string[] = []
      const r = await rig({ log: (line) => lines.push(line) })
      let asked: string | undefined
      r.provider.list = async (tag): Promise<ProviderMachine[]> => {
        asked = tag
        return await Promise.resolve([
          { id: 'p-0', name: 'tm-other', status: 'active', tags: [] },
          ...r.provider.creates.map((spec) => ({
            id: 'p-1',
            name: spec.name,
            status: 'active' as const,
            tags: spec.tags,
            address: '127.0.0.1',
            port: r.machine.port,
          })),
        ])
      }
      failing(r, [down()], true)
      const { id } = await r.machines.create(lease, body())
      await until(() => state(r, id).state === 'ready', 'ready')
      assert.equal(asked, 'mason-tm-m0')
      assert.equal(r.provider.creates.length, 1)
      assert.equal(state(r, id).provider_id, 'p-1')
      assert.equal(state(r, id).address, '127.0.0.1')
      assert.equal(
        lines[1],
        `Test machine ${id}: adopted p-1, made by an unanswered create`,
      )
    })

    it('U3.6 a failed listing is the attempt’s failure, retried in turn', async () => {
      const r = await rig()
      let lists = 0
      r.provider.list = async (): Promise<[]> => {
        lists++
        if (lists === 1) throw down()
        return await Promise.resolve([])
      }
      const at = failing(r, [down()])
      const { id } = await r.machines.create(lease, body())
      await until(() => state(r, id).state === 'ready', 'ready')
      assert.equal(lists, 2)
      assert.equal(r.provider.creates.length, 2)
      // 5 s after the create, then 10 s after the failed listing.
      assert.equal(at[1]! - at[0]!, 15_000)
    })

    it('U3.7 a destroy during the backoff ends the loop at once; no create follows', async () => {
      const gate = gated()
      const r = await rig({ sleep: gate.sleep })
      failing(r, [rate(600_000)])
      const { id } = await r.machines.create(lease, body())
      await until(() => gate.waiting() === 1, 'the backoff')
      const destroyed = await r.machines.destroy(lease, id)
      await r.machines.settled(id)
      assert.equal(state(r, id).state, 'destroyed')
      assert.notEqual(destroyed.state, 'creating')
      gate.release()
      await delay(20)
      assert.equal(r.provider.creates.length, 1)
      assert.deepEqual(r.provider.destroyed, [])
      assert.equal(state(r, id).provider_id, null)
    })

    it('U3.7 a destroy wakes the real backoff timer', async () => {
      const r = await rig()
      ;(
        r.machines as unknown as { options: TestMachinesOptions }
      ).options.sleep = undefined
      failing(r, [rate(600_000)])
      const { id } = await r.machines.create(lease, body())
      await until(() => r.provider.creates.length === 1, 'the first create')
      await delay(20)
      const started = Date.now()
      await r.machines.destroy(lease, id)
      await r.machines.settled(id)
      await delay(20)
      assert(Date.now() - started < 5000)
      assert.equal(state(r, id).state, 'destroyed')
      assert.equal(r.provider.creates.length, 1)
    })

    it('U3.8 the master stopping during the backoff writes nothing more', async () => {
      const gate = gated()
      const r = await rig({ sleep: gate.sleep })
      failing(r, [rate(10_000)])
      const { id } = await r.machines.create(lease, body())
      await until(() => gate.waiting() === 1, 'the backoff')
      const edits = r.edits
      const stopping = r.machines.stop()
      gate.release()
      await stopping
      assert.equal(r.edits, edits)
      assert.equal(state(r, id).state, 'creating')
      assert.equal(r.provider.creates.length, 1)
    })

    it('U3.2 an outbound agent connecting or another machine’s destroy leaves a Retry-After wait running', async () => {
      const r = await rig()
      ;(
        r.machines as unknown as { options: TestMachinesOptions }
      ).options.sleep = undefined
      failing(r, [rate(600_000)])
      const { id } = await r.machines.create(lease, body())
      await until(() => r.provider.creates.length === 1, 'the first create')
      await delay(20)
      r.machines.outboundConnected(id)
      r.machines.outboundConnected('tm-other')
      await delay(50)
      assert.equal(r.provider.creates.length, 1)
      assert.equal(state(r, id).state, 'creating')
      await r.machines.destroy(lease, id)
      await r.machines.settled(id)
      assert.equal(r.provider.creates.length, 1)
    })

    it('U3.2 a Retry-After past the stuck window falls back to the backoff instead of giving up', async () => {
      const r = await rig({ stuckMs: 60_000 })
      const at = failing(r, [down(50 * 60_000)])
      const { id } = await r.machines.create(lease, body())
      await until(() => state(r, id).state === 'ready', 'ready')
      assert.deepEqual(gaps(at), [5000])
    })

    it('U3.6 keeps looking for the droplet after a 5xx until a listing answers: 504, a 429 listing, then the look adopts it', async () => {
      const r = await rig()
      let lists = 0
      r.provider.list = async (): Promise<ProviderMachine[]> => {
        lists++
        if (lists === 1) throw rate()
        return await Promise.resolve(
          r.provider.creates.map((spec) => ({
            id: 'p-1',
            name: spec.name,
            status: 'active' as const,
            tags: spec.tags,
            address: '127.0.0.1',
            port: r.machine.port,
          })),
        )
      }
      failing(
        r,
        [
          new ProviderError(
            'DigitalOcean POST /droplets: 504',
            'unavailable',
            undefined,
            504,
          ),
        ],
        true,
      )
      const { id } = await r.machines.create(lease, body())
      await until(() => state(r, id).state === 'ready', 'ready')
      assert.equal(lists, 2)
      assert.equal(r.provider.creates.length, 1)
      assert.equal(state(r, id).provider_id, 'p-1')
    })

    it('U3.6 reaps a second droplet named for a live machine: a lost create the adoption listing missed', async () => {
      const r = await rig()
      let listing: ProviderMachine[] = []
      r.provider.list = async (): Promise<ProviderMachine[]> =>
        await Promise.resolve(listing)
      failing(
        r,
        [
          new ProviderError(
            'DigitalOcean POST /droplets: 504',
            'unavailable',
            undefined,
            504,
          ),
        ],
        true,
      )
      const { id } = await r.machines.create(lease, body())
      await until(() => state(r, id).state === 'ready', 'ready')
      // The listing after the 504 was empty, so the create was posted again.
      assert.equal(r.provider.creates.length, 2)
      assert.equal(state(r, id).provider_id, 'p-1')
      r.provider.account = 'do'
      r.database.db
        .prepare("UPDATE test_machines SET account='do' WHERE id=?")
        .run(id)
      // The lost create's droplet shows up late, beside the machine's own.
      const named = (providerId: string): ProviderMachine => ({
        id: providerId,
        name: id,
        status: 'active',
        tags: [],
      })
      listing = [named('p-1'), named('p-0')]
      const orphan = r.machines
        .reapSources()
        .find((source) => source.kind === 'testMachines orphan')!
      r.clock.now += 5 * 60_000
      assert.deepEqual(await orphan.due(r.clock.now), [])
      r.clock.now += 5 * 60_000
      const due = (await orphan.due(r.clock.now)) as Array<{ id: string }>
      assert.deepEqual(
        due.map((item) => item.id),
        ['p-0'],
      )
      assert.equal(state(r, id).state, 'ready')
    })

    it('U3.7 a destroy while the adoption listing runs posts no create', async () => {
      const r = await rig()
      let listed!: () => void
      let answer!: () => void
      const asked = new Promise<void>((resolve) => (listed = resolve))
      let lists = 0
      r.provider.list = async (): Promise<[]> => {
        // The first listing waits for the test; the teardown's answers at once.
        if (lists++ === 0) {
          listed()
          await new Promise<void>((resolve) => (answer = resolve))
        }
        return []
      }
      failing(r, [down()])
      const { id } = await r.machines.create(lease, body())
      await asked
      const destroying = r.machines.destroy(lease, id)
      answer()
      await destroying
      await r.machines.settled(id)
      await delay(20)
      assert.equal(state(r, id).state, 'destroyed')
      assert.equal(r.provider.creates.length, 1)
    })

    it('U3.7 a destroy during the backoff after a 5xx destroys the droplet the unanswered create made', async () => {
      const gate = gated()
      const r = await rig({ sleep: gate.sleep })
      r.provider.list = async (): Promise<ProviderMachine[]> =>
        await Promise.resolve(
          r.provider.creates.map((spec) => ({
            id: 'p-lost',
            name: spec.name,
            status: 'active' as const,
            tags: spec.tags,
          })),
        )
      failing(r, [down()], true)
      const { id } = await r.machines.create(lease, body())
      await until(() => gate.waiting() === 1, 'the backoff')
      await r.machines.destroy(lease, id)
      await r.machines.settled(id)
      gate.release()
      assert.equal(state(r, id).state, 'destroyed')
      assert.deepEqual(r.provider.destroyed, ['p-lost'])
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
      // DigitalOcean's check, which the fake machine answers as a droplet would.
      r.machine.overrides.set(
        readinessCommand({ os: 'ubuntu', metadataAddress: '127.0.0.1' }),
        'pass',
      )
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

    it('destroys a droplet a create the restart cut off made, found by the machine’s id under the master’s tag', async () => {
      const r = await rig()
      let asked: string | undefined
      r.provider.list = async (tag): Promise<ProviderMachine[]> => {
        asked = tag
        return await Promise.resolve([
          { id: 'p-0', name: 'tm-other', status: 'active', tags: [] },
          { id: 'p-7', name: 'tm-dddddddddd', status: 'new', tags: [] },
        ])
      }
      r.database.db
        .prepare(
          `INSERT INTO test_machines(id,owner,purpose,labels,request,os,version,arch,provider,region,size,cores,memory_gb,disk_gb,price_hourly,capabilities,reach,host_key,machine_key,state,provider_id,created_at,expires_at)
           VALUES('tm-dddddddddd','key:k1','p','[]','{}','ubuntu','24.04','x64','fixture','nyc3','s',1,1,1,0,'{}','inbound','k','k','creating',NULL,?,?)`,
        )
        .run(r.clock.now, r.clock.now + 3_600_000)
      r.machines.start()
      await r.machines.settled('tm-dddddddddd')
      assert.equal(asked, 'mason-tm-m0')
      assert.equal(state(r, 'tm-dddddddddd').state, 'destroyed')
      assert.deepEqual(r.provider.destroyed, ['p-7'])
    })
  })
  describe('address pairs', () => {
    interface Paired extends Rig {
      pairs: AddressPairs
      cloud: FakeCloud
      lines: string[]
    }
    const paired: AddressPairs[] = []
    afterEach(async () => {
      for (const pairs of paired.splice(0)) await pairs.stop()
    })
    /** A rig whose provider is DigitalOcean account do-a in nyc3, with pair-1 (and pair-2) in the pool. */
    async function pairedRig(
      options: Parameters<typeof rig>[0] = {},
      names = ['pair-1.example.com'],
    ): Promise<Paired> {
      const holder: { pairs?: AddressPairs } = {}
      const r = await rig({
        addresses: (): AddressPairs | undefined => holder.pairs,
        ...options,
      })
      r.provider.name = 'digitalocean'
      r.provider.account = 'do-a'
      r.provider.offers = [
        offer({
          capabilities: { publicIp: true, addressPair: true, snapshot: true },
        }),
      ]
      const settings = new Settings(r.database)
      settings.register('addressPairs', addressPairsArea)
      const cloud = new FakeCloud(
        mkdtempSync(
          path.join(realpathSync(process.env.MASON_TEST_ROOT!), 'paired-'),
        ),
      )
      seedAccountA(cloud)
      const lines: string[] = []
      const pairs = new AddressPairs({
        database: r.database,
        settings,
        accounts: (): CloudAccount[] => [
          { id: 'do-a', name: 'do-a', provider: 'digitalocean', key: 'k' },
        ],
        providerOf: (id): CloudProvider | undefined =>
          id === 'do-a' ? cloud : undefined,
        log: (line): number => lines.push(line),
      })
      holder.pairs = pairs
      pairs.listen(r.machines)
      paired.push(pairs)
      await pairs.import(localOperator, { names })
      return { ...r, pairs, cloud, lines }
    }
    const claim = (r: Paired, id: string): unknown => {
      const row = r.pairs.claimOf(id)
      return row == null
        ? undefined
        : { name: row.name, state: row.state, via: row.via }
    }
    const released = (r: Paired, id: string): string | undefined =>
      (
        r.database.db
          .prepare(
            "SELECT release_via FROM address_assignments WHERE machine=? AND state='released' ORDER BY id DESC",
          )
          .get(id) as { release_via: string } | undefined
      )?.release_via

    it('holds the pair with the machine, assigns it before the first SSH attempt, and runs the init script with its name and IP', async () => {
      const r = await pairedRig()
      const assign = r.cloud.holdIp('assign')
      const made = await r.machines.create(
        lease,
        body({
          addressPair: true,
          initScript:
            '#!/bin/bash\necho "$MASON_ADDRESS_NAME $MASON_ADDRESS_IP"\n',
        }),
      )
      // Written in the machine's own transaction, before any provider call.
      assert.deepEqual(made.addressPair, {
        name: 'pair-1.example.com',
        ip: '203.0.113.10',
      })
      assert.deepEqual(claim(r, made.id), {
        name: 'pair-1.example.com',
        state: 'pending',
        via: 'create',
      })
      await until(
        () => r.cloud.ipCalls.includes('assign 203.0.113.10 p-1'),
        'the assign',
      )
      await delay(50)
      // Nothing has dialled the machine while the assign is in flight.
      assert.equal(r.machine.commands.length, 0)
      assert.equal(state(r, made.id).state, 'creating')
      assign()
      await until(() => state(r, made.id).state === 'ready', 'ready')
      assert.equal(output(r, made.id), 'pair-1.example.com 203.0.113.10\n')
      assert(
        r.machine.commands.includes(
          "env MASON_ADDRESS_NAME='pair-1.example.com' MASON_ADDRESS_IP='203.0.113.10' bash -l -c '/root/.mason-init'",
        ),
        r.machine.commands.join('\n'),
      )
      assert.deepEqual(claim(r, made.id), {
        name: 'pair-1.example.com',
        state: 'assigned',
        via: 'create',
      })
      assert.deepEqual(r.machines.get(lease, made.id).addressPair, {
        name: 'pair-1.example.com',
        ip: '203.0.113.10',
      })
      await r.machines.destroy(lease, made.id)
      await r.machines.settled(made.id)
      await until(() => released(r, made.id) != null, 'the release')
      assert.equal(released(r, made.id), 'destroy')
      assert.equal(r.machines.get(lease, made.id).addressPair, undefined)
      assert.equal('addressPair' in r.machines.get(lease, made.id), false)
    })

    it('U13 a replacement takes the assigned pair off the old droplet and assigns it to the new one before its probe, with no settings edit', async () => {
      const r = await pairedRig()
      r.provider.ids = ['p-1', 'p-2']
      r.machine.down = true
      const create = r.provider.create
      r.provider.create = async (spec): Promise<ProviderMachine> => {
        const made = await create(spec)
        if (r.provider.creates.length === 2) r.machine.down = false
        return made
      }
      const { id } = await r.machines.create(
        lease,
        body({ addressPair: true, readyTimeoutSeconds: 60 }),
      )
      await until(
        () => r.cloud.ipCalls.includes('assign 203.0.113.10 p-1'),
        'the first assign',
      )
      const edits = r.edits
      // The next assign is the new droplet's: held, nothing dials it.
      const assign = r.cloud.holdIp('assign')
      await until(
        () => r.cloud.ipCalls.includes('assign 203.0.113.10 p-2'),
        'the second assign',
      )
      await delay(50)
      assert.equal(r.machine.commands.length, 0)
      assert.equal(state(r, id).state, 'creating')
      assert.equal(claim(r, id) != null, true)
      assign()
      await until(() => state(r, id).state === 'ready', 'ready')
      assert.deepEqual(
        r.cloud.ipCalls.filter((call) => !call.startsWith('read ')),
        [
          'assign 203.0.113.10 p-1',
          'unassign 203.0.113.10',
          'assign 203.0.113.10 p-2',
        ],
      )
      assert.equal(r.pairs.claimOf(id)?.droplet, 'p-2')
      assert.deepEqual(claim(r, id), {
        name: 'pair-1.example.com',
        state: 'assigned',
        via: 'create',
      })
      const detached = r.database.db
        .prepare(
          "SELECT via,target FROM audit WHERE action='addressPair.detach'",
        )
        .all()
        .map((row) => ({ ...row }))
      assert.deepEqual(detached, [
        { via: 'master replace', target: `pair-1.example.com ${id}` },
      ])
      assert.equal(r.edits, edits)
    })

    it('U13 a detach that fails destroys the machine unready, and its teardown destroys the old droplet', async () => {
      const r = await pairedRig()
      r.machine.down = true
      r.cloud.unassignReservedIp = async (): Promise<never> => {
        throw new ProviderError('DigitalOcean: 500 down', 'unavailable')
      }
      const { id } = await r.machines.create(
        lease,
        body({ addressPair: true, readyTimeoutSeconds: 60 }),
      )
      await until(() => state(r, id).state === 'destroyed', 'destroyed')
      assert.equal(state(r, id).reason, 'unready: DigitalOcean: 500 down')
      assert.equal(r.provider.creates.length, 1)
      assert.deepEqual(r.provider.destroyed, ['p-1'])
    })

    it('runs the base command for a machine without a pair', async () => {
      const r = await pairedRig()
      const { id } = await r.machines.create(
        lease,
        body({ initScript: '#!/bin/bash\necho "[$MASON_ADDRESS_NAME]"\n' }),
      )
      await until(() => state(r, id).state === 'ready', 'ready')
      assert.equal(output(r, id), '[]\n')
      assert(r.machine.commands.includes("bash -l -c '/root/.mason-init'"))
      assert(!r.machine.commands.some((command) => command.includes('env ')))
      assert.equal('addressPair' in r.machines.get(lease, id), false)
      assert.deepEqual(r.cloud.ipCalls, [])
    })

    it('never asks the provider for a machine when no pair is free, and writes none when the pair is taken before it is held', async () => {
      const r = await pairedRig()
      insertClaim(
        r.database.db,
        'pair-1.example.com',
        '203.0.113.10',
        'do-a',
        'tm-other',
        'assigned',
      )
      await assert.rejects(
        r.machines.create(lease, body({ addressPair: true })),
        (error: unknown) =>
          error instanceof MachineRefusal &&
          error.status === 422 &&
          error.message ===
            'No free address pair in a region that offers ubuntu 24.04',
      )
      await assert.rejects(
        r.machines.create(
          lease,
          body({ addressPairName: 'pair-1.example.com' }),
        ),
        (error: unknown) =>
          error instanceof MachineRefusal &&
          error.message === 'Address pair pair-1.example.com is assigned',
      )
      r.database.db.prepare('DELETE FROM address_assignments').run()
      // The named pair is taken while the providers answer.
      const platforms = r.provider.platforms
      r.provider.platforms = async (): Promise<{
        offers: PlatformOffer[]
        skipped: number
      }> => {
        insertClaim(
          r.database.db,
          'pair-1.example.com',
          '203.0.113.10',
          'do-a',
          'tm-other',
          'assigned',
        )
        return await platforms()
      }
      await assert.rejects(
        r.machines.create(
          lease,
          body({ addressPairName: 'pair-1.example.com' }),
        ),
        (error: unknown) =>
          error instanceof MachineRefusal &&
          error.status === 422 &&
          error.message === 'Address pair pair-1.example.com is assigned',
      )
      assert.deepEqual(r.provider.creates, [])
      assert.equal(
        (
          r.database.db
            .prepare('SELECT COUNT(*) AS n FROM test_machines')
            .get() as { n: number }
        ).n,
        0,
      )
      assert.deepEqual(r.cloud.ipCalls, [])
    })

    it('destroys the machine as create-failed when the assign fails, and the row ends released', async () => {
      const r = await pairedRig()
      r.cloud.assignReservedIp = async (): Promise<never> =>
        await Promise.reject(
          new ProviderError(
            'DigitalOcean POST /reserved_ips/203.0.113.10/actions: 422 busy',
            'other',
          ),
        )
      const { id } = await r.machines.create(lease, body({ addressPair: true }))
      await until(() => state(r, id).state === 'destroyed', 'destroyed')
      assert.equal(
        state(r, id).reason,
        'create-failed: DigitalOcean POST /reserved_ips/203.0.113.10/actions: 422 busy',
      )
      assert.deepEqual(r.provider.destroyed, ['p-1'])
      await until(() => released(r, id) != null, 'the release')
      assert.equal(released(r, id), 'create-failed')
      assert.equal(r.machine.commands.length, 0)
    })

    it('releases with the TTL’s and stuck’s words, and an init failure’s DELETE with destroy, without holding the teardown', async () => {
      const r: Paired = await pairedRig(
        { stuckMs: 60_000, onSleep: () => void reapStuck(r) },
        ['pair-1.example.com', 'pair-2.example.com'],
      )
      const ttl = r.machines
        .reapSources()
        .find((source) => source.kind === 'testMachines ttl')!
      const first = await r.machines.create(
        lease,
        body({ addressPair: true, ttlMinutes: 5 }),
      )
      await until(() => state(r, first.id).state === 'ready', 'ready')
      // The teardown finishes while the unassign is held open.
      const unassign = r.cloud.holdIp('unassign')
      r.clock.now += 5 * 60_000
      for (const item of await ttl.due(r.clock.now)) await ttl.reap(item)
      await r.machines.settled(first.id)
      assert.equal(state(r, first.id).state, 'destroyed')
      assert.equal(claim(r, first.id) != null, true)
      unassign()
      await until(() => released(r, first.id) != null, 'the release')
      assert.equal(released(r, first.id), 'ttl')
      // An init failure keeps its reason; a DELETE after it releases with destroy.
      const failed = await r.machines.create(
        lease,
        body({ addressPair: true, initScript: '#!/bin/bash\nexit 1\n' }),
      )
      await until(() => state(r, failed.id).state === 'init-failed', 'failed')
      await r.machines.destroy(lease, failed.id)
      await until(() => released(r, failed.id) != null, 'the release')
      assert.equal(state(r, failed.id).reason, 'the init script exited 1')
      assert.equal(released(r, failed.id), 'destroy')
      // A machine that never gets an address keeps its pair held, then stuck releases it.
      r.provider.address = undefined
      const stuck = await r.machines.create(lease, body({ addressPair: true }))
      await until(() => state(r, stuck.id).state === 'destroyed', 'stuck')
      await until(() => released(r, stuck.id) != null, 'the release')
      assert.match(state(r, stuck.id).reason!, /^stuck: /)
      assert.equal(released(r, stuck.id), 'stuck')
    })

    it('after a restart, assigns a held pair of a machine still being made, and leaves an assigned one', async () => {
      const r = await pairedRig({}, [
        'pair-1.example.com',
        'pair-2.example.com',
      ])
      for (const [id, droplet, pair, ip, held] of [
        [
          'tm-aaaaaaaaaa',
          'd-a',
          'pair-1.example.com',
          '203.0.113.10',
          'pending',
        ],
        [
          'tm-bbbbbbbbbb',
          'd-b',
          'pair-2.example.com',
          '203.0.113.11',
          'assigned',
        ],
      ] as const) {
        insertMachine(
          r.database.db,
          id,
          'do-a',
          droplet,
          'creating',
          lease.label,
        )
        r.database.db
          .prepare(
            "UPDATE test_machines SET address='127.0.0.1', port=?, created_at=?, expires_at=? WHERE id=?",
          )
          .run(r.machine.port, r.clock.now, r.clock.now + 3_600_000, id)
        insertClaim(r.database.db, pair, ip, 'do-a', id, held)
      }
      r.cloud.assignOutside('203.0.113.11', 'd-b')
      r.machines.start()
      await until(
        () => r.pairs.claimOf('tm-aaaaaaaaaa')?.state === 'assigned',
        'the assign',
      )
      assert.deepEqual(r.cloud.ipCalls, [
        'read 203.0.113.10',
        'assign 203.0.113.10 d-a',
      ])
      assert.equal(r.pairs.claimOf('tm-bbbbbbbbbb')?.state, 'assigned')
    })
  })

  describe('holding a machine for a snapshot or a restore', () => {
    it('holds a ready or init-failed machine, emits held and closes its connection; any other state is 409', async () => {
      const r = await rig()
      const { id } = await r.machines.create(lease, body())
      await until(() => state(r, id).state === 'ready', 'ready')
      await r.machines.connect(id, async () => {})
      const onward = (r.machines as unknown as { options: TestMachinesOptions })
        .options.onward
      const held: string[] = []
      r.machines.on('held', (machine: string) => held.push(machine))
      assert.equal(r.machines.hold(id, 'snapshotting'), 'ready')
      assert.deepEqual(held, [id])
      assert.equal(onward.has(id), false)
      assert.equal(state(r, id).state, 'snapshotting')
      // A held machine takes no connection, and no other hold.
      await assert.rejects(
        r.machines.connect(id, async () => {}),
        {
          message: `machine ${id} is not ready`,
        },
      )
      assert.throws(() => r.machines.hold(id, 'restoring'), {
        message: `Test machine ${id} is snapshotting`,
      })
      assert.equal(
        await r.machines.resume(id, 'ready', { waitSsh: false }),
        'resumed',
      )
      assert.equal(state(r, id).state, 'ready')
      r.database.db
        .prepare(
          "UPDATE test_machines SET state='init-failed', reason='old' WHERE id=?",
        )
        .run(id)
      assert.equal(r.machines.hold(id, 'restoring'), 'init-failed')
      assert.equal(
        await r.machines.resume(id, 'init-failed', { waitSsh: true }),
        'resumed',
      )
      assert.equal(state(r, id).state, 'init-failed')
      assert.equal(state(r, id).reason, 'old')
      for (const other of [
        'creating',
        'initializing',
        'destroying',
        'destroyed',
      ]) {
        r.database.db
          .prepare('UPDATE test_machines SET state=? WHERE id=?')
          .run(other, id)
        assert.throws(() => r.machines.hold(id, 'snapshotting'), {
          message: `Test machine ${id} is ${other}`,
        })
      }
      assert.throws(() => r.machines.hold('tm-aaaaaaaaaa', 'snapshotting'), {
        message: 'Test machine tm-aaaaaaaaaa is unknown',
      })
    })

    it('resumes once SSH answers; writes init-failed with the reason after 15 minutes without it; leaves a destroyed machine destroyed', async () => {
      const r = await rig()
      const { id } = await r.machines.create(lease, body())
      await until(() => state(r, id).state === 'ready', 'ready')
      r.machines.hold(id, 'snapshotting')
      r.machine.down = true
      r.machine.drop()
      assert.equal(
        await r.machines.resume(id, 'ready', {
          waitSsh: true,
          reason: 'never came back',
        }),
        'unreachable',
      )
      assert.equal(state(r, id).state, 'init-failed')
      assert.equal(state(r, id).reason, 'never came back')
      r.machine.down = false
      r.machines.hold(id, 'restoring')
      const resumed = r.machines.resume(id, 'init-failed', { waitSsh: true })
      void r.machines.destroy(lease, id)
      assert.equal(await resumed, 'gone')
      await r.machines.settled(id)
      assert.equal(state(r, id).state, 'destroyed')
      assert.equal(
        await r.machines.resume(id, 'ready', { waitSsh: false }),
        'gone',
      )
    })

    it('stops waiting for SSH when aborted, writing nothing', async () => {
      const r = await rig({
        sleep: async (ms): Promise<void> => await delay(Math.min(ms, 5)),
      })
      const { id } = await r.machines.create(lease, body())
      await until(() => state(r, id).state === 'ready', 'ready')
      r.machines.hold(id, 'snapshotting')
      r.machine.down = true
      r.machine.drop()
      const controller = new AbortController()
      const resumed = r.machines.resume(id, 'ready', {
        waitSsh: true,
        signal: controller.signal,
      })
      await delay(30)
      controller.abort()
      assert.equal(await resumed, 'stopped')
      assert.equal(state(r, id).state, 'snapshotting')
      assert.equal(
        await r.machines.resume(id, 'ready', {
          waitSsh: true,
          signal: controller.signal,
        }),
        'stopped',
      )
    })

    it('destroys from either hold, and the orphan pass keeps a held machine', async () => {
      const r = await rig()
      const { id } = await r.machines.create(lease, body())
      await until(() => state(r, id).state === 'ready', 'ready')
      r.provider.account = 'do'
      r.database.db
        .prepare("UPDATE test_machines SET account='do' WHERE id=?")
        .run(id)
      r.provider.list = async (): Promise<[]> =>
        (await Promise.resolve([
          { id: 'p-1', name: id, status: 'active', tags: [] },
        ])) as unknown as []
      const orphan = r.machines
        .reapSources()
        .find((source) => source.kind === 'testMachines orphan')!
      for (const held of ['snapshotting', 'restoring'] as const) {
        r.database.db
          .prepare('UPDATE test_machines SET state=? WHERE id=?')
          .run(held, id)
        // Two listings, the orphan reap's 5 minutes apart.
        r.clock.now += 5 * 60_000
        assert.deepEqual(await orphan.due(r.clock.now), [])
        r.clock.now += 5 * 60_000
        assert.deepEqual(await orphan.due(r.clock.now), [])
      }
      await r.machines.destroy(lease, id)
      await r.machines.settled(id)
      assert.equal(state(r, id).state, 'destroyed')
      const { id: second } = await r.machines.create(lease, body())
      await until(() => state(r, second).state === 'ready', 'ready')
      r.machines.hold(second, 'snapshotting')
      await r.machines.destroy(lease, second)
      await r.machines.settled(second)
      assert.equal(state(r, second).state, 'destroyed')
    })

    it('runs sync before a snapshot: true on success, false on a failure', async () => {
      const r = await rig()
      const { id } = await r.machines.create(lease, body())
      await until(() => state(r, id).state === 'ready', 'ready')
      assert.equal(await r.machines.sync(id), true)
      r.machine.overrides.set('sync', 'fail')
      assert.equal(await r.machines.sync(id), false)
      const aborted = new AbortController()
      aborted.abort()
      assert.equal(await r.machines.sync(id, { signal: aborted.signal }), false)
      assert.equal(await r.machines.sync('tm-aaaaaaaaaa'), false)
    })
  })
})
