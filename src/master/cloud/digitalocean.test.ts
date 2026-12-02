import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { after, before, describe, it } from 'mocha'
import { DigitalOcean, isPendingEvent, ProviderError } from './digitalocean.js'

// Request bodies are read field by field in assertions.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any

/** DigitalOcean's API as the pools use it, with one droplet, one snapshot and one firewall. */
class FakeApi {
  server!: Server
  base = ''
  readonly requests: Array<{
    method: string
    path: string
    body: Json
    auth: string
  }> = []
  droplets = new Map<number, Json>()
  snapshots = new Map<string, Json>()
  firewalls: Json[] = []
  records: Json[] = []
  spacesKeys: Json[] = []
  tags = new Set<string>()
  actions = new Map<
    number,
    {
      polls: number
      error?: boolean
      hold?: boolean
      type?: string
      droplet?: number
      startedAt?: string
    }
  >()
  /** Actions of these types stay in-progress. */
  holdTypes = new Set<string>()
  /** The next actions' `started_at`; now when unset. */
  actionStart: string | undefined
  /** The next response's status and message, once. */
  fail: { status: number; message: string } | undefined
  private next = 100

  async start(): Promise<void> {
    this.server = createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', (chunk: Buffer) => chunks.push(chunk))
      req.on('end', () => {
        const text = Buffer.concat(chunks).toString()
        const body = text === '' ? undefined : (JSON.parse(text) as Json)
        const url = new URL(req.url!, 'http://api')
        this.requests.push({
          method: req.method!,
          path: url.pathname + url.search,
          body,
          auth: req.headers.authorization ?? '',
        })
        const send = (status: number, value?: unknown): void => {
          res.writeHead(status, { 'Content-Type': 'application/json' })
          res.end(value == null ? '' : JSON.stringify(value))
        }
        if (this.fail != null) {
          const failure = this.fail
          this.fail = undefined
          send(failure.status, { id: 'error', message: failure.message })
          return
        }
        const route = `${req.method} ${url.pathname}`
        let match: RegExpExecArray | null
        if (route === 'POST /v2/droplets') {
          const id = this.next++
          const droplet = {
            id,
            name: body.name,
            status: 'new',
            tags: body.tags,
            image: body.image,
            user_data: body.user_data,
          }
          this.droplets.set(id, droplet)
          send(202, { droplet })
        } else if (
          (match = /^GET \/v2\/droplets\/(\d+)$/.exec(route)) != null
        ) {
          const droplet = this.droplets.get(Number(match[1]))
          if (droplet == null)
            send(404, {
              id: 'not_found',
              message: 'The resource you were accessing could not be found.',
            })
          else
            send(200, {
              droplet: {
                ...droplet,
                status: 'active',
                networks: {
                  v4: [
                    { ip_address: '10.0.0.2', type: 'private' },
                    { ip_address: '203.0.113.20', type: 'public' },
                  ],
                },
              },
            })
        } else if (route === 'GET /v2/droplets') {
          const page = Number(url.searchParams.get('page'))
          const all = [...this.droplets.values()].filter((droplet) =>
            droplet.tags.includes(url.searchParams.get('tag_name')),
          )
          send(200, {
            droplets: all.slice(page - 1, page),
            links: page < all.length ? { pages: { next: 'more' } } : {},
          })
        } else if (
          (match = /^POST \/v2\/droplets\/(\d+)\/actions$/.exec(route)) != null
        ) {
          const id = this.next++
          const startedAt = this.actionStart ?? new Date().toISOString()
          this.actions.set(id, {
            polls: 0,
            type: body.type,
            droplet: Number(match[1]),
            startedAt,
            ...(this.holdTypes.has(body.type) ? { hold: true } : {}),
            ...(body.type === 'power_off' && Number(match[1]) === 999
              ? { error: true }
              : {}),
          })
          // A snapshot named `vanishing` completes but never appears.
          if (body.type === 'snapshot' && body.name !== 'vanishing') {
            const snapshot = {
              id: String(this.next++),
              name: body.name,
              size_gigabytes: 12.5,
              created_at: '2026-10-20T12:00:00Z',
              regions: ['nyc3', 'sfo3'],
              min_disk_size: 25,
              droplet: Number(match[1]),
            }
            this.snapshots.set(snapshot.id, snapshot)
          }
          send(201, {
            action: {
              id,
              status: 'in-progress',
              type: body.type,
              started_at: startedAt,
            },
          })
        } else if ((match = /^GET \/v2\/actions\/(\d+)$/.exec(route)) != null) {
          const action = this.actions.get(Number(match[1]))!
          action.polls++
          send(200, {
            action: {
              id: Number(match[1]),
              status: action.error
                ? 'errored'
                : action.polls >= 2 && action.hold !== true
                  ? 'completed'
                  : 'in-progress',
              ...(action.type === 'power_off' ||
              action.type === 'snapshot' ||
              action.startedAt == null
                ? {}
                : { started_at: action.startedAt }),
            },
          })
        } else if (
          (match = /^GET \/v2\/droplets\/(\d+)\/actions$/.exec(route)) != null
        ) {
          // One action a page, as DigitalOcean pages long lists.
          const page = Number(url.searchParams.get('page'))
          const all = [...this.actions.entries()].filter(
            ([, action]) => action.droplet === Number(match![1]),
          )
          send(200, {
            actions: all.slice(page - 1, page).map(([id, action]) => ({
              id,
              type: action.type,
              status: action.hold === true ? 'in-progress' : 'completed',
              started_at: action.startedAt,
            })),
            links: page < all.length ? { pages: { next: 'more' } } : {},
          })
        } else if (
          (match = /^GET \/v2\/droplets\/(\d+)\/snapshots$/.exec(route)) != null
        ) {
          send(200, {
            snapshots: [...this.snapshots.values()].filter(
              (snapshot) => snapshot.droplet === Number(match![1]),
            ),
          })
        } else if (
          (match = /^DELETE \/v2\/droplets\/(\d+)$/.exec(route)) != null
        ) {
          if (!this.droplets.delete(Number(match[1])))
            send(404, { message: 'gone' })
          else send(204)
        } else if (route === 'GET /v2/snapshots') {
          send(200, { snapshots: [...this.snapshots.values()], links: {} })
        } else if (
          (match = /^GET \/v2\/snapshots\/(.+)$/.exec(route)) != null
        ) {
          if (this.snapshots.has(match[1]!))
            send(200, { snapshot: this.snapshots.get(match[1]!) })
          else send(404, { message: 'not found' })
        } else if (
          (match = /^DELETE \/v2\/snapshots\/(.+)$/.exec(route)) != null
        ) {
          if (!this.snapshots.delete(match[1]!))
            send(404, { message: 'not found' })
          else send(204)
        } else if (route === 'GET /v2/sizes') {
          send(200, {
            sizes: [
              {
                slug: 's-1vcpu-1gb',
                vcpus: 1,
                memory: 1024,
                disk: 25,
                price_hourly: 0.00893,
                price_monthly: 6,
                description: 'Basic',
                regions: ['sfo3'],
                available: true,
              },
              {
                slug: 's-old',
                price_hourly: 1,
                price_monthly: 1,
                regions: [],
                available: false,
              },
            ],
          })
        } else if (route === 'GET /v2/regions') {
          // Two pages, as DigitalOcean pages long lists.
          if (url.searchParams.get('page') === '1')
            send(200, {
              regions: [
                { slug: 'sfo3', name: 'San Francisco 3', available: true },
              ],
              links: { pages: { next: `${this.base}/regions?page=2` } },
            })
          else
            send(200, {
              regions: [{ slug: 'old1', name: 'Retired', available: false }],
              links: {},
            })
        } else if (route === 'GET /v2/images') {
          send(200, {
            images: [
              {
                slug: 'ubuntu-24-04-x64',
                name: '24.04 (LTS) x64',
                distribution: 'Ubuntu',
              },
              { slug: null, name: 'private', distribution: 'Ubuntu' },
            ],
          })
        } else if (route === 'GET /v2/firewalls') {
          send(200, { firewalls: this.firewalls })
        } else if (route === 'POST /v2/tags') {
          this.tags.add(String(body.name))
          send(201, { tag: { name: body.name } })
        } else if (route === 'POST /v2/firewalls') {
          // As DigitalOcean does: a firewall's tags must exist.
          if (!(body.tags as string[]).every((tag) => this.tags.has(tag))) {
            send(422, { message: 'tag mason-pool does not exist' })
            return
          }
          this.firewalls.push({ id: 'fw-1', ...body })
          send(202, { firewall: this.firewalls[0] })
        } else if (
          (match = /^PUT \/v2\/firewalls\/(.+)$/.exec(route)) != null
        ) {
          this.firewalls = [{ id: match[1], ...body }]
          send(200, { firewall: this.firewalls[0] })
        } else if (route === 'GET /v2/domains') {
          send(200, { domains: [{ name: 'example.com' }], links: {} })
        } else if (route === 'GET /v2/domains/example.com/records') {
          send(200, {
            domain_records: this.records.filter(
              (record) =>
                `${record.name}.example.com` === url.searchParams.get('name'),
            ),
          })
        } else if (route === 'POST /v2/domains/example.com/records') {
          const record = { id: this.next++, ...body }
          this.records.push(record)
          send(201, { domain_record: record })
        } else if (
          (match =
            /^(PUT|DELETE) \/v2\/domains\/example\.com\/records\/(\d+)$/.exec(
              route,
            )) != null
        ) {
          const record = this.records.find(
            (entry) => entry.id === Number(match![2]),
          )
          if (record == null) send(404, { message: 'no record' })
          else if (match[1] === 'PUT') {
            Object.assign(record, body)
            send(200, { domain_record: record })
          } else {
            this.records = this.records.filter((entry) => entry !== record)
            send(204)
          }
        } else if (
          (match = /^DELETE \/v2\/firewalls\/(.+)$/.exec(route)) != null
        ) {
          this.firewalls = this.firewalls.filter(
            (firewall) => firewall.id !== match![1],
          )
          send(204)
        } else if (route === 'GET /v2/spaces/keys') {
          send(200, { keys: this.spacesKeys, links: {} })
        } else if (route === 'POST /v2/spaces/keys') {
          const key = {
            name: body.name,
            access_key: `DO${this.next++}`,
            secret_key: 'secret',
            grants: body.grants,
          }
          this.spacesKeys.push(key)
          send(201, { key })
        } else if (
          (match = /^DELETE \/v2\/spaces\/keys\/(.+)$/.exec(route)) != null
        ) {
          const before = this.spacesKeys.length
          this.spacesKeys = this.spacesKeys.filter(
            (key) => key.access_key !== match![1],
          )
          if (this.spacesKeys.length === before)
            send(404, { message: 'no key' })
          else send(204)
        } else send(404, { message: `no route ${route}` })
      })
    })
    await new Promise<void>((resolve) =>
      this.server.listen(0, '127.0.0.1', resolve),
    )
    this.base = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}/v2`
  }
}

describe('DigitalOcean provider', () => {
  const api = new FakeApi()
  let provider: DigitalOcean
  before(async () => {
    await api.start()
    provider = new DigitalOcean('dop_v1_token', api.base, async () => undefined)
  })
  after(() => {
    api.server.close()
  })

  it('U11.2 creates, finds, lists and destroys droplets with the pool’s tags and first-boot data', async () => {
    const made = await provider.create({
      name: 'mason-linux-cloud-1',
      region: 'nyc3',
      size: 's-1vcpu-1gb',
      image: 'ubuntu-24-04-x64',
      tags: ['mason-pool'],
      userData: '#!/bin/bash\n',
    })
    assert.equal(made.status, 'new')
    const created = api.requests.at(-1)!
    assert.equal(created.auth, 'Bearer dop_v1_token')
    assert.deepEqual(created.body, {
      name: 'mason-linux-cloud-1',
      region: 'nyc3',
      size: 's-1vcpu-1gb',
      image: 'ubuntu-24-04-x64',
      tags: ['mason-pool'],
      user_data: '#!/bin/bash\n',
      ipv6: false,
      monitoring: false,
    })
    // A snapshot ID is sent as a number.
    await provider.create({
      name: 'from-snapshot',
      region: 'nyc3',
      size: 's-1vcpu-1gb',
      image: '12345',
      tags: ['mason-pool'],
      userData: '',
    })
    assert.equal(api.requests.at(-1)!.body.image, 12345)
    const found = await provider.get(made.id)
    assert.equal(found?.address, '203.0.113.20')
    assert.equal(found?.status, 'active')
    assert.equal(await provider.get('424242'), undefined)
    assert.deepEqual(
      (await provider.list('mason-pool')).map((machine) => machine.name),
      ['mason-linux-cloud-1', 'from-snapshot'],
    )
    await provider.destroy(made.id)
    await provider.destroy(made.id)
    assert.equal(await provider.get(made.id), undefined)
  })

  it('U11.4 powers off and snapshots through actions it waits for, and manages snapshots', async () => {
    const machine = await provider.create({
      name: 'snap',
      region: 'nyc3',
      size: 's-1vcpu-1gb',
      image: 'x',
      tags: ['mason-pool'],
      userData: '',
    })
    await provider.powerOff(machine.id)
    const snapshot = await provider.snapshot(
      machine.id,
      'mason-pool-linux-cloud-1',
    )
    assert.equal(snapshot.name, 'mason-pool-linux-cloud-1')
    assert.equal(snapshot.sizeGb, 12.5)
    assert.equal(snapshot.createdAt, Date.parse('2026-10-20T12:00:00Z'))
    assert(await provider.hasSnapshot(snapshot.id))
    assert.deepEqual(
      (await provider.snapshots()).map((entry) => entry.name),
      ['mason-pool-linux-cloud-1'],
    )
    await provider.deleteSnapshot(snapshot.id)
    await provider.deleteSnapshot(snapshot.id)
    assert.equal(await provider.hasSnapshot(snapshot.id), false)
    await assert.rejects(
      provider.snapshot(machine.id, 'vanishing'),
      /missing after it completed/,
    )
    api.droplets.set(999, {
      id: 999,
      name: 'broken',
      status: 'active',
      tags: [],
    })
    await assert.rejects(provider.powerOff('999'), /failed/)
  })

  it('carries a snapshot’s regions and minimum disk; posts actions without waiting, waits by id, lists a droplet’s actions and powers on', async () => {
    const machine = await provider.create({
      name: 'actions',
      region: 'nyc3',
      size: 's-1vcpu-1gb',
      image: 'x',
      tags: ['mason-tm-m0'],
      userData: '',
    })
    const taken = await provider.snapshot(machine.id, 'mason-tm-m0-ts-a')
    assert.deepEqual(taken.regions, ['nyc3', 'sfo3'])
    assert.equal(taken.minDiskGb, 25)
    const listed = (await provider.snapshots()).find(
      (entry) => entry.name === 'mason-tm-m0-ts-a',
    )!
    assert.deepEqual(listed.regions, ['nyc3', 'sfo3'])
    assert.equal(listed.minDiskGb, 25)
    api.actionStart = '2026-12-02T12:00:00Z'
    const before = api.requests.length
    const snapshot = await provider.startSnapshot(
      machine.id,
      'mason-tm-m0-ts-b',
    )
    assert.deepEqual(snapshot.startedAt, Date.parse('2026-12-02T12:00:00Z'))
    const restore = await provider.startRestore(machine.id, '4242')
    // Each posted once, never polled.
    assert.deepEqual(
      api.requests
        .slice(before)
        .map((request) => [request.method, request.path, request.body]),
      [
        [
          'POST',
          `/v2/droplets/${machine.id}/actions`,
          { type: 'snapshot', name: 'mason-tm-m0-ts-b' },
        ],
        [
          'POST',
          `/v2/droplets/${machine.id}/actions`,
          { type: 'restore', image: 4242 },
        ],
      ],
    )
    await provider.waitAction(snapshot.actionId)
    const actions = await provider.dropletActions(machine.id)
    assert.deepEqual(
      actions.map((action) => [action.type, action.status]),
      [
        ['snapshot', 'completed'],
        ['snapshot', 'completed'],
        ['restore', 'completed'],
      ],
    )
    assert.equal(actions[2]!.actionId, restore.actionId)
    assert.equal(actions[2]!.startedAt, Date.parse('2026-12-02T12:00:00Z'))
    assert(
      api.requests.some((request) =>
        request.path.startsWith(
          `/v2/droplets/${machine.id}/actions?per_page=200&page=3`,
        ),
      ),
    )
    api.actionStart = undefined
    const powered = api.requests.length
    await provider.powerOn(machine.id)
    assert.deepEqual(api.requests[powered]!.body, { type: 'power_on' })
  })

  it('fails an errored action, ends a wait an hour after the action’s own start, and stops at once on an abort', async () => {
    let now = Date.parse('2026-12-02T12:59:00Z')
    const waits: number[] = []
    const timed = new DigitalOcean(
      't',
      api.base,
      async (ms) => {
        waits.push(ms)
        now += ms
        await Promise.resolve()
      },
      () => now,
    )
    const machine = await timed.create({
      name: 'timed',
      region: 'nyc3',
      size: 's-1vcpu-1gb',
      image: 'x',
      tags: [],
      userData: '',
    })
    api.holdTypes.add('restore')
    api.actionStart = '2026-12-02T12:00:00Z'
    // Started 59 minutes ago: one more minute of polls, not an hour.
    const old = await timed.startRestore(machine.id, '1')
    await assert.rejects(timed.waitAction(old.actionId), (error: Error) => {
      assert(error instanceof ProviderError)
      assert.equal(
        error.message,
        `DigitalOcean action ${old.actionId} did not finish`,
      )
      return true
    })
    assert.equal(waits.length, 12)
    api.actionStart = undefined
    api.actions.set(4040, { polls: 0, error: true })
    await assert.rejects(timed.waitAction('4040'), {
      message: 'DigitalOcean action 4040 failed',
    })
    // An aborted signal: the waits end within the turn, with no request after it.
    const controller = new AbortController()
    const held = await timed.startRestore(machine.id, '2')
    const slow = new DigitalOcean(
      't',
      api.base,
      async () => await new Promise<void>(() => undefined),
    )
    const waiting = slow.waitAction(held.actionId, controller.signal)
    api.holdTypes.add('power_on')
    api.holdTypes.add('power_off')
    const on = slow.powerOn(machine.id, controller.signal)
    const off = slow.powerOff(machine.id, controller.signal)
    await new Promise((resolve) => setTimeout(resolve, 100))
    const count = api.requests.length
    controller.abort(new Error('stopping'))
    for (const promise of [waiting, on, off])
      await assert.rejects(promise, { message: 'stopping' })
    await assert.rejects(slow.waitAction(held.actionId, controller.signal), {
      message: 'stopping',
    })
    assert.equal(api.requests.length, count)
    api.holdTypes.clear()
  })

  it('misses a poll the provider rate-limits or fails and goes on waiting; a missing action still ends the wait', async () => {
    const machine = await provider.create({
      name: 'missed',
      region: 'nyc3',
      size: 's-1vcpu-1gb',
      image: 'x',
      tags: [],
      userData: '',
    })
    for (const status of [429, 503]) {
      const action = await provider.startRestore(machine.id, '1')
      api.fail = { status, message: 'try again' }
      await provider.waitAction(action.actionId)
      // The failed poll, then in-progress, then completed.
      assert.equal(api.actions.get(Number(action.actionId))!.polls, 2)
    }
    const gone = await provider.startRestore(machine.id, '1')
    api.fail = { status: 404, message: 'not found' }
    await assert.rejects(provider.waitAction(gone.actionId), {
      kind: 'missing',
    })
  })

  it('shuts a droplet down gracefully, giving the shutdown two minutes', async () => {
    let now = Date.parse('2026-12-02T12:00:00Z')
    const waits: number[] = []
    const timed = new DigitalOcean(
      't',
      api.base,
      async (ms) => {
        waits.push(ms)
        now += ms
        await Promise.resolve()
      },
      () => now,
    )
    const machine = await timed.create({
      name: 'shutdown',
      region: 'nyc3',
      size: 's-1vcpu-1gb',
      image: 'x',
      tags: [],
      userData: '',
    })
    const before = api.requests.length
    await timed.shutdown(machine.id)
    assert.deepEqual(api.requests[before]!.body, { type: 'shutdown' })
    waits.length = 0
    api.holdTypes.add('shutdown')
    api.actionStart = '2026-12-02T12:00:05Z'
    await assert.rejects(timed.shutdown(machine.id), {
      message: 'DigitalOcean action {"type":"shutdown"} did not finish',
    })
    assert.equal(waits.length, 23)
    api.actionStart = undefined
    api.holdTypes.clear()
  })

  it('U11.7 prices sizes and keeps one firewall for the link port', async () => {
    assert.equal(await provider.priceHourly('s-1vcpu-1gb'), 0.00893)
    await assert.rejects(provider.priceHourly('huge'), /no size huge/)
    await provider.firewall(
      'mason-pools',
      [{ port: 9310, sources: ['203.0.113.7'] }],
      'mason-pool',
    )
    assert.equal(api.firewalls.length, 1)
    assert.deepEqual(api.firewalls[0].inbound_rules, [
      {
        protocol: 'tcp',
        ports: '9310',
        sources: { addresses: ['203.0.113.7'] },
      },
    ])
    await provider.firewall(
      'mason-pools',
      [{ port: 9310, sources: ['198.51.100.9'] }],
      'mason-pool',
    )
    assert.equal(api.firewalls.length, 1)
    assert.deepEqual(api.firewalls[0].inbound_rules[0].sources, {
      addresses: ['198.51.100.9'],
    })
    assert.deepEqual(api.firewalls[0].tags, ['mason-pool'])
    assert(api.tags.has('mason-pool'))
  })

  it('U11.6 names each provider failure', async () => {
    for (const [status, message, kind] of [
      [401, 'Unable to authenticate you', 'auth'],
      [429, 'Too many requests', 'rate'],
      [422, 'You have reached the droplet limit', 'quota'],
      [503, 'Region nyc3 is unavailable', 'unavailable'],
      [422, 'Name is invalid', 'other'],
      [422, 'Droplet already has a pending event.', 'other'],
    ] as const) {
      api.fail = { status, message }
      await assert.rejects(
        provider.create({
          name: 'x',
          region: 'nyc3',
          size: 's',
          image: 'x',
          tags: [],
          userData: '',
        }),
        (error: unknown) => {
          assert(error instanceof ProviderError)
          assert.equal(error.kind, kind)
          assert.match(error.message, new RegExp(message))
          assert.equal(isPendingEvent(error), /pending event/.test(message))
          return true
        },
      )
    }
    const offline = new DigitalOcean('t', 'http://127.0.0.1:1/v2')
    await assert.rejects(
      offline.priceHourly('x'),
      (error: unknown) =>
        error instanceof ProviderError && error.kind === 'unavailable',
    )
  })

  it('U3.4 lists the regions, sizes and images a pool may use', async () => {
    assert.deepEqual(await provider.catalog(), {
      regions: [{ slug: 'sfo3', name: 'San Francisco 3' }],
      sizes: [
        {
          slug: 's-1vcpu-1gb',
          description: 'Basic',
          priceMonthly: 6,
          regions: ['sfo3'],
        },
      ],
      images: [{ slug: 'ubuntu-24-04-x64', name: 'Ubuntu 24.04 (LTS) x64' }],
    })
    assert(
      api.requests.some(
        (request) =>
          request.path === '/v2/images?type=distribution&per_page=200&page=1',
      ),
    )
  })

  it('keeps the catalog pages ten minutes, shared by catalog() and platforms(), and asks again after a failure', async () => {
    let clock = 1_000_000
    const shared = new DigitalOcean(
      'dop_v1_token',
      api.base,
      async () => undefined,
      () => clock,
    )
    const asked = (): number =>
      api.requests.filter(
        (request) => request.path === '/v2/regions?per_page=200&page=1',
      ).length
    const first = asked()
    const [catalog, platforms] = await Promise.all([
      shared.catalog(),
      shared.platforms(),
    ])
    assert.equal(asked() - first, 1)
    assert.deepEqual(catalog.images, [
      { slug: 'ubuntu-24-04-x64', name: 'Ubuntu 24.04 (LTS) x64' },
    ])
    assert.deepEqual(platforms, {
      offers: [
        {
          os: 'ubuntu',
          version: '24.04',
          arch: 'x64',
          lts: true,
          image: 'ubuntu-24-04-x64',
          region: 'sfo3',
          sizes: [
            {
              slug: 's-1vcpu-1gb',
              cores: 1,
              memoryGb: 1,
              diskGb: 25,
              priceHourly: 0.00893,
            },
          ],
          capabilities: { publicIp: true, addressPair: true, snapshot: true },
          reach: 'inbound',
        },
      ],
      skipped: 1,
    })
    clock += 599_999
    await shared.platforms()
    assert.equal(asked() - first, 1)
    clock += 2
    await shared.catalog()
    assert.equal(asked() - first, 2)
    // A failure is not kept: the next call asks again.
    clock += 600_000
    api.fail = { status: 503, message: 'down' }
    await assert.rejects(
      shared.platforms(),
      (error: unknown) =>
        error instanceof ProviderError && error.kind === 'unavailable',
    )
    await shared.platforms()
    assert.equal(asked() - first, 4)
  })

  it('U5.1 lists domains and makes, changes and deletes A records; deletes a firewall by name', async () => {
    assert.deepEqual(await provider.domains(), ['example.com'])
    const made = await provider.createDnsRecord(
      'example.com',
      'builds',
      '203.0.113.5',
    )
    assert.equal(made.data, '203.0.113.5')
    assert.deepEqual(
      await provider.dnsRecords('example.com', 'builds.example.com'),
      [made],
    )
    await provider.updateDnsRecord('example.com', made.id, '203.0.113.6')
    assert.equal(
      (await provider.dnsRecords('example.com', 'builds.example.com'))[0]!.data,
      '203.0.113.6',
    )
    await provider.deleteDnsRecord('example.com', made.id)
    // A record already gone is not an error.
    await provider.deleteDnsRecord('example.com', made.id)
    assert.deepEqual(
      await provider.dnsRecords('example.com', 'builds.example.com'),
      [],
    )
    await provider.firewall(
      'mason-host-x',
      [
        { port: 80, sources: ['0.0.0.0/0'] },
        { port: 9310, sources: ['203.0.113.7'] },
      ],
      'mason-host-x',
    )
    assert(api.firewalls.some((firewall) => firewall.name === 'mason-host-x'))
    await provider.deleteFirewall('mason-host-x')
    assert(!api.firewalls.some((firewall) => firewall.name === 'mason-host-x'))
    api.fail = { status: 500, message: 'down' }
    await assert.rejects(
      provider.deleteDnsRecord('example.com', '1'),
      (error: unknown) =>
        error instanceof ProviderError && error.kind === 'unavailable',
    )
  })

  it('U6.3 makes, lists and deletes Spaces keys', async () => {
    const made = await provider.createSpacesKey('mason-host-x', [
      { bucket: 'mason-x', permission: 'readwrite' },
    ])
    assert.equal(made.secret, 'secret')
    assert.deepEqual(await provider.spacesKeys(), [
      { id: made.id, name: 'mason-host-x' },
    ])
    assert.deepEqual(
      api.requests.find((request) => request.path === '/v2/spaces/keys')?.body,
      {
        name: 'mason-host-x',
        grants: [{ bucket: 'mason-x', permission: 'readwrite' }],
      },
    )
    await provider.deleteSpacesKey(made.id)
    // A key already gone is not an error.
    await provider.deleteSpacesKey(made.id)
    assert.deepEqual(await provider.spacesKeys(), [])
    api.fail = { status: 401, message: 'Unable to authenticate you' }
    await assert.rejects(
      provider.deleteSpacesKey('x'),
      (error: unknown) =>
        error instanceof ProviderError && error.kind === 'auth',
    )
  })
})
