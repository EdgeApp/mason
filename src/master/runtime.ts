import { createHash } from 'node:crypto'
import type { Duplex } from 'node:stream'
import ssh2 from 'ssh2'
import type { DatabaseSync } from 'node:sqlite'
import type { ControlHandler } from '../node/control.js'
import type { Identity } from '../node/identity.js'
import type { Link, MethodTable, Stream } from '../link/link.js'
import { parseAddress } from '../link/network.js'
import type {
  BrowserCounts,
  DiscoveredDevice,
  PushedConditioner,
  WdaBuildRequest,
  WdaStatus,
} from '../shared/api/testDevices.js'
import { createFirstAdmin } from '../setup/setup.js'
import { MasterDatabase } from './database.js'
import { MasterKeys } from './keys.js'
import { WorkerAuth } from './workerAuth.js'
import { deviceTicketMethods } from './deviceTickets.js'
import { MasterAuth } from './auth.js'
import { Forwarder } from './forward.js'
import { People } from './people.js'
import { ProviderSignIn } from './providerSignIn.js'
import { Provisioning } from './provisioning.js'
import type { StageSigning } from '../pipeline/assignment.js'
import { appleArea, AppleService } from '../apple/service.js'
import type { DeveloperPortal } from '../apple/profiles.js'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { Backups, type BackupSetting, type BackupTimers } from './backup.js'
import { IN_PROCESS, NodeRegistry, type NodeRecord } from './nodes.js'
import type { NodeManager } from '../shared/api/admin.js'
import { allow } from './permissions.js'
import { localOperator, type Actor } from './roles.js'
import { clearSetting, Settings, type SettingValue } from './settings.js'
import { BuildNumbers } from './buildNumbers.js'
import { CommitStatuses } from './commitStatuses.js'
import { GitHub, storedConnection, type GitHubOptions } from './github.js'
import { Jobs } from './jobs.js'
import { gitHeadLister, Poller, type HeadLister } from './poller.js'
import { Pushes } from './pushes.js'
import { projectDetails } from './projectDetails.js'
import { Projects, type ProjectApp } from './projects.js'
import { clusterCheck } from './clusterCheck.js'
import { integer } from '../validation.js'
import path from 'node:path'
import { githubLfs, Mirrors, type RemoteResolver } from './mirrors.js'
import { Retention } from './retention.js'
import { Scheduler } from './scheduler.js'
import { RunFeed } from './runFeed.js'
import { masterLiveStream } from './live.js'
import { requesterName, shownLabel } from './requesters.js'
import { Stashes } from './stash.js'
import { Releases } from './releases.js'
import { Updates } from './updates.js'
import { runningInstall } from '../release/install.js'
import { repository, version } from '../version.js'
import {
  AppleDownloads,
  appleEndpoints,
  type AppleEndpoints,
  type AppleStatus,
  type AppleXcode,
} from './apple/developerDownloads.js'
import type { ChecklistItem } from '../worker/system/reconcile.js'
import {
  masterChecklist,
  NodeStates,
  type NodeType,
  nodeTypesSetting,
  nodeTypesView,
  storedNodeType,
} from './nodeTypes.js'
import { RuntimeStore } from './runtimes.js'
import {
  cloudArea,
  DEFAULT_MONTHLY_BUDGET,
  Pools,
  providerLabel,
  type CloudSetting,
  type DrainAnswer,
  type PoolAnswer,
  type PoolsOptions,
  type TesterSettings,
} from './cloud/pools.js'
import { StoredVmHostFacts, VmHosts, type RemoteVmHost } from './vmhosts.js'
import type { VmHostAddress, VmHostFacts } from '../shared/api/vmHosts.js'
import {
  MachineProviders,
  type MachineProvider,
  type TesterPool,
} from './machines/providers.js'
import {
  fixtureProviderFrom,
  type FixtureProvider,
} from './machines/fixtureProvider.js'
import { TestMachines, type TestMachinesOptions } from './machines/machines.js'
import { MachineMonitors } from './machines/monitors.js'
import { TestSnapshots } from './machines/snapshots.js'
import { vmHostMachineProvider } from './machines/vmHostProvider.js'
import { HOST_ACCOUNT, VmHostProvider } from './cloud/vmhost.js'
import { Reaper, reaperTick } from './machines/reaper.js'
import { holderInterval, HolderSessions } from './holders.js'
import { AddressPairs } from './addresses/pairs.js'
import { HostAddresses } from './addresses/hostAddresses.js'
import { addressPairsArea } from './addresses/settings.js'
import { withAddressPairs } from './addresses/capabilities.js'
import { BudgetRefusal, CloudSpend } from './machines/spend.js'
import { OnwardConnections, sshKeyPair } from './relay/onward.js'
import {
  auditRecords,
  relayRecordsOf,
  type RelayRecords,
} from './relay/records.js'
import { SshRelay } from './relay/relay.js'
import { acceptForwardedSsh } from './relay/websocket.js'
import { OutboundReaches } from './relay/outbound.js'
import { SshCa, sshCaArea } from './relay/sshCa.js'
import { BudgetPush } from './push/budgetPush.js'
import type { PushOptions } from './push/endpoints.js'
import { PushSender } from './push/sender.js'
import {
  PUSH_AREA,
  PushSubscriptions,
  webPushArea,
} from './push/subscriptions.js'
import {
  testMachinesArea,
  type TestMachinesSetting,
} from './machines/settings.js'
import {
  cloudAccountsArea,
  CloudAccounts,
  type CloudAccount,
  type CloudAccountsOptions,
  type CloudProviderName,
} from './cloud/accounts.js'
import type { CloudProvider } from './cloud/digitalocean.js'
import { HostDns } from './cloud/dns.js'
import {
  changeDeviceFarm,
  DEFAULT_DEVICE_FARM,
  DeviceFarm,
  type DeviceFarmPushOptions,
} from './cloud/deviceFarm.js'
import type { DeviceFarmView } from '../shared/api/settings.js'
import { HostSpace, type SpaceStorage } from './cloud/hostSpace.js'
import { CloudHosts, type CloudHostsOptions } from './cloud/hosts.js'
import { hostView } from './cloudHostsApi.js'
import {
  AppleSetup,
  type SetupTeam,
  AppleTeamError,
  AppStoreConnectWeb,
  type AppleWeb,
  type SetupResult,
} from './apple/accountSetup.js'
import type { CertificateView } from '../apple/certificates.js'
import { Changes } from './changes.js'
import { HostLinks } from './hosts.js'
import {
  clusterArea,
  hostArea,
  hostProjection,
  masterArea,
  methodsOf,
  signInArea,
  storageArea,
  type StorageSetting,
} from './hostSettings.js'
import { StorageLocations } from './storageLocations.js'
import {
  TestStorage,
  testStorageArea,
  TestStorageUnavailable,
} from './testStorage.js'
import { Artifacts } from './artifacts.js'
import type { Graph } from '../pipeline/graph.js'
import { Secrets } from './secrets.js'
import { MeshCa } from './meshCa.js'
import { ClusterMesh, MeshRefusal, testMachineOf } from './mesh.js'
import { MeshRelay, meshRelayMethods } from './meshRelay.js'
import type {
  MeshMemberView,
  MeshRenamePreview,
  MeshStatus,
} from '../shared/api/mesh.js'
import { memoryLogsDb } from '../node/logsDb.js'
import { LogOutbox } from '../node/logOutbox.js'
import { LogService } from './logs/ingest.js'
import { SshSessionRecorder } from './logs/sshSessions.js'
import { resourceEventLines } from './resourceEvents.js'
import { LinkSystemLogSource } from './logs/systemSource.js'
import type { SystemLogTail } from '../node/systemLog.js'
import { logServiceHost, type LogFlags } from './logs/host.js'
import { LogShipping } from './logs/shipping.js'
import { hostname } from 'node:os'
import { NodeDevices, type PoolBrowsers } from './nodeDevices.js'
import { NodeMonitors } from './nodeMonitors.js'
import { BrowserPools } from './browserPools.js'
import {
  allowConditionerList,
  ConditionerRegistry,
  pairedAnswer,
  type ConditionerPaired,
  type ConditionerView,
} from './conditioners.js'
import { isConditionerKey } from '../conditioner/pairingKey.js'
import { WdaSigning } from './wda.js'
import { testDevicesArea, testSecretsArea } from './testDevicesSettings.js'
import { BACKUP_TICK_SECONDS } from '../shared/api/backups.js'

const sshUtils = ssh2.utils

export { nodeTypesSetting }

export interface MasterOptions {
  methods?: (role: 'worker' | 'host') => MethodTable
  /** The most of a host's sync one page holds; tests set it below SYNC_PAGE_BYTES. */
  syncPageBytes?: number
  /** How long a host's unasked paged sync is held; tests shorten it. */
  pageHoldMs?: number
  heartbeatMs?: number
  redialBaseMs?: number
  /** Called once the first admin exists. */
  onConfigured?(): void
  github?: GitHubOptions
  /** Branch heads for the poller; `git ls-remote` with the GitHub connection otherwise. */
  headLister?: HeadLister
  /** Scratch space for git credentials and temporary files. */
  scratch?: string
  /** The data directory: mirrors, stashes and logs live under it. */
  dir?: string
  /** The port of the master's own engine's mesh listener (`--mesh-port`); none without an engine. */
  meshPort?: number
  /** The address that listener is bound to, when it is one address; the relay reaches it on loopback otherwise. */
  meshHost?: string
  /** Push attempts before a backup fails. */
  backupAttempts?: number
  /** The timers scheduled backups wait on; tests capture them to drive the master's fake clock. */
  backupTimers?: BackupTimers
  /** Where the master's own messages go; the console by default. */
  log?: (line: string) => void
  /** The outbox in the master's `logs.sqlite`; one in memory when none is given (tests). */
  logOutbox?: LogOutbox
  /** The master's own system log, which `GET /api/v2/logs/system` reads in process. */
  systemLogTail?: SystemLogTail
  /** Where the master logs its links' closes; `log` by default. */
  linkLog?: (line: string) => void
  /** How mirrors reach a repository; the GitHub connection otherwise. */
  remote?: RemoteResolver
  /** The scheduler's pass interval. */
  tickMs?: number
  /** The time zone schedules are evaluated in; the system's otherwise. */
  timeZone?: string
  /** How long past a stage's timeout the master waits for a silent worker. */
  graceMs?: number
  /** Per-job stash limit (2 GiB). */
  stashLimit?: number
  /** The master's clock. */
  now?: () => number
  /** Apple's sign-in and download hosts; a fake Apple in tests. */
  appleEndpoints?: AppleEndpoints
  /** Whether the master runs with `--test-endpoints`: only then may Apple base URLs be set. */
  testEndpoints?: boolean
  /** How the master reaches Apple's API; a fake in tests. */
  appleFetch?: typeof fetch
  /** Waits between Apple API retries; instant in tests. */
  appleSleep?: (ms: number) => Promise<void>
  /** How the master reaches sign-in providers; a fixture in tests. */
  providerFetch?: typeof fetch
  /** Push services besides the browsers' own, and how they are reached; a fake on loopback in tests. */
  push?: PushOptions
  /** Cloud pool internals for tests: the provider, the master's address, timings. */
  cloud?: Pick<
    PoolsOptions,
    | 'provider'
    | 'publicAddress'
    | 'tickMs'
    | 'pairTimeoutMs'
    | 'linkPort'
    | 'log'
    | 'github'
    | 'releaseAssets'
    | 'nomac'
    | 'vmHost'
  >
  /** Cloud host internals for tests: the provider, the master's address, timings. */
  cloudHosts?: Pick<
    CloudHostsOptions,
    | 'provider'
    | 'publicAddress'
    | 'tickMs'
    | 'settleMs'
    | 'linkPort'
    | 'log'
    | 'trusted'
    | 'version'
    | 'updateTimeoutMs'
  >
  /** How the master reaches DigitalOcean Spaces: a fake S3 endpoint in tests. */
  spaces?: {
    endpoint?: (region: string) => string
    fetch?: typeof fetch
    wait?: (ms: number) => Promise<void>
    /** The regions test storage looks a new Space's name up in; every Spaces region by default. */
    regions?: string[]
  }
  /** Test storage's reaper interval, for tests. */
  testStorage?: { tickMs?: number }
  /** Test-machine internals for tests: a fixture provider, timings, the reaper's tick. */
  testMachines?: {
    fixture?: MachineProvider
    timings?: Pick<
      TestMachinesOptions,
      | 'retryMs'
      | 'readyPasses'
      | 'readyGapMs'
      | 'stuckMs'
      | 'initTimeoutMs'
      | 'sleep'
    >
    reaperMs?: number
    /** How often the machines' monitors are read. */
    monitorMs?: number
    /** Where the SSH relay records certificates and sessions; the audit log by default. */
    relayRecords?: RelayRecords
  }
  /** How the master checks cloud accounts: a fake provider API in tests. */
  cloudAccounts?: Pick<
    CloudAccountsOptions,
    'fetch' | 'endpoints' | 'timeoutMs'
  >
  /** Device Farm's timings, shortened in tests. */
  deviceFarm?: Pick<
    DeviceFarmPushOptions,
    'debounceMs' | 'retryMs' | 'reconcileMs' | 'catalogMs' | 'log'
  >
  /**
   * The master's own process's log flags, each time LogShipping sets the
   * nodes': system-line shipping on with OpenSearch and the local tail's size.
   */
  onLogConfigure?: (flags: LogFlags) => void
}

/**
 * The master's SSH key for NoMac Macs, made once and kept in its database,
 * so a restored master reaches the same Macs' gateway as before. Only a key
 * ssh2 can parse is kept: one it cannot (a master before PI kept the odd
 * one) could never sign, so it is replaced, and the next session's create
 * carries the new public half.
 */
export function nomacKey(
  database: MasterDatabase,
  log: (line: string) => void,
): {
  privateKey: string
  publicKey: string
} {
  const row = database.db
    .prepare("SELECT value FROM meta WHERE key='nomac_ssh_key'")
    .get() as { value: string } | undefined
  if (row != null) {
    const kept = JSON.parse(row.value) as {
      privateKey: string
      publicKey: string
    }
    if (
      !(sshUtils.parseKey(kept.privateKey) instanceof Error) &&
      !(sshUtils.parseKey(kept.publicKey) instanceof Error)
    )
      return kept
  }
  const pair = sshKeyPair('mason-master')
  const key = { privateKey: pair.private, publicKey: pair.public }
  database.db
    .prepare(
      "INSERT INTO meta(key,value) VALUES('nomac_ssh_key',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
    )
    .run(JSON.stringify(key))
  if (row != null) log('NoMac SSH key unreadable; replaced')
  return key
}

/** Merges two method tables; the first wins on a clash. */
function mergeMethods(a: MethodTable, b: MethodTable): MethodTable {
  return {
    requests: { ...b.requests, ...a.requests },
    events: { ...b.events, ...a.events },
    streams: { ...b.streams, ...a.streams },
  }
}

/** A NoMac Mac runs its worker without root, so it never has a helper. */
export const NOMAC_HELPER: ChecklistItem = {
  id: 'helper',
  title:
    'NoMac Mac: no helper by design, so Mason cannot install Xcode, simulators or Homebrew packages here; stages use the Xcode NoMac provides',
  blocks: ['system'],
}

/** The master role's parts, shared by its web listener and control socket. */
export class Master {
  readonly database: MasterDatabase
  readonly keys: MasterKeys
  /** Master sign-in and sessions. */
  readonly auth: MasterAuth
  /** People, their roles and addresses, and the groups testers see. */
  readonly people: People
  /** Sign-in with the enabled providers on the master's own pages. */
  readonly providerSignIn: ProviderSignIn
  /** The API socket for requests the host forwards. */
  readonly forwarder = new Forwarder()
  readonly settings: Settings
  /** The browsers that get the master's notices as pop-ups, and the key it signs with. */
  readonly push: PushSubscriptions
  /** What is still to send to those browsers. */
  private readonly pushSender: PushSender
  private readonly budgetPush: BudgetPush
  readonly registry: NodeRegistry
  /** The workers that host VMs: Macs with Tart. */
  readonly vmHosts: VmHosts
  /** The UDM conditioners this master paired. */
  readonly conditioners: ConditionerRegistry
  readonly projects: Projects
  readonly jobs: Jobs
  readonly buildNumbers: BuildNumbers
  readonly github: GitHub
  /** The results of runs that GitHub shows on their commits. */
  readonly commitStatuses: CommitStatuses
  readonly poller: Poller
  readonly pushes: Pushes
  readonly mirrors: Mirrors
  readonly stashes: Stashes
  readonly scheduler: Scheduler
  /** Runs' changes and log growth, for the live pages. */
  readonly feed: RunFeed
  readonly retention: Retention
  readonly releases: Releases
  readonly updates: Updates
  readonly apple: AppleDownloads
  /** Signing, profiles, TestFlight and notarization through App Store Connect. */
  readonly appleSigning: AppleService
  /** Devices and prepare requests from the host, provisioned with Apple. */
  readonly provisioning: Provisioning
  readonly runtimes: RuntimeStore
  readonly nodeStates: NodeStates
  readonly changes: Changes
  readonly hosts: HostLinks
  /** The workers' key replicas: `worker.sync`, and pushes on change. */
  readonly workerAuth: WorkerAuth
  readonly pools: Pools
  readonly browserPools: BrowserPools
  /** The providers test machines are made in, in order. */
  readonly machineProviders: MachineProviders
  /** The pool of DNS/IP address pairs test machines can be given. */
  readonly addressPairs: AddressPairs
  /** Proxmox VM hosts' public addresses, leased to the machines made with them. */
  readonly hostAddresses: HostAddresses
  /** Every source of cloud spend, under one monthly budget. */
  readonly cloudSpend: CloudSpend
  readonly testMachines: TestMachines
  /** Snapshots of test machines: the Mason instance's, shared by every lease caller. */
  readonly testSnapshots: TestSnapshots
  /** Agents' holder sessions; one that ends takes its leases and test machines with it. */
  readonly holders: HolderSessions
  /** Ends machines past their TTL, stuck ones and orphans. */
  readonly reaper: Reaper
  /**
   * Ends dead holder sessions, on a pass of its own: `reaper`'s can wait
   * many minutes for a provider's destroy, and a dead agent's devices are
   * free within 3.
   */
  readonly holderReaper: Reaper
  /** How busy each test machine is, by the monitor on it. */
  readonly monitors: MachineMonitors
  /** The master's onward SSH connections to test machines. */
  readonly onward: OnwardConnections
  /** The SSH user CA and the relay's host key. */
  readonly sshCa: SshCa
  /** The SSH relay every client reaches a test machine through. */
  readonly relay: SshRelay
  /** The cluster mesh's links that pass through the master: to and from test machines no peer can dial. */
  readonly meshRelay: MeshRelay
  /** The links outbound machines' agents open to the master. */
  readonly reaches = new OutboundReaches()
  /** The master's own web listener, once it listens: its origin and certificate pin. */
  web: { url: string; pin?: string } | undefined
  /** The fixture provider, on a `--test-endpoints` master given `MASON_TEST_MACHINES`. */
  private readonly fixtureProvider: MachineProvider | undefined
  /** Device Farm on the master's own engine: the push, the ledger, the settings view. */
  readonly deviceFarm: DeviceFarm
  readonly cloudAccounts: CloudAccounts
  readonly cloudHosts: CloudHosts
  /** Makes DigitalOcean Spaces and their keys, for hosts and for storage. */
  readonly hostSpace: HostSpace
  /** This master's short id, in the names of its cloud resources. */
  readonly masterId: string
  /** Test Spaces, each with a key scoped to it (`/api/v2/test-storage`). */
  readonly testStorage: TestStorage
  readonly appleSetup: AppleSetup
  readonly artifacts: Artifacts
  readonly storageLocations: StorageLocations
  readonly backups: Backups
  /** Project secrets: variants, their audit, and changes gated on a pushed backup. */
  readonly secrets: Secrets
  /** The cluster mesh's CA, saved after its backup is pushed, or unbacked with a warning. */
  readonly meshCa: MeshCa
  /** Mesh names' certificates, their renewal, and `GET /api/v2/mesh`. */
  readonly mesh: ClusterMesh
  /** The audit log: the outbox, the nodes' deliveries, the store and its 30 days. */
  readonly logs: LogService
  /** The system-log source that reads each node over the link: the logs' default. */
  private readonly linkLogSource: LinkSystemLogSource
  /** Where log records are kept: the local store or OpenSearch, and the switch between them. */
  readonly logShipping: LogShipping
  /** Every node's device configuration, its push and the first-boot seed. */
  readonly nodeDevices: NodeDevices
  /** How busy each worker and host says it is. */
  readonly nodeMonitors: NodeMonitors
  readonly wda: WdaSigning
  private expiry: NodeJS.Timeout | undefined
  private backupTimer: NodeJS.Timeout | undefined
  private stopped = false
  private readonly appleSetups = new Set<Promise<void>>()
  /** The latest Apple setup of each app ID, which the next one follows. */
  private readonly appleQueue = new Map<string, Promise<void>>()
  /** The latest Apple team setup, which the next one follows. */
  private appleTeamQueue: Promise<unknown> = Promise.resolve()
  /** Teams whose setup runs or waits its turn, for the Settings page. */
  private readonly appleTeamsSettingUp = new Map<string, number>()
  /** The Apple ID's teams as last read; none read since the master started, or since the Apple ID changed. */
  private appleListedTeams: SetupTeam[] | undefined
  /** The Apple ID the teams were read for. */
  private appleListedFor: string | undefined
  private compaction: NodeJS.Timeout | undefined
  /** The hourly re-firewall of a provisioned OpenSearch cluster. */
  private logShippingTimer: NodeJS.Timeout | undefined
  constructor(
    db: DatabaseSync,
    readonly identity: Identity,
    private readonly options: MasterOptions = {},
  ) {
    this.database = new MasterDatabase(db, options.now)
    this.keys = new MasterKeys(this.database)
    this.auth = new MasterAuth(this.database)
    this.people = new People(this.database)
    this.settings = new Settings(this.database)
    this.settings.register(PUSH_AREA, webPushArea)
    this.push = new PushSubscriptions(
      this.database,
      this.settings,
      options.push,
    )
    this.pushSender = new PushSender({
      master: this.database,
      subscriptions: this.push,
      push: options.push,
      log: (line): void => (options.log ?? console.log)(line),
    })
    this.budgetPush = new BudgetPush({
      standing: (): ReturnType<Pools['budgetStanding']> =>
        this.pools.budgetStanding(),
      turnedOn: (): number => this.push.turnedOn,
      sender: this.pushSender,
      log: (line): void => (options.log ?? console.log)(line),
    })
    this.providerSignIn = new ProviderSignIn({
      database: this.database,
      settings: this.settings,
      auth: this.auth,
      ...(options.providerFetch == null
        ? {}
        : { transport: options.providerFetch }),
    })
    this.registry = new NodeRegistry(db, identity, {
      // A NoMac Mac is reached through NoMac's SSH gateway, a VM through its
      // host's link, a test machine no peer can dial through the SSH relay.
      transport: (host, port): (() => Promise<Duplex>) | undefined => {
        if (host.startsWith('nomac:') || host.startsWith('vm:'))
          return async (): Promise<Duplex> =>
            await this.pools.tunnel(host, port)
        const machine = testMachineOf({ host })
        return machine == null
          ? undefined
          : async (): Promise<Duplex> => await this.relay.forward(machine, port)
      },
      methods: (role): MethodTable =>
        mergeMethods(
          role === 'worker'
            ? mergeMethods(
                mergeMethods(
                  this.scheduler.methods(),
                  this.nodeStates.methods(),
                ),
                this.workerAuth.methods(),
              )
            : mergeMethods(this.hosts.methods(), deviceTicketMethods(this)),
          mergeMethods(
            mergeMethods(
              mergeMethods(this.nodeDevices.methods(), this.wda.methods()),
              this.nodeMonitors.methods(),
            ),
            mergeMethods(
              mergeMethods(options.methods?.(role) ?? {}, this.logs.methods()),
              meshRelayMethods(this),
            ),
          ),
        ),
      ...(options.heartbeatMs == null
        ? {}
        : { heartbeatMs: options.heartbeatMs }),
      ...(options.redialBaseMs == null
        ? {}
        : { redialBaseMs: options.redialBaseMs }),
      log: (line): void =>
        (this.options.linkLog ?? this.options.log ?? console.log)(line),
      // A VM host whose addresses live machines lease is not removed.
      removing: (fingerprint, name): void => {
        this.hostAddresses.removing(fingerprint, name)
      },
    })
    this.nodeMonitors = new NodeMonitors({
      registry: this.registry,
      now: (): number => this.database.now(),
    })
    // Only the VM host's part of the inventory, not its package lists,
    // kept until the scheduler stores the node's inventory again.
    const storedFacts = new StoredVmHostFacts(
      (fingerprint): VmHostFacts | undefined => {
        const row = db
          .prepare(
            "SELECT json_extract(inventory,'$.vmHost') AS facts FROM worker_inventory WHERE fingerprint=?",
          )
          .get(fingerprint) as { facts: string | null } | undefined
        return row?.facts == null
          ? undefined
          : (JSON.parse(row.facts) as VmHostFacts)
      },
    )
    this.vmHosts = new VmHosts({
      nodes: this.registry,
      vmHost: (fingerprint): VmHostFacts | undefined =>
        storedFacts.get(fingerprint),
      excluded: (fingerprint): boolean => this.pools.owns(fingerprint),
      addresses: (fingerprint): VmHostAddress[] | undefined =>
        this.hostAddresses.view(fingerprint),
      held: (fingerprint): boolean => this.updates.holds(fingerprint),
    })
    this.hostAddresses = new HostAddresses({
      database: this.database,
      host: (fingerprint): { name: string; facts: VmHostFacts } | undefined =>
        this.vmHosts.named(fingerprint),
      hosts: (): string[] =>
        this.vmHosts.hosts().map((host) => host.fingerprint),
      // The address-pair pool's addresses, kept for requests that name them.
      pairs: (fingerprint): Map<string, string> =>
        this.addressPairs.hostIps(fingerprint),
      node: (fingerprint): boolean => this.registry.get(fingerprint) != null,
      log: (line): void => (this.options.log ?? console.log)(line),
    })
    this.logs = new LogService(
      options.logOutbox ?? new LogOutbox(memoryLogsDb('master')),
      {
        registry: this.registry,
        log: (line): void => (this.options.log ?? console.log)(line),
        members: (): MeshMemberView[] => this.mesh.status().members,
        self: (): string => this.identity.fingerprint,
        now: this.database.now,
      },
    )
    // System-log reads go to the node itself until a source replaces this one.
    this.linkLogSource = new LinkSystemLogSource({
      members: (): MeshMemberView[] => this.mesh.status().members,
      link: (fingerprint): Link | undefined => this.registry.link(fingerprint),
      ...(options.systemLogTail == null
        ? {}
        : { local: options.systemLogTail }),
    })
    this.logs.useSystemSource(this.linkLogSource)
    this.projects = new Projects(this.database)
    this.jobs = new Jobs(this.database, this.projects)
    this.buildNumbers = new BuildNumbers(this.database, () =>
      Number(this.settings.value('buildNumbers')?.countBase ?? 0),
    )
    this.github = new GitHub(
      () => storedConnection(this.settings.value('github')),
      options.github,
      this.database.now,
    )
    this.commitStatuses = new CommitStatuses({
      master: this.database,
      github: this.github,
      origin: (): string | undefined => {
        const origin = this.settings.value('host')?.origin
        return typeof origin === 'string' ? origin : undefined
      },
      log: (line): void => (options.log ?? console.log)(line),
    })
    this.settings.register('github', this.github.area())
    this.settings.register('buildNumbers', {
      validate: (input) => ({
        countBase: integer(
          0,
          9999,
        )((input as { countBase?: unknown } | null)?.countBase ?? 0),
      }),
    })
    const dir = options.dir ?? options.scratch ?? '/tmp'
    this.mirrors = new Mirrors(
      path.join(dir, 'mirrors'),
      options.remote ??
        (async (
          repository,
        ): Promise<{
          url: string
          env: NodeJS.ProcessEnv
          lfs?: ReturnType<typeof githubLfs>
        }> => {
          const access = await this.github.gitAccess(
            repository,
            options.scratch ?? '/tmp',
          )
          const lfs = githubLfs(access)
          return { ...access, ...(lfs == null ? {} : { lfs }) }
        }),
    )
    this.pushes = new Pushes({
      master: this.database,
      jobs: this.jobs,
      mirrors: this.mirrors,
      log: (line): void => (this.options.log ?? console.log)(line),
    })
    this.poller = new Poller(
      this.database,
      this.projects,
      this.pushes,
      options.headLister ??
        gitHeadLister(this.github, options.scratch ?? '/tmp'),
    )
    this.stashes = new Stashes(
      this.database,
      path.join(dir, 'stashes'),
      options.stashLimit,
    )
    this.apple = new AppleDownloads(this.database, {
      keyFile: path.join(dir, 'apple.key'),
      // Another Apple ID, or none, has other teams: they are not known until read.
      onChange: (status): void => {
        if (status.appleId !== this.appleListedFor) {
          this.appleListedTeams = undefined
          this.appleListedFor = undefined
        }
      },
      ...(options.appleEndpoints == null
        ? {}
        : { endpoints: options.appleEndpoints }),
    })
    this.appleSigning = new AppleService(this.database, {
      setting: (): SettingValue | undefined => this.settings.value('apple'),
      testEndpoints: options.testEndpoints === true,
      scratch: options.scratch ?? path.join(dir, 'scratch'),
      ...(options.appleFetch == null ? {} : { fetch: options.appleFetch }),
      ...(options.appleSleep == null ? {} : { sleep: options.appleSleep }),
      log: (line): void => (this.options.log ?? console.log)(line),
      // Capabilities the App Store Connect API cannot enable go through the
      // developer site with the Apple ID the master is signed in with.
      portal: (): DeveloperPortal | undefined =>
        this.apple.ready()
          ? {
              base: (options.appleEndpoints ?? appleEndpoints).developer,
              request: async (url, init): Promise<Response> =>
                await this.apple.webRequest(url, init),
              tokens: (): boolean => this.apple.portalTokens(),
            }
          : undefined,
      clone: async (repository, branch, into): Promise<void> => {
        const access = /github\.com/.test(repository)
          ? await this.github
              .gitAccess(repository, options.scratch ?? '/tmp')
              .catch(() => ({ url: repository, env: process.env }))
          : { url: repository, env: process.env }
        await promisify(execFile)(
          'git',
          [
            'clone',
            '-q',
            '--depth',
            '1',
            '--branch',
            branch,
            '--',
            access.url,
            into,
          ],
          { env: access.env },
        )
      },
    })
    // An app ID with an Apple team gets its bundle IDs and profiles when it is added or changed.
    this.database.listeners.add((entity, key) => {
      // An app ID removed, or its project, may leave a team no app ID uses.
      if (entity === 'project') this.noteMissingAppleTeams()
      if (entity !== 'app') return
      this.setupApple((app) => String(app.id) === key)
      this.noteMissingAppleTeams()
      // A team no key is stored for yet is set up from the signed-in Apple ID,
      // then its app IDs; not one the Apple ID's teams, as last read, lack.
      const team = this.projects
        .list()
        .flatMap((project) => project.apps)
        .find((app) => String(app.id) === key)?.apple?.team
      // Nor one whose setup failed, or App Store Connect does not list: the
      // next sign-in and its Set up button try it again.
      const listed =
        team == null
          ? undefined
          : this.appleListedTeams?.find((entry) => entry.id === team)
      if (
        team != null &&
        this.storedAppleTeams()[team] == null &&
        !this.appleSigning.disconnected().includes(team) &&
        (this.appleListedTeams == null || listed?.connect === true) &&
        this.appleSigning.setupFailures()[team] == null &&
        !this.appleTeamsSettingUp.has(team) &&
        this.apple.ready()
      )
        this.setupNewAppleTeam(team)
    })
    this.runtimes = new RuntimeStore(path.join(dir, 'runtimes'))
    this.artifacts = new Artifacts({
      master: this.database,
      privateKey: identity.privateKey,
      host: (): ReturnType<HostLinks['access']> => this.hosts.access(),
      retentionDays: (): number => 14,
      hostVersions: (): string[] => this.hosts.versions(),
      version,
    })
    this.scheduler = new Scheduler({
      artifacts: this.artifacts,
      // The host links are made below; a relay asks for them when it runs.
      toHost: (method, params): Stream =>
        this.hosts.openHostStream(method, params),
      apple: {
        signing: async (project, stage): Promise<StageSigning> =>
          await this.appleSigning.signing(project, stage),
        service: this.appleSigning,
      },
      master: this.database,
      projects: this.projects,
      jobs: this.jobs,
      pushes: this.pushes,
      statuses: this.commitStatuses,
      buildNumbers: this.buildNumbers,
      registry: this.registry,
      mirrors: this.mirrors,
      stashes: this.stashes,
      logs: path.join(dir, 'logs'),
      ...(options.tickMs == null ? {} : { tickMs: options.tickMs }),
      ...(options.timeZone == null ? {} : { timeZone: options.timeZone }),
      ...(options.graceMs == null ? {} : { graceMs: options.graceMs }),
      androidLicencesAccepted: (type): boolean =>
        (
          this.settings.value('nodeTypes')?.[type] as
            | { androidLicensesAccepted?: unknown }
            | undefined
        )?.androidLicensesAccepted != null,
      nodeType: (name): NodeType | undefined =>
        storedNodeType(this.settings.value('nodeTypes')?.[name]),
      appleXcodes: (): AppleXcode[] => this.apple.cachedXcodes(),
      masterChecklist: (): ChecklistItem[] => this.appleSteps(),
      inventoryStored: (fingerprint): void => {
        storedFacts.forget(fingerprint)
      },
      holds: (fingerprint): boolean => this.updates.holds(fingerprint),
      cloud: {
        demand: (entry, start, owner): PoolAnswer | undefined =>
          this.pools.demand(entry, start, owner),
        starting: (entry, owner): boolean => this.pools.starting(entry, owner),
        makesMacs: (entry): boolean | undefined => this.pools.makesMacs(entry),
        draining: (fingerprint): boolean =>
          this.pools.draining(fingerprint) || this.updates.holds(fingerprint),
        testsOnly: (fingerprint): boolean => this.pools.testsOnly(fingerprint),
        setupDemand: (): PoolAnswer | undefined => this.pools.setupAnswer(),
      },
    })
    this.feed = new RunFeed(this.database, this.scheduler.logged)
    this.nodeStates = new NodeStates({
      registry: this.registry,
      settings: this.settings,
      apple: this.apple,
      runtimes: this.runtimes,
      storeInventory: (fingerprint, inventory): void => {
        this.scheduler.storeInventory(fingerprint, inventory)
        this.scheduler.poke()
      },
      requested: (fingerprint, tool, name): boolean =>
        this.scheduler.requested(fingerprint, tool, name),
      mirror: {
        authorize: (version): ReturnType<HostLinks['mirrorAuthorization']> =>
          this.hosts.mirrorAuthorization(version),
        relay: async (params, stream): Promise<void> => {
          await this.hosts.mirror(params, stream)
        },
      },
      now: this.database.now,
    })
    this.retention = new Retention(
      this.database,
      this.scheduler,
      this.stashes,
      this.commitStatuses,
    )
    this.settings.register('nodeTypes', {
      validate: nodeTypesSetting,
      redact: (value) => nodeTypesView(value) as unknown as SettingValue,
      changed: () => {
        this.nodeStates.reconcileAll()
      },
    })
    this.settings.register('apple', {
      ...appleArea(options.testEndpoints === true),
      changed: (): void => {
        // A new App Store Connect key checks again the app IDs whose setup was incomplete.
        this.setupApple((app) => this.appleSigning.incomplete(app))
        this.noteMissingAppleTeams()
      },
    })
    this.settings.register('host', hostArea)
    this.settings.register('cluster', {
      ...clusterArea,
      // A new offlineGraceHours gives every connected member a new certificate.
      changed: (): void => {
        if (!this.stopped) this.mesh.check()
      },
    })
    this.cloudAccounts = new CloudAccounts({
      settings: this.settings,
      now: this.database.now,
      // A test's fake NoMac serves the pools and the accounts alike.
      ...(options.cloud?.nomac?.fetch == null
        ? {}
        : { fetch: options.cloud.nomac.fetch }),
      log: (line): void => (this.options.log ?? console.log)(line),
      ...options.cloudAccounts,
      // Device Farm's fake in end-to-end runs, as the engine's.
      endpoints: {
        ...(process.env.MAESTRO_D_DEVICEFARM_ENDPOINT == null
          ? {}
          : { aws: process.env.MAESTRO_D_DEVICEFARM_ENDPOINT }),
        ...(options.cloud?.nomac?.api == null
          ? {}
          : { nomac: options.cloud.nomac.api }),
        ...options.cloudAccounts?.endpoints,
      },
    })
    this.settings.register('cloudAccounts', {
      ...cloudAccountsArea(
        (id) => [
          ...this.pools
            .pools()
            .filter((pool) => pool.account === id)
            .map((pool) => `pool ${pool.name}`),
          ...this.pools.usedBy(id),
          ...this.cloudHosts.usedBy(id),
          ...this.testStorage.usedBy(id),
          ...this.testMachines.usedBy(id),
          ...this.addressPairs.usedBy(id),
          ...this.deviceFarmUsers(id),
        ],
        (id) => this.cloudHosts.list().some((row) => row.account === id),
      ),
      // A new key for the account Device Farm uses is pushed to the engine.
      changed: (): void => this.deviceFarm.changed(),
    })
    this.settings.register('cloud', {
      ...cloudArea(
        () => this.cloudAccounts.all(),
        (fingerprint) => this.vmHosts.named(fingerprint),
        // Read at save time, once the pools are built.
        (account) => this.cloudAccounts.mostMacs(account),
      ),
      // Device Farm's push first, as before browser pools.
      changed: (): void => {
        this.deviceFarm.changed()
        this.browserPools.cloudChanged()
      },
    })
    this.settings.register(
      'testStorage',
      testStorageArea(() => this.cloudAccounts.all()),
    )
    this.settings.register('testMachines', testMachinesArea())
    this.fixtureProvider =
      options.testMachines?.fixture ??
      fixtureProviderFrom(
        options.testEndpoints === true,
        process.env,
        (): string[] =>
          (
            this.database.db
              .prepare(
                "SELECT provider_id FROM test_machines WHERE provider='fixture' AND provider_id IS NOT NULL AND state<>'destroyed'",
              )
              .all() as Array<{ provider_id: string }>
          ).map((row) => row.provider_id),
      )
    this.machineProviders = new MachineProviders({
      fixture: (): MachineProvider | undefined => this.fixtureProvider,
      accounts: (): CloudAccount[] => this.cloudAccounts.all(),
      testerPools: (): TesterPool[] => this.pools.testerPools(),
      providerOf: (account): CloudProvider | undefined =>
        this.pools.providerOf(account),
      wrap: (provider): MachineProvider =>
        withAddressPairs(provider, this.addressPairs),
      // Each over the pools' provider for the host, shared with its pools.
      vmHosts: (): MachineProvider[] =>
        this.vmHosts.hosts().flatMap(({ fingerprint, name }) => {
          const cloud = this.pools.providerOf(`${HOST_ACCOUNT}${fingerprint}`)
          return cloud instanceof VmHostProvider
            ? [
                withAddressPairs(
                  vmHostMachineProvider(cloud, name, this.masterId),
                  this.addressPairs,
                ),
              ]
            : []
        }),
    })
    this.settings.register('addressPairs', addressPairsArea)
    this.addressPairs = new AddressPairs({
      database: this.database,
      settings: this.settings,
      accounts: (): CloudAccount[] => this.cloudAccounts.all(),
      providerOf: (account): CloudProvider | undefined =>
        this.pools.providerOf(account),
      hostAddresses: (): HostAddresses => this.hostAddresses,
      log: (line): void => (this.options.log ?? console.log)(line),
    })
    this.storageLocations = new StorageLocations(this.database, this.settings)
    // Every Space new builds go to becomes a storage location that stays.
    this.settings.register('storage', {
      ...storageArea,
      changed: (value): void => {
        this.storageLocations.remember(value as unknown as StorageSetting)
      },
    })
    this.settings.register('signIn', signInArea)
    this.settings.register('master', {
      ...masterArea,
      // The master's origin is its mesh address.
      changed: (): void => {
        if (!this.stopped) this.mesh.schedulePush()
      },
    })
    this.backups = new Backups({
      master: this.database,
      dir,
      scratch: options.scratch ?? path.join(dir, 'scratch'),
      setting: (): BackupSetting | undefined =>
        this.settings.value('backup') as BackupSetting | undefined,
      fingerprint: identity.fingerprint,
      github: async (
        repository,
      ): Promise<{
        url: string
        env: NodeJS.ProcessEnv
      }> => await this.github.gitAccess(repository, options.scratch ?? '/tmp'),
      hasGitHub: (): boolean =>
        storedConnection(this.settings.value('github')) != null,
      ...(options.backupAttempts == null
        ? {}
        : { attempts: options.backupAttempts }),
      ...(options.backupTimers == null ? {} : { timers: options.backupTimers }),
      log: options.log ?? ((line): void => console.log(line)),
    })
    // Every settings edit backs up within the debounce: audited writes, and
    // the node and cloud-host writes that call edited() themselves.
    this.database.edits.add(() => {
      this.backups.touch()
    })
    this.registry.on('edited', () => {
      this.database.edited()
    })
    // Test storage, address pairs and snapshots: one system line per committed audit row.
    this.database.audited.add(
      resourceEventLines(this.database, (line): void =>
        (this.options.log ?? console.log)(line),
      ),
    )
    this.secrets = new Secrets(this.database, this.backups)
    const meshLog = (line: string): void => {
      ;(options.log ?? console.log)(line)
    }
    this.meshCa = new MeshCa({
      master: this.database,
      backups: this.backups,
      fingerprint: identity.fingerprint,
      log: meshLog,
      ...(options.backupTimers == null ? {} : { timers: options.backupTimers }),
      onSaved: (): void => {
        if (!this.stopped) this.mesh.check()
      },
    })
    this.mesh = new ClusterMesh({
      master: this.database,
      registry: this.registry,
      ca: this.meshCa,
      fingerprint: identity.fingerprint,
      graceHours: (): number =>
        Number(this.settings.value('cluster')?.offlineGraceHours ?? 72),
      ...(options.dir == null ? {} : { dataDir: options.dir }),
      ...(options.meshPort == null ? {} : { meshPort: options.meshPort }),
      origin: (): string | undefined => {
        const origin = this.settings.value('master')?.origin
        return typeof origin === 'string' ? origin : undefined
      },
      log: meshLog,
    })
    this.settings.register('backup', this.backups.area())
    this.settings.register('sshCa', sshCaArea)
    this.sshCa = new SshCa({
      database: this.database,
      settings: this.settings,
      backups: this.backups,
    })
    // The log store: LogShipping drives P7's LogService, whose drain waits
    // for LogShipping's start to choose the store.
    this.logShipping = new LogShipping({
      host: logServiceHost(this.logs, { linkSource: this.linkLogSource }),
      setting: (): SettingValue | undefined =>
        this.settings.value('logShipping'),
      save: async (actor, input): Promise<unknown> =>
        await this.settings.set(actor, 'logShipping', input),
      audit: (actor, action, target): void => {
        this.database.audit(actor, action, target)
      },
      testEndpoints: options.testEndpoints === true,
      ...(options.onLogConfigure == null
        ? {}
        : { onLogConfigure: options.onLogConfigure }),
      log: (line): void => (this.options.log ?? console.log)(line),
      now: this.database.now,
      provision: {
        account: (id): CloudAccount | undefined => this.cloudAccounts.get(id),
        masterId: (): string => this.masterId,
      },
    })
    this.settings.register('logShipping', this.logShipping.area())
    // Every writer into the master's outbox follows the send queue's bound.
    this.logs.bound = this.logShipping.bound
    this.nodeDevices = new NodeDevices({
      master: this.database,
      registry: this.registry,
      settings: this.settings,
      fingerprint: identity.fingerprint,
      own: (): { name: string; meshName?: string } => {
        const meshName = this.meshCa.row()?.masterName
        return {
          name: meshName ?? hostname(),
          ...(meshName == null ? {} : { meshName }),
        }
      },
      // WebDriverAgent's team for a node that shares an iPhone, its
      // status, and its signing after each push.
      wda: (fingerprint): { teamId: string; bundleId: string } | undefined =>
        this.wda.pushed(fingerprint),
      wdaStatus: (fingerprint): WdaStatus | undefined =>
        this.wda.status(fingerprint),
      pushed: (fingerprint): void => {
        if (!this.stopped) void this.wda.check(fingerprint)
      },
      // "Open node" on the Test devices page: a worker's reported address.
      workerWeb: (fingerprint): { url: string } | undefined =>
        this.workerAuth.web(fingerprint),
      // A device shaped through a conditioner: the node gets its own key.
      conditioners: {
        paired: (id): boolean => this.conditioners.get(id) != null,
        credentials: (id, fingerprint): PushedConditioner | undefined =>
          this.conditioners.credentials(id, fingerprint),
      },
      shapedOnChanged: (): void => {
        this.conditioners.syncChanged()
      },
      // A browser pool machine's node offers its pool's browsers, none
      // while it drains or near its end, with its leases capped to end
      // before it does.
      poolBrowsers: (fingerprint, push): PoolBrowsers | undefined =>
        this.browserPools.poolBrowsers(fingerprint, push),
      // A pool machine's finished probe is its pool's record.
      probed: (fingerprint, probe): void => {
        this.pools.recordProbe(fingerprint, probe)
        // A wait whose every pool the record now rules out fails at once.
        this.browserPools.want()
      },
      log: (line): void => (options.log ?? console.log)(line),
    })
    this.conditioners = new ConditionerRegistry({
      database: this.database,
      masterId: identity.fingerprint,
      // A re-paired conditioner's root key changed, and with it the keys
      // derived for the nodes whose devices it shapes.
      repush: async (fingerprints): Promise<void> => {
        await Promise.all(
          fingerprints.map(
            async (fingerprint) => await this.nodeDevices.push(fingerprint),
          ),
        )
      },
      shapedOn: (id): string[] => this.nodeDevices.nodesShapedOn(id),
      log: (line): void => (options.log ?? console.log)(line),
    })
    // A node added or removed, or a device's shaping saved, may change a
    // conditioner's node key list.
    this.database.edits.add(() => {
      this.conditioners.syncChanged()
    })
    // The engine settings and the test secrets reach nodes in their pushes.
    this.settings.register(
      'testDevices',
      testDevicesArea({
        teams: () => this.appleSigning.teams(),
        changed: () => {
          if (!this.stopped) this.nodeDevices.pushAll()
        },
      }),
    )
    this.settings.register(
      'testSecrets',
      testSecretsArea({
        changed: () => {
          if (!this.stopped) this.nodeDevices.pushAll()
        },
      }),
    )
    this.releases = new Releases(
      this.database,
      path.join(dir, 'releases'),
      identity,
      version,
    )
    this.changes = new Changes(this.database, hostProjection, (slug) => {
      try {
        return projectDetails(
          this.projects.get(slug),
          this.buildNumbers,
          this.pushes,
        )
      } catch {
        return undefined
      }
    })
    this.workerAuth = new WorkerAuth({
      master: this.database,
      registry: this.registry,
      changes: this.changes,
      log: (line): void => (this.options.log ?? console.log)(line),
      ...(this.options.syncPageBytes == null
        ? {}
        : { syncPageBytes: this.options.syncPageBytes }),
      ...(this.options.pageHoldMs == null
        ? {}
        : { pageHoldMs: this.options.pageHoldMs }),
    })
    this.hosts = new HostLinks({
      master: this.database,
      log: (line): void => (this.options.log ?? console.log)(line),
      ...(this.options.syncPageBytes == null
        ? {}
        : { syncPageBytes: this.options.syncPageBytes }),
      ...(this.options.pageHoldMs == null
        ? {}
        : { pageHoldMs: this.options.pageHoldMs }),
      registry: this.registry,
      changes: this.changes,
      projects: this.projects,
      jobs: this.jobs,
      pushes: this.pushes,
      artifacts: this.artifacts,
      privateKey: identity.privateKey,
      onDevices: (): void => {
        if (!this.stopped) void this.provisioning.poke()
      },
      forward: async (params, stream): Promise<void> => {
        await this.forwarder.forward(params, stream)
      },
      live: (params, stream): void => {
        masterLiveStream(this, params, stream)
      },
      ssh: (params, stream): void => {
        acceptForwardedSsh(
          { keys: this.keys, machines: this.testMachines, relay: this.relay },
          params,
          stream,
        )
      },
      password: {
        parameters: (username): unknown => this.auth.parameters(username),
        verify: async (value, address): Promise<number> =>
          await this.auth.verify(value, address),
      },
      admit: (params): { accountId: number; account: unknown } => {
        const body = (params ?? {}) as {
          provider?: unknown
          email?: unknown
          name?: unknown
        }
        const provider = String(body.provider ?? '')
        const method = methodsOf(this.settings.value('signIn')).find(
          (entry) => entry.id === provider,
        )
        if (method == null || !method.enabled || method.admitTesters !== true)
          throw new Error('This sign-in method does not admit new testers')
        const accountId = this.people.admit(provider, {
          email: String(body.email ?? ''),
          name: String(body.name ?? ''),
        })
        const account = this.changes.projection('account', String(accountId))
        if (account == null) throw new Error('The account was not stored')
        return { accountId, account }
      },
      invitation: {
        lookup: (token): unknown => this.people.invitation(token),
        accept: async (
          value,
        ): Promise<{ accountId: number; permissionVersion: number }> =>
          await this.people.acceptInvitation(value),
      },
      origins: (): { origin?: string; workerOrigin?: string } =>
        (this.settings.value('host') ?? {}) as {
          origin?: string
          workerOrigin?: string
        },
    })
    // A signed-out master session ends the host's relay session for it.
    this.auth.onEnd = (id): void => {
      this.hosts.endSession(id)
    }
    this.provisioning = new Provisioning({
      master: this.database,
      apple: this.appleSigning,
      projects: this.projects,
      jobs: this.jobs,
      scheduler: this.scheduler,
      log: (line): void => (this.options.log ?? console.log)(line),
    })
    this.wda = new WdaSigning({
      master: this.database,
      apple: this.appleSigning,
      provisioning: this.provisioning,
      setting: (): { appleTeam?: string; wdaBundlePrefix?: string } =>
        (this.settings.value('testDevices') ?? {}) as {
          appleTeam?: string
          wdaBundlePrefix?: string
        },
      iphones: (fingerprint): DiscoveredDevice[] =>
        this.nodeDevices.sharedIphones(fingerprint),
      fingerprint: identity.fingerprint,
      link: (fingerprint): Link | undefined => this.registry.link(fingerprint),
      local: (): ((request: WdaBuildRequest) => Promise<unknown>) | undefined =>
        this.nodeDevices.localWdaBuild(),
      macOS: (fingerprint): boolean | undefined => {
        if (fingerprint === identity.fingerprint)
          return process.platform === 'darwin'
        const row = this.database.db
          .prepare('SELECT inventory FROM worker_inventory WHERE fingerprint=?')
          .get(fingerprint) as { inventory: string } | undefined
        if (row == null) return undefined
        try {
          const os = (JSON.parse(row.inventory) as { os?: string }).os
          return os == null ? undefined : os === 'macos'
        } catch {
          return undefined
        }
      },
      node: (fingerprint): { name: string; version?: string } => {
        if (fingerprint === identity.fingerprint)
          return { name: this.meshCa.row()?.masterName ?? hostname() }
        const node = this.registry.get(fingerprint)
        return {
          name: node?.name ?? fingerprint,
          ...(node == null ? {} : { version: node.version }),
        }
      },
      log: (line): void => (this.options.log ?? console.log)(line),
    })
    this.registry.on('disconnected', (fingerprint: string) => {
      this.wda.linkDown(fingerprint)
    })
    this.registry.on('removed', (fingerprint: string) => {
      if (fingerprint !== identity.fingerprint) this.wda.forget(fingerprint)
    })
    // Names this master's cloud resources, so a shared provider account's
    // other masters are left alone; a restored master keeps it.
    const masterId = createHash('sha256')
      .update(identity.fingerprint)
      .digest('hex')
      .slice(0, 10)
    this.masterId = masterId
    this.cloudSpend = new CloudSpend({
      now: (): number => this.database.now(),
      log: (line): void => (this.options.log ?? console.log)(line),
    })
    this.pools = new Pools({
      master: this.database,
      masterId,
      spend: this.cloudSpend,
      registry: this.registry,
      setting: (): CloudSetting | undefined =>
        this.settings.value('cloud') as CloudSetting | undefined,
      accountKey: (account): string | undefined =>
        this.cloudAccounts.get(account)?.key,
      accountProvider: (account): CloudProviderName | undefined =>
        this.cloudAccounts.get(account)?.provider,
      macLimits: {
        most: (account): number | undefined =>
          this.cloudAccounts.mostMacs(account),
        read: async (): Promise<void> =>
          await this.cloudAccounts.readMostMacs(),
        reached: (account): void => this.cloudAccounts.limitReached(account),
      },
      // A machine held for a stage's Apple signing is in use, too, and so
      // is a browser pool machine with a lease, or one the mesh view
      // cannot vouch for.
      busy: (fingerprint): boolean =>
        this.scheduler.busy(fingerprint) ||
        this.scheduler.held(fingerprint) ||
        this.browserPools.holds(fingerprint),
      workerGone: (fingerprint, reason): void => {
        this.scheduler.workerGone(fingerprint, reason)
      },
      // A browser pool machine drains before it retires.
      drain: async (fingerprint): Promise<DrainAnswer> =>
        await this.browserPools.drain(fingerprint),
      browsers: (
        fingerprint,
      ): { offered: BrowserCounts; leased: BrowserCounts } | undefined =>
        this.browserPools.machineBrowsers(fingerprint),
      vmHost: (fingerprint): RemoteVmHost | undefined =>
        this.vmHosts.get(fingerprint),
      vmHostBackend: (fingerprint): string | undefined =>
        this.vmHosts.facts(fingerprint)?.backend,
      vmHostArch: (fingerprint): 'x64' | 'arm64' | undefined => {
        const facts = this.vmHosts.facts(fingerprint)
        return facts?.backend === 'proxmox' ? facts.arch : undefined
      },
      hostAddresses: (): HostAddresses => this.hostAddresses,
      github: (): { repository: string; version: string } | undefined =>
        repository == null ? undefined : { repository, version },
      publicAddress: async (): Promise<string | undefined> => {
        const response = await fetch('https://api.ipify.org', {
          signal: AbortSignal.timeout(10_000),
        })
        return response.ok ? (await response.text()).trim() : undefined
      },
      log: (line): void => console.log(line),
      afterPass: (): void => {
        this.budgetPush.check()
        this.deviceFarm.gate()
      },
      // The node is a pool's now: its browsers come from the pool.
      paired: (fingerprint): void => {
        if (this.stopped) return
        this.nodeDevices.schedulePush(fingerprint)
        // Its browsers are read soon.
        this.browserPools.paired()
        // A probe its engine reported before its row named it a pool's.
        const probe = this.nodeDevices.finishedProbe(fingerprint)
        if (probe != null) this.pools.recordProbe(fingerprint, probe)
      },
      ...options.cloud,
      // A test's NoMac API and gateway, always with the master's own SSH key.
      nomac: {
        ...options.cloud?.nomac,
        sshKey: (): { privateKey: string; publicKey: string } =>
          nomacKey(this.database, (line) =>
            (this.options.log ?? console.log)(line),
          ),
      },
    })
    this.cloudSpend.register(this.pools.spendSource())
    // The browsers of the pools' machines, and the leases waiting for one;
    // serve.ts attaches the master's engine.
    this.browserPools = new BrowserPools({
      pools: this.pools,
      registry: this.registry,
      nodeDevices: this.nodeDevices,
      now: (): number => this.database.now(),
      log: (line): void => (this.options.log ?? console.log)(line),
      // A waiting lease's caller is read again before each try.
      actorNow: (actor): Actor | undefined => this.keys.current(actor),
    })
    // A pool machine's events reach the stages and setups waiting on its pool.
    this.pools.events.add((event) => {
      this.scheduler.poolEvent(event)
    })
    this.onward = new OnwardConnections()
    this.testMachines = new TestMachines({
      database: this.database,
      providers: this.machineProviders,
      setting: (): TestMachinesSetting | undefined =>
        this.settings.value('testMachines') as TestMachinesSetting | undefined,
      room: this.pools.room,
      budget: (): number =>
        (this.settings.value('cloud') as CloudSetting | undefined)
          ?.monthlyBudget ?? DEFAULT_MONTHLY_BUDGET,
      spend: this.cloudSpend,
      onward: this.onward,
      masterId,
      log: (line): void => (this.options.log ?? console.log)(line),
      // An outbound entry's agent dials the origin its fixture names, else
      // the master's own, pinned to the master's web certificate.
      outbound: (offer): { origin: string; pin: string } => ({
        origin:
          (this.fixtureProvider as FixtureProvider | undefined)?.masterOrigin?.(
            offer.entry ?? '',
          ) ??
          this.web?.url ??
          '',
        pin: this.web?.pin ?? '',
      }),
      outboundStream: async (id): Promise<Duplex> =>
        await Promise.resolve(this.reaches.take(id)),
      addresses: (): AddressPairs => this.addressPairs,
      hostAddresses: (): HostAddresses => this.hostAddresses,
      holderLive: (actor, id): void => {
        this.holders.assertLive(actor, id)
      },
      ...options.testMachines?.timings,
    })
    this.monitors = new MachineMonitors({
      database: this.database,
      machines: this.testMachines,
      pools: (): ReadonlyMap<string, TesterSettings> =>
        this.pools.testerRetirement(),
      trafficAt: (id): number | undefined => this.relay.trafficAt(id),
      ...(options.testMachines?.monitorMs == null
        ? {}
        : { tickMs: options.testMachines.monitorMs }),
      log: (line): void => (this.options.log ?? console.log)(line),
    })
    this.holders = new HolderSessions({
      database: this.database,
      nodes: this.nodeDevices,
      machines: this.testMachines,
      intervalMs: holderInterval(options.testEndpoints === true),
      log: (line): void => (this.options.log ?? console.log)(line),
    })
    this.addressPairs.listen(this.testMachines)
    this.cloudSpend.register(this.testMachines.spendSource())
    this.testSnapshots = new TestSnapshots({
      database: this.database,
      machines: this.testMachines,
      providers: this.machineProviders,
      cloudOf: (account): CloudProvider | undefined =>
        this.pools.providerOf(account),
      setting: (): TestMachinesSetting | undefined =>
        this.settings.value('testMachines') as TestMachinesSetting | undefined,
      budget: (): number =>
        (this.settings.value('cloud') as CloudSetting | undefined)
          ?.monthlyBudget ?? DEFAULT_MONTHLY_BUDGET,
      spend: this.cloudSpend,
      masterId,
      log: (line): void => (this.options.log ?? console.log)(line),
    })
    this.cloudSpend.register(this.testSnapshots.spendSource())
    this.relay = new SshRelay({
      database: this.database,
      keys: this.keys,
      machines: this.testMachines,
      ca: this.sshCa,
      records:
        options.testMachines?.relayRecords ??
        relayRecordsOf(
          auditRecords(this.database, (line): void =>
            (this.options.log ?? console.log)(line),
          ),
          new SshSessionRecorder({
            outbox: this.logs.outbox,
            node: (): string =>
              this.meshCa.row()?.masterName ?? this.identity.fingerprint,
          }),
        ),
      away: (machine): string | undefined =>
        this.reaches.away(this.testMachines.row(machine)),
      log: (line): void => (this.options.log ?? console.log)(line),
    })
    this.reaches.attach(this.testMachines)
    this.meshRelay = new MeshRelay({
      nodes: (): NodeRecord[] => this.registry.list(),
      masterName: (): string | undefined => this.meshCa.row()?.masterName,
      forward: async (machine, port): Promise<Duplex> =>
        await this.relay.forward(machine, port),
      machines: this.testMachines,
      vms: {
        tunnel: async (host, port): Promise<Duplex> =>
          await this.pools.tunnel(host, port),
        hostOf: (host): string | undefined => this.pools.vmHostOf(host),
      },
      registry: this.registry,
      ...(options.meshPort == null ? {} : { meshPort: options.meshPort }),
      ...(options.meshHost == null ? {} : { meshHost: options.meshHost }),
      log: (line): void => (this.options.log ?? console.log)(line),
      now: this.database.now,
    })
    const reaperOptions: ConstructorParameters<typeof Reaper>[0] = {
      now: (): number => this.database.now(),
      tickMs:
        options.testMachines?.reaperMs ??
        reaperTick(options.testEndpoints === true),
      log: (line): void => (this.options.log ?? console.log)(line),
    }
    this.reaper = new Reaper(reaperOptions)
    this.holderReaper = new Reaper(reaperOptions)
    this.holderReaper.register(this.holders.reapSource())
    for (const source of this.testMachines.reapSources())
      this.reaper.register(source)
    for (const source of this.monitors.reapSources())
      this.reaper.register(source)
    // After P10's sources, so a throwing address source never stops theirs.
    this.reaper.register(this.addressPairs.reapSource())
    this.reaper.register(this.hostAddresses.reapSource())
    for (const source of this.testSnapshots.reapSources())
      this.reaper.register(source)
    this.deviceFarm = new DeviceFarm({
      db: this.database.db,
      now: this.database.now,
      setting: (): NonNullable<CloudSetting['deviceFarm']> =>
        this.deviceFarmSetting(),
      accounts: (): CloudAccount[] => this.cloudAccounts.all(),
      budgetReason: (): string | undefined => this.pools.budgetReason(),
      log: (line): void => (this.options.log ?? console.log)(line),
      ...options.deviceFarm,
    })
    // Device Farm's sessions count against the one cloud budget.
    this.cloudSpend.register(this.deviceFarm.spendSource())
    this.appleSetup = new AppleSetup({
      web: (): AppleWeb | undefined =>
        this.apple.ready()
          ? new AppStoreConnectWeb(
              async (url, init) => await this.apple.webRequest(url, init),
              (options.appleEndpoints ?? appleEndpoints).olympus,
              (options.appleEndpoints ?? appleEndpoints).developer,
            )
          : undefined,
      signedOut: (): string | undefined => this.apple.status().notice,
      disconnected: (): string[] => this.appleSigning.disconnected(),
      teamKey: (team): { keyId: string } | undefined =>
        this.storedAppleTeams()[team],
      saveTeamKey: async (team, key): Promise<void> => {
        await this.settings.set(localOperator, 'apple', {
          teams: { ...this.storedAppleTeams(), [team]: key },
        })
      },
      certificate: (team, kind): CertificateView | undefined =>
        this.appleSigning.certificates.current(team, kind),
      createCertificate: async (team, kind): Promise<CertificateView> =>
        await this.appleSigning.certificates.create(team, kind),
      appleCertificates: async (team): Promise<string[]> => {
        const connect = this.appleSigning.connect(team)
        if (connect == null) return []
        return (
          await connect.all(
            '/v1/certificates?filter[certificateType]=DISTRIBUTION&limit=200',
          )
        ).map((item) => {
          const attributes = (
            item as { attributes?: { name?: string; expirationDate?: string } }
          ).attributes
          return `${attributes?.name ?? item.id}${attributes?.expirationDate == null ? '' : ` (expires ${attributes.expirationDate.slice(0, 10)})`}`
        })
      },
      fingerprint: identity.fingerprint,
      // Any read of the teams (a sign-in's, a setup's, the Settings page's)
      // is what the master knows of them, after a restart too.
      onTeams: (teams): void => {
        this.appleListedTeams = teams
        this.appleListedFor = this.apple.status().appleId
        this.noteMissingAppleTeams()
      },
    })
    this.cloudHosts = new CloudHosts({
      master: this.database,
      masterId,
      registry: this.registry,
      account: (id): CloudAccount | undefined => this.cloudAccounts.get(id),
      github: (): { repository: string; version: string } | undefined =>
        repository == null ? undefined : { repository, version },
      hostSettings: {
        get: (): { origin?: string } | undefined =>
          this.settings.value('host') as { origin?: string } | undefined,
        set: async (origin): Promise<void> => {
          if (origin == null) clearSetting(this.settings, localOperator, 'host')
          else
            await this.settings.set(localOperator, 'host', {
              ...(this.settings.value('host') ?? {}),
              origin,
            })
        },
      },
      publicAddress: async (): Promise<string | undefined> => {
        const response = await fetch('https://api.ipify.org', {
          signal: AbortSignal.timeout(10_000),
        })
        return response.ok ? (await response.text()).trim() : undefined
      },
      dns: new HostDns(this.database),
      space: (this.hostSpace = new HostSpace({
        master: this.database,
        locations: this.storageLocations,
        storage: {
          get: (): SpaceStorage | undefined => {
            const value = this.settings.value('storage') as
              | { driver?: string; s3?: SpaceStorage }
              | undefined
            return value?.driver === 's3' ? value.s3 : undefined
          },
          set: async (s3): Promise<void> => {
            await this.settings.set(localOperator, 'storage', {
              driver: 's3',
              s3,
            })
          },
          clear: async (): Promise<void> => {
            await this.settings.set(localOperator, 'storage', {
              driver: 'disk',
            })
          },
        },
        ...(options.spaces?.endpoint == null
          ? {}
          : { endpoint: options.spaces.endpoint }),
        ...(options.spaces?.fetch == null
          ? {}
          : { fetch: options.spaces.fetch }),
        ...(options.spaces?.wait == null ? {} : { wait: options.spaces.wait }),
      })),
      log: (line): void => console.log(line),
      ...options.cloudHosts,
    })
    this.testStorage = new TestStorage({
      master: this.database,
      masterId,
      setting: (): SettingValue | undefined =>
        this.settings.value('testStorage'),
      accounts: (): CloudAccount[] => this.cloudAccounts.all(),
      provider: (account): CloudProvider | undefined =>
        this.cloudHosts.provider(account),
      spaces: this.spacesOptions,
      // The one budget, read live as a test-machine create reads it.
      // A spent budget is test storage's 409, one that cannot be read its 503.
      budgetRefusal: async (): Promise<string | undefined> => {
        const budget =
          (this.settings.value('cloud') as CloudSetting | undefined)
            ?.monthlyBudget ?? DEFAULT_MONTHLY_BUDGET
        try {
          await this.cloudSpend.checkBudget(budget, 'testStorage', 0)
          return undefined
        } catch (error) {
          if (!(error instanceof BudgetRefusal)) throw error
          if (error.status === 409) return error.message
          throw new TestStorageUnavailable(error.message)
        }
      },
      ...(options.testStorage?.tickMs == null
        ? {}
        : { tickMs: options.testStorage.tickMs }),
      log: options.log ?? ((line): void => console.log(line)),
    })
    // Test storage's stored bytes count against the one cloud budget.
    this.cloudSpend.register(this.testStorage.spendSource())
    this.updates = new Updates(
      this.registry,
      this.releases,
      (fingerprint) => this.scheduler.inventoryOf(fingerprint),
      (fingerprint) =>
        this.scheduler.busy(fingerprint) || this.vmHosts.busy(fingerprint),
      Date.now,
      (fingerprint) => this.pools.owns(fingerprint),
      async (version) => await this.fetchRelease(`v${version}`),
      (fingerprint) => this.cloudHosts.providerKindOf(fingerprint) != null,
    )
    this.registry.on('retyped', (fingerprint: string) => {
      this.nodeStates.reconcile(fingerprint)
    })
    // A worker or host that reconnects may be behind the current release.
    this.registry.on('connected', (fingerprint: string) => {
      this.updates.linked(fingerprint)
      setTimeout(() => {
        if (!this.stopped) void this.updates.tick()
      }, 2000).unref()
      // Once the scheduler has its inventory, the node reconciles its type's software.
      setTimeout(() => {
        if (!this.stopped) this.nodeStates.reconcile(fingerprint)
      }, 1000).unref()
    })
  }

  /** Starts dialing nodes and polling repositories. */
  start(pollMs?: number): void {
    this.registry.start()
    this.poller.start(pollMs)
    // A new or changed project is polled at once rather than at the next interval.
    let pending: NodeJS.Timeout | undefined
    this.database.listeners.add((entity) => {
      if (entity !== 'project' || pending != null) return
      pending = setTimeout(() => {
        pending = undefined
        void this.poller.poll()
      }, 200)
      pending.unref()
    })
    this.scheduler.start()
    this.commitStatuses.start()
    this.retention.start()
    this.updates.start()
    this.hosts.start()
    this.workerAuth.start()
    // Before the first pass offers it anything.
    this.pushSender.start()
    this.pools.start()
    this.testMachines.start()
    // The start pass reconciles the pool before the reaper's first tick.
    this.addressPairs.start()
    // In the background: an action may run for up to an hour.
    void this.testSnapshots.recover()
    this.reaper.start()
    this.holderReaper.start()
    this.monitors.start()
    this.conditioners.start()
    this.cloudHosts.start()
    this.testStorage.start()
    // Expired builds and saved artifacts become deleting; the host removes the files.
    this.expiry = setInterval(
      () => {
        if (!this.stopped) this.expire()
      },
      60 * 60 * 1000,
    )
    this.expiry.unref()
    // The change log keeps seven days; a host further behind gets a snapshot.
    this.compaction = setInterval(
      () => {
        if (!this.stopped) this.changes.compact()
      },
      60 * 60 * 1000,
    )
    this.compaction.unref()
    // A backup a stopped master still owed, then a check every half hour
    // once configured; a weekly reminder until they work.
    this.backups.start()
    this.backupTimer = setInterval(() => {
      if (!this.stopped) void this.backupTick()
    }, BACKUP_TICK_SECONDS * 1000)
    this.backupTimer.unref()
    this.provisioning.start()
    this.apple.start()
    // The mesh CA, then the master's own mesh certificate and its renewal,
    // and each member's at its link up.
    this.mesh.listen()
    this.mesh.start()
    this.nodeDevices.listen()
    this.wda.start()
    void this.meshCa.ensure()
    // Records drain into the store, and what is 30 days old goes, now and hourly.
    this.logs.start()
    // The log store in use; an unreachable OpenSearch does not stop the master.
    void this.logShipping.start()
    // A provisioned cluster's firewall follows the master's public address.
    this.logShippingTimer = setInterval(
      () => {
        if (!this.stopped) void this.logShipping.tick()
      },
      60 * 60 * 1000,
    )
    this.logShippingTimer.unref()
    for (const warning of this.appleSigning.startupWarnings())
      (this.options.log ?? console.log)(warning)
    void this.apple.check().catch(() => undefined)
    void this.releases
      .importOwn(runningInstall().appRoot)
      .catch(() => undefined)
  }
  /** Runs the Apple setup of the matching app IDs in the background; stop() waits for it. */
  setupApple(which: (app: ProjectApp) => boolean): void {
    if (this.stopped) return
    const disconnected = this.appleSigning.disconnected()
    for (const app of this.projects
      .list()
      .flatMap((project) => project.apps)
      .filter(
        (entry) =>
          entry.apple != null &&
          !disconnected.includes(entry.apple.team) &&
          which(entry),
      )) {
      // One setup per app ID at a time: a second waits, then finds what the
      // first made, so Apple never gets the same profile twice.
      const previous = this.appleQueue.get(app.bundleId) ?? Promise.resolve()
      const setup: Promise<void> = previous
        .then(async () => await this.appleSigning.setupApp(app))
        .then(
          () => undefined,
          (error: unknown) => {
            ;(this.options.log ?? console.log)(
              `Apple setup of ${app.bundleId} failed: ${(error as Error).message}`,
            )
          },
        )
        .finally(() => {
          this.appleSetups.delete(setup)
          if (this.appleQueue.get(app.bundleId) === setup)
            this.appleQueue.delete(app.bundleId)
        })
      this.appleQueue.set(app.bundleId, setup)
      this.appleSetups.add(setup)
    }
  }

  /**
   * Sets an Apple team up from the signed-in Apple ID: its App Store Connect
   * key, then its distribution certificate (`POST /api/v2/apple/setup`, and
   * after each sign-in). One team at a time, so a key is never made twice.
   * A failure stays among the master's notices, naming the team, until a
   * later setup of that team succeeds.
   */
  async setupAppleTeam(actor: Actor, team?: string): Promise<SetupResult> {
    allow(actor, 'apple.change')
    const run = this.appleTeamQueue.then(
      async () => await this.appleSetup.setup(team),
    )
    this.appleTeamQueue = run.catch(() => undefined)
    const count = (by: number): void => {
      if (team == null) return
      const next = (this.appleTeamsSettingUp.get(team) ?? 0) + by
      if (next > 0) this.appleTeamsSettingUp.set(team, next)
      else this.appleTeamsSettingUp.delete(team)
    }
    count(1)
    const stored = this.storedAppleTeams()
    try {
      const result = await run
      this.database.audit(actor, 'apple.setup', result.team.id)
      this.appleSigning.setupSucceeded(result.team.id)
      // A team set up for the first time gets the devices registered before it.
      if (stored[result.team.id] == null)
        void this.provisioning.join(result.team.id)
      return result
    } catch (error) {
      // A session that ended says so itself: sign in again.
      if (error instanceof AppleTeamError && this.apple.ready())
        this.appleSigning.setupFailed(error.team, error.message)
      throw error
    } finally {
      count(-1)
    }
  }

  /** The teams being set up now. */
  appleTeamsInSetup(): string[] {
    return [...this.appleTeamsSettingUp.keys()]
  }

  /**
   * Connects an Apple team to this master or disconnects it
   * (`POST /api/v2/apple/teams/:team/connection`). A disconnected team's
   * key, if stored, is kept but not used: no device is registered with it,
   * nothing is made at Apple for it, and its app IDs do not sign. Connected
   * again, it is set up as a team this master uses, and the registered
   * devices of its apps' classes are registered with it.
   */
  async setAppleTeamConnected(
    actor: Actor,
    team: string,
    connected: boolean,
  ): Promise<{ team: string; connected: boolean }> {
    allow(actor, 'apple.change')
    const others = this.appleSigning
      .disconnected()
      .filter((entry) => entry !== team)
    await this.settings.set(actor, 'apple', {
      disconnected: connected ? others : [...others, team],
    })
    this.database.audit(
      actor,
      connected ? 'apple.connect' : 'apple.disconnect',
      team,
    )
    this.noteMissingAppleTeams()
    if (connected && this.apple.ready()) {
      if (this.storedAppleTeams()[team] == null) this.setupNewAppleTeam(team)
      else
        this.setupApple(
          (app) =>
            app.apple?.team === team && this.appleSigning.incomplete(app),
        )
    }
    if (connected && this.storedAppleTeams()[team] != null)
      void this.provisioning.join(team)
    return { team, connected }
  }

  /**
   * Once the Apple ID is signed in, or an app ID is given a team no key is
   * stored for, sets up in the background the teams this master uses: the
   * Apple ID's only team, or of several those with a stored key or an app
   * ID assigned (another is set up from Settings → Apple). Of those, each
   * with no stored key or whose last setup failed; then the app IDs whose
   * Apple setup was incomplete. A team an app ID is assigned that the Apple
   * ID is not in, with no stored key, is a notice. The sign-in does not
   * wait; stop() does.
   */
  private async setupAppleTeams(actor: Actor): Promise<void> {
    if (this.stopped) return
    const log = this.options.log ?? console.log
    const run: Promise<void> = (async (): Promise<void> => {
      let teams: SetupTeam[]
      try {
        teams = await this.appleSetup.teams()
      } catch (error) {
        // One notice for the Apple ID, unless its session ended, which says so itself.
        if (this.apple.ready())
          this.appleSigning.setupFailed(undefined, (error as Error).message)
        log(`Apple setup could not read the teams: ${(error as Error).message}`)
        return
      }
      this.appleSigning.setupListed(teams.map((team) => team.id))
      const stored = this.storedAppleTeams()
      const assigned = new Set(this.appleTeamApps().keys())
      // The only team paired with its App Store Connect provider, and those this master uses.
      const listed = teams.filter((team) => team.paired)
      const disconnected = this.appleSigning.disconnected()
      const chosen = teams.filter(
        (team) =>
          !disconnected.includes(team.id) &&
          ((listed.length === 1 && listed[0]!.id === team.id) ||
            stored[team.id] != null ||
            assigned.has(team.id)),
      )
      const failed = this.appleSigning.setupFailures()
      for (const team of chosen) {
        if (this.stopped) return
        // A session that ended stops here, rather than failing each team.
        if (!this.apple.ready()) {
          log('Apple setup stopped: the Apple ID session ended')
          return
        }
        if (stored[team.id] != null && failed[team.id] == null) continue
        // Another setup of the team runs or waits its turn already.
        if (this.appleTeamsSettingUp.has(team.id)) continue
        await this.setupAppleTeam(actor, team.id).then(
          (result) => {
            log(
              `Apple setup of ${team.name} (${team.id}): key ${result.key}, certificate ${result.certificate}`,
            )
          },
          (error: unknown) => {
            log(
              `Apple setup of ${team.name} (${team.id}) failed: ${(error as Error).message}`,
            )
          },
        )
      }
      if (this.apple.ready())
        this.setupApple((app) => this.appleSigning.incomplete(app))
    })()
      // stop() waits for this; it never rejects.
      .catch((error: unknown) => {
        log(`Apple setup stopped: ${(error as Error).message}`)
      })
      .finally(() => {
        this.appleSetups.delete(run)
      })
    this.appleSetups.add(run)
    await run
  }

  /**
   * Sets up from the signed-in Apple ID a team an app ID was just given,
   * then that team's app IDs whose Apple setup was incomplete. The master
   * makes the key, as after a sign-in; the person's change of the app ID is
   * audited as theirs. stop() waits for it.
   */
  private setupNewAppleTeam(team: string): void {
    if (this.stopped) return
    const log = this.options.log ?? console.log
    const run: Promise<void> = this.setupAppleTeam(localOperator, team)
      .then(
        (result) => {
          log(
            `Apple setup of ${result.team.name} (${team}): key ${result.key}, certificate ${result.certificate}`,
          )
          if (this.apple.ready())
            this.setupApple(
              (app) =>
                app.apple?.team === team && this.appleSigning.incomplete(app),
            )
        },
        (error: unknown) => {
          log(`Apple setup of team ${team} failed: ${(error as Error).message}`)
        },
      )
      .finally(() => {
        this.appleSetups.delete(run)
      })
    this.appleSetups.add(run)
  }

  /**
   * Downloads a GitHub release of Mason into the store, every platform
   * (`mason releases fetch`, and a worker the store has no tarball for),
   * with the GitHub token when one is set.
   */
  async fetchRelease(tag: string): Promise<string> {
    const connection = this.settings.value('github') as
      | { kind?: string; token?: string }
      | undefined
    return await this.releases.fetch(
      tag,
      connection?.kind === 'token'
        ? connection.token
        : (process.env.GITHUB_TOKEN ?? undefined),
      this.options.scratch ?? '/tmp',
    )
  }

  /** The teams whose App Store Connect key is stored, by team ID. */
  storedAppleTeams(): Record<string, { keyId: string; name?: string }> {
    return (
      (
        this.settings.value('apple') as
          | { teams?: Record<string, { keyId: string; name?: string }> }
          | undefined
      )?.teams ?? {}
    )
  }

  /** The app IDs signing with each Apple team. */
  private appleTeamApps(): Map<string, string[]> {
    const out = new Map<string, string[]>()
    for (const app of this.projects.list().flatMap((project) => project.apps))
      if (app.apple != null)
        out.set(app.apple.team, [
          ...(out.get(app.apple.team) ?? []),
          app.bundleId,
        ])
    return out
  }

  /**
   * A team an app ID signs with that the Apple ID is not in, and no key is
   * stored for, cannot be set up from it: each is a notice, gone once its
   * key is stored, no app ID uses it, or a later read of the Apple ID's teams
   * lists it. Before a read since the master started, the teams named
   * before stay named.
   */
  private noteMissingAppleTeams(): void {
    const stored = this.storedAppleTeams()
    const listed = this.appleListedTeams?.map((team) => team.id)
    const before = this.appleSigning.missingTeams()
    let appleId: string | undefined | null = null
    const missing: Record<string, { name: string; error: string }> = {}
    const disconnected = this.appleSigning.disconnected()
    for (const [team, apps] of this.appleTeamApps()) {
      if (stored[team] != null || disconnected.includes(team)) continue
      if (listed == null ? !before.includes(team) : listed.includes(team))
        continue
      // The session is read only when a team is missing.
      if (appleId === null) appleId = this.apple.status().appleId
      missing[team] = {
        name: `the team of ${apps.join(', ')}`,
        error: `the Apple ID${appleId == null ? '' : ` ${appleId}`} is not in team ${team}; sign in with an Apple ID that is, or store the team’s App Store Connect key`,
      }
    }
    this.appleSigning.setMissingTeams(missing)
  }

  async stop(): Promise<void> {
    this.stopped = true
    // Before the pools and Device Farm stop: no pass asks it for a
    // refresh after this, and it awaits no engine read.
    this.browserPools.stop()
    // A team setup that finishes may start the app IDs' setups.
    while (this.appleSetups.size > 0) await Promise.all([...this.appleSetups])
    await this.forwarder.close()
    this.registry.stop()
    this.retention.stop()
    this.updates.stop()
    this.hosts.stop()
    this.workerAuth.stop()
    clearInterval(this.expiry)
    this.holders.stop()
    await Promise.all([this.reaper.stop(), this.holderReaper.stop()])
    await this.monitors.stop()
    await this.conditioners.stop()
    // Before the relay and the machines end the onward connections, and
    // before the database closes: no snapshot task writes after it.
    await this.testSnapshots.stop()
    this.relay.stop()
    this.meshRelay.stop()
    await this.testMachines.stop()
    // The last teardowns' pair releases are written before the backup.
    await this.addressPairs.stop()
    // The links end after the database may have closed: nothing records it.
    this.reaches.removeAllListeners()
    this.reaches.close()
    await this.pools.stop()
    // After the last pass, which may offer it something.
    await this.pushSender.stop()
    await this.deviceFarm.stop()
    await this.cloudHosts.stop()
    await this.testStorage.stop()
    clearInterval(this.compaction)
    clearInterval(this.backupTimer)
    this.mesh.stop()
    this.meshCa.stop()
    await this.logs.stop()
    clearInterval(this.logShippingTimer)
    await this.logShipping.stop()
    this.nodeDevices.stop()
    this.wda.stop()
    // A change waiting on its backup is applied before the database closes.
    await this.backups.stop()
    this.provisioning.stop()
    this.apple.stop()
    await this.poller.close()
    await this.scheduler.stop()
    await this.commitStatuses.stop()
  }

  configured(): boolean {
    return this.database.configured()
  }

  /**
   * Saves a project from one document: its fields, and optionally `apps`
   * and `rules`, as `mason projects set` sends it. Secrets are not part of
   * it: each variant is its own change, backed up before it is saved.
   */
  saveProject(
    actor: typeof localOperator,
    slug: string,
    value: unknown,
  ): unknown {
    const { apps, rules, secrets, ...fields } = (value ?? {}) as {
      apps?: unknown[]
      rules?: unknown
      secrets?: unknown
    }
    if (secrets != null)
      throw new Error(
        "Set secrets one variant at a time: the project's Secrets tab or /api/v2/projects/:slug/secrets",
      )
    this.projects.save(actor, slug, fields)
    for (const app of apps ?? []) this.projects.addApp(actor, slug, app)
    if (rules != null) this.projects.setRules(actor, slug, rules)
    return this.projects.get(slug)
  }

  /** Sets where a project's build-number sequence stands (`POST /api/v2/build-numbers/seed`). */
  seed(
    projectSlug: string,
    key: string,
    value: unknown,
    actor: Actor,
  ): { key: string; branch: string; last: string } {
    const project = this.projects.get(projectSlug)
    if (key === '') throw new Error('A build-number key is required')
    return this.buildNumbers.seed(project.id, key, value, actor)
  }

  /** What needs a person on the master, for `mason status` and the dashboard. */
  notices(): string[] {
    const apple = this.appleWarning()
    const cloud = this.pools.notice()
    const backup = this.configured() ? this.backups.notice() : undefined
    const ca = this.sshCa.notice()
    const mesh = this.configured() ? this.meshCa.notice() : undefined
    return [
      ...(backup == null ? [] : [backup]),
      ...(mesh == null ? [] : [mesh]),
      ...this.appleSigning.notices(),
      ...(apple == null ? [] : [apple]),
      ...(cloud == null ? [] : [cloud]),
      ...this.testStorage.notices(),
      ...(ca == null ? [] : [ca]),
      ...this.deviceFarm.notices(),
      ...this.logShipping.notices(),
      ...this.commitStatuses.notices(),
    ]
  }

  /** `cloud.deviceFarm` as stored, or off. */
  deviceFarmSetting(): NonNullable<CloudSetting['deviceFarm']> {
    return (
      (this.settings.value('cloud') as CloudSetting | undefined)?.deviceFarm ??
      DEFAULT_DEVICE_FARM
    )
  }

  /** What of Device Farm uses a cloud account: the active account, and an account with limits. */
  private deviceFarmUsers(id: string): string[] {
    const setting = this.deviceFarmSetting()
    if (setting.account === id) return ['Device Farm']
    return setting.limits[id] == null ? [] : ['Device Farm limits']
  }

  /** `PUT /api/v2/settings/cloud/deviceFarm` and `cloud.deviceFarm.set`: one change of the `deviceFarm` field, the rest of the area kept. */
  async changeDeviceFarm(
    actor: Actor,
    change: unknown,
  ): Promise<DeviceFarmView> {
    allow(actor, 'settings.change')
    await this.settings.set(actor, 'cloud', {
      ...(this.settings.value('cloud') ?? {}),
      deviceFarm: changeDeviceFarm(this.deviceFarmSetting(), change),
    })
    // The answer shows the engine after the push, not before it.
    await this.deviceFarm.settle()
    return await this.deviceFarm.view(actor)
  }

  /**
   * The half-hourly backup check, which backs up whatever changed on the
   * backup debounce, and the weekly reminder while there is none.
   */
  async backupTick(): Promise<void> {
    this.auth.prune()
    this.push.prune()
    this.mesh.prune()
    if (!this.configured()) return
    if (this.backups.status().configured)
      await this.backups.tick().catch(() => undefined)
    const reminder = this.backups.remind()
    if (reminder != null)
      (this.options.log ?? console.log)(
        `${reminder}; configure backups in Settings → Backups or with PUT /api/v2/settings/backup`,
      )
  }

  /** Signs the Apple ID in; Apple usually asks for a two-factor code next. */
  async appleSignIn(
    actor: typeof localOperator,
    appleId: unknown,
    password: unknown,
  ): Promise<AppleStatus> {
    allow(actor, 'apple.change')
    const id =
      typeof appleId === 'string' && appleId !== ''
        ? appleId
        : String(this.settings.value('apple')?.appleId ?? '')
    if (typeof password !== 'string') throw new Error('A password is required')
    // A new sign-in reads the Apple ID's teams again before anything uses them.
    this.appleListedTeams = undefined
    this.appleListedFor = undefined
    await this.settings.set(actor, 'apple', { appleId: id })
    const status = await this.apple.signIn(id, password)
    this.database.audit(actor, 'apple.signIn', id)
    this.nodeStates.reconcileAll()
    if (status.state === 'signedIn') void this.setupAppleTeams(actor)
    return status
  }

  /** Asks Apple for a new two-factor code by signing the stored Apple ID in again. */
  async appleResend(actor: typeof localOperator): Promise<AppleStatus> {
    allow(actor, 'apple.change')
    const status = await this.apple.resendCode()
    this.database.audit(actor, 'apple.resend', status.appleId ?? '')
    this.nodeStates.reconcileAll()
    if (status.state === 'signedIn') {
      // Apple trusted the device and asked no code: waiting Xcode work can go.
      this.scheduler.poke()
      void this.setupAppleTeams(actor)
    }
    return status
  }

  async appleCode(
    actor: typeof localOperator,
    code: unknown,
  ): Promise<AppleStatus> {
    allow(actor, 'apple.change')
    const status = await this.apple.submitCode(String(code ?? ''))
    this.database.audit(actor, 'apple.code', status.appleId ?? '')
    if (status.state === 'signedIn') {
      this.nodeStates.reconcileAll()
      this.scheduler.poke()
      void this.setupAppleTeams(actor)
    }
    return status
  }

  /**
   * A node's name as a run shows it: a cloud machine's, named by its
   * provider, carries the provider too (`NoMac: <session>`, `DO: <droplet>`).
   */
  nodeLabel(fingerprint: string): string | undefined {
    const node = this.registry.get(fingerprint)
    if (node == null) return undefined
    const provider = node.host.startsWith('nomac:')
      ? 'nomac'
      : (this.pools.providerKindOf(fingerprint) ??
        this.cloudHosts.providerKindOf(fingerprint))
    return providerLabel(node.name, provider)
  }

  /** Who removes a node, when not a person: see `NodeView.managedBy`. */
  nodeManager(fingerprint: string): NodeManager | undefined {
    const node = this.registry.get(fingerprint)
    if (node == null) return undefined
    if (node.host === IN_PROCESS) return 'master'
    if (this.pools.owns(fingerprint)) return 'pool'
    if (this.cloudHosts.providerKindOf(fingerprint) != null) return 'cloud'
    return undefined
  }

  /** The Apple ID's sign-in, while a person must see to it. */
  private appleSteps(): ChecklistItem[] {
    return masterChecklist(this.apple.status(), this.nodeStates.wantsXcode())
  }

  /** Why someone must sign the Apple ID in, for Projects & apps and the notices; undefined while no one needs to. */
  appleWarning(): string | undefined {
    return this.appleSteps()[0]?.title
  }

  /**
   * A node's last inventory summary and update state, for the nodes API. A
   * caller that asks about many nodes reads the current release once.
   */
  nodeDetails(
    fingerprint: string,
    releases: { current: string | undefined } = {
      current: this.updates.current(),
    },
    { brief = false }: { brief?: boolean } = {},
  ): Record<string, unknown> {
    const inventory = this.scheduler.inventoryOf(fingerprint)
    const update = this.updates.state(fingerprint, releases)
    const nomac = this.registry.get(fingerprint)?.host.startsWith('nomac:')
    const checklist = (inventory?.checklist ?? []).map((item) =>
      nomac === true && item.id === 'helper' ? NOMAC_HELPER : item,
    )
    const managedBy = this.nodeManager(fingerprint)
    const monitor = this.nodeMonitors.view(fingerprint)
    return {
      checklist,
      ...(monitor == null ? {} : { monitor }),
      ...(managedBy == null ? {} : { managedBy }),
      ...(brief ? {} : this.nodeStates.details(fingerprint)),
      ...(inventory == null
        ? {}
        : {
            inventory: {
              version: inventory.version,
              os: inventory.os,
              osVersion: inventory.osVersion,
              arch: inventory.arch,
              freeDisk: inventory.freeDisk,
              xcodes: inventory.xcodes ?? [],
              tools: inventory.tools,
              ...(brief || inventory.system == null
                ? {}
                : { system: inventory.system }),
              ...(inventory.helper == null ? {} : { helper: inventory.helper }),
              ...(inventory.quarantine == null
                ? {}
                : { quarantine: inventory.quarantine }),
            },
          }),
      ...(update == null ? {} : { update }),
    }
  }

  /** Runs, newest first, filtered by project, workflow, branch and status. */
  runs(
    filter: {
      project?: unknown
      workflow?: unknown
      branch?: unknown
      status?: unknown
      limit?: unknown
    } = {},
  ): unknown[] {
    const where: string[] = []
    const values: Array<string | number> = []
    if (typeof filter.project === 'string') {
      where.push('p.slug=?')
      values.push(filter.project)
    }
    for (const field of ['workflow', 'branch', 'status'] as const)
      if (typeof filter[field] === 'string') {
        where.push(`j.${field}=?`)
        values.push(filter[field])
      }
    const limit = Math.min(Math.max(Number(filter.limit ?? 50) || 50, 1), 500)
    return this.database.db
      .prepare(
        `SELECT j.id FROM jobs j JOIN projects p ON p.id=j.project_id ${where.length === 0 ? '' : `WHERE ${where.join(' AND ')}`} ORDER BY j.created DESC, j.id DESC LIMIT ${limit}`,
      )
      .all(...values)
      .map((row) => this.run(String(row.id)))
  }

  /** One run with its stages and steps. */
  run(id: string): unknown {
    const job = this.jobs.job(id)
    if (job == null) return undefined
    const row = this.database.db
      .prepare(
        'SELECT description,reason,restart_of,restart_from,actor FROM jobs WHERE id=?',
      )
      .get(id)!
    return {
      ...job,
      // Who requested it: the actor's label, a key by six characters of its
      // id at most, and as the pages name them.
      actor: shownLabel(String(row.actor)),
      requestedBy: requesterName(this.database.db, String(row.actor)),
      ...(row.description == null
        ? {}
        : { description: String(row.description) }),
      ...(row.reason == null ? {} : { reason: String(row.reason) }),
      ...(row.restart_of == null
        ? {}
        : {
            restartOf: String(row.restart_of),
            restartFrom: String(row.restart_from),
          }),
      stages: this.scheduler.stageViews(id),
      ...this.artifacts.forRun(id),
    }
  }

  /** The hourly expiry of builds and of saved artifacts past their workflow's `keep.artifactDays`. */
  expire(): { builds: number; artifacts: number } {
    const db = this.database.db
    return this.artifacts.expire((job) => {
      const row = db
        .prepare(
          'SELECT j.workflow,g.graph FROM jobs j JOIN graphs g ON g.key=j.graph_key WHERE j.id=?',
        )
        .get(job) as { workflow: string; graph: string } | undefined
      if (row == null) return undefined
      return (JSON.parse(row.graph) as Graph).workflows.find(
        (workflow) => workflow.name === row.workflow,
      )?.keep.artifactDays
    })
  }

  /** How this master reaches DigitalOcean Spaces (a fake in tests). */
  get spacesOptions(): NonNullable<MasterOptions['spaces']> {
    return this.options.spaces ?? {}
  }

  /**
   * The fingerprint of the member a word names: its current mesh name, its
   * full fingerprint, or `master`; never a node's `name`, which is a label
   * two nodes may share.
   */
  meshMemberOf(word: string): string {
    if (word === 'master' || word === this.meshCa.row()?.masterName)
      return this.identity.fingerprint
    const node = this.registry
      .list()
      .find(
        (entry) =>
          entry.host !== IN_PROCESS &&
          (entry.meshName === word || entry.fingerprint === word),
      )
    if (node != null) return node.fingerprint
    if (word === this.identity.fingerprint) return word
    throw new MeshRefusal(
      `No member has the mesh name or fingerprint ${word}`,
      404,
    )
  }

  /** Operator commands; the control socket proves ownership of the data directory. */
  controlHandlers(): Record<string, ControlHandler> {
    const actor = localOperator
    return {
      setup: async (args): Promise<unknown> => {
        const result = await createFirstAdmin(this.database, this.keys, args)
        this.options.onConfigured?.()
        return result
      },
      'settings.get': (args) =>
        this.settings.get(actor, String(args.area ?? '')),
      'settings.set': (args) =>
        this.settings.set(actor, String(args.area ?? ''), args.value),
      'keys.create': (args) => this.keys.create(actor, args),
      'keys.list': () => this.keys.list(),
      'keys.revoke': (args): null => {
        this.keys.revoke(actor, String(args.id ?? ''))
        return null
      },
      'projects.list': () => this.projects.list(),
      'projects.get': (args) => this.projects.get(String(args.slug ?? '')),
      'projects.set': (args) =>
        this.saveProject(actor, String(args.slug ?? ''), args.value),
      'projects.remove': (args): null => {
        this.projects.remove(actor, String(args.slug ?? ''))
        return null
      },
      'nodes.add': async (args): Promise<NodeRecord | ConditionerPaired> => {
        const address = String(args.address ?? '')
        // A UDM conditioner's key pairs a conditioner, not a node.
        if (isConditionerKey(args.key)) {
          allow(actor, 'nodes.change')
          return pairedAnswer(
            await this.conditioners.pair(actor, address, String(args.key)),
          )
        }
        // As over the API: a node behind a test machine pairs only through
        // a live machine the caller may reach.
        let machine: string | undefined
        try {
          machine = testMachineOf(parseAddress(address))
        } catch {
          // The pairing itself reports an address that does not parse.
        }
        if (machine != null && !this.relay.reaches(actor, machine))
          throw new Error(`No test machine ${machine}`)
        // A worker paired here takes the same defaults as over the API.
        return await this.registry.assignPaired(
          await this.registry.add(address, String(args.key ?? '')),
          {},
        )
      },
      'nodes.list': () => this.registry.list(),
      'conditioners.list': (): ConditionerView[] => {
        allowConditionerList(actor)
        return this.conditioners.list()
      },
      'conditioners.rename': (args): ConditionerView => {
        allow(actor, 'nodes.change')
        return this.conditioners.rename(
          actor,
          this.conditioners.find(String(args.conditioner ?? '')).id,
          args.name,
        )
      },
      'conditioners.remove': async (args): Promise<null> => {
        allow(actor, 'nodes.change')
        await this.conditioners.remove(
          actor,
          this.conditioners.find(String(args.conditioner ?? '')).id,
        )
        return null
      },
      'cluster.check': async () => await clusterCheck(this),
      'mesh.status': (): MeshStatus => this.mesh.status(),
      'nodes.meshName': async (args): Promise<MeshRenamePreview> =>
        await this.mesh.rename(
          actor,
          this.meshMemberOf(String(args.node ?? '')),
          args.meshName,
          args.confirm === true,
        ),
      'nodes.set': async (args): Promise<unknown> => {
        const node = this.registry
          .list()
          .find(
            (entry) =>
              entry.fingerprint === args.node || entry.name === args.node,
          )
        if (node == null) throw new Error('No such node')
        return await this.registry.assign(node.fingerprint, args.value as never)
      },
      'runs.cleanup': () => this.retention.cleanup(),
      'releases.list': () => this.releases.list(),
      'releases.add': async (args): Promise<string> => {
        const added = await this.releases.add(String(args.dir ?? ''))
        void this.updates.tick()
        return added
      },
      'releases.fetch': async (args): Promise<string> =>
        await this.fetchRelease(String(args.tag ?? '')),
      'releases.current': (args): { current: string | null } => {
        if (typeof args.version === 'string') {
          this.releases.setCurrent(args.version)
          void this.updates.tick()
        }
        return { current: this.releases.current() ?? null }
      },
      'runs.list': (args) => this.runs(args),
      'apple.status': () => this.apple.status(),
      'apple.signIn': async (args) =>
        await this.appleSignIn(actor, args.appleId, args.password),
      'apple.code': async (args) => await this.appleCode(actor, args.code),
      'apple.signOut': async (): Promise<null> => {
        await this.apple.signOut()
        return null
      },
      'runtimes.list': () => this.runtimes.list(),
      'cloud.status': () => this.pools.view(),
      'cloud.accounts.list': () => this.cloudAccounts.list(actor),
      'cloud.accounts.add': async (args) =>
        await this.cloudAccounts.add(actor, args),
      'cloud.accounts.check': async (args) =>
        await this.cloudAccounts.check(actor, String(args.id ?? '')),
      'cloud.accounts.remove': async (args): Promise<null> => {
        await this.cloudAccounts.remove(actor, String(args.id ?? ''))
        return null
      },
      'cloud.deviceFarm.get': async () => await this.deviceFarm.view(actor),
      'cloud.deviceFarm.set': async (args) =>
        await this.changeDeviceFarm(actor, args.value),
      'cloud.hosts.list': () => this.cloudHosts.list().map(hostView),
      'cloud.hosts.add': async (args) =>
        hostView(await this.cloudHosts.create(args.value)),
      'cloud.hosts.reconcile': async (args) =>
        hostView(await this.cloudHosts.reconcile(String(args.name ?? ''))),
      'cloud.hosts.remove': async (args): Promise<null> => {
        await this.cloudHosts.remove(String(args.name ?? ''), args.name)
        return null
      },
      'cloud.nodes.list': () => this.cloudHosts.list('worker').map(hostView),
      'cloud.nodes.add': async (args) =>
        hostView(await this.cloudHosts.createNode(args.value)),
      'cloud.nodes.reconcile': async (args) =>
        hostView(
          await this.cloudHosts.reconcile(String(args.name ?? ''), 'worker'),
        ),
      'cloud.nodes.remove': async (args): Promise<null> => {
        await this.cloudHosts.remove(String(args.name ?? ''), args.name, {
          role: 'worker',
        })
        return null
      },
      'nodes.remove': (args): null => {
        this.registry.remove(String(args.fingerprint ?? ''))
        return null
      },
      backup: async () => await this.backups.backup(),
      'backup.status': () => this.backups.status(),
      'people.list': () => this.people.list(actor),
      'people.add': async (args) => await this.people.create(actor, args.value),
      'people.set': async (args) =>
        await this.people.update(actor, Number(args.id), args.value),
      'people.remove': (args): null => {
        this.people.remove(actor, Number(args.id))
        return null
      },
      'groups.list': () => this.people.groups(actor),
      'groups.add': (args) => this.people.createGroup(actor, args.value),
      'groups.set': (args) =>
        this.people.updateGroup(actor, Number(args.id), args.value),
      'groups.remove': (args): null => {
        this.people.removeGroup(actor, Number(args.id))
        return null
      },
    }
  }
}
