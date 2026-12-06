import {
  asArray,
  asBoolean,
  asNumber,
  asObject,
  asOptional,
  asString,
  asValue,
} from 'cleaners'

/** `GET|PUT /api/v2/settings/logShipping`: where the master keeps its log records. */
export const LOG_SHIPPING_SETTING_PATH = '/api/v2/settings/logShipping'
/** `GET /api/v2/logs/opensearch`: the store, the switch, the queue and the cluster's health. */
export const OPENSEARCH_STATUS_PATH = '/api/v2/logs/opensearch'
/** `POST /api/v2/logs/opensearch/check`: tries a connection without saving it. */
export const OPENSEARCH_CHECK_PATH = '/api/v2/logs/opensearch/check'
/** `GET /api/v2/logs/opensearch/options?account=<id>`: what DigitalOcean offers. */
export const OPENSEARCH_OPTIONS_PATH = '/api/v2/logs/opensearch/options'
/** `POST /api/v2/logs/opensearch/provision`: Create on DigitalOcean. */
export const OPENSEARCH_PROVISION_PATH = '/api/v2/logs/opensearch/provision'
/** `DELETE /api/v2/logs/opensearch/provisioned`: Delete cluster. */
export const OPENSEARCH_PROVISIONED_PATH = '/api/v2/logs/opensearch/provisioned'

/** A Managed OpenSearch cluster Mason created on DigitalOcean. */
export interface ProvisionedCluster {
  /** The DigitalOcean account's id in `cloudAccounts`. */
  account: string
  databaseId: string
  name: string
  region: string
  size: string
  version: string
  state: 'creating' | 'online' | 'failed'
  /** Milliseconds since the epoch. */
  createdAt: number
  /** The master's public IPv4 address the cluster's firewall trusts. */
  trustedAddress?: string
  /** `https://<host>:<port>`, once it is online. */
  url?: string
  /** Why it failed, when it did. */
  error?: string
}

/** The `logShipping` settings area. */
export interface LogShippingSetting {
  /** `local` (default): the master's own logs.sqlite; `opensearch`: the cluster below. */
  store: 'local' | 'opensearch'
  /** `https://host:port`, no user info, no path beyond `/`. */
  url?: string
  username?: string
  /** Write-only: read as `{ set: true }`; `{ keep: true }` keeps it. */
  password?: string | { set: boolean } | { keep: true }
  /** A PEM CA certificate for a cluster with a private CA, at most 16 KiB. */
  caCertificate?: string
  /** Default `mason`; the indices are `<prefix>-device-commands-*`, `-ssh-*`, `-system-*`, `-rejected-*`. */
  indexPrefix: string
  /** OpenSearch only: days records are kept, 30 to 365 (default 30). The local store keeps 30. */
  retentionDays: number
  /** The short local tail while shipping is on, MiB: 1 to 64 (default 4). */
  tailMb: number
  /** The master's send queue's bound, MiB: 64 to 65536 (default 1024). */
  queueMb: number
  /** Written by Create on DigitalOcean only. */
  provisioned?: ProvisionedCluster
  /** Only on a master started with `--test-endpoints`. */
  endpoints?: { digitalocean?: string; publicAddressUrl?: string }
}

/** The switch from the local store to OpenSearch. */
export interface SwitchStatus {
  to: 'opensearch'
  phase: 'install' | 'copy' | 'swap' | 'clear' | 'done'
  /** Records copied so far. */
  copied: number
  /** An estimate until the copy ends; then equal to `copied`. */
  total: number
  /** Milliseconds since the epoch. */
  startedAt: number
  /** The last failure of a step; it is retried. */
  error?: string
}

export type ClusterHealth = 'green' | 'yellow' | 'red'

/** The connected cluster, as Mason last read it. */
export interface OpenSearchConnectionStatus {
  /** The URL's host and port. */
  host: string
  username: string
  version?: string
  clusterName?: string
  health?: ClusterHealth
  /** Whether the cluster has Index State Management. */
  ism?: boolean
}

/** One outcome: a write to the store or a health probe. */
export interface ShippingOutcome {
  at: number
  ok: boolean
  error?: string
}

/** What `GET /api/v2/logs/opensearch` answers. */
export interface OpenSearchStatus {
  store: 'local' | 'opensearch'
  connection?: OpenSearchConnectionStatus
  switch?: SwitchStatus
  queue: {
    rows: number
    bytes: number
    boundBytes: number
    droppedSystem: number
  }
  lastWrite?: ShippingOutcome
  lastProbe?: ShippingOutcome
  /** Since when writes or probes have failed. */
  unreachableSince?: number
  /** Rows that can never be indexed (refused as malformed, or a bad id), dropped and kept in `<prefix>-rejected-*`, since the master started. */
  rejected: number
  provisioned?: ProvisionedCluster
  retentionDays: number
  /** `ism`: the cluster's policy deletes old indices; `master`: the master's hourly prune does. */
  retention: 'ism' | 'master'
  retentionMessage?: string
  /** Where `GET /api/v2/logs/system` reads. */
  systemSource: 'link' | 'opensearch'
}

/** The body of `POST /api/v2/logs/opensearch/check`. */
export interface OpenSearchCheck {
  url: string
  username: string
  password: string | { keep: true }
  caCertificate?: string
}

/** What a successful check answers. */
export interface OpenSearchCheckResult {
  ok: true
  version: string
  clusterName: string
  health: ClusterHealth
  ism: boolean
}

const asHealth = asValue('green', 'yellow', 'red')

const asOutcome = asObject<ShippingOutcome>({
  at: asNumber,
  ok: asBoolean,
  error: asOptional(asString),
})

export const asProvisionedCluster = asObject<ProvisionedCluster>({
  account: asString,
  databaseId: asString,
  name: asString,
  region: asString,
  size: asString,
  version: asString,
  state: asValue('creating', 'online', 'failed'),
  createdAt: asNumber,
  trustedAddress: asOptional(asString),
  url: asOptional(asString),
  error: asOptional(asString),
})

export const asSwitchStatus = asObject<SwitchStatus>({
  to: asValue('opensearch'),
  phase: asValue('install', 'copy', 'swap', 'clear', 'done'),
  copied: asNumber,
  total: asNumber,
  startedAt: asNumber,
  error: asOptional(asString),
})

export const asOpenSearchStatus = asObject<OpenSearchStatus>({
  store: asValue('local', 'opensearch'),
  connection: asOptional(
    asObject<OpenSearchConnectionStatus>({
      host: asString,
      username: asString,
      version: asOptional(asString),
      clusterName: asOptional(asString),
      health: asOptional(asHealth),
      ism: asOptional(asBoolean),
    }),
  ),
  switch: asOptional(asSwitchStatus),
  queue: asObject({
    rows: asNumber,
    bytes: asNumber,
    boundBytes: asNumber,
    droppedSystem: asNumber,
  }),
  lastWrite: asOptional(asOutcome),
  lastProbe: asOptional(asOutcome),
  unreachableSince: asOptional(asNumber),
  rejected: asNumber,
  provisioned: asOptional(asProvisionedCluster),
  retentionDays: asNumber,
  retention: asValue('ism', 'master'),
  retentionMessage: asOptional(asString),
  systemSource: asValue('link', 'opensearch'),
})

export const asOpenSearchCheckResult = asObject<OpenSearchCheckResult>({
  ok: asValue(true),
  version: asString,
  clusterName: asString,
  health: asHealth,
  ism: asBoolean,
})

/** What DigitalOcean offers a Managed OpenSearch cluster of one node. */
export interface OpenSearchOptions {
  account: string
  regions: string[]
  /** Major versions 2 and later, oldest first. */
  versions: string[]
  /** The one-node layout's size slugs. */
  sizes: string[]
}

/** The body of `POST /api/v2/logs/opensearch/provision`. */
export interface OpenSearchProvision {
  /** A DigitalOcean account's id in `cloudAccounts`. */
  account: string
  region: string
  size: string
  /** Default: the newest DigitalOcean lists. */
  version?: string
}

/** What `POST /api/v2/logs/opensearch/provision` answers: the cluster being created. */
export interface ProvisionStatus {
  provisioned: ProvisionedCluster
}

/** The body of `DELETE /api/v2/logs/opensearch/provisioned`. */
export interface OpenSearchDeleteCluster {
  /** The cluster's name, typed by the administrator. */
  confirm: string
}

export const asOpenSearchOptions = asObject<OpenSearchOptions>({
  account: asString,
  regions: asArray(asString),
  versions: asArray(asString),
  sizes: asArray(asString),
})

export const asProvisionStatus = asObject<ProvisionStatus>({
  provisioned: asProvisionedCluster,
})
