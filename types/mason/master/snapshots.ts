// Snapshots of test machines: docs/api.md section 22.

import type { TestMachineCpuClass, TestMachineState } from './testMachines.js'

/** A snapshot's state. `failed`, `deleting` and `deleted` hold no name. */
export type SnapshotState =
  | 'creating'
  | 'available'
  | 'failed'
  | 'deleting'
  | 'deleted'

/**
 * `live` snapshots the running machine; `stop` holds it `snapshotting`,
 * powers it off, snapshots it, powers it on and resumes it.
 */
export type SnapshotMode = 'live' | 'stop'

/** What `POST /api/v2/test-machines/:id/snapshots` takes; every field is optional. */
export interface SnapshotRequest {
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
  mode?: SnapshotMode
}

/** A copy's state: `running` until the provider's action ends. */
export type SnapshotTransferState = 'running' | 'done' | 'failed'

/** One copy of a snapshot to another region. Times are milliseconds since the epoch. */
export interface SnapshotTransfer {
  region: string
  state: SnapshotTransferState
  /** Why it failed: the provider's sentence, or the master's. */
  reason?: string
  startedAt: number
  endedAt?: number
}

/**
 * A snapshot as every route answers it: never a provider id, an action id
 * or a key. Times are milliseconds since the epoch.
 */
export interface Snapshot {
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
  mode: SnapshotMode
  /** A stop snapshot's machine state before the hold. */
  priorState?: TestMachineState
  /** The TTL in force: the snapshot's own, else the setting's. */
  ttlHours: number
  state: SnapshotState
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
  transfers?: SnapshotTransfer[]
}
