import {
  asArray,
  asBoolean,
  asEither,
  asNull,
  asNumber,
  asObject,
  asOptional,
  asString,
  asTuple,
  asValue,
} from 'cleaners'

/**
 * `GET /api/v2/test-machines/platforms`, master only (`testMachines.lease`):
 * every platform the test-machine providers offer. With
 * `?request=<os>@<range>` and the minimums and flags below it also answers
 * the request's resolution, or 422 when nothing satisfies it.
 */
export const TEST_MACHINE_PLATFORMS_PATH = '/api/v2/test-machines/platforms'

/** The platforms route's query: what `mason machine platforms` sends. */
export interface TestMachinePlatformsQuery {
  /** `<os>@<range>`, the range as `versions.ts` reads it; `<os>` alone is any version. */
  request?: string
  arch?: string
  lts?: boolean
  minCores?: number
  minMemoryGb?: number
  minDiskGb?: number
  publicIp?: boolean
  addressPair?: boolean
  snapshot?: boolean
  /**
   * A region slug (`sfo3`): the listing shows only the platforms offered
   * there, and the request resolves only among that region's offers.
   */
  region?: string
  /** A CPU class: the request resolves to the cheapest size of that class. */
  cpuClass?: TestMachineCpuClass
}

/**
 * The CPU classes a size can be of, as DigitalOcean's size slugs name them:
 * `regular` (shared `s-…`), `premium-amd` (`s-…-amd`), `premium-intel`
 * (`s-…-intel`), `cpu-optimized` (`c-…`, `c2-…`), `cpu-optimized-intel`
 * (those with `-intel`), `general-purpose` (`g-…`, `gd-…`),
 * `memory-optimized` (`m-…`, `m3-…`, `m6-…`), `storage-optimized`
 * (`so-…`, `so1_5-…`), `gpu` (`gpu-…`), and `other` for any other slug.
 */
export const CPU_CLASSES = [
  'regular',
  'premium-amd',
  'premium-intel',
  'cpu-optimized',
  'cpu-optimized-intel',
  'general-purpose',
  'memory-optimized',
  'storage-optimized',
  'gpu',
  'other',
] as const

export type TestMachineCpuClass = (typeof CPU_CLASSES)[number]

export const asTestMachineCpuClass = asValue(...CPU_CLASSES)

/** What a provider can do for a machine: a public address, an address pair, snapshots. */
export interface TestMachineCapabilities {
  publicIp: boolean
  addressPair: boolean
  snapshot: boolean
}

/** A platform the providers offer. */
export interface TestMachinePlatform {
  os: string
  version: string
  arch: string
  /** Ubuntu's long-term releases; absent for other systems. */
  lts?: boolean
  /** The union over the regions that offer it. */
  capabilities: TestMachineCapabilities
  /** The providers that offer it: `digitalocean <account>`, `fixture`. */
  providers: string[]
  /** The CPU classes its sizes are of, in `CPU_CLASSES` order. */
  cpuClasses: TestMachineCpuClass[]
}

/** The exact platform, provider, region and size a request resolves to. */
export interface TestMachineResolution {
  version: string
  provider: string
  region: string
  /** The tester pool that makes it; absent for the fixture provider's. */
  pool?: string
  size: string
  /** The size's CPU class. */
  cpuClass: TestMachineCpuClass
  cores: number
  memoryGb: number
  diskGb: number
  /** Dollars per hour. */
  priceHourly: number
  /** The region's. */
  capabilities: TestMachineCapabilities
}

/** A provider that did not answer this request, and why; the reason never holds a token. */
export interface TestMachineProviderFailure {
  provider: string
  account?: string
  /** The provider error's kind: `auth`, `unavailable`, `rate`, `other`, … */
  kind: string
  reason: string
}

/** What the platforms route answers. */
export interface TestMachinePlatforms {
  platforms: TestMachinePlatform[]
  /** Provider images that are not a platform: no slug, another arch, another shape. */
  skipped: number
  failed: TestMachineProviderFailure[]
  resolution?: TestMachineResolution
}

/** A 422 (nothing satisfies the request) or 502 (no provider answered). */
export interface TestMachinePlatformsRefusal {
  error: string
  failed: TestMachineProviderFailure[]
}

export const asTestMachineCapabilities = asObject<TestMachineCapabilities>({
  publicIp: asBoolean,
  addressPair: asBoolean,
  snapshot: asBoolean,
})

export const asTestMachineProviderFailure =
  asObject<TestMachineProviderFailure>({
    provider: asString,
    account: asOptional(asString),
    kind: asString,
    reason: asString,
  })

export const asTestMachinePlatforms = asObject<TestMachinePlatforms>({
  platforms: asArray(
    asObject({
      os: asString,
      version: asString,
      arch: asString,
      lts: asOptional(asBoolean),
      capabilities: asTestMachineCapabilities,
      providers: asArray(asString),
      cpuClasses: asArray(asTestMachineCpuClass),
    }),
  ),
  skipped: asNumber,
  failed: asArray(asTestMachineProviderFailure),
  resolution: asOptional(
    asObject({
      version: asString,
      provider: asString,
      region: asString,
      pool: asOptional(asString),
      size: asString,
      cpuClass: asTestMachineCpuClass,
      cores: asNumber,
      memoryGb: asNumber,
      diskGb: asNumber,
      priceHourly: asNumber,
      capabilities: asTestMachineCapabilities,
    }),
  ),
})

/**
 * The `code` of a create's 503 when every pool that fits is full: nothing
 * was made, and the same request may be sent again.
 */
export const POOLS_FULL = 'pools-full'
/** That 503's `Retry-After`. */
export const POOLS_FULL_RETRY_SECONDS = 30

/** `/api/v2/test-machines`: create (POST) and list (GET, `?all=1` for every machine). */
export const TEST_MACHINES_PATH = '/api/v2/test-machines'

/** `GET /api/v2/test-machines/spend?by=key|label|project&month=YYYY-MM&limit=<n>`. */
export const TEST_MACHINE_SPEND_PATH = '/api/v2/test-machines/spend'

/**
 * A test machine's state. `snapshotting` and `restoring` hold a machine
 * while a stop snapshot or a restore runs: no SSH session is admitted.
 */
export type TestMachineState =
  | 'creating'
  | 'initializing'
  | 'ready'
  | 'init-failed'
  | 'destroying'
  | 'destroyed'
  | 'snapshotting'
  | 'restoring'

/**
 * What `POST /api/v2/test-machines` takes. `platform` may be left out only
 * with `fromSnapshot`; given with it, it must match the snapshot's.
 */
export interface TestMachineRequest {
  platform?: {
    os: string
    /** A version range; `*` when absent. */
    version?: string
    /** `x64` when absent. */
    arch?: string
    lts?: boolean
  }
  minCores?: number
  minMemoryGb?: number
  minDiskGb?: number
  /** 5 to `testMachines.maxTtlMinutes` (10080 when unset). */
  ttlMinutes: number
  /** 1–200 characters. */
  purpose: string
  /** Up to 10, each 1–60 characters of DigitalOcean's tag rule. */
  labels?: string[]
  /** A script starting with `#!`, at most 1 MiB, run as root once the machine answers. */
  initScript?: string
  publicIp?: boolean
  addressPair?: boolean
  snapshot?: boolean
  /**
   * The region slug (`sfo3`) to make the machine in: the request resolves
   * only among that region's offers. A named pair must be in it, and a
   * snapshot must be stored in it.
   */
  region?: string
  /**
   * A CPU class (`CPU_CLASSES`): the request resolves to the cheapest size
   * of that class meeting the minimums; any class when absent.
   */
  cpuClass?: TestMachineCpuClass
  /** The address pair (its DNS name) to give the machine; implies `addressPair`. */
  addressPairName?: string
  /**
   * A free address pair carrying this label (`mason address label`) is
   * given the machine; implies `addressPair`, and cannot be given with
   * `addressPairName`.
   */
  addressPairLabel?: string
  /**
   * Makes the machine on a snapshot's disk: a snapshot id (`ts-…`), or the
   * name of a snapshot being taken or available. Its platform is the
   * snapshot's, and its region one of the snapshot's.
   */
  fromSnapshot?: string
  /**
   * How long the machine may take to pass its readiness probe once the
   * provider reports it running: 60 to `testMachines.maxReadyTimeoutSeconds`
   * (900 when unset); min(300, that cap) when absent. Past it the machine is
   * replaced, or destroyed `unready:` once its replacements are spent.
   */
  readyTimeoutSeconds?: number
  /**
   * How many times an unready machine is replaced under the same id: 0 to
   * `testMachines.maxReplaceAttempts` (2 when unset); min(2, that cap) when
   * absent.
   */
  replaceAttempts?: number
}

/**
 * How busy a Linux test machine is, as Mason's monitor on it last said, or a
 * worker or host, as it said itself; about every 2 minutes. The percentages
 * are of the whole machine. CPU and bandwidth are averages between two
 * readings, so they are absent on the first one and after a reboot.
 */
export interface TestMachineMonitor {
  /** When the machine wrote the reading. */
  at: number
  cpuPercent?: number
  /** The busiest 30 seconds of the last 2 minutes. */
  cpuPeakPercent: number
  /** The load averages over 1, 5 and 15 minutes. */
  load: number[]
  memoryUsedBytes: number
  memoryTotalBytes: number
  /** The root file system's. */
  diskUsedBytes: number
  diskTotalBytes: number
  /** Kilobits a second in. */
  receivedKbps?: number
  /** Kilobits a second out. */
  sentKbps?: number
}

/**
 * One reading of a machine's last hour: how many seconds ago it was taken,
 * then CPU and memory in percent and the kilobits a second in and out, to
 * one decimal; null for a figure the reading did not have.
 */
export type LoadPoint = [
  ageSeconds: number,
  cpuPercent: number | null,
  memoryPercent: number | null,
  receivedKbps: number | null,
  sentKbps: number | null,
]

/** A test machine as every route answers it: never a key, token or script. */
export interface TestMachine {
  id: string
  platform: { os: string; version: string; arch: string }
  cores: number
  memoryGb: number
  diskGb: number
  /** Dollars per hour, as it was made; 0 on a VM host. */
  priceHourly: number
  region: string
  /** The size it was made in: the provider's slug (a fixture entry's name). */
  size: string
  /** The size's CPU class. */
  cpuClass: TestMachineCpuClass
  /** `digitalocean <account>`, `proxmox host:<fingerprint>` or `fixture`. */
  provider: string
  /** The pool it was made in, and counts in; absent when none made it. */
  pool?: string
  capabilities: TestMachineCapabilities
  /**
   * The machine's public IPv4, also its egress address, once the provider
   * has given one; absent before that and for a machine that dials out.
   * A held pair's reserved address is `addressPair.ip`.
   */
  address?: string
  /** The address pair it holds, while it holds one. */
  addressPair?: { name: string; ip: string }
  state: TestMachineState
  /** Why it failed or was destroyed: `ttl`, `stuck`, an init failure, … */
  reason?: string
  purpose: string
  labels: string[]
  /** The caller that made it: `key:<id>`, `account:<id>` or `local operator`. */
  owner: string
  createdAt: number
  readyAt?: number
  /** The end of its TTL, or once it is up its pool's hours up when that is earlier. */
  expiresAt: number
  destroyedAt?: number
  /** The init script's SHA-256, kept after the script is deleted. */
  initSha256?: string
  initExit?: number
  /**
   * The machine's latest restore from a snapshot of itself, absent when it
   * has none. `done` means the action completed and the machine answered
   * SSH and is back in the state it was in; a failed restore also puts the
   * machine back, so its `state` alone cannot tell the two apart.
   */
  restore?: TestMachineRestore
  /** The snapshot (`ts-…`) the machine was made from, absent when none. */
  fromSnapshot?: string
  /** The latest reading of its monitor; absent before the first, and on macOS. */
  monitor?: TestMachineMonitor
  /** Why the last collection of a reading failed; `monitor` is then the one before. */
  monitorError?: string
  /** Since when it is idle: no SSH traffic, and CPU and outbound bandwidth below its pool's limits. Absent while it is not. */
  idleSince?: number
  /** When its pool retires it, if it stays idle. */
  idleEndsAt?: number
  /**
   * Which droplet of the machine this is, from 2 once an unready one was
   * replaced under the same id; absent on the first.
   */
  attempt?: number
  /** The holder session (`hs_…`) it was made under: that session's end destroys it. */
  holder?: string
}

/** A restore of a test machine in place, as the machine's answer carries it. */
export interface TestMachineRestore {
  id: number
  /** The snapshot it restores from (`ts-…`). */
  snapshot: string
  state: 'running' | 'done' | 'failed'
  /** Why it failed. */
  reason?: string
  startedAt: number
  endedAt?: number
}

/** `GET /api/v2/test-machines/:id/logs?after=<seq>`: the init script's output after a chunk. */
export interface TestMachineLogs {
  state: TestMachineState
  chunks: Array<{ seq: number; at: number; data: string }>
  /** The script has finished, or will never run: no more chunks come. */
  done: boolean
}

/** What the spend answer's rows are: who made the charge, its labels, or its project. */
export const TEST_MACHINE_SPEND_BY = ['key', 'label', 'project'] as const

export type TestMachineSpendBy = (typeof TEST_MACHINE_SPEND_BY)[number]

/**
 * One row of the spend answer: a key (an owner label), a label or a
 * project. `none` is the charges with no label or project, `pools` the
 * pools' own.
 */
export interface TestMachineSpendRow {
  key?: string
  label?: string
  project?: string
  /** Who the key is, on the eight largest rows by key: a person, and a key's name. */
  name?: string
  /** The test and pool machines, each counted once in every row that has a part of it. */
  machines: number
  /** Those machines' hours. */
  hours: number
  /** Every kind of charge. */
  dollars: number
}

/**
 * The spend answer's instance-wide line: the snapshots of test machines
 * stored in the month and their storage, billed to the Mason instance as
 * a whole, the same for every caller.
 */
export interface TestMachineSpendSnapshots {
  /** The snapshots stored: each counted once, however many regions it is copied to. */
  count: number
  /** Their storage, each region copy billed as storage of its own from when its copy was done. */
  dollars: number
  /**
   * True when the rows and `total` hold these dollars too, for whoever took
   * the snapshots: a `testMachines.manage` holder's answer, from a master
   * that counts them there.
   */
  included?: boolean
}

/** What the spend route answers. */
export interface TestMachineSpend {
  /** `YYYY-MM`, UTC. */
  month: string
  by: TestMachineSpendBy
  /** The largest first. */
  rows: TestMachineSpendRow[]
  /** The rows past `limit`, summed. */
  more?: { count: number; dollars: number }
  /** Every charge once: by label, less than the rows' sum when a charge has several. */
  total: number
  snapshots: TestMachineSpendSnapshots
  /** The kinds whose spend could not be read, left out of every figure. */
  unread?: string[]
}

export const asTestMachineState = asValue(
  'creating',
  'initializing',
  'ready',
  'init-failed',
  'destroying',
  'destroyed',
  'snapshotting',
  'restoring',
)

export const asTestMachineMonitor = asObject<TestMachineMonitor>({
  at: asNumber,
  cpuPercent: asOptional(asNumber),
  cpuPeakPercent: asNumber,
  load: asArray(asNumber),
  memoryUsedBytes: asNumber,
  memoryTotalBytes: asNumber,
  diskUsedBytes: asNumber,
  diskTotalBytes: asNumber,
  receivedKbps: asOptional(asNumber),
  sentKbps: asOptional(asNumber),
})

const asFigure = asEither(asNumber, asNull)
export const asLoadPoint = asTuple(
  asNumber,
  asFigure,
  asFigure,
  asFigure,
  asFigure,
)

export const asTestMachine = asObject<TestMachine>({
  id: asString,
  platform: asObject({ os: asString, version: asString, arch: asString }),
  cores: asNumber,
  memoryGb: asNumber,
  diskGb: asNumber,
  priceHourly: asNumber,
  region: asString,
  size: asString,
  cpuClass: asTestMachineCpuClass,
  provider: asString,
  pool: asOptional(asString),
  capabilities: asTestMachineCapabilities,
  address: asOptional(asString),
  addressPair: asOptional(asObject({ name: asString, ip: asString })),
  state: asTestMachineState,
  reason: asOptional(asString),
  purpose: asString,
  labels: asArray(asString),
  owner: asString,
  createdAt: asNumber,
  readyAt: asOptional(asNumber),
  expiresAt: asNumber,
  destroyedAt: asOptional(asNumber),
  initSha256: asOptional(asString),
  initExit: asOptional(asNumber),
  restore: asOptional(
    asObject<TestMachineRestore>({
      id: asNumber,
      snapshot: asString,
      state: asValue('running', 'done', 'failed'),
      reason: asOptional(asString),
      startedAt: asNumber,
      endedAt: asOptional(asNumber),
    }),
  ),
  fromSnapshot: asOptional(asString),
  monitor: asOptional(asTestMachineMonitor),
  monitorError: asOptional(asString),
  idleSince: asOptional(asNumber),
  idleEndsAt: asOptional(asNumber),
  attempt: asOptional(asNumber),
  holder: asOptional(asString),
})

export const asTestMachines = asArray(asTestMachine)

export const asTestMachineLogs = asObject<TestMachineLogs>({
  state: asTestMachineState,
  chunks: asArray(asObject({ seq: asNumber, at: asNumber, data: asString })),
  done: asBoolean,
})

export const asTestMachineSpend = asObject<TestMachineSpend>({
  month: asString,
  by: asValue(...TEST_MACHINE_SPEND_BY),
  rows: asArray(
    asObject({
      key: asOptional(asString),
      label: asOptional(asString),
      project: asOptional(asString),
      name: asOptional(asString),
      machines: asNumber,
      hours: asNumber,
      dollars: asNumber,
    }),
  ),
  more: asOptional(asObject({ count: asNumber, dollars: asNumber })),
  total: asNumber,
  snapshots: asObject({
    count: asNumber,
    dollars: asNumber,
    included: asOptional(asBoolean),
  }),
  unread: asOptional(asArray(asString)),
})

/**
 * `POST /api/v2/test-machines/:id/ssh-certificate`'s answer: an OpenSSH
 * user certificate for the key sent (principal: the machine id), and the
 * relay's host key to pin. Times are milliseconds since the epoch.
 */
export interface TestMachineSshCertificate {
  /** `ssh-ed25519-cert-v01@openssh.com <base64> <key id>`. */
  certificate: string
  serial: number
  validAfter: number
  validBefore: number
  /** The user to log in as: the machine id. */
  user: string
  /** The relay's host key, an OpenSSH public line. */
  relayHostKey: string
  /** Why the certificate may not outlive a restore: the CA is not backed up. */
  warning?: string
}

export const asTestMachineSshCertificate = asObject<TestMachineSshCertificate>({
  certificate: asString,
  serial: asNumber,
  validAfter: asNumber,
  validBefore: asNumber,
  user: asString,
  relayHostKey: asString,
  warning: asOptional(asString),
})
