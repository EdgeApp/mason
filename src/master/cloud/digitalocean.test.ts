import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { after, before, describe, it } from 'mocha'
import {
  DigitalOcean,
  isPendingEvent,
  isAssignLate,
  isUnassignLate,
  ProviderError,
} from './digitalocean.js'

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
  databases = new Map<string, Json>()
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
  /** The next response's status, message and extra headers, once; `raw` sends that body as HTML instead. */
  fail:
    | {
        status: number
        message: string
        headers?: Record<string, string>
        raw?: string
      }
    | undefined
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
        const send = (
          status: number,
          value?: unknown,
          headers: Record<string, string> = {},
        ): void => {
          res.writeHead(status, {
            'Content-Type': 'application/json',
            ...headers,
          })
          res.end(value == null ? '' : JSON.stringify(value))
        }
        if (this.fail != null) {
          const failure = this.fail
          this.fail = undefined
          if (failure.raw != null) {
            res.writeHead(failure.status, { 'Content-Type': 'text/html' })
            res.end(failure.raw)
            return
          }
          send(
            failure.status,
            { id: 'error', message: failure.message },
            failure.headers,
          )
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
        } else if (
          (match = /^POST \/v2\/images\/(\d+)\/actions$/.exec(route)) != null
        ) {
          const id = this.next++
          const startedAt = this.actionStart ?? new Date().toISOString()
          this.actions.set(id, { polls: 0, type: body.type, startedAt })
          // The image gains the region when the copy is posted, as the
          // listing shows it once the copy completes.
          const image = this.snapshots.get(match[1]!)
          if (image != null && !image.regions.includes(body.region))
            image.regions.push(body.region)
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
        } else if (route === 'GET /v2/databases/options') {
          send(200, {
            options: {
              mysql: { regions: ['nyc1'], versions: ['8'], layouts: [] },
              opensearch: {
                regions: ['nyc3', 'ams3'],
                versions: ['1', '2'],
                layouts: [
                  { num_nodes: 1, sizes: ['db-s-1vcpu-2gb'] },
                  { num_nodes: 3, sizes: ['db-s-2vcpu-4gb'] },
                ],
              },
            },
          })
        } else if (route === 'POST /v2/databases') {
          const database = {
            id: `db-${this.next++}`,
            ...body,
            status: 'creating',
            connection: {
              host: 'db.example.com',
              port: 25060,
              user: 'doadmin',
              password: 'db-password',
              ssl: true,
            },
          }
          this.databases.set(database.id, database)
          send(201, { database })
        } else if (
          (match = /^(GET|DELETE) \/v2\/databases\/([^/]+)$/.exec(route)) !=
          null
        ) {
          const database = this.databases.get(match[2]!)
          if (database == null) send(404, { message: 'no database' })
          else if (match[1] === 'GET') send(200, { database })
          else {
            this.databases.delete(database.id)
            send(204)
          }
        } else if (
          (match = /^PUT \/v2\/databases\/([^/]+)\/firewall$/.exec(route)) !=
          null
        ) {
          this.databases.get(match[1]!)!.rules = body.rules
          send(204)
        } else if (
          (match = /^GET \/v2\/databases\/([^/]+)\/ca$/.exec(route)) != null
        ) {
          if (match[1] === 'db-noca') send(404, { message: 'no ca' })
          else
            send(200, {
              ca: {
                certificate: Buffer.from(
                  '-----BEGIN CERTIFICATE-----\nCA\n-----END CERTIFICATE-----\n',
                ).toString('base64'),
              },
            })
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

  it('U5.2 posts a snapshot’s image transfer to another region without waiting, and waits for it by id', async () => {
    const machine = await provider.create({
      name: 'transfer',
      region: 'nyc3',
      size: 's-1vcpu-1gb',
      image: 'x',
      tags: ['mason-tm-m0'],
      userData: '',
    })
    const taken = await provider.snapshot(machine.id, 'mason-tm-m0-ts-t')
    const before = api.requests.length
    const transfer = await provider.startTransfer(taken.id, 'ams3')
    assert(Number.isFinite(transfer.startedAt))
    assert.deepEqual(
      api.requests
        .slice(before)
        .map((request) => [request.method, request.path, request.body]),
      [
        [
          'POST',
          `/v2/images/${taken.id}/actions`,
          { type: 'transfer', region: 'ams3' },
        ],
      ],
    )
    await provider.waitAction(transfer.actionId)
    const listed = (await provider.snapshots()).find(
      (entry) => entry.id === taken.id,
    )!
    assert.deepEqual(listed.regions, ['nyc3', 'sfo3', 'ams3'])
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
    const reads = (): number =>
      api.requests.filter((request) => request.path.startsWith('/v2/sizes'))
        .length
    const before = reads()
    assert.deepEqual((await provider.sizeFacts()).get('s-1vcpu-1gb'), {
      priceHourly: 0.00893,
      cores: 1,
      memoryGb: 1,
      diskGb: 25,
    })
    assert.equal(await provider.priceHourly('s-1vcpu-1gb'), 0.00893)
    assert.equal(reads(), before + 1)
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

  it('U3.1 reads how long a 429 or 503 asks to wait: Retry-After seconds or date, else a spent 429’s ratelimit-reset', async () => {
    const now = Date.UTC(2026, 11, 7, 12)
    const timed = new DigitalOcean(
      't',
      api.base,
      async () => undefined,
      () => now,
    )
    const waited = async (
      status: number,
      headers: Record<string, string>,
    ): Promise<ProviderError> => {
      api.fail = { status, message: 'slow down', headers }
      const error = await timed.priceHourly('x').then(
        () => assert.fail('resolved'),
        (thrown: unknown) => thrown,
      )
      assert(error instanceof ProviderError)
      return error
    }
    const seconds = await waited(429, { 'Retry-After': '7' })
    assert.equal(seconds.kind, 'rate')
    assert.equal(seconds.status, 429)
    assert.equal(seconds.retryAfterMs, 7000)
    assert.equal(
      (
        await waited(429, {
          'Retry-After': new Date(now + 12_000).toUTCString(),
        })
      ).retryAfterMs,
      12_000,
    )
    // A date already past waits nothing.
    assert.equal(
      (
        await waited(429, {
          'Retry-After': new Date(now - 60_000).toUTCString(),
        })
      ).retryAfterMs,
      0,
    )
    const spent = { 'ratelimit-remaining': '0' }
    assert.equal(
      (
        await waited(429, {
          ...spent,
          'ratelimit-reset': String(now / 1000 + 30),
        })
      ).retryAfterMs,
      30_000,
    )
    assert.equal(
      (
        await waited(429, {
          ...spent,
          'ratelimit-reset': String(now / 1000 - 30),
        })
      ).retryAfterMs,
      0,
    )
    // An unreadable Retry-After falls back to ratelimit-reset, then to none.
    assert.equal(
      (
        await waited(429, {
          ...spent,
          'Retry-After': 'soon',
          'ratelimit-reset': String(now / 1000 + 4),
        })
      ).retryAfterMs,
      4000,
    )
    // ratelimit-reset rides on every answer: a burst 429 with allowance
    // left, or a 503, does not wait for it.
    const reset = { 'ratelimit-reset': String(now / 1000 + 3000) }
    assert.equal(
      (await waited(429, { ...reset, 'ratelimit-remaining': '4000' }))
        .retryAfterMs,
      undefined,
    )
    assert.equal((await waited(429, reset)).retryAfterMs, undefined)
    assert.equal(
      (await waited(503, { ...reset, 'ratelimit-remaining': '0' }))
        .retryAfterMs,
      undefined,
    )
    assert.equal((await waited(429, {})).retryAfterMs, undefined)
    const down = await waited(503, { 'Retry-After': '2' })
    assert.equal(down.kind, 'unavailable')
    assert.equal(down.retryAfterMs, 2000)
    // Only a 429 or a 503 carries it.
    assert.equal(
      (await waited(500, { 'Retry-After': '2' })).retryAfterMs,
      undefined,
    )
  })

  it('U3.1 maps a refusal whose body is not JSON (an edge’s HTML 502 or 504) by its status', async () => {
    for (const [status, kind] of [
      [502, 'unavailable'],
      [504, 'unavailable'],
      [429, 'rate'],
      [403, 'auth'],
    ] as const) {
      api.fail = {
        status,
        message: '',
        raw: '<html><body>Bad Gateway</body></html>',
      }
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
          assert.equal(error.status, status)
          assert.equal(error.message, `DigitalOcean POST /droplets: ${status}`)
          return true
        },
      )
    }
  })

  it('U16 an answer cut off part way is an unreachable DigitalOcean, and a cut-off refusal keeps its status’s kind', async () => {
    let status = 201
    const server = createServer((req, res) => {
      req.resume()
      res.writeHead(status, { 'content-length': '500' })
      res.write('{"k', () => req.socket.destroy())
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    try {
      const { port } = server.address() as { port: number }
      const cut = new DigitalOcean('dop_v1_token', `http://127.0.0.1:${port}`)
      for (const [answered, kind, message] of [
        [201, 'unavailable', 'DigitalOcean is unreachable: terminated'],
        [500, 'unavailable', 'DigitalOcean POST /spaces/keys: 500'],
        [403, 'auth', 'DigitalOcean POST /spaces/keys: 403'],
      ] as const) {
        status = answered
        await assert.rejects(
          cut.createSpacesKey('mason-host-x', []),
          (error: unknown) => {
            assert(error instanceof ProviderError)
            assert.deepEqual(
              { kind: error.kind, message: error.message },
              { kind, message },
            )
            return true
          },
        )
      }
    } finally {
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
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
              cpuClass: 'regular',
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

  it('U11.10 Managed OpenSearch: the options, a create, its status and connection, the firewall, the CA and the delete', async () => {
    api.requests.length = 0
    assert.deepEqual(await provider.databaseOptions(), {
      regions: ['nyc3', 'ams3'],
      versions: ['1', '2'],
      layouts: [
        { num_nodes: 1, sizes: ['db-s-1vcpu-2gb'] },
        { num_nodes: 3, sizes: ['db-s-2vcpu-4gb'] },
      ],
    })
    const spec = {
      name: 'mason-logs-abcdef12',
      engine: 'opensearch' as const,
      version: '2',
      region: 'nyc3',
      size: 'db-s-1vcpu-2gb',
      num_nodes: 1,
      tags: ['mason', 'mason-logs'],
    }
    const made = await provider.createDatabase(spec)
    assert.equal(made.status, 'creating')
    assert.equal(made.name, 'mason-logs-abcdef12')
    const request = api.requests.find(
      (entry) => entry.method === 'POST' && entry.path === '/v2/databases',
    )
    assert.deepEqual(request?.body, spec)
    assert.equal(request?.auth, 'Bearer dop_v1_token')
    api.databases.get(made.id).status = 'online'
    assert.deepEqual(await provider.database(made.id), {
      id: made.id,
      name: 'mason-logs-abcdef12',
      status: 'online',
      connection: {
        host: 'db.example.com',
        port: 25060,
        user: 'doadmin',
        password: 'db-password',
      },
    })
    // No connection yet: none in the answer.
    api.databases.set('db-bare', {
      id: 'db-bare',
      name: 'b',
      status: 'creating',
    })
    assert.deepEqual(await provider.database('db-bare'), {
      id: 'db-bare',
      name: 'b',
      status: 'creating',
    })
    await provider.databaseFirewall(made.id, ['203.0.113.7'])
    assert.deepEqual(
      api.requests.find(
        (entry) => entry.path === `/v2/databases/${made.id}/firewall`,
      ),
      {
        method: 'PUT',
        path: `/v2/databases/${made.id}/firewall`,
        body: { rules: [{ type: 'ip_addr', value: '203.0.113.7' }] },
        auth: 'Bearer dop_v1_token',
      },
    )
    assert.equal(
      await provider.databaseCa(made.id),
      '-----BEGIN CERTIFICATE-----\nCA\n-----END CERTIFICATE-----\n',
    )
    assert.equal(await provider.databaseCa('db-noca'), undefined)
    await provider.deleteDatabase(made.id)
    assert(
      api.requests.some(
        (entry) =>
          entry.method === 'DELETE' &&
          entry.path === `/v2/databases/${made.id}`,
      ),
    )
    // Already gone: deleted.
    await provider.deleteDatabase(made.id)
    await assert.rejects(provider.database(made.id), (error: unknown) => {
      assert(error instanceof ProviderError)
      assert.equal(error.kind, 'missing')
      return true
    })
    for (const [status, message, kind] of [
      [401, 'Unable to authenticate you', 'auth'],
      [
        422,
        'You have reached the database cluster limit for your account',
        'quota',
      ],
      [422, 'region is invalid', 'other'],
      [503, 'unavailable', 'unavailable'],
    ] as const) {
      api.fail = { status, message }
      await assert.rejects(provider.createDatabase(spec), (error: unknown) => {
        assert(error instanceof ProviderError)
        assert.equal(error.kind, kind)
        assert.equal(
          error.message,
          `DigitalOcean POST /databases: ${status} ${message}`,
        )
        return true
      })
    }
    for (const call of [
      (): Promise<unknown> => provider.databaseCa('x'),
      (): Promise<unknown> => provider.deleteDatabase('x'),
    ]) {
      api.fail = { status: 401, message: 'Unable to authenticate you' }
      await assert.rejects(
        call(),
        (error: unknown) =>
          error instanceof ProviderError && error.kind === 'auth',
      )
    }
  })
})

/**
 * DigitalOcean's reserved-IP and A-record routes. Any DNS write fails the
 * test: no reserved-IP or record read writes DNS.
 */
class ReservedIpApi {
  server!: Server
  base = ''
  readonly requests: string[] = []
  readonly bodies: Json[] = []
  /**
   * By address: region, droplet, how many more reads it stays locked, and
   * the droplet the action holding it leaves it on (none: where it is).
   */
  readonly ips = new Map<
    string,
    {
      region: string
      droplet: number | null
      lockedReads: number
      movesTo?: number | null
    }
  >()
  /** By action id: how many polls before it settles, and how it ends. */
  readonly actions = new Map<
    number,
    {
      ip: string
      polls: number
      end: 'completed' | 'errored' | 'error' | 'never'
      apply: () => void
    }
  >()
  /** How the next action ends, and after how many polls. */
  nextEnd: {
    end: 'completed' | 'errored' | 'error' | 'never'
    polls: number
  } = {
    end: 'completed',
    polls: 1,
  }
  /** A 404 for the next action's POST, as for an IP deleted meanwhile. */
  vanishOnPost = false
  /** How many of the next action POSTs DigitalOcean refuses with 422, as for a droplet still settling. */
  unprocessable = 0
  /** The 422's message; none sends it with an empty body. */
  unprocessableMessage: string | undefined =
    'The reserved IP action is unprocessable.'
  records: Array<{ id: number; name: string; data: string }> = []
  dnsWrites: string[] = []
  private next = 900

  async start(): Promise<void> {
    this.server = createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', (chunk: Buffer) => chunks.push(chunk))
      req.on('end', () => {
        const text = Buffer.concat(chunks).toString()
        const body = text === '' ? undefined : (JSON.parse(text) as Json)
        const url = new URL(req.url!, 'http://api')
        this.requests.push(`${req.method} ${url.pathname}${url.search}`)
        if (body != null) this.bodies.push(body)
        const send = (status: number, value?: unknown): void => {
          res.writeHead(status, { 'Content-Type': 'application/json' })
          res.end(value == null ? '' : JSON.stringify(value))
        }
        const missing = (): void =>
          send(404, {
            id: 'not_found',
            message: 'The resource you were accessing could not be found.',
          })
        const view = (ip: string): Json => {
          const entry = this.ips.get(ip)!
          const locked = entry.lockedReads > 0
          const droplet = entry.droplet
          if (locked) entry.lockedReads--
          if (entry.lockedReads === 0 && entry.movesTo !== undefined) {
            entry.droplet = entry.movesTo
            delete entry.movesTo
          }
          return {
            ip,
            region: { slug: entry.region, name: entry.region },
            droplet: droplet == null ? null : { id: droplet },
            locked,
            project_id: 'p',
          }
        }
        let match: RegExpExecArray | null
        const route = `${req.method} ${url.pathname}`
        if (url.pathname.startsWith('/v2/domains') && req.method !== 'GET') {
          this.dnsWrites.push(route)
          send(500, { id: 'error', message: 'no DNS writes here' })
        } else if (route === 'GET /v2/reserved_ips') {
          const page = Number(url.searchParams.get('page'))
          const all = [...this.ips.keys()]
          send(200, {
            reserved_ips: all.slice(page - 1, page).map(view),
            links: page < all.length ? { pages: { next: 'more' } } : {},
          })
        } else if (
          (match = /^GET \/v2\/reserved_ips\/([0-9.]+)$/.exec(route)) != null
        ) {
          if (this.ips.has(match[1]!))
            send(200, { reserved_ip: view(match[1]!) })
          else missing()
        } else if (
          (match = /^POST \/v2\/reserved_ips\/([0-9.]+)\/actions$/.exec(
            route,
          )) != null
        ) {
          const ip = match[1]!
          if (this.unprocessable > 0) {
            this.unprocessable--
            send(
              422,
              this.unprocessableMessage == null
                ? undefined
                : {
                    id: 'unprocessable_entity',
                    message: this.unprocessableMessage,
                  },
            )
            return
          }
          if (this.vanishOnPost || !this.ips.has(ip)) {
            this.vanishOnPost = false
            missing()
            return
          }
          const id = this.next++
          const entry = this.ips.get(ip)!
          this.actions.set(id, {
            ip,
            ...this.nextEnd,
            apply: () => {
              entry.droplet = body.type === 'assign' ? body.droplet_id : null
            },
          })
          send(201, { action: { id, status: 'in-progress', type: body.type } })
        } else if (
          (match = /^GET \/v2\/reserved_ips\/([0-9.]+)\/actions\/(\d+)$/.exec(
            route,
          )) != null
        ) {
          const action = this.actions.get(Number(match[2]))!
          let status = 'in-progress'
          if (action.end !== 'never' && --action.polls <= 0) {
            status = action.end
            if (status === 'completed') action.apply()
          }
          send(200, { action: { id: Number(match[2]), status } })
        } else if (
          (match = /^GET \/v2\/domains\/([^/]+)\/records$/.exec(route)) != null
        ) {
          const page = Number(url.searchParams.get('page'))
          assert.equal(url.searchParams.get('type'), 'A')
          send(200, {
            domain_records: this.records.slice((page - 1) * 2, page * 2),
            links:
              page * 2 < this.records.length ? { pages: { next: 'more' } } : {},
          })
        } else missing()
      })
    })
    await new Promise<void>((resolve) =>
      this.server.listen(0, '127.0.0.1', resolve),
    )
    this.base = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}/v2`
  }
}

describe('DigitalOcean reserved IPs and A records', () => {
  const api = new ReservedIpApi()
  let clock = 1_000_000
  const waits: number[] = []
  let provider: DigitalOcean
  before(async () => {
    await api.start()
    provider = new DigitalOcean(
      'dop_v1_token',
      api.base,
      async (ms) => {
        waits.push(ms)
        clock += ms
      },
      () => clock,
    )
  })
  after(() => {
    api.server.close()
  })
  const reset = (): void => {
    api.requests.length = 0
    api.bodies.length = 0
    waits.length = 0
    api.nextEnd = { end: 'completed', polls: 1 }
  }

  it('lists reserved IPs across pages and reads one; a missing one is undefined', async () => {
    api.ips.set('203.0.113.10', {
      region: 'nyc3',
      droplet: null,
      lockedReads: 0,
    })
    api.ips.set('203.0.113.11', {
      region: 'sfo3',
      droplet: 42,
      lockedReads: 0,
    })
    reset()
    assert.deepEqual(await provider.reservedIps(), [
      { ip: '203.0.113.10', region: 'nyc3', locked: false },
      { ip: '203.0.113.11', region: 'sfo3', dropletId: '42', locked: false },
    ])
    assert.deepEqual(api.requests, [
      'GET /v2/reserved_ips?per_page=200&page=1',
      'GET /v2/reserved_ips?per_page=200&page=2',
    ])
    assert.deepEqual(await provider.reservedIp('203.0.113.11'), {
      ip: '203.0.113.11',
      region: 'sfo3',
      dropletId: '42',
      locked: false,
    })
    assert.equal(await provider.reservedIp('203.0.113.99'), undefined)
  })

  it('assigns through an action it polls every 2 s to completed, after waiting out a lock', async () => {
    api.ips.set('203.0.113.10', {
      region: 'nyc3',
      droplet: null,
      lockedReads: 2,
    })
    reset()
    api.nextEnd = { end: 'completed', polls: 3 }
    await provider.assignReservedIp('203.0.113.10', '77')
    assert.equal(api.ips.get('203.0.113.10')!.droplet, 77)
    assert.deepEqual(api.bodies, [{ type: 'assign', droplet_id: 77 }])
    assert.deepEqual(
      api.requests.map((request) => request.replace(/\d{3}$/, 'N')),
      [
        'GET /v2/reserved_ips/203.0.113.10',
        'GET /v2/reserved_ips/203.0.113.10',
        'GET /v2/reserved_ips/203.0.113.10',
        'POST /v2/reserved_ips/203.0.113.10/actions',
        'GET /v2/reserved_ips/203.0.113.10/actions/N',
        'GET /v2/reserved_ips/203.0.113.10/actions/N',
        'GET /v2/reserved_ips/203.0.113.10/actions/N',
      ],
    )
    assert(waits.every((ms) => ms === 2000))
    // Already on that droplet: nothing is posted.
    reset()
    await provider.assignReservedIp('203.0.113.10', '77')
    assert.deepEqual(api.requests, ['GET /v2/reserved_ips/203.0.113.10'])
    // No such IP.
    await assert.rejects(
      provider.assignReservedIp('203.0.113.99', '77'),
      (error: unknown) =>
        error instanceof ProviderError &&
        error.kind === 'missing' &&
        error.message === 'DigitalOcean has no reserved IP 203.0.113.99',
    )
    // A droplet still settling refuses the assign with 422: asked again
    // every 2 s, for up to 5 minutes; past them, the refusal stands.
    api.ips.get('203.0.113.10')!.droplet = null
    reset()
    api.unprocessable = 2
    await provider.assignReservedIp('203.0.113.10', '79')
    assert.equal(api.ips.get('203.0.113.10')!.droplet, 79)
    assert.equal(
      api.requests.filter(
        (request) => request === 'POST /v2/reserved_ips/203.0.113.10/actions',
      ).length,
      3,
    )
    // A 422 with an empty body is asked again too.
    api.ips.get('203.0.113.10')!.droplet = null
    reset()
    api.unprocessable = 1
    api.unprocessableMessage = undefined
    await provider.assignReservedIp('203.0.113.10', '79')
    assert.equal(api.ips.get('203.0.113.10')!.droplet, 79)
    api.unprocessableMessage = 'The reserved IP action is unprocessable.'
    // Refused for longer than 90 s, then taken: still assigned.
    api.ips.get('203.0.113.10')!.droplet = null
    reset()
    api.unprocessable = 60
    await provider.assignReservedIp('203.0.113.10', '79')
    assert.equal(api.ips.get('203.0.113.10')!.droplet, 79)
    reset()
    api.unprocessable = 1000
    const settling = clock
    await assert.rejects(
      provider.assignReservedIp('203.0.113.10', '80'),
      (error: unknown) =>
        error instanceof ProviderError &&
        error.kind === 'other' &&
        error.status === 422 &&
        error.message ===
          'DigitalOcean POST /reserved_ips/203.0.113.10/actions: 422 The reserved IP action is unprocessable.',
    )
    assert(clock - settling >= 300_000 && clock - settling < 303_000)
    api.unprocessable = 0
    // An unassign is not asked again.
    api.unprocessable = 1
    await assert.rejects(provider.unassignReservedIp('203.0.113.10'), / 422 /)
    api.unprocessable = 0
    // Deleted between the read and the action.
    api.vanishOnPost = true
    await assert.rejects(
      provider.assignReservedIp('203.0.113.11', '77'),
      (error: unknown) =>
        error instanceof ProviderError && error.kind === 'missing',
    )
  })

  it('fails an errored action, and one or a lock that outlasts 90 s', async () => {
    api.ips.set('203.0.113.10', {
      region: 'nyc3',
      droplet: null,
      lockedReads: 0,
    })
    reset()
    api.nextEnd = { end: 'errored', polls: 1 }
    await assert.rejects(
      provider.assignReservedIp('203.0.113.10', '78'),
      (error: unknown) =>
        error instanceof ProviderError &&
        error.kind === 'other' &&
        error.message ===
          'DigitalOcean assign of reserved IP 203.0.113.10 failed',
    )
    // The reserved-IP actions API answers a failed action as `error`.
    reset()
    api.nextEnd = { end: 'error', polls: 1 }
    const failing = clock
    await assert.rejects(
      provider.assignReservedIp('203.0.113.10', '78'),
      /DigitalOcean assign of reserved IP 203\.0\.113\.10 failed/,
    )
    assert(clock - failing < 90_000)
    reset()
    api.nextEnd = { end: 'never', polls: 0 }
    const start = clock
    await assert.rejects(
      provider.assignReservedIp('203.0.113.10', '78'),
      (error: unknown) =>
        error instanceof ProviderError &&
        error.kind === 'other' &&
        error.message ===
          'DigitalOcean assign of reserved IP 203.0.113.10 did not finish in 90 s' &&
        isAssignLate(error) &&
        !isUnassignLate(error),
    )
    assert.equal(clock - start, 90_000)
    reset()
    api.ips.get('203.0.113.11')!.lockedReads = 1000
    await assert.rejects(
      provider.unassignReservedIp('203.0.113.11'),
      (error: unknown) =>
        /did not finish in 90 s/.test((error as Error).message) &&
        isUnassignLate(error),
    )
    api.ips.get('203.0.113.11')!.lockedReads = 0
    // An unassign still running after 90 s is late too, and one asked
    // again finds the IP off its droplet.
    api.ips.set('203.0.113.12', {
      region: 'nyc3',
      droplet: 42,
      lockedReads: 0,
    })
    reset()
    api.nextEnd = { end: 'never', polls: 0 }
    await assert.rejects(
      provider.unassignReservedIp('203.0.113.12', '42'),
      isUnassignLate,
    )
    api.ips.get('203.0.113.12')!.droplet = null
    await provider.unassignReservedIp('203.0.113.12', '42')
  })

  it('unassigns through an action; an IP on no droplet, or none at all, is done', async () => {
    api.ips.set('203.0.113.11', {
      region: 'sfo3',
      droplet: 42,
      lockedReads: 0,
    })
    reset()
    await provider.unassignReservedIp('203.0.113.11')
    assert.equal(api.ips.get('203.0.113.11')!.droplet, null)
    assert.deepEqual(api.bodies, [{ type: 'unassign' }])
    reset()
    await provider.unassignReservedIp('203.0.113.11')
    assert.deepEqual(api.requests, ['GET /v2/reserved_ips/203.0.113.11'])
    reset()
    await provider.unassignReservedIp('203.0.113.99')
    assert.deepEqual(api.requests, ['GET /v2/reserved_ips/203.0.113.99'])
    // Deleted between the read and the action: done.
    api.ips.get('203.0.113.11')!.droplet = 43
    api.vanishOnPost = true
    await provider.unassignReservedIp('203.0.113.11')
  })

  it('unassigns from a droplet only an IP still on it once a lock clears', async () => {
    // An action moving the IP from 42 to 43 holds it: nothing is posted.
    api.ips.set('203.0.113.12', {
      region: 'sfo3',
      droplet: 42,
      lockedReads: 2,
      movesTo: 43,
    })
    reset()
    await provider.unassignReservedIp('203.0.113.12', '42')
    assert.equal(api.ips.get('203.0.113.12')!.droplet, 43)
    assert.deepEqual(api.requests, [
      'GET /v2/reserved_ips/203.0.113.12',
      'GET /v2/reserved_ips/203.0.113.12',
      'GET /v2/reserved_ips/203.0.113.12',
    ])
    // Unlocked on another droplet from the start: nothing either.
    reset()
    await provider.unassignReservedIp('203.0.113.12', '42')
    assert.deepEqual(api.requests, ['GET /v2/reserved_ips/203.0.113.12'])
    // Still on the droplet once the lock clears: unassigned.
    api.ips.set('203.0.113.12', {
      region: 'sfo3',
      droplet: 42,
      lockedReads: 1,
    })
    reset()
    await provider.unassignReservedIp('203.0.113.12', '42')
    assert.equal(api.ips.get('203.0.113.12')!.droplet, null)
    assert.deepEqual(api.bodies, [{ type: 'unassign' }])
  })

  it('lists a domain’s A records across pages, with @ as the domain, and writes no DNS', async () => {
    api.records = [
      { id: 1, name: '@', data: '203.0.113.10' },
      { id: 2, name: 'pair-1', data: '203.0.113.11' },
      { id: 3, name: 'www', data: '198.51.100.5' },
    ]
    reset()
    assert.deepEqual(await provider.aRecords('example.com'), [
      { id: '1', name: 'example.com', label: '@', data: '203.0.113.10' },
      {
        id: '2',
        name: 'pair-1.example.com',
        label: 'pair-1',
        data: '203.0.113.11',
      },
      { id: '3', name: 'www.example.com', label: 'www', data: '198.51.100.5' },
    ])
    assert.deepEqual(api.requests, [
      'GET /v2/domains/example.com/records?type=A&per_page=200&page=1',
      'GET /v2/domains/example.com/records?type=A&per_page=200&page=2',
    ])
    assert.deepEqual(api.dnsWrites, [])
  })
})
