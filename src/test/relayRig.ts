import { DatabaseSync } from 'node:sqlite'
import type { Duplex } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'
import ssh2, { type Client as SshClient } from 'ssh2'
import {
  BackupFailed,
  type Backups,
  type BackupMutation,
} from '../master/backup.js'
import type {
  MachineSpec,
  ProviderMachine,
} from '../master/cloud/digitalocean.js'
import { MasterDatabase } from '../master/database.js'
import { clusterArea } from '../master/hostSettings.js'
import { MasterKeys } from '../master/keys.js'
import {
  TestMachines,
  type TestMachinesOptions,
} from '../master/machines/machines.js'
import {
  MachineProviders,
  type MachineProvider,
  type PlatformCatalog,
} from '../master/machines/providers.js'
import { CloudSpend } from '../master/machines/spend.js'
import { OnwardConnections } from '../master/relay/onward.js'
import { sshKeyPair } from '../master/relay/onward.js'
import type { RelayRecords, SessionRecord } from '../master/relay/records.js'
import { OutboundReaches } from '../master/relay/outbound.js'
import { SshRelay } from '../master/relay/relay.js'
import {
  SshCa,
  sshCaArea,
  type IssuedCertificate,
} from '../master/relay/sshCa.js'
import { certKey } from '../master/relay/sshCert.js'
import { localOperator, type Actor } from '../master/roles.js'
import { Settings } from '../master/settings.js'
import { FakeMachine } from './fakeMachine.js'
import { certAuth } from './ssh2ProxyClient.js'

const { Client, utils } = ssh2

/** A provider that makes one in-process machine per create. */
export class FakeMachines implements MachineProvider {
  name = 'fixture'
  readonly machines = new Map<string, FakeMachine>()
  /** Each machine's user data, by id. */
  readonly userData = new Map<string, string>()
  /** How the master reaches the machines this provider makes. */
  reach: 'inbound' | 'outbound' = 'inbound'
  readonly destroyed: string[] = []
  platforms = async (): Promise<PlatformCatalog> =>
    await Promise.resolve({
      skipped: 0,
      offers: [
        {
          os: 'ubuntu',
          version: '24.04',
          arch: 'x64',
          lts: true,
          image: 'fake',
          region: 'here',
          sizes: [
            {
              slug: 'fake',
              cores: 1,
              memoryGb: 1,
              diskGb: 1,
              priceHourly: 0,
              cpuClass: 'regular',
            },
          ],
          capabilities: {
            publicIp: false,
            addressPair: false,
            snapshot: false,
          },
          reach: this.reach,
        },
      ],
    })
  create = async (spec: MachineSpec): Promise<ProviderMachine> => {
    const machine = new FakeMachine()
    await machine.start()
    machine.bootstrap(spec.userData)
    this.machines.set(spec.name, machine)
    this.userData.set(spec.name, spec.userData)
    return {
      id: spec.name,
      name: spec.name,
      status: 'active',
      tags: spec.tags,
      ...(this.reach === 'inbound'
        ? { address: '127.0.0.1', port: machine.port }
        : {}),
    }
  }
  get = async (): Promise<undefined> => await Promise.resolve(undefined)
  destroy = async (id: string): Promise<void> => {
    this.destroyed.push(id)
    await this.machines.get(id)?.close()
  }
  priceHourly = async (): Promise<number> => await Promise.resolve(0)
  list = async (): Promise<ProviderMachine[]> => await Promise.resolve([])
}

/** Backups as the CA sees them: configured or not, each push recorded or refused. */
export class FakeBackups {
  configured = false
  /** Why the next push fails, when it should. */
  failPush: string | undefined
  /** Called once a push succeeded, before the change goes on. */
  onPushed: (() => void) | undefined
  /** The snapshot copies each push carried, as the settings rows they held. */
  readonly pushes: Array<{ sshCa: boolean; audit: string[] }> = []
  status(): ReturnType<Backups['status']> {
    return { configured: this.configured } as ReturnType<Backups['status']>
  }
  async change<T>(
    work: (push: (mutate: BackupMutation) => Promise<void>) => Promise<T>,
  ): Promise<T> {
    return await work(async (mutate) => {
      const copy = new MasterDatabase(new DatabaseSync(':memory:')).db
      mutate(copy)
      const sshCa =
        copy.prepare("SELECT 1 FROM settings WHERE area='sshCa'").get() != null
      const audit = (
        copy.prepare('SELECT action FROM audit').all() as Array<{
          action: string
        }>
      ).map((row) => row.action)
      copy.close()
      await Promise.resolve()
      if (this.failPush != null) throw new BackupFailed(this.failPush)
      this.pushes.push({ sshCa, audit })
      this.onPushed?.()
    })
  }
}

/** What the relay recorded. */
export class Recorded implements RelayRecords {
  readonly certificates: IssuedCertificate[] = []
  readonly starts: SessionRecord[] = []
  readonly ends: SessionRecord[] = []
  constructor(private readonly also?: RelayRecords) {}
  certificate(record: IssuedCertificate): void {
    this.certificates.push(record)
    this.also?.certificate(record)
  }
  sessionStart(record: SessionRecord): void {
    this.starts.push(record)
    this.also?.sessionStart(record)
  }
  sessionEnd(record: SessionRecord): void {
    this.ends.push(record)
    this.also?.sessionEnd(record)
  }
}

/** A key, its token and the actor it acts as. */
export interface RigKey {
  id: string
  token: string
  actor: Actor
}

/**
 * The relay in process over an in-memory master database: keys, test
 * machines on in-process fake machines, the CA and the relay, with a
 * clock the test moves.
 */
export class RelayRig {
  readonly clock = { now: Date.UTC(2026, 11, 2, 12) }
  readonly database = new MasterDatabase(
    new DatabaseSync(':memory:'),
    () => this.clock.now,
  )
  readonly settings = new Settings(this.database)
  readonly keys = new MasterKeys(this.database)
  readonly provider = new FakeMachines()
  readonly backups = new FakeBackups()
  readonly onward = new OnwardConnections()
  readonly reaches = new OutboundReaches()
  readonly machines: TestMachines
  readonly ca: SshCa
  readonly records: Recorded
  readonly relay: SshRelay
  readonly logs: string[] = []
  private readonly clients = new Set<SshClient>()

  constructor(
    options: {
      records?: RelayRecords
      /** Test machines' timings and hooks, over the rig's own. */
      machines?: Partial<TestMachinesOptions>
    } = {},
  ) {
    this.settings.register('sshCa', sshCaArea)
    this.settings.register('cluster', clusterArea)
    const spend = new CloudSpend({ now: (): number => this.clock.now })
    this.machines = new TestMachines({
      database: this.database,
      providers: new MachineProviders({
        fixture: (): MachineProvider => this.provider,
        accounts: (): [] => [],
        setting: (): undefined => undefined,
        providerOf: (): undefined => undefined,
      }),
      setting: (): undefined => undefined,
      budget: (): number => 200,
      spend,
      onward: this.onward,
      masterId: 'm0',
      retryMs: 20,
      readyGapMs: 20,
      outbound: (): { origin: string; pin: string } => ({
        origin: 'https://127.0.0.1:1',
        pin: 'sha256//rig',
      }),
      outboundStream: async (id): Promise<Duplex> =>
        await Promise.resolve(this.reaches.take(id)),
      log: (line): void => {
        this.logs.push(line)
      },
      ...options.machines,
    })
    spend.register(this.machines.spendSource())
    this.ca = new SshCa({
      database: this.database,
      settings: this.settings,
      backups: this.backups as unknown as Backups,
    })
    this.records = new Recorded(options.records)
    this.relay = new SshRelay({
      database: this.database,
      keys: this.keys,
      machines: this.machines,
      ca: this.ca,
      records: this.records,
      away: (machine): string | undefined =>
        this.reaches.away(this.machines.row(machine)),
      log: (line): void => {
        this.logs.push(line)
      },
    })
    this.reaches.attach(this.machines)
  }

  /** A key of a role, with an optional permission list. */
  key(role: Actor['role'], permissions?: string[]): RigKey {
    const made = this.keys.create(localOperator, {
      name: `${role}-${this.keys.list().length}`,
      role,
      ...(permissions == null ? {} : { permissions }),
    })
    return {
      id: made.id,
      token: made.token,
      actor: this.keys.actor(this.keys.get(made.id)!),
    }
  }

  /** A machine the actor owns, once it is ready. */
  async machine(actor: Actor): Promise<string> {
    const { id } = await this.machines.create(actor, {
      platform: { os: 'ubuntu' },
      ttlMinutes: 60,
      purpose: 'relay test',
    })
    await this.until(
      () => this.machines.row(id)?.state === 'ready',
      `${id} ready`,
      20_000,
      () =>
        `${this.machines.row(id)?.state} ${this.machines.row(id)?.reason}; ${this.logs.join('; ')}`,
    )
    return id
  }

  fake(id: string): FakeMachine {
    return this.provider.machines.get(id)!
  }

  /** A fresh client key pair and a certificate for it, traded as `actor`. */
  async cert(
    actor: Actor,
    machine: string,
  ): Promise<{ privateKey: string; publicKey: string; certificate: string }> {
    const pair = sshKeyPair()
    const issued = await this.ca.issue({
      actor,
      machine,
      publicKey: pair.public,
      hours: 24,
    })
    return {
      privateKey: pair.private,
      publicKey: pair.public,
      certificate: issued.certificate,
    }
  }

  /** An ssh2 client through `relay.connect`, as `username`, authenticating as given. */
  async client(
    username: string,
    auth:
      | { certificate: string; privateKey: string }
      | { privateKey: string }
      | { password: string },
    machine = username,
  ): Promise<SshClient> {
    const client = new Client()
    this.clients.add(client)
    const ca = this.ca.stored()
    return await new Promise<SshClient>((resolve, reject) => {
      client.once('ready', () => resolve(client))
      client.once('error', reject)
      client.connect({
        sock: this.relay.connect(machine),
        username,
        ...('password' in auth
          ? { password: auth.password }
          : 'certificate' in auth
            ? {
                authHandler: certAuth(
                  username,
                  certKey(auth.privateKey, auth.certificate),
                ),
              }
            : { privateKey: auth.privateKey }),
        hostVerifier: (key: Buffer): boolean => {
          const pinned =
            ca == null ? undefined : utils.parseKey(ca.hostPublicKey)
          return (
            pinned != null &&
            !(pinned instanceof Error) &&
            key.equals(pinned.getPublicSSH())
          )
        },
        readyTimeout: 10_000,
      })
    })
  }

  async until(
    check: () => boolean,
    what: string,
    ms = 20_000,
    state?: () => string,
  ): Promise<void> {
    const end = Date.now() + ms
    while (!check()) {
      if (Date.now() > end)
        throw new Error(
          `Timed out waiting for ${what}${state == null ? '' : ` (${state()})`}`,
        )
      await delay(10)
    }
  }

  async close(): Promise<void> {
    for (const client of this.clients) client.end()
    this.relay.stop()
    await this.machines.stop()
    this.reaches.removeAllListeners()
    this.reaches.close()
    for (const machine of this.provider.machines.values()) await machine.close()
  }
}
