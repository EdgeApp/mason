import {
  asArray,
  asBoolean,
  asNumber,
  asObject,
  asOptional,
  asString,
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
}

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
}

/** The exact platform, provider, region and size a request resolves to. */
export interface TestMachineResolution {
  version: string
  provider: string
  region: string
  size: string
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
    }),
  ),
  skipped: asNumber,
  failed: asArray(asTestMachineProviderFailure),
  resolution: asOptional(
    asObject({
      version: asString,
      provider: asString,
      region: asString,
      size: asString,
      cores: asNumber,
      memoryGb: asNumber,
      diskGb: asNumber,
      priceHourly: asNumber,
      capabilities: asTestMachineCapabilities,
    }),
  ),
})
