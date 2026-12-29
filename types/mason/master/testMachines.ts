// Test machines: docs/api.md section 20.

/** A size's CPU class; `other` is a slug of none of the rest. */
export type TestMachineCpuClass =
  | 'regular'
  | 'premium-amd'
  | 'premium-intel'
  | 'cpu-optimized'
  | 'cpu-optimized-intel'
  | 'general-purpose'
  | 'memory-optimized'
  | 'storage-optimized'
  | 'gpu'
  | 'other'

/** What a provider can do for a machine: a public address, an address pair, snapshots. */
export interface TestMachineCapabilities {
  publicIp: boolean
  addressPair: boolean
  snapshot: boolean
}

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
   * A CPU class: the request resolves to the cheapest size of that class
   * meeting the minimums; any class when absent.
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

/**
 * How busy a Linux test machine is, as Mason's monitor on it last said; the
 * master reads it about every 2 minutes. The percentages are of the whole
 * machine. CPU and bandwidth are averages between two readings, so they are
 * absent on the first one and after a reboot.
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

/** A test machine as every route answers it: never a key, token or script. */
export interface TestMachine {
  id: string
  platform: { os: string; version: string; arch: string }
  cores: number
  memoryGb: number
  diskGb: number
  region: string
  /** The size it was made in: the provider's slug (a fixture entry's name). */
  size: string
  /** The size's CPU class. */
  cpuClass: TestMachineCpuClass
  /** `digitalocean <account>` or `fixture`. */
  provider: string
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
  /** The holder session (`hs_…`) it was made under: that session's end destroys it. */
  holder?: string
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
}

/** `GET /api/v2/test-machines/:id/logs?after=<seq>`: the init script's output after a chunk. */
export interface TestMachineLogs {
  state: TestMachineState
  /** At most 1000, oldest first; the next page is after the last one's `seq`. */
  chunks: Array<{ seq: number; at: number; data: string }>
  /** The script has finished or will never run, and this is the last page: no more chunks come. */
  done: boolean
}
