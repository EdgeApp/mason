import {
  asArray,
  asBoolean,
  asEither,
  asNull,
  asNumber,
  asObject,
  asOptional,
  asString,
  asUnknown,
  asValue,
} from 'cleaners'
import { asRecord } from './runs.js'
import {
  asLoadPoint,
  asTestMachineMonitor,
  type LoadPoint,
  type TestMachineMonitor,
} from './testMachines.js'

/** `GET /api/v2/nodes`, master only: every node, with what it is doing. */
export const NODES_PATH = '/api/v2/nodes'
/** `GET /api/v2/cloud/budget`, master only: the monthly budget and its notice. */
export const CLOUD_BUDGET_PATH = '/api/v2/cloud/budget'
/** `GET /api/v2/cloud/accounts/:id/domains`, master only: a DigitalOcean account's DNS domains. */
export const cloudDomainsPath = (id: string): string =>
  `/api/v2/cloud/accounts/${encodeURIComponent(id)}/domains`
/** `GET /api/v2/apple/signing`, master only: what Settings → Apple shows. */
export const APPLE_SIGNING_PATH = '/api/v2/apple/signing'
/** `GET /api/v2/groups/:id`, master only. */
export const groupPath = (id: number): string => `/api/v2/groups/${id}`
/** `GET /api/v2/apps`, master only: every app, for a group's picker. */
export const APPS_PATH = '/api/v2/apps'
/** `GET /api/v2/projects/:slug/secrets/backups`, master only. */
export const secretsBackupsPath = (slug: string): string =>
  `/api/v2/projects/${encodeURIComponent(slug)}/secrets/backups`

/** A paired node, as the Nodes page lists it. */
export interface NodeView {
  id: number
  fingerprint: string
  role: 'worker' | 'host'
  host: string
  port: number
  name: string
  type: string
  labels: string[]
  slots: number
  workspaceRoots: string[]
  version: string
  addedAt: number
  lastSeen?: number
  connected: boolean
  /** A worker: idle, busy or offline; a host: idle while connected, else offline. */
  status: 'idle' | 'busy' | 'offline'
  /** The stage it runs now: `<run id> <stage>`. */
  stage?: string
  /** What it must still have done; each item as the master checks it. */
  checklist: unknown[]
  /** What it reported of itself. */
  inventory?: unknown
  /** Its name in the cluster mesh; null until it has one, and for the in-process worker. */
  meshName?: string | null
  /** Its engine's mesh port, as it reported it; null until it does. */
  meshPort?: number | null
  /** The devices its configuration shares (Test devices). */
  sharedDevices?: number
  /**
   * Who removes it, when not a person: the master's own worker (`master`),
   * a cloud pool that retires its machine (`pool`), or Cloud, which made it
   * (`cloud`).
   */
  managedBy?: NodeManager
  /** How busy it is, as it last said; absent while it is offline, has yet to say, or runs a Mason that does not. */
  monitor?: TestMachineMonitor
  /** Its readings of the last hour, oldest first, when the read asked for them. */
  history?: LoadPoint[]
}

/** Who removes a node a person may not remove from the Nodes page. */
export type NodeManager = 'master' | 'pool' | 'cloud'

/** One account's (or every account's) Device Farm use this month. */
export interface DeviceFarmMonth {
  /** Dollars: closed sessions at their price, running ones for their minutes so far. */
  dollars: number
  minutes: number
  sessions: number
  /** Sessions still running. */
  running: number
}

/** What cloud spend is for, in the order it is shown. */
export const SPEND_CATEGORIES = [
  'buildPools',
  'browserPools',
  'testMachines',
  'testStorage',
  'deviceFarm',
] as const
export type SpendCategory = (typeof SPEND_CATEGORIES)[number]

/** One category of an account's month: what it cost, and what makes it up. */
export interface CategorySpend {
  dollars: number
  /**
   * What cost the most, largest first, eight at most: pools and Spaces by
   * name, test machines by who made them, `VM snapshots` and `Phone
   * sessions` as one line each.
   */
  items: Array<{ name: string; dollars: number }>
  /** The rest, when there are more than eight. */
  more?: { count: number; dollars: number }
}

/** What one cloud account was charged this month. */
export interface AccountSpend {
  total: number
  /** The categories with spend. */
  categories: Partial<Record<SpendCategory, CategorySpend>>
}

/** What `GET /api/v2/cloud/budget` answers. */
export interface CloudBudget {
  /** Dollars a month the pools, test machines, test storage and Device Farm may spend together. */
  monthly: number
  /** Why pools stop growing, once they near or pass the budget. */
  notice?: string
  /**
   * Dollars spent this month across pools, test machines and their
   * snapshots, test storage, and Device Farm.
   */
  spent?: number
  /** The pools' share of `spent`: their machines and snapshots. */
  pools?: number
  /** The test machines' share of `spent`, their snapshots' storage included. */
  testMachines?: number
  /** Test storage's share of `spent`: its Spaces' stored bytes. */
  testStorage?: number
  /**
   * Dollars creates have reserved and not yet written as their own rows
   * (a test machine's first hour, two minutes); absent while none is held.
   */
  pending?: number
  /**
   * This month's dollars for the address pool's unassigned reserved IPs,
   * outside `spent` and the budget.
   */
  addressPairs?: number
  /**
   * `spent` less `pending`, by the ID of the cloud account charged; only
   * accounts with spend, a removed one included. VM hosts cost nothing. An
   * older master does not answer it.
   */
  byAccount?: Record<string, AccountSpend>
  /** This month's Device Farm share, in all and by `aws` account. */
  deviceFarm?: DeviceFarmMonth & {
    /** The `aws` account Device Farm launches phones in, while it is on. */
    account?: string
    byAccount: Record<
      string,
      DeviceFarmMonth & {
        /** The account's own monthly Device Farm cap; null: none. */
        monthlyBudget: number | null
      }
    >
  }
}

/** What Settings → Apple shows. */
export interface AppleSigning {
  signedIn: boolean
  appleId?: string
  /** The Apple ID waits for its two-factor code. */
  needsCode: boolean
  notice?: string
  /** With the Apple ID signed in: its teams, or why they could not be read. */
  setup?: {
    keyName: string
    /** `connect` false: App Store Connect does not list the team to the Apple ID. */
    teams: Array<{ id: string; name: string; connect?: boolean }>
    /** Teams with a stored key: the key, and the distribution certificate held. */
    configured: Array<{
      id: string
      name: string
      keyId: string
      certificate?: { name: string; expiresAt: number }
    }>
    error?: string
  }
  /** Why each team's last setup failed, by team ID (`''` when its teams could not be read). */
  failures: Record<string, string>
  /** Teams being set up now. */
  settingUp: string[]
  /** Teams disconnected from this master: no device is registered with them, and nothing is made at Apple. */
  disconnected: string[]
  /** How people know each disconnected team, signed in or not: its name and ID, or the ID alone. */
  disconnectedLabels?: Record<string, string>
}

/** What `GET /api/v2/groups/:id` answers. */
export interface GroupDetail {
  id: number
  name: string
  apps: Array<{ id: number; slug: string }>
  /** Its members' account ids. */
  members: number[]
  createdAt: number
}

/** An app as `GET /api/v2/apps` lists it, also one no project owns. */
export interface AppItem {
  id: number
  name: string
  slug: string
  enabled: boolean
}

/** What `GET /api/v2/projects/:slug/secrets/backups` answers. */
export interface SecretsBackups {
  /** Secrets are only kept once backups are configured. */
  backupsConfigured: boolean
}

export const asNodeView = asObject<NodeView>({
  id: asNumber,
  fingerprint: asString,
  role: asValue('worker', 'host'),
  host: asString,
  port: asNumber,
  name: asString,
  type: asString,
  labels: asArray(asString),
  slots: asNumber,
  workspaceRoots: asArray(asString),
  version: asString,
  addedAt: asNumber,
  lastSeen: asOptional(asNumber),
  connected: asBoolean,
  status: asValue('idle', 'busy', 'offline'),
  stage: asOptional(asString),
  checklist: asArray(asUnknown),
  inventory: asUnknown,
  meshName: asOptional(asString),
  meshPort: asOptional(asNumber),
  sharedDevices: asOptional(asNumber),
  managedBy: asOptional(asValue('master', 'pool', 'cloud')),
  monitor: asOptional(asTestMachineMonitor),
  history: asOptional(asArray(asLoadPoint)),
})
export const asNodeViews = asArray(asNodeView)

const deviceFarmMonthShape = {
  dollars: asNumber,
  minutes: asNumber,
  sessions: asNumber,
  running: asNumber,
}
export const asDeviceFarmMonth = asObject<DeviceFarmMonth>(deviceFarmMonthShape)

const asCategorySpend = asObject<CategorySpend>({
  dollars: asNumber,
  items: asArray(asObject({ name: asString, dollars: asNumber })),
  more: asOptional(asObject({ count: asNumber, dollars: asNumber })),
})
const asAccountSpend = asObject<AccountSpend>({
  total: asNumber,
  categories: asObject({
    buildPools: asOptional(asCategorySpend),
    browserPools: asOptional(asCategorySpend),
    testMachines: asOptional(asCategorySpend),
    testStorage: asOptional(asCategorySpend),
    deviceFarm: asOptional(asCategorySpend),
  }),
})

export const asCloudBudget = asObject<CloudBudget>({
  monthly: asNumber,
  notice: asOptional(asString),
  spent: asOptional(asNumber),
  pools: asOptional(asNumber),
  testMachines: asOptional(asNumber),
  testStorage: asOptional(asNumber),
  pending: asOptional(asNumber),
  addressPairs: asOptional(asNumber),
  byAccount: asOptional(asRecord(asAccountSpend)),
  deviceFarm: asOptional(
    asObject({
      ...deviceFarmMonthShape,
      account: asOptional(asString),
      byAccount: asRecord(
        asObject({
          ...deviceFarmMonthShape,
          monthlyBudget: asEither(asNumber, asNull),
        }),
      ),
    }),
  ),
})

export const asCloudDomains = asArray(asString)

export const asAppleSigning = asObject<AppleSigning>({
  signedIn: asBoolean,
  appleId: asOptional(asString),
  needsCode: asBoolean,
  notice: asOptional(asString),
  setup: asOptional(
    asObject({
      keyName: asString,
      teams: asArray(
        asObject({
          id: asString,
          name: asString,
          connect: asOptional(asBoolean),
        }),
      ),
      configured: asArray(
        asObject({
          id: asString,
          name: asString,
          keyId: asString,
          certificate: asOptional(
            asObject({ name: asString, expiresAt: asNumber }),
          ),
        }),
      ),
      error: asOptional(asString),
    }),
  ),
  failures: asRecord(asString),
  settingUp: asArray(asString),
  disconnected: asArray(asString),
  disconnectedLabels: asOptional(asObject(asString)),
})

export const asGroupDetail = asObject<GroupDetail>({
  id: asNumber,
  name: asString,
  apps: asArray(asObject({ id: asNumber, slug: asString })),
  members: asArray(asNumber),
  createdAt: asNumber,
})

export const asAppItems = asArray(
  asObject<AppItem>({
    id: asNumber,
    name: asString,
    slug: asString,
    enabled: asBoolean,
  }),
)

export const asSecretsBackups = asObject<SecretsBackups>({
  backupsConfigured: asBoolean,
})
