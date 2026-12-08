import {
  asArray,
  asNumber,
  asObject,
  asOptional,
  asString,
  asValue,
} from 'cleaners'

/**
 * `POST|GET /api/v2/test-storage`, master only: makes a private test Space
 * with a key scoped to it, and lists the caller's test Spaces (`?label=`
 * keeps those carrying a label, `?deleted=1` adds the recently deleted).
 */
export const TEST_STORAGE_PATH = '/api/v2/test-storage'
/** `GET|DELETE /api/v2/test-storage/:name`: one test Space. */
export const testSpacePath = (name: string): string =>
  `${TEST_STORAGE_PATH}/${encodeURIComponent(name)}`
/** `PUT /api/v2/test-storage/:name/cors`: changes or clears a test Space's CORS. */
export const testSpaceCorsPath = (name: string): string =>
  `${testSpacePath(name)}/cors`

/** A method a test Space's CORS may allow. */
export type TestSpaceCorsMethod = 'GET' | 'HEAD' | 'PUT' | 'POST' | 'DELETE'

/**
 * A test Space's CORS: one rule, so a page served from `origins` may call
 * the Space with `methods`. Applied with a full-access key, since the
 * Space's own key cannot change it.
 */
export interface TestSpaceCors {
  /** 1 to 20, each `*` or an `http(s)` origin with no path, as `https://example.com`. */
  origins: string[]
  /** 1 to 5 distinct methods. */
  methods: TestSpaceCorsMethod[]
  /** Up to 20 request headers a page may send, or `*`; `["*"]` when left out. */
  allowedHeaders?: string[]
  /** How long a browser may keep the preflight's answer: 0 to 86400 seconds, 3000 when left out. */
  maxAgeSeconds?: number
}

/**
 * The body of `PUT /api/v2/test-storage/:name/cors`: a new CORS, or
 * `{ "origins": [] }` to clear it.
 */
export type TestSpaceCorsRequest = TestSpaceCors | { origins: [] }

/** Where a test Space is in its life. */
export type TestSpaceState = 'creating' | 'ready' | 'deleting' | 'deleted'
/** Why a test Space was deleted. */
export type TestSpaceDeleteReason =
  | 'deleted'
  | 'expired'
  | 'ownerGone'
  | 'abandoned'
  | 'missing'
  | 'failedCreate'

/** The body of `POST /api/v2/test-storage`. */
export interface TestStorageRequest {
  /** A DigitalOcean Spaces region, such as `sfo3`. */
  region: string
  /** Hours until the Space is deleted: 1 to the `testStorage` area's `maxTtlHours`; its `defaultTtlHours` when left out. */
  ttlHours?: number
  /** The Space's name; `mason-ts-<16 hex>` when left out. */
  name?: string
  /** CORS for the Space, applied before the create answers. */
  cors?: TestSpaceCors
  /**
   * Up to 10 labels, each 1 to 60 letters, digits, `:`, `-` or `_`, none
   * starting with `mason-`; duplicates are dropped. Set at create only.
   */
  labels?: string[]
}

/** A test Space as the list and the read answer it: never its key. */
export interface TestSpace {
  name: string
  region: string
  /** The region's endpoint, `https://<region>.digitaloceanspaces.com`. */
  endpoint: string
  /** `https://<name>.<region>.digitaloceanspaces.com`. */
  bucketUrl: string
  /** The principal that made it: `account:<id>` or `key:<id>`. */
  owner: string
  /** The person's or the key's name when it was made. */
  ownerLabel: string
  state: TestSpaceState
  createdAt: number
  expiresAt: number
  /** Bytes stored at the last measurement. */
  bytes: number
  measuredAt?: number
  deletedAt?: number
  deleteReason?: TestSpaceDeleteReason
  /** The last teardown failure, while it is retried. */
  error?: string
  /** Its CORS, every default filled in; absent when it has none. */
  cors?: TestSpaceCors
  /** Its labels from create; `[]` when none. */
  labels: string[]
}

/** What `GET /api/v2/test-storage` answers. */
export interface TestSpaces {
  spaces: TestSpace[]
}

/** What `POST /api/v2/test-storage` answers, once: the key's secret is never shown again. */
export interface TestSpaceCreated {
  name: string
  region: string
  endpoint: string
  bucketUrl: string
  accessKeyId: string
  secretAccessKey: string
  owner: string
  createdAt: number
  expiresAt: number
  /** Its CORS, every default filled in, when the request asked for one. */
  cors?: TestSpaceCors
  /** Its labels; `[]` when the request gave none. */
  labels: string[]
}

/** The `testStorage` settings area. */
export interface TestStorageSetting {
  /** A Space's TTL when a request names none: 1 to 720 hours, 168 by default. */
  defaultTtlHours: number
  /** The longest TTL a request may ask: 1 to 720 hours, at least `defaultTtlHours`; 720 by default. */
  maxTtlHours: number
  /** How many test Spaces may be alive at once: 1 to 90, 50 by default. */
  maxSpaces: number
  /** The DigitalOcean cloud account Spaces are made in; the only one when unset. */
  account?: string
}

export const asTestSpaceState = asValue(
  'creating',
  'ready',
  'deleting',
  'deleted',
)
export const asTestSpaceDeleteReason = asValue(
  'deleted',
  'expired',
  'ownerGone',
  'abandoned',
  'missing',
  'failedCreate',
)

export const asTestSpaceCors = asObject<TestSpaceCors>({
  origins: asArray(asString),
  methods: asArray(asValue('GET', 'HEAD', 'PUT', 'POST', 'DELETE')),
  allowedHeaders: asOptional(asArray(asString)),
  maxAgeSeconds: asOptional(asNumber),
})

export const asTestSpace = asObject<TestSpace>({
  name: asString,
  region: asString,
  endpoint: asString,
  bucketUrl: asString,
  owner: asString,
  ownerLabel: asString,
  state: asTestSpaceState,
  createdAt: asNumber,
  expiresAt: asNumber,
  bytes: asNumber,
  measuredAt: asOptional(asNumber),
  deletedAt: asOptional(asNumber),
  deleteReason: asOptional(asTestSpaceDeleteReason),
  error: asOptional(asString),
  cors: asOptional(asTestSpaceCors),
  labels: asOptional(asArray(asString), []),
})

export const asTestSpaces = asObject<TestSpaces>({
  spaces: asArray(asTestSpace),
})

export const asTestSpaceCreated = asObject<TestSpaceCreated>({
  name: asString,
  region: asString,
  endpoint: asString,
  bucketUrl: asString,
  accessKeyId: asString,
  secretAccessKey: asString,
  owner: asString,
  createdAt: asNumber,
  expiresAt: asNumber,
  cors: asOptional(asTestSpaceCors),
  labels: asOptional(asArray(asString), []),
})
