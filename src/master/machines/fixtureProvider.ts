import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import {
  ProviderError,
  type MachineSpec,
  type ProviderMachine,
} from '../cloud/digitalocean.js'
import {
  CPU_CLASSES,
  type TestMachineCpuClass,
} from '../../shared/api/testMachines.js'
import { isLts, REGION_SLUG } from './catalog.js'
import type {
  Capabilities,
  MachineProvider,
  PlatformCatalog,
  PlatformOffer,
} from './providers.js'

/** One pre-made machine in the fixture file. */
export interface FixtureEntry {
  name: string
  /** `{os, version, arch?}`, or `<os>@<version>`. */
  platform: { os: string; version: string; arch?: string } | string
  cores: number
  memoryGb: number
  diskGb: number
  capabilities?: Partial<Capabilities>
  reach: 'inbound' | 'outbound'
  /** Where the master dials it (inbound). */
  address?: string
  port?: number
  /** The origin an outbound machine's agent dials. */
  masterOrigin?: string
  /** Run with the user data on stdin, as cloud-init would run it. */
  bootstrap: string[]
  /** Run when the machine is destroyed, to make the entry fresh again. */
  reset?: string[]
  /** Its size's dollars an hour, so a create reserves without a cloud; default 0. */
  priceHourly?: number
  /** The region it is offered in, a slug; `fixture` when absent. */
  region?: string
  /** Its one size's CPU class, one of `CPU_CLASSES`; `regular` when absent. */
  cpuClass?: TestMachineCpuClass
  /**
   * The answers its first creates in this process fail with, in order, as
   * DigitalOcean's status would: 429 `rate`, a 5xx `unavailable`, with the
   * wait a `Retry-After` would ask for.
   */
  createFailures?: FixtureCreateFailure[]
}

/** A create the fixture provider fails as DigitalOcean would answer it. */
export interface FixtureCreateFailure {
  status: 429 | 500 | 502 | 503 | 504
  retryAfterSeconds?: number
}

const FAILURE_STATUSES = [429, 500, 502, 503, 504]

/** The region of an entry that names none; each entry is one size. */
export const FIXTURE_REGION = 'fixture'

function platformOf(entry: FixtureEntry): {
  os: string
  version: string
  arch: string
} {
  if (typeof entry.platform !== 'string')
    return { arch: 'x64', ...entry.platform }
  const [os, version] = entry.platform.split('@')
  if (os == null || version == null || os === '' || version === '')
    throw new Error(
      `Fixture machine ${entry.name}: platform is <os>@<version>, not ${entry.platform}`,
    )
  return { os, version, arch: 'x64' }
}

/** Reads and checks a fixture file: a list of entries, or `{machines: [...]}`. */
export function readFixtureFile(file: string): FixtureEntry[] {
  const parsed = JSON.parse(readFileSync(file, 'utf8')) as unknown
  const list = (
    Array.isArray(parsed) ? parsed : (parsed as { machines?: unknown }).machines
  ) as FixtureEntry[] | undefined
  if (!Array.isArray(list))
    throw new Error(`${file} is not a list of fixture machines`)
  const names = new Set<string>()
  for (const entry of list) {
    if (typeof entry?.name !== 'string' || entry.name === '')
      throw new Error(`${file}: every fixture machine has a name`)
    if (names.has(entry.name))
      throw new Error(`${file}: ${entry.name} is listed twice`)
    names.add(entry.name)
    platformOf(entry)
    if (entry.reach !== 'inbound' && entry.reach !== 'outbound')
      throw new Error(`${file}: ${entry.name}'s reach is inbound or outbound`)
    if (entry.reach === 'inbound' && typeof entry.address !== 'string')
      throw new Error(`${file}: ${entry.name} is inbound and has no address`)
    if (!Array.isArray(entry.bootstrap) || entry.bootstrap.length === 0)
      throw new Error(`${file}: ${entry.name} has no bootstrap command`)
    if (
      entry.priceHourly != null &&
      !(
        typeof entry.priceHourly === 'number' &&
        Number.isFinite(entry.priceHourly) &&
        entry.priceHourly >= 0
      )
    )
      throw new Error(
        `${file}: ${entry.name}'s priceHourly is a number of dollars`,
      )
    if (
      entry.region != null &&
      (typeof entry.region !== 'string' || !REGION_SLUG.test(entry.region))
    )
      throw new Error(
        `${file}: ${entry.name}'s region is a region slug, as fixture-a`,
      )
    if (
      entry.cpuClass != null &&
      !(CPU_CLASSES as readonly unknown[]).includes(entry.cpuClass)
    )
      throw new Error(
        `${file}: ${entry.name}'s cpuClass is one of ${CPU_CLASSES.join(', ')}`,
      )
    if (
      entry.createFailures != null &&
      !(
        Array.isArray(entry.createFailures) &&
        entry.createFailures.every(
          (failure) =>
            FAILURE_STATUSES.includes(failure?.status) &&
            (failure.retryAfterSeconds == null ||
              (typeof failure.retryAfterSeconds === 'number' &&
                Number.isFinite(failure.retryAfterSeconds) &&
                failure.retryAfterSeconds >= 0)),
        )
      )
    )
      throw new Error(
        `${file}: ${entry.name}'s createFailures are {status, retryAfterSeconds?}, status one of ${FAILURE_STATUSES.join(', ')}`,
      )
  }
  return list
}

/** Runs a command with `input` on stdin; rejects with its stderr on a non-zero exit. */
async function run(
  argv: string[],
  input: string,
  timeoutMs: number,
): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const child = spawn(argv[0]!, argv.slice(1), {
      stdio: ['pipe', 'ignore', 'pipe'],
    })
    let stderr = ''
    child.stderr.on('data', (chunk: Buffer) => {
      if (stderr.length < 4096) stderr += chunk.toString('utf8')
    })
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs)
    child.on('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
    child.on('close', (code, signal) => {
      clearTimeout(timer)
      if (code === 0) resolve()
      else
        reject(
          new Error(
            `${argv[0]} exited ${code ?? signal}${stderr.trim() === '' ? '' : `: ${stderr.trim().split('\n').pop()}`}`,
          ),
        )
    })
    child.stdin.on('error', () => undefined)
    child.stdin.end(input)
  })
}

/**
 * The test provider over pre-made machines, on a `--test-endpoints` master
 * started with `MASON_TEST_MACHINES=<file>`. Each free entry is its own
 * offer, in that entry's region and with its reach. Creating takes the
 * entry the offer names and runs its `bootstrap` with the user data on
 * stdin; destroying runs its `reset` and frees it. Price 0.
 */
export class FixtureProvider implements MachineProvider {
  readonly name = 'fixture'
  private readonly taken = new Set<string>()
  /** Creates each entry has failed, by its `createFailures`. */
  private readonly failed = new Map<string, number>()

  constructor(
    private readonly entries: FixtureEntry[],
    private readonly options: {
      /** Entries live test machines hold, from the master's rows. */
      inUse?: () => string[]
      commandTimeoutMs?: number
    } = {},
  ) {}

  private busy(): Set<string> {
    return new Set([...this.taken, ...(this.options.inUse?.() ?? [])])
  }

  private entry(name: string | undefined): FixtureEntry | undefined {
    return this.entries.find((entry) => entry.name === name)
  }

  /** The origin an outbound entry's agent dials, when the file names one. */
  masterOrigin(name: string): string | undefined {
    return this.entry(name)?.masterOrigin
  }

  platforms(): Promise<PlatformCatalog> {
    const busy = this.busy()
    const offers: PlatformOffer[] = this.entries
      .filter((entry) => !busy.has(entry.name))
      .map((entry) => {
        const platform = platformOf(entry)
        return {
          ...platform,
          ...(isLts(platform.os, platform.version) ? { lts: true } : {}),
          image: entry.name,
          region: entry.region ?? FIXTURE_REGION,
          sizes: [
            {
              slug: entry.name,
              cores: entry.cores,
              memoryGb: entry.memoryGb,
              diskGb: entry.diskGb,
              priceHourly: entry.priceHourly ?? 0,
              cpuClass: entry.cpuClass ?? 'regular',
            },
          ],
          capabilities: {
            publicIp: entry.capabilities?.publicIp === true,
            addressPair: entry.capabilities?.addressPair === true,
            snapshot: entry.capabilities?.snapshot === true,
          },
          reach: entry.reach,
          entry: entry.name,
        }
      })
    return Promise.resolve({ offers, skipped: 0 })
  }

  async create(
    spec: MachineSpec,
    offer: PlatformOffer,
  ): Promise<ProviderMachine> {
    const entry = this.entry(offer.entry)
    if (entry == null)
      throw new ProviderError(`No fixture machine ${offer.entry}`, 'missing')
    if (this.busy().has(entry.name))
      throw new ProviderError(
        `Fixture machine ${entry.name} was taken since the request resolved`,
        'capacity',
      )
    const failures = this.failed.get(entry.name) ?? 0
    const failure = entry.createFailures?.[failures]
    if (failure != null) {
      this.failed.set(entry.name, failures + 1)
      throw new ProviderError(
        `Fixture machine ${entry.name}: create answered ${failure.status}`,
        failure.status === 429 ? 'rate' : 'unavailable',
        undefined,
        failure.status,
        failure.retryAfterSeconds == null
          ? undefined
          : failure.retryAfterSeconds * 1000,
      )
    }
    this.taken.add(entry.name)
    try {
      await run(
        entry.bootstrap,
        spec.userData,
        this.options.commandTimeoutMs ?? 300_000,
      )
    } catch (error) {
      this.taken.delete(entry.name)
      throw new ProviderError(
        `Fixture machine ${entry.name}'s bootstrap failed: ${(error as Error).message}`,
        'setup',
      )
    }
    return this.machine(entry, spec.name, spec.tags)
  }

  private machine(
    entry: FixtureEntry,
    name: string,
    tags: string[],
  ): ProviderMachine {
    return {
      id: entry.name,
      name,
      status: 'active',
      tags,
      ...(entry.reach === 'inbound'
        ? { address: entry.address!, port: entry.port ?? 22 }
        : {}),
    }
  }

  get(id: string): Promise<ProviderMachine | undefined> {
    const entry = this.entry(id)
    return Promise.resolve(
      entry == null || !this.busy().has(id)
        ? undefined
        : this.machine(entry, id, []),
    )
  }

  async destroy(id: string): Promise<void> {
    const entry = this.entry(id)
    if (entry == null) return
    try {
      if (entry.reset != null)
        await run(entry.reset, '', this.options.commandTimeoutMs ?? 300_000)
    } finally {
      this.taken.delete(id)
    }
  }

  /** The price of the entry whose size `size` is (its name); 0 for any other. */
  priceHourly(size: string): Promise<number> {
    return Promise.resolve(
      this.entries.find((entry) => entry.name === size)?.priceHourly ?? 0,
    )
  }

  /** The class of the entry whose size `size` is (its name); `regular` for any other. */
  cpuClassOf(size: string): TestMachineCpuClass {
    return this.entry(size)?.cpuClass ?? 'regular'
  }

  /** The fixture's machines are never orphans: the master's rows name them all. */
  list(): Promise<ProviderMachine[]> {
    return Promise.resolve([])
  }
}

/**
 * The fixture provider a master runs: only with `--test-endpoints` and
 * `MASON_TEST_MACHINES`, read once at start.
 */
export function fixtureProviderFrom(
  testEndpoints: boolean,
  env: NodeJS.ProcessEnv,
  inUse: () => string[],
): FixtureProvider | undefined {
  const file = env.MASON_TEST_MACHINES
  if (!testEndpoints || file == null || file === '') return undefined
  return new FixtureProvider(readFixtureFile(file), { inUse })
}
