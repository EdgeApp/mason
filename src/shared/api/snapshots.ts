import {
  asArray,
  asNumber,
  asObject,
  asOptional,
  asString,
  asValue,
} from 'cleaners'
import {
  asTestMachineCpuClass,
  asTestMachineState,
  type TestMachineCpuClass,
  type TestMachineState,
} from './testMachines.js'

/**
 * `GET /api/v2/snapshots` (`?machine=<id>`, `?deleted=1`), master only
 * (`testMachines.lease`): every snapshot of a test machine, whoever took
 * it, newest first. Snapshots belong to the Mason instance: any caller
 * with `testMachines.lease` lists, shows and deletes every one.
 */
export const TEST_SNAPSHOTS_PATH = '/api/v2/snapshots'

/** `GET|DELETE /api/v2/snapshots/:id`: by id, or a live snapshot's name. */
export const testSnapshotPath = (snapshot: string): string =>
  `${TEST_SNAPSHOTS_PATH}/${encodeURIComponent(snapshot)}`

/** `POST /api/v2/test-machines/:id/snapshots`: takes a snapshot (202). */
export const testMachineSnapshotsPath = (machine: string): string =>
  `/api/v2/test-machines/${encodeURIComponent(machine)}/snapshots`

/**
 * `POST /api/v2/test-machines/:id/restore`: restores the machine in place
 * from a snapshot of itself (202, the machine `restoring`).
 */
export const testMachineRestorePath = (machine: string): string =>
  `/api/v2/test-machines/${encodeURIComponent(machine)}/restore`

/**
 * `POST /api/v2/snapshots/:id/regions` `{region}` (`testMachines.lease`):
 * copies an available snapshot to another region of its account (202, the
 * snapshot with the copy `running` first in `transfers`); its `regions`
 * gains the region when the copy is done.
 */
export const testSnapshotRegionsPath = (snapshot: string): string =>
  `${testSnapshotPath(snapshot)}/regions`

/** What `POST /api/v2/snapshots/:id/regions` takes. */
export interface TestSnapshotTransferRequest {
  /** A region slug of the snapshot's account, as `sfo3`. */
  region: string
}

/** A copy's state: `running` until the provider's action ends. */
export type TestSnapshotTransferState = 'running' | 'done' | 'failed'

/** One copy of a snapshot to another region. Times are milliseconds since the epoch. */
export interface TestSnapshotTransfer {
  region: string
  state: TestSnapshotTransferState
  /** Why it failed: the provider's sentence, or the master's. */
  reason?: string
  startedAt: number
  endedAt?: number
}

/** A snapshot's state. `failed`, `deleting` and `deleted` hold no name. */
export type TestSnapshotState =
  | 'creating'
  | 'available'
  | 'failed'
  | 'deleting'
  | 'deleted'

/**
 * `live` snapshots the running machine; `stop` holds it `snapshotting`,
 * powers it off, snapshots it, powers it on and resumes it.
 */
export type TestSnapshotMode = 'live' | 'stop'

/** What `POST /api/v2/test-machines/:id/snapshots` takes; every field is optional. */
export interface TestSnapshotRequest {
  /**
   * 1–60 characters of `[a-z0-9._-]`, starting with a letter or digit and
   * not with `ts-`; unique among snapshots being taken or available. The
   * default is `<machine id>-<UTC YYYYMMDDHHmm>`, with `-2`, `-3`, …
   * appended when that is taken.
   */
  name?: string
  /** 1 to 720; `testMachines.snapshotTtlHours` (168 when unset) when absent. */
  ttlHours?: number
  /** `live` when absent. */
  mode?: TestSnapshotMode
}

/** What `POST /api/v2/test-machines/:id/restore` takes. */
export interface TestRestoreRequest {
  /**
   * A snapshot of this machine, whoever took it: its id, or the name of an
   * available one.
   */
  snapshot: string
}

/**
 * A snapshot as every route answers it: never a provider id, an action id
 * or a key. Times are milliseconds since the epoch.
 */
export interface TestSnapshot {
  /** `ts-` and ten lowercase base32 characters. */
  id: string
  name: string
  /** The machine it is of; it outlives the machine. */
  machine: string
  platform: { os: string; version: string; arch: string }
  /** `digitalocean <account>`. */
  provider: string
  /** The machine's region. */
  region: string
  /** The regions machines can be made from it in, once it is available. */
  regions: string[]
  /** The machine's size slug. */
  size: string
  /** That size's CPU class. */
  cpuClass: TestMachineCpuClass
  sizeGb?: number
  /** The smallest disk a machine made from it may have. */
  minDiskGb?: number
  mode: TestSnapshotMode
  /** A stop snapshot's machine state before the hold. */
  priorState?: TestMachineState
  /** The TTL in force: the snapshot's own, else the setting's. */
  ttlHours: number
  state: TestSnapshotState
  /** Why it failed. */
  reason?: string
  /** Why it was deleted: `request` (the route) or `ttl` (the reaper). */
  deletedVia?: 'request' | 'ttl'
  /** The caller that took it, for display: `key:<id>`, `account:<id>` or `local operator`. */
  creator: string
  createdAt: number
  completedAt?: number
  /** Taking, restoring from, creating from and copying it each set this to now + its TTL. */
  expiresAt: number
  deletedAt?: number
  /** Its copies to other regions, newest first; absent when none was asked for. */
  transfers?: TestSnapshotTransfer[]
}

export const asTestSnapshotState = asValue(
  'creating',
  'available',
  'failed',
  'deleting',
  'deleted',
)

export const asTestSnapshot = asObject<TestSnapshot>({
  id: asString,
  name: asString,
  machine: asString,
  platform: asObject({ os: asString, version: asString, arch: asString }),
  provider: asString,
  region: asString,
  regions: asArray(asString),
  size: asString,
  cpuClass: asTestMachineCpuClass,
  sizeGb: asOptional(asNumber),
  minDiskGb: asOptional(asNumber),
  mode: asValue('live', 'stop'),
  priorState: asOptional(asTestMachineState),
  ttlHours: asNumber,
  state: asTestSnapshotState,
  reason: asOptional(asString),
  deletedVia: asOptional(asValue('request', 'ttl')),
  creator: asString,
  createdAt: asNumber,
  completedAt: asOptional(asNumber),
  expiresAt: asNumber,
  deletedAt: asOptional(asNumber),
  transfers: asOptional(
    asArray(
      asObject<TestSnapshotTransfer>({
        region: asString,
        state: asValue('running', 'done', 'failed'),
        reason: asOptional(asString),
        startedAt: asNumber,
        endedAt: asOptional(asNumber),
      }),
    ),
  ),
})

export const asTestSnapshots = asArray(asTestSnapshot)
