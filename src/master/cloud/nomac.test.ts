import assert from 'node:assert/strict'
import { version } from '../../version.js'
import { createHash, randomBytes } from 'node:crypto'
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import { after, before, describe, it } from 'mocha'
import { dialWire, PinMismatch } from '../../link/network.js'
import { openTunnel, type GatewayAccess } from '../../link/sshGateway.js'
import { createCertificate, certificateHash } from '../../node/certificate.js'
import { cluster, type Cluster } from '../../test/cluster.js'
import { FakeNoMac, sshKeyPair } from '../../test/fakeNoMac.js'
import { MachineFailed, ProviderError } from './digitalocean.js'
import { NoMac } from './nomac.js'
import { nomacLimits } from './pools.js'

// Runs and requests are read field by field.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any

const root = (name: string): string =>
  mkdtempSync(path.join(realpathSync(process.env.MASON_TEST_ROOT!), name))
const key = sshKeyPair()
const sshKey = (): { privateKey: string; publicKey: string } => ({
  privateKey: key.private,
  publicKey: key.public,
})
/** First-boot data with pairing material, as a pool makes it. */
const script = (pairing: {
  cert: string
  key: string
  secret: string
}): string =>
  `set -euo pipefail\ncat > ~/mason-pairing.json <<'MASON_PAIRING'\n${JSON.stringify(pairing)}\nMASON_PAIRING\n`

describe('NoMac Macs', function () {
  this.timeout(120_000)
  const fake = new FakeNoMac(root('nomac-'))
  let nomac: NoMac
  before(async () => {
    await fake.start()
    nomac = new NoMac(FakeNoMac.KEY, {
      api: fake.api,
      fetch: fake.fetch,
      sshKey,
      gatewayTls: { ca: fake.ca },
      wait: async (): Promise<void> => undefined,
    })
  })
  after(async () => {
    await fake.close()
  })

  const ready = async (id: string): Promise<Json> => {
    for (let i = 0; i < 10; i++) {
      const machine = await nomac.get(id)
      if (machine?.status === 'active') return machine
    }
    throw new Error('never active')
  }

  it('U7.1/U7.7 creates a session by its idempotency key with the master’s key and limits, and is active once its setup ran', async () => {
    const certificate = createCertificate(['mac'])
    const spec = {
      name: 'mason-0123456789-mac-1',
      region: 'nomac',
      size: 'standard',
      image: 'macos',
      tags: [],
      userData: script({
        cert: certificate.cert,
        key: certificate.key,
        secret: randomBytes(32).toString('base64url'),
      }),
      limits: { maxSeconds: 3600, idleSeconds: 900 },
    }
    const made = await nomac.create(spec)
    assert.equal(made.status, 'new')
    const created = fake.requests.find(
      (request) => request.path === '/api/v1/mac/sessions',
    )!
    assert.equal(created.key, 'mason-0123456789-mac-1')
    assert.deepEqual(created.body, {
      public_key: key.public,
      profile: 'standard',
      limits: {
        max_duration_seconds: 3600,
        idle_timeout_seconds: 900,
        spend_cap_microunits: '880000',
      },
      access: { prompts: 'auto' },
    })
    // A repeat with the same key is the same session.
    assert.equal((await nomac.create(spec)).id, made.id)
    assert.equal((await nomac.get(made.id))!.status, 'new')
    const machine = await ready(made.id)
    assert.equal(machine.address, `nomac:${made.id}`)
    assert.equal(machine.port, 9310)
    const job = fake.requests.find((request) => request.path.endsWith('/jobs'))!
    assert.equal(job.key, `mason-setup-${made.id}`)
    assert.deepEqual((job.body as Json).argv.slice(0, 2), ['/bin/bash', '-lc'])
    // U7.6: the link's TLS over the gateway's forward, pinned to the Mac's certificate.
    const { exporter } = await dialWire(
      { host: `nomac:${made.id}`, port: 9310 },
      certificateHash(certificate.cert),
      10_000,
      async () => await nomac.tunnel(made.id, 9310),
    )
    assert.equal(exporter.length, 32)
    await assert.rejects(
      dialWire(
        { host: `nomac:${made.id}`, port: 9310 },
        certificateHash(createCertificate(['other']).cert),
        10_000,
        async () => await nomac.tunnel(made.id, 9310),
      ),
      PinMismatch,
    )
    // U7.5: each tunnel asks for a fresh gateway token.
    assert.equal(
      fake.requests.filter((request) => request.path.endsWith('/access'))
        .length,
      2,
    )
    assert.equal(await nomac.get('ses_none'), undefined)
    assert.deepEqual(await nomac.list(), [])
    assert.equal(await nomac.priceHourly(), 0.8)
    assert.deepEqual(
      [...(await nomac.sizeFacts())],
      [['standard', { priceHourly: 0.8 }]],
    )
  })

  it('U7.7 a failing setup is an error naming its exit code', async () => {
    const made = await nomac.create({
      name: 'mason-0123456789-mac-2',
      region: 'nomac',
      size: 'standard',
      image: 'macos',
      tags: [],
      userData: script({ cert: 'x', key: 'y', secret: 'z' }),
    })
    fake.failSetup = 2
    await assert.rejects(
      (async (): Promise<void> => {
        for (let i = 0; i < 10; i++) await nomac.get(made.id)
      })(),
      (error: unknown) =>
        error instanceof ProviderError &&
        error.kind === 'setup' &&
        /ended with exit code 2: Downloading install.sh: no such release/.test(
          error.message,
        ),
    )
  })

  it('U7.2 no credit is a quota failure that says to add some; a refused key is auth', async () => {
    fake.credit = 0
    await assert.rejects(
      nomac.create({
        name: 'k',
        region: '',
        size: '',
        image: '',
        tags: [],
        userData: '',
      }),
      (error: unknown) =>
        error instanceof ProviderError &&
        error.kind === 'quota' &&
        /add credit to the NoMac account/.test(error.message),
    )
    fake.credit = 10_000_000
    const wrong = new NoMac('nmk_' + 'x'.repeat(40), {
      api: fake.api,
      fetch: fake.fetch,
      sshKey,
    })
    await assert.rejects(
      wrong.priceHourly(),
      (error: unknown) =>
        error instanceof ProviderError && error.kind === 'auth',
    )
    const away = new NoMac(FakeNoMac.KEY, {
      api: 'https://127.0.0.1:1/api/v1',
      sshKey,
    })
    await assert.rejects(
      away.list().then(() => away.priceHourly()),
      (error: unknown) =>
        error instanceof ProviderError && error.kind === 'unavailable',
    )
  })

  it('U7.3 destroy waits for cleanup; NoMac keeps no snapshots', async () => {
    const [session] = [...fake.sessions.values()]
    await nomac.destroy(session!.id)
    assert.equal(session!.cleanup_confirmed, true)
    // A master that ends leaves the wait to its next start.
    const ending = new NoMac(FakeNoMac.KEY, {
      api: fake.api,
      fetch: fake.fetch,
      sshKey,
      ending: (): boolean => true,
    })
    session!.cleanup_confirmed = undefined
    fake.cleaning = true
    await assert.rejects(
      ending.destroy(session!.id),
      (error: unknown) =>
        error instanceof ProviderError &&
        error.kind === 'unavailable' &&
        /is stopping as the master ends/.test(error.message),
    )
    fake.cleaning = false
    await ending.destroy(session!.id)
    // Gone already is fine.
    await nomac.destroy('ses_none')
    await assert.rejects(nomac.snapshot(), /NoMac Macs are not snapshotted/)
    assert.deepEqual(await nomac.snapshots(), [])
    assert.equal(await nomac.hasSnapshot(), false)
    await nomac.deleteSnapshot()
    await nomac.powerOff()
    await nomac.firewall()
    assert.equal(nomac.supportsSnapshots, false)
  })

  const spec = (name: string): Json => ({
    name,
    region: 'nomac',
    size: 'standard',
    image: 'macos',
    tags: [],
    userData: '',
  })
  /** The starts asked for since a request: each one's key, and what it says of drives and `parallel`. */
  const starts = (from: number): Json[] =>
    fake.requests
      .slice(from)
      .filter(
        (request) =>
          request.method === 'POST' && request.path === '/api/v1/mac/sessions',
      )
      .map((request) => ({
        key: request.key,
        access: (request.body as Json).access,
        ...('parallel' in (request.body as Json) ? { parallel: true } : {}),
      }))
  const access = { prompts: 'auto' }
  const capacity =
    (code: string) =>
    (error: unknown): boolean =>
      error instanceof ProviderError &&
      error.kind === 'capacity' &&
      error.code === code

  it('U5 each start up to the account’s limit is one request, and one past it is one request and a capacity failure', async () => {
    for (const session of fake.sessions.values()) session.state = 'stopped'
    try {
      for (const most of [1, 2, 3]) {
        fake.most = most
        const made: string[] = []
        const from = fake.requests.length
        for (let i = 1; i <= most; i++)
          made.push((await nomac.create(spec(`most-${most}-${i}`))).id)
        await assert.rejects(
          nomac.create(spec(`most-${most}-over`)),
          capacity('session_limit_reached'),
        )
        assert.deepEqual(
          starts(from),
          [...made.map((_, i) => `${i + 1}`), 'over'].map((end) => ({
            key: `most-${most}-${end}`,
            access,
          })),
        )
        for (const id of made) await nomac.destroy(id)
      }
    } finally {
      fake.most = undefined
    }
  })

  it('U5 with no drive to be had a Mac starts without one, and too many waiting starts are a capacity failure', async () => {
    const first = await nomac.create(spec('drive-1'))
    fake.drivesSpent = true
    try {
      const from = fake.requests.length
      const second = await nomac.create(spec('drive-2'))
      assert.equal(fake.sessions.get(second.id)!.drive, 'none')
      assert.deepEqual(starts(from), [
        { key: 'drive-2', access },
        { key: 'drive-2-no-drive', access: { ...access, drive: 'none' } },
      ])
      // Asked again, as after a lost answer, it is the same Mac.
      assert.equal((await nomac.create(spec('drive-2'))).id, second.id)
      await nomac.destroy(second.id)
      fake.refuse = 'queue_full'
      await assert.rejects(
        nomac.create(spec('drive-3')),
        capacity('queue_full'),
      )
    } finally {
      fake.drivesSpent = false
      fake.refuse = undefined
    }
    const session = fake.sessions.get(first.id)!
    session.state = 'failed'
    session.failure_code = 'queue_expired'
    await assert.rejects(
      nomac.get(first.id),
      (error: unknown) =>
        error instanceof MachineFailed && error.kind === 'capacity',
    )
  })

  it('U7.9 a start whose answer was lost is asked again with the same key, and makes one Mac; a session NoMac failed is a capacity failure', async () => {
    const before = fake.sessions.size
    const from = fake.requests.length
    fake.loseNextStart = true
    const made = await nomac.create(spec('lost-1'))
    assert.equal(fake.sessions.size, before + 1)
    assert.deepEqual(
      fake.requests
        .slice(from)
        .filter((request) => request.method === 'POST')
        .map((request) => request.key),
      ['lost-1', 'lost-1'],
    )
    const session = fake.sessions.get(made.id)!
    session.state = 'failed'
    session.failure_code = 'capacity_unavailable'
    await assert.rejects(
      nomac.get(made.id),
      (error: unknown) =>
        error instanceof MachineFailed &&
        error.kind === 'capacity' &&
        error.code === 'capacity_unavailable',
    )
    session.state = 'stopped'
  })

  it('U7.9 a start’s spend cap is its hours at NoMac’s price and a tenth more; a price not read leaves the last, and none known leaves NoMac’s own cap', async () => {
    const client = (): NoMac =>
      new NoMac(FakeNoMac.KEY, {
        api: fake.api,
        fetch: fake.fetch,
        sshKey,
        // The price moves between two tries of one start.
        wait: async (): Promise<void> => {
          fake.price = '1200000'
          await Promise.resolve()
        },
      })
    const capped = async (
      by: NoMac,
      name: string,
      hours?: number,
    ): Promise<unknown> => {
      const made = await by.create({
        ...spec(name),
        ...(hours == null ? {} : { limits: { maxSeconds: hours * 3600 } }),
      })
      const session = fake.sessions.get(made.id)!
      session.state = 'stopped'
      return session.limits.spend_cap_microunits
    }
    const one = client()
    try {
      fake.price = '900000'
      assert.equal(await capped(one, 'cap-8', 8), '7920000')
      assert.equal(await capped(one, 'cap-1', 1), '990000')
      assert.equal(await capped(one, 'cap-none'), undefined)
      // A new price counts from the next start on.
      fake.price = '1500000'
      assert.equal(await capped(one, 'cap-dearer', 8), '13200000')
      fake.failCredits = 503
      assert.equal(await capped(one, 'cap-away', 8), '13200000')
      assert.equal(await capped(client(), 'cap-never', 8), undefined)
      fake.failCredits = undefined
      for (const wrong of [undefined, '0', 'many']) {
        fake.price = wrong
        assert.equal(await capped(one, `cap-last-${wrong}`, 8), '13200000')
        assert.equal(await capped(client(), `cap-${wrong}`, 8), undefined)
      }
      // A start asked again has the same cap, whatever the price does.
      fake.price = '900000'
      const from = fake.requests.length
      fake.loseNextStart = true
      assert.equal(await capped(one, 'cap-lost', 8), '7920000')
      const starts = fake.requests
        .slice(from)
        .filter((request) => request.path.endsWith('/mac/sessions'))
      assert.equal(starts.length, 2)
      assert.deepEqual(starts[1]!.body, starts[0]!.body)
      assert.equal(fake.price, '1200000')
    } finally {
      fake.price = '800000'
      fake.failCredits = undefined
    }
  })

  it('U7.5 the gateway client accepts only the host key /access reported', async () => {
    const session = await nomac.create({
      name: 'mason-0123456789-mac-3',
      region: 'nomac',
      size: 'standard',
      image: 'macos',
      tags: [],
      userData: script({
        ...createCertificate(['mac']),
        secret: randomBytes(32).toString('base64url'),
      }),
    })
    await ready(session.id)
    const access = (await (
      await fake.fetch(`${fake.api}/mac/sessions/${session.id}/access`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${FakeNoMac.KEY}` },
      })
    ).json()) as GatewayAccess
    const other = sshKeyPair()
    await assert.rejects(
      openTunnel({
        sessionId: session.id,
        access: { ...access, ssh: { ...access.ssh, host_key: other.public } },
        privateKey: key.private,
        port: 9310,
        tls: { ca: fake.ca },
      }),
    )
    await assert.rejects(
      openTunnel({
        sessionId: 'ses_else',
        access,
        privateKey: key.private,
        port: 9310,
      }),
      /another session/,
    )
    await assert.rejects(
      openTunnel({
        sessionId: session.id,
        access: { ...access, gateway: 'http://127.0.0.1:1' },
        privateKey: key.private,
        port: 9310,
      }),
      /must be an HTTPS origin/,
    )
    await assert.rejects(
      openTunnel({
        sessionId: session.id,
        access: { ...access, token: 'wrong' },
        privateKey: key.private,
        port: 9310,
        tls: { ca: fake.ca },
      }),
      /refused the tunnel \(HTTP 401\)/,
    )
    await nomac.destroy(session.id)
  })
})

describe('NoMac session limits', function () {
  it('U7.4 a session stops idle ten minutes after the pool retires its Mac, and never asks NoMac for more than an hour idle or eight hours', () => {
    assert.deepEqual(nomacLimits({ maxHoursPerNode: 2, ttlMinutes: 5 }), {
      maxSeconds: 2 * 3600,
      idleSeconds: 15 * 60,
    })
    assert.deepEqual(nomacLimits({ maxHoursPerNode: 8, ttlMinutes: 60 }), {
      maxSeconds: 8 * 3600,
      idleSeconds: 3600,
    })
    assert.deepEqual(
      nomacLimits({ maxHoursPerNode: 24, ttlMinutes: 24 * 60 }),
      {
        maxSeconds: 8 * 3600,
        idleSeconds: 3600,
      },
    )
  })
})

describe('A NoMac pool', function () {
  this.timeout(180_000)
  let c: Cluster
  let fake: FakeNoMac
  let offset = 0
  /** While this file is there, a build goes on. */
  let gate: string
  let repo: ReturnType<Cluster['repo']>
  let commits = 0

  before(async () => {
    const dir = root('nomac-pool-')
    gate = path.join(dir, 'gate')
    fake = new FakeNoMac(dir)
    await fake.start()
    c = await cluster(path.join(dir, 'cluster'), {
      workers: [],
      masterOptions: {
        now: () => Date.now() + offset,
        cloud: {
          publicAddress: async () => '203.0.113.7',
          // The master's GitHub release, without the network.
          github: () => ({ repository: 'EdgeApp/mason', version }),
          releaseAssets: async () => [
            `mason-${version}-darwin-arm64.tar.gz`,
            'install.sh',
          ],
          tickMs: 200,
          pairTimeoutMs: 60_000,
          nomac: {
            api: fake.api,
            fetch: fake.fetch,
            gatewayTls: { ca: fake.ca },
            wait: async () => undefined,
          },
        },
      },
    })
    const master = c.master.master!
    // The master's NoMac key, made before it needs one, as one ssh2 reads.
    const pair = sshKeyPair()
    master.database.db
      .prepare(
        "INSERT INTO meta(key,value) VALUES('nomac_ssh_key',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
      )
      .run(JSON.stringify({ privateKey: pair.private, publicKey: pair.public }))
    await master.settings.set({ role: 'admin', label: 'paul' }, 'host', {
      origin: 'https://builds.example.test',
    })
    const release = path.join(dir, 'release')
    mkdirSync(release)
    const files: Record<string, string> = {
      'install.sh': '#!/bin/bash\n',
      'mason-0.3.0-linux-x64.tar.gz': 'tarball',
      'mason-0.3.0-darwin-arm64.tar.gz': 'tarball',
    }
    for (const [name, text] of Object.entries(files))
      writeFileSync(path.join(release, name), text)
    writeFileSync(
      path.join(release, 'SHA256SUMS'),
      Object.entries(files)
        .map(
          ([name, text]) =>
            `${createHash('sha256').update(text).digest('hex')}  ${name}`,
        )
        .join('\n') + '\n',
    )
    await master.releases.add(release)
    master.releases.setCurrent('0.3.0')
    await master.settings.set(
      { role: 'admin', label: 'paul' },
      'cloudAccounts',
      {
        accounts: [
          { id: 'mac', name: 'NoMac', provider: 'nomac', key: FakeNoMac.KEY },
        ],
      },
    )
    repo = c.repo('fixtures/nomac')
    repo.commit({
      'Masonfile.ts': `
import type { Setup, Stage } from '@mason/types'

export function setup(m: Setup) {
  m.apiVersion(1)
  m.stage('build', { on: 'mac', run: build })
}
export async function build(ctx: Stage) {
  const { existsSync } = await import('node:fs')
  while (existsSync(${JSON.stringify(gate)}))
    await new Promise((resolve) => setTimeout(resolve, 100))
  return { node: ctx.node.name }
}
`,
    })
    master.saveProject({ role: 'admin', label: 'paul' }, 'nomac', {
      repository: repo.url,
      rules: [{ pattern: '*', mode: 'request' }],
    })
  })
  after(async () => {
    await c?.close()
    await fake?.close()
  })

  it('U7.4 a NoMac pool runs up to as many Macs at once as its account does, for at most eight hours each, in NoMac’s profile', async () => {
    const settings = c.master.master!.settings
    fake.most = 2
    await c.api('POST', '/api/v2/cloud/accounts/mac/check', {})
    const pool = (extra: Json = {}): Json => ({
      name: 'mac',
      type: 'mac',
      account: 'mac',
      ttlMinutes: 5,
      ...extra,
    })
    await assert.rejects(
      settings.set({ role: 'admin', label: 'paul' }, 'cloud', {
        pools: [pool({ maxNodes: 3 })],
      }),
      /pool.maxNodes is a whole number from 1 to 2/,
    )
    const two = await settings.set({ role: 'admin', label: 'paul' }, 'cloud', {
      pools: [pool({ maxNodes: 2 })],
    })
    assert.equal((two.pools as Json[])[0].maxNodes, 2)
    await assert.rejects(
      settings.set({ role: 'admin', label: 'paul' }, 'cloud', {
        pools: [pool({ maxHoursPerNode: 9 })],
      }),
      /pool.maxHoursPerNode is a whole number from 1 to 8/,
    )
    const saved = await settings.set(
      { role: 'admin', label: 'paul' },
      'cloud',
      { pools: [pool()] },
    )
    assert.deepEqual(
      (saved.pools as Json[]).map((entry) => [
        entry.provider,
        entry.region,
        entry.size,
        entry.maxNodes,
        entry.maxHoursPerNode,
      ]),
      [['nomac', 'nomac', 'standard', 1, 8]],
    )
    // U2.4 the form's NoMac defaults make a valid pool.
    const defaults = await settings.set(
      { role: 'admin', label: 'paul' },
      'cloud',
      {
        pools: [pool({ name: 'macos-cloud', type: 'macos-arm64' })],
      },
    )
    assert.deepEqual(
      (defaults.pools as Json[]).map((entry) => [entry.name, entry.type]),
      [['macos-cloud', 'macos-arm64']],
    )
    // Labelled setup as well, so the runs below set up on the Mac: a cloud
    // pool's machines carry only builder unless told.
    await settings.set({ role: 'admin', label: 'paul' }, 'cloud', {
      pools: [pool({ labels: ['builder', 'setup'] })],
    })
    // The Nodes page offers a NoMac pool without region, size or image, and
    // no NoMac host: NoMac has no catalog to choose from and no DNS.
    const accounts = await c.api('GET', '/api/v2/cloud/accounts')
    assert.deepEqual(
      (accounts.json as Json[]).map((entry) => [entry.id, entry.provider]),
      [['mac', 'nomac']],
    )
    const catalog = await c.api('GET', '/api/v2/cloud/accounts/mac/catalog')
    assert.equal(catalog.status, 400)
    assert.equal(
      catalog.json.error,
      "Account mac's provider has no regions or sizes to choose",
    )
    assert.deepEqual(
      (await c.api('GET', '/api/v2/cloud/accounts/mac/domains')).json,
      [],
    )
  })

  it('U7.3/U7.7/U7.8 a run starts a Mac, its setup and stage run there over the gateway, a dropped tunnel re-dials, and the idle Mac is stopped', async () => {
    const created = await c.api('POST', '/api/v2/runs', {
      project: 'nomac',
      branch: 'master',
    })
    assert.equal(created.status, 202, created.text)
    const id = created.json.id as string
    const done = await c
      .until(
        () => {
          const run = c.master.master!.run(id) as Json
          return ['succeeded', 'failed'].includes(run.status) ? run : undefined
        },
        90_000,
        'the run',
      )
      .catch((error: Error) => {
        throw new Error(
          `${error.message}: ${JSON.stringify(c.master.master!.run(id))}`,
        )
      })
    assert.equal(done.status, 'succeeded', JSON.stringify(done.stages))
    const [session] = [...fake.sessions.values()]
    assert(session != null)
    const setup = fake.requests.find((request) =>
      request.path.endsWith('/jobs'),
    )!
    const command = (setup.body as Json).argv[2] as string
    assert.match(
      command,
      new RegExp(
        `curl -fsSL https://github.com/EdgeApp/mason/releases/latest/download/install.sh -o ~/mason-install.sh\nbash ~/mason-install.sh --user --version ${version.replaceAll('.', '\\.')}`,
      ),
    )
    assert(!command.includes('builds.example.test'))
    assert.match(
      command,
      /nomac-service start mason-worker -- ~\/.local\/bin\/mason worker --pairing-file ~\/mason-pairing.json --listen 127.0.0.1 --link-port 9310 --slots 1/,
    )
    assert.deepEqual(
      (
        fake.requests.find(
          (request) => request.path === '/api/v1/mac/sessions',
        )!.body as Json
      ).limits,
      {
        max_duration_seconds: 8 * 3600,
        idle_timeout_seconds: 15 * 60,
        spend_cap_microunits: '7040000',
      },
    )
    // A dropped tunnel is a dropped link; the master dials again through a new token.
    const machine = c.master.master!.pools.machines()[0]! as Json
    // The run names the Mac by its provider and session.
    assert.equal(
      c.master.master!.nodeLabel(machine.fingerprint),
      `NoMac: ${session.id}`,
    )
    const page = await c.api(
      'GET',
      `/api/v2/runs/${encodeURIComponent(id)}?include=details`,
    )
    assert.equal(page.status, 200, page.text)
    assert(
      (page.json.stages as Json[]).some(
        (stage) => stage.node === `NoMac: ${session.id}`,
      ),
      JSON.stringify(page.json.stages),
    )
    const tokens = fake.requests.filter((request) =>
      request.path.endsWith('/access'),
    ).length
    c.master.master!.registry.link(machine.fingerprint)!.close()
    await c.until(
      () =>
        fake.requests.filter((request) => request.path.endsWith('/access'))
          .length > tokens &&
        c.master.master!.registry.link(machine.fingerprint) != null,
      30_000,
      'the link again',
    )
    // Idle past its pool's minutes: the session is stopped, never snapshotted.
    offset += 6 * 60_000
    await c.until(
      () => c.master.master!.pools.machines().length === 0,
      30_000,
      'retired',
    )
    assert.equal(session.cleanup_confirmed, true)
    assert.deepEqual(c.master.master!.pools.view().snapshots, [])
    await assert.rejects(
      c.master.master!.pools.tunnel('nomac:ses_none', 9310),
      /No NoMac machine/,
    )
  })

  it('U7.7 a Mac whose setup fails is stopped at once, and the pool waits before starting another', async () => {
    fake.failSetup = 1
    const before = fake.sessions.size
    const created = await c.api('POST', '/api/v2/runs', {
      project: 'nomac',
      branch: 'master',
    })
    const id = created.json.id as string
    const stage = await c.until(
      () => {
        const run = c.master.master!.run(id) as Json
        const found = (run.stages as Json[]).find(
          (entry) => entry.name === 'build',
        )
        return /failed its setup/.test(found?.reason ?? '') ? found : undefined
      },
      30_000,
      'the setup failure on the stage',
    )
    assert.match(
      stage.reason,
      /The last mac machine failed its setup, so the next starts in 10 minutes: Setting up NoMac session ses_\w+ ended with exit code 1: Downloading install.sh: no such release/,
    )
    assert.equal(fake.sessions.size, before + 1)
    const failed = [...fake.sessions.values()].at(-1)!
    await c.until(
      () => (failed.state === 'stopped' ? true : undefined),
      10_000,
      'the failed Mac stopped',
    )
    // No second Mac while the pool waits.
    assert.equal(fake.sessions.size, before + 1)
    await c.api('POST', `/api/v2/runs/${id}/cancel`, {})
  })

  /** Lets five minutes pass, after which NoMac is asked for the limit, until the master has it. */
  const limit = async (most: number): Promise<void> => {
    fake.most = most
    offset += 5 * 60_000
    await c.until(
      () => c.master.master!.cloudAccounts.mostMacs('mac') === most,
      10_000,
      `the limit of ${most}`,
    )
  }
  const save = async (maxNodes: number, extra: Json = {}): Promise<number> => {
    const saved = await c.master.master!.settings.set(
      { role: 'admin', label: 'paul' },
      'cloud',
      {
        // Rows dated 1970 count toward the month.
        monthlyBudget: 1_000_000,
        pools: [
          {
            name: 'mac',
            type: 'mac',
            account: 'mac',
            ttlMinutes: 5,
            labels: ['builder', 'setup'],
            maxNodes,
            ...extra,
          },
        ],
      },
    )
    return (saved.pools as Json[])[0].maxNodes
  }
  /** A run of a commit of its own, as runs of one commit share a build. */
  const start = async (): Promise<string> => {
    const branch = `branch-${++commits}`
    repo.commit({ 'branch.txt': branch }, branch)
    const run = await c.api('POST', '/api/v2/runs', {
      project: 'nomac',
      branch,
    })
    assert.equal(run.status, 202, run.text)
    return run.json.id
  }
  const build = (id: string): Json =>
    ((c.master.master!.run(id) as Json).stages as Json[]).find(
      (stage) => stage.name === 'build',
    )
  /** `c.until`, whose timeout says what the runs, the pool and NoMac were at. */
  const until = async (
    check: () => unknown,
    what: string,
    ids: string[] = [],
  ): Promise<void> => {
    await c.until(check, 30_000, what).catch((error: Error) => {
      const at = {
        builds: ids.map((id) => build(id)),
        machines: c.master
          .master!.pools.machines()
          .map(({ id, state }) => [id, state]),
        sessions: [...fake.sessions.values()].map(({ state }) => state),
      }
      throw new Error(`${error.message}: ${JSON.stringify(at)}`)
    })
  }
  /** The Macs NoMac runs now. */
  const running = (): number =>
    [...fake.sessions.values()].filter(({ state }) =>
      ['provisioning', 'ready'].includes(state),
    ).length
  const succeeded = async (ids: string[]): Promise<void> => {
    for (const id of ids)
      await until(
        () => (c.master.master!.run(id) as Json).status === 'succeeded',
        `run ${id}`,
        [id],
      )
  }
  const builds = async (ids: string[], count: number): Promise<void> => {
    await until(
      () =>
        ids.filter((id) => build(id)?.status === 'running').length === count,
      `${count} builds running`,
      ids,
    )
  }

  it('E1 a third Mac waits at a limit of two and starts once NoMac allows three, with no restart; a limit below what runs ends nothing', async () => {
    // A setup waits for a busy node that can run it, and asks for no Mac.
    await c.startWorker({
      name: 'setups',
      type: 'linux',
      labels: ['setup'],
      slots: 4,
    })
    // Past the wait after the failed setup.
    offset += 10 * 60_000
    await limit(3)
    assert.equal(await save(3), 3)
    await limit(2)
    writeFileSync(gate, '')
    try {
      const ids = [await start(), await start(), await start()]
      await builds(ids, 2)
      await until(
        () =>
          ids.some((id) =>
            /NoMac runs at most 2 Macs at once for its account/.test(
              build(id)?.reason ?? '',
            ),
          ),
        'the reason on the third build',
        ids,
      )
      assert.equal(running(), 2)
      await limit(3)
      await builds(ids, 3)
      assert.equal(running(), 3)
      await limit(1)
      await c.master.master!.pools.tick()
      assert.equal(running(), 3)
      await builds(ids, 3)
      // The pool keeps its three, though the account runs one now.
      assert.equal(await save(3), 3)
      await assert.rejects(save(4), /a whole number from 1 to 3/)
      rmSync(gate)
      await succeeded(ids)
    } finally {
      rmSync(gate, { force: true })
    }
    offset += 6 * 60_000
    await until(() => running() === 0, 'the idle Macs stopped')
  })

  it('E2 while NoMac’s API fails the limit stays and the pool saves; someone else’s Mac at the limit makes a start wait', async () => {
    await limit(1)
    fake.failCredits = 503
    const asked = (): number =>
      fake.requests.filter(({ path: route }) => route.endsWith('/mac/credits'))
        .length
    const before = asked()
    offset += 5 * 60_000
    await c.until(() => asked() > before, 10_000, 'NoMac asked again')
    assert.equal(await save(3), 3)
    assert.equal(c.master.master!.cloudAccounts.mostMacs('mac'), 1)
    fake.failCredits = undefined
    const other = await fake.fetch(`${fake.api}/mac/sessions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${FakeNoMac.KEY}` },
      body: '{}',
    })
    const { session } = (await other.json()) as { session: { id: string } }
    const id = await start()
    await until(
      () =>
        /refused a new mac machine \(capacity\)/.test(
          JSON.stringify(c.master.master!.run(id)),
        ),
      'the refusal on the run',
      [id],
    )
    fake.sessions.get(session.id)!.state = 'stopped'
    offset += 6 * 60_000
    await succeeded([id])
    offset += 6 * 60_000
    await until(() => running() === 0, 'the idle Mac stopped')
  })

  it('U8 ten Macs whose stop or setup hangs hold up neither the pass nor each other', async () => {
    const { pools, database } = c.master.master!
    await limit(10)
    await save(10)
    let fail = (_: Error): void => undefined
    const hang = (): void => {
      fake.hang = new Promise((_, reject) => {
        fail = reject
      })
      fake.hang.catch(() => undefined)
    }
    const release = (): void => {
      fake.hang = undefined
      fail(new Error('NoMac went away'))
    }
    const idle = async (name: string): Promise<string> => {
      const made = await fake.fetch(`${fake.api}/mac/sessions`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${FakeNoMac.KEY}`,
          'Idempotency-Key': name,
        },
        body: '{}',
      })
      const { session } = (await made.json()) as { session: { id: string } }
      database.db
        .prepare(
          "INSERT INTO cloud_machines(pool,account,provider_id,fingerprint,size,state,image,created_at,ready_at,last_used,browsers) VALUES('mac','mac',?,?,'standard','ready','macos',1,1,1,0)",
        )
        .run(session.id, `fp-${name}`)
      return session.id
    }
    const stopping = (): number =>
      [...fake.sessions.values()].filter(({ state }) => state === 'stopping')
        .length
    hang()
    try {
      for (let i = 0; i < 9; i++) await idle(`idle-${i}`)
      await until(() => stopping() === 9, 'nine stops under way')
      // A later pass still runs, and takes the tenth.
      await idle('idle-9')
      await until(() => stopping() === 10, 'the tenth stop')
    } finally {
      release()
    }
    await until(() => pools.machines().length === 0, 'all stopped')

    hang()
    const jobs = (): number =>
      fake.requests.filter(({ path: route }) => route.endsWith('/jobs')).length
    const before = jobs()
    try {
      const inner = pools as unknown as {
        create: (pool: unknown, installer: unknown) => Promise<void>
      }
      for (let i = 0; i < 10; i++)
        await inner.create(pools.pool('mac'), {
          repository: 'EdgeApp/mason',
          version,
        })
      await c.until(
        () => jobs() === before + 10,
        10_000,
        'ten setups under way',
      )
    } finally {
      for (const session of fake.sessions.values())
        if (session.state === 'ready') {
          session.state = 'failed'
          session.failure_code = 'capacity_unavailable'
        }
      release()
    }
    await until(() => pools.machines().length === 0, 'all dropped')

    // Starts that the master's end cut short, and stops that failed before
    // it, are stopped side by side as it starts again; the limit's read and
    // a pass wait for none of them.
    hang()
    try {
      for (const [name, state] of [
        ['cut-1', 'creating'],
        ['cut-2', 'pairing'],
        ['stray-1', 'retiring'],
        ['stray-2', 'retiring'],
      ] as const) {
        await idle(name)
        database.db
          .prepare('UPDATE cloud_machines SET state=? WHERE fingerprint=?')
          .run(state, `fp-${name}`)
      }
      fake.most = 7
      await c.restartMaster()
      await until(
        () =>
          stopping() === 4 &&
          c.master.master!.cloudAccounts.mostMacs('mac') === 7,
        'the limit beside four stops',
      )
      const states = c.master.master!.pools.machines().map(({ state }) => state)
      assert.deepEqual(states, Array(4).fill('retiring'))
    } finally {
      release()
    }
    await until(
      () => c.master.master!.pools.machines().length === 0,
      'the last ones stopped',
    )
  })

  /** A Mac of the pool's at NoMac, its row in a state and last used then. */
  const mac = async (state: string, lastUsed: number): Promise<string> => {
    const made = await fake.fetch(`${fake.api}/mac/sessions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${FakeNoMac.KEY}` },
      body: '{}',
    })
    const { session } = (await made.json()) as { session: { id: string } }
    c.master
      .master!.database.db.prepare(
        "INSERT INTO cloud_machines(pool,account,provider_id,fingerprint,size,state,image,created_at,ready_at,last_used,browsers) VALUES('mac','mac',?,?,'standard',?,'macos',?,?,?,0)",
      )
      .run(session.id, `fp-${session.id}`, state, lastUsed, lastUsed, lastUsed)
    return session.id
  }

  it('U8 stops that NoMac fails are asked for one a pass until it answers, then side by side', async () => {
    const { pools } = c.master.master!
    const stops = (): string[] =>
      fake.requests
        .filter(({ method }) => method === 'DELETE')
        .map(({ path: route }) => route)
    const before = stops().length
    const inner = pools as unknown as {
      options: { afterPass?: () => void }
    }
    const { afterPass } = inner.options
    let passes = 0
    inner.options.afterPass = (): void => {
      passes++
      afterPass?.()
    }
    fake.failStops = 503
    for (let i = 0; i < 4; i++) await mac('retiring', Date.now() + offset)
    await until(() => stops().length >= before + 5, 'the stops asked again')
    const from = { passes, stops: stops().length }
    await until(() => passes >= from.passes + 8, 'eight passes')
    // Each Mac in its turn.
    assert(stops().length - from.stops <= passes - from.passes + 1)
    assert.equal(new Set(stops().slice(-4)).size, 4)
    // One whose cleanup takes long holds back none of the others.
    let release = (): void => undefined
    fake.hang = new Promise((resolve) => {
      release = resolve
    })
    try {
      fake.failStops = undefined
      await until(
        () =>
          [...fake.sessions.values()].filter(
            ({ state }) => state === 'stopping',
          ).length === 4,
        'four stops under way',
      )
    } finally {
      fake.hang = undefined
      release()
      inner.options.afterPass = afterPass
    }
    await until(() => pools.machines().length === 0, 'all stopped')
    // Nor does one that NoMac never confirms.
    fake.cleaning = true
    try {
      const stuck = await mac('retiring', Date.now() + offset)
      const asked = (id: string): number =>
        stops().filter((route) => route.endsWith(id)).length
      await until(() => asked(stuck) > 1, 'the first asked again')
      const next = await mac('retiring', Date.now() + offset)
      await until(() => asked(next) > 0, 'the next one’s stop')
    } finally {
      fake.cleaning = false
    }
    await until(() => pools.machines().length === 0, 'both stopped')
  })

  it('U8 Macs given up before they pair are no longer starting while NoMac wipes them', async () => {
    const { pools } = c.master.master!
    let release = (): void => undefined
    fake.hang = new Promise((resolve) => {
      release = resolve
    })
    try {
      // No pairing material, as after a restart.
      for (let i = 0; i < 5; i++) await mac('pairing', Date.now() + offset)
      await until(
        () => pools.machines().every(({ state }) => state === 'retiring'),
        'five Macs given up',
      )
      const { countMacs } = pools as unknown as {
        countMacs: () => (account: string) => unknown
      }
      assert.deepEqual(countMacs.call(pools)('mac'), {
        live: 5,
        starting: 0,
        pools: new Set(['mac']),
      })
    } finally {
      fake.hang = undefined
      release()
    }
    await until(() => pools.machines().length === 0, 'all wiped')
  })

  it('U8 at the account’s limit one idle Mac of an earlier setting stops for a waiting lease, and its place is held until NoMac has wiped it', async () => {
    const { pools } = c.master.master!
    await limit(2)
    await save(3)
    const now = Date.now() + offset
    await mac('ready', now)
    await mac('ready', now)
    await save(3, { type: undefined, labels: [], browsers: { generic: 1 } })
    const states = (): string[] => pools.machines().map(({ state }) => state)
    const ask = (): string =>
      pools.browserDemand(
        { generic: { waiting: 1, paidWaiting: 1 } },
        () => false,
      ).generic!.reason
    let release = (): void => undefined
    fake.hang = new Promise((resolve) => {
      release = resolve
    })
    try {
      await until(() => {
        if (states().includes('retiring')) return true
        ask()
        return false
      }, 'one Mac going')
      assert.deepEqual(states().sort(), ['ready', 'retiring'])
      assert.equal(
        ask(),
        'Waiting for a mac machine of its earlier setting to retire',
      )
      await pools.tick()
      assert.deepEqual(states().sort(), ['ready', 'retiring'])
    } finally {
      fake.hang = undefined
      release()
      await save(3)
    }
    offset += 6 * 60_000
    await until(() => pools.machines().length === 0, 'both stopped')
  })

  it('U8 Macs that NoMac ended are dropped side by side, off the pass', async () => {
    const { pools } = c.master.master!
    const now = Date.now() + offset
    for (let i = 0; i < 3; i++) {
      const id = await mac('ready', now + 3_600_000)
      fake.sessions.get(id)!.state = 'stopped'
    }
    // Two minutes with no link, then two answers a minute apart.
    await pools.tick()
    offset += 2 * 60_000
    await pools.tick()
    let release = (): void => undefined
    fake.hang = new Promise((resolve) => {
      release = resolve
    })
    try {
      offset += 60_000
      await until(
        () =>
          [...fake.sessions.values()].filter(
            ({ state }) => state === 'stopping',
          ).length === 3,
        'three drops under way',
      )
      assert.deepEqual(
        pools.machines().map(({ state }) => state),
        ['retiring', 'retiring', 'retiring'],
      )
    } finally {
      fake.hang = undefined
      release()
    }
    await until(() => pools.machines().length === 0, 'all dropped')
  })

  it('U8 an idle browser Mac drains before its stop, which a lease or the master’s end puts off', async () => {
    const { pools, database } = c.master.master!
    const made = await fake.fetch(`${fake.api}/mac/sessions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${FakeNoMac.KEY}` },
      body: '{}',
    })
    const { session } = (await made.json()) as { session: { id: string } }
    const mac = fake.sessions.get(session.id)!
    const inner = pools as unknown as {
      stopped: boolean
      options: {
        drain: (fingerprint: string) => Promise<'leased' | 'withdrawn'>
      }
    }
    const drained: string[] = []
    const states: string[] = []
    let answer: 'leased' | 'withdrawn' = 'leased'
    let end = false
    inner.options.drain = async (
      fingerprint,
    ): Promise<'leased' | 'withdrawn'> => {
      drained.push(fingerprint)
      states.push(mac.state)
      if (end) inner.stopped = true
      return await Promise.resolve(answer)
    }
    const now = Date.now() + offset
    database.db
      .prepare(
        "INSERT INTO cloud_machines(pool,account,provider_id,fingerprint,size,state,image,created_at,ready_at,last_used,browsers) VALUES('mac','mac',?,'fp-browsers','standard','ready','macos',?,?,?,1)",
      )
      .run(session.id, now, now, now - 6 * 60_000)
    await until(() => drained.length > 1, 'a drain on each pass')
    end = true
    answer = 'withdrawn'
    await until(() => inner.stopped, 'the master ending in a drain')
    await pools.settled()
    assert.deepEqual(
      pools.machines().map(({ state }) => state),
      ['ready'],
    )
    end = false
    inner.stopped = false
    await until(() => pools.machines().length === 0, 'the drained Mac stopped')
    assert(states.every((state) => state === 'provisioning'))
    assert.equal(mac.state, 'stopped')
  })
})
