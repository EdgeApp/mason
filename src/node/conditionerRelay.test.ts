import assert from 'node:assert/strict'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import { afterEach, describe, it } from 'mocha'
import { conditionerCall, pairConditioner } from '../conditioner/client.js'
import { nodeKey } from '../conditioner/sign.js'
import type {
  DiscoveredDevice,
  PushedConditioner,
} from '../shared/api/testDevices.js'
import {
  fakeConditioner,
  type FakeConditioner,
} from '../test/fakeConditioner.js'
import {
  ConditionerRelay,
  mentionsIp,
  shapeValues,
  type ConditionerRelayOptions,
} from './conditionerRelay.js'
import type { EngineSupervisor } from './engine.js'
import { TestDevicesNode } from './testDevicesConfig.js'

const root = (name: string): string =>
  mkdtempSync(path.join(realpathSync(process.env.MASON_TEST_ROOT!), name))

/** The set body the engine fills for `Values{LatencyMs: 100}`, as netshape's fixture holds it. */
const SET_BODY = readFileSync(
  path.join(
    import.meta.dirname,
    '..',
    '..',
    'engine',
    'pkg',
    'netshape',
    'testdata',
    'conditioner-set-body.json',
  ),
  'utf8',
).trim()

const NODE = 'mldsa65:node'

interface Rig {
  dir: string
  gateway: FakeConditioner
  relay: ConditionerRelay
  devices: Map<string, DiscoveredDevice>
  leases: {
    list: string[] | undefined
    asked: number
    /** The started leases' devices (`activeLeases`). */
    active: string[] | undefined
  }
  logs: string[]
  credentials: PushedConditioner
  /** What the last push named, by conditioner id: 7, the rig's gateway, unless a test adds one. */
  conditioners: Record<string, PushedConditioner>
  send: (
    method: string,
    device: string,
    body?: string,
    token?: string,
  ) => Promise<{ status: number; text: string }>
  shapeBodies: () => Array<{ merge?: boolean; shapes: unknown[] }>
}

const rigs: Rig[] = []
/** Gateways a test starts besides its rig's. */
const gateways: FakeConditioner[] = []
afterEach(async () => {
  for (const rig of rigs.splice(0)) {
    await rig.relay.close()
    await rig.gateway.stop()
  }
  for (const gateway of gateways.splice(0)) await gateway.stop()
})

/** A fake gateway paired with a master, with this node's key in its set, and the credentials a push gives the node. */
async function pairedForNode(
  gateway: FakeConditioner,
  pair = true,
): Promise<PushedConditioner> {
  if (pair) {
    const paired = await pairConditioner({
      address: gateway.address,
      key: gateway.key,
      masterId: 'mldsa65:master',
    })
    await conditionerCall({
      address: gateway.address,
      certHash: gateway.certHash,
      method: 'PUT',
      path: '/v1/keys',
      body: { keyIds: [NODE] },
      key: paired.rootKey,
    })
  }
  return {
    host: '127.0.0.1',
    port: Number(gateway.address.split(':')[1]),
    certHash: gateway.certHash,
    keyId: NODE,
    key: nodeKey(gateway.rootKey!, NODE).toString('base64url'),
  }
}

async function rig(
  options: {
    dir?: string
    gateway?: FakeConditioner
    engineRunning?: () => boolean
    addressNow?: (id: string) => Promise<DiscoveredDevice>
    changed?: () => void
  } = {},
): Promise<Rig> {
  const gateway = options.gateway ?? (await fakeConditioner())
  const credentials = await pairedForNode(gateway, options.gateway == null)
  const conditioners: Record<string, PushedConditioner> = { '7': credentials }
  const dir = options.dir ?? root('relay-')
  const devices = new Map<string, DiscoveredDevice>()
  const leases: Rig['leases'] = { list: [], asked: 0, active: [] }
  const logs: string[] = []
  const relayOptions: ConditionerRelayOptions = {
    dir,
    credentials: () => conditioners,
    device: async (id) => await Promise.resolve(devices.get(id)),
    leases: async () => {
      leases.asked++
      return await Promise.resolve(leases.list)
    },
    activeLeases: async () => await Promise.resolve(leases.active),
    log: (line) => logs.push(line),
    ...(options.engineRunning == null
      ? {}
      : { engineRunning: options.engineRunning }),
    ...(options.addressNow == null ? {} : { addressNow: options.addressNow }),
    ...(options.changed == null ? {} : { changed: options.changed }),
  }
  const relay = new ConditionerRelay(relayOptions)
  const endpoint = await relay.listen()
  const out: Rig = {
    dir,
    gateway,
    relay,
    devices,
    leases,
    logs,
    credentials,
    conditioners,
    async send(method, device, body, token = endpoint.token) {
      const response = await fetch(
        `http://127.0.0.1:${endpoint.port}/conditioners/7/devices/${encodeURIComponent(device)}/shape`,
        {
          method,
          headers: {
            ...(token === '' ? {} : { Authorization: `Bearer ${token}` }),
            ...(body == null ? {} : { 'Content-Type': 'application/json' }),
          },
          ...(body == null ? {} : { body }),
        },
      )
      return { status: response.status, text: await response.text() }
    },
    shapeBodies: () =>
      gateway.shapes as Array<{ merge?: boolean; shapes: unknown[] }>,
  }
  rigs.push(out)
  return out
}

const phone = (
  id: string,
  ipv4?: string,
  reason?: string,
): DiscoveredDevice => ({
  id,
  platform: 'android',
  kind: 'device',
  ...(ipv4 == null
    ? {}
    : { address: { ipv4, source: 'adb', readAt: '2026-12-06T00:00:00Z' } }),
  ...(reason == null ? {} : { prep: { state: 'ready', reason } }),
})

const until = async (check: () => boolean, what: string): Promise<void> => {
  const end = Date.now() + 5000
  while (!check()) {
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

describe('ConditionerRelay', function () {
  this.timeout(20_000)

  it('listens on loopback only and refuses a missing or wrong bearer with 401', async () => {
    const r = await rig()
    const address = (
      r.relay as unknown as { server: { address(): { address: string } } }
    ).server.address()
    assert.equal(address.address, '127.0.0.1')
    r.devices.set('p1', phone('p1', '10.10.5.10'))
    assert.equal((await r.send('POST', 'p1', SET_BODY, '')).status, 401)
    assert.equal((await r.send('POST', 'p1', SET_BODY, 'wrong')).status, 401)
    assert.equal((await r.send('DELETE', 'p1', undefined, 'wrong')).status, 401)
    assert.equal(r.gateway.shapes.length, 0)
  })

  it('posts the engine’s filled body as the conditioner’s merge shape, zeros as numbers, and records the IP', async () => {
    const r = await rig()
    r.devices.set('p1', phone('p1', '10.10.5.10'))
    r.gateway.devices = [
      { mac: 'AA:BB:CC:00:00:01', ip: '10.10.5.10' },
      { mac: 'aa:bb:cc:00:00:02', ip: '10.10.5.20' },
    ]
    const answer = await r.send('POST', 'p1', SET_BODY)
    assert.equal(answer.status, 200, answer.text)
    assert.deepEqual(r.shapeBodies(), [
      {
        merge: true,
        shapes: [
          {
            ip: '10.10.5.10',
            direction: 'both',
            mbit: 0,
            latencyMs: 100,
            jitterMs: 0,
            lossPct: 0,
          },
        ],
      },
    ])
    // Signed with the node's key, not the master's.
    assert.equal(
      r.gateway.requests.find((entry) => entry.path === '/v1/shape')?.keyId,
      NODE,
    )
    assert.deepEqual(r.relay.shaped(), {
      shapedIps: { p1: ['10.10.5.10'] },
      gatewayMac: { p1: 'aa:bb:cc:00:00:01' },
      conditioners: { p1: 7 },
    })
    assert.deepEqual(
      JSON.parse(readFileSync(r.relay.file, 'utf8')),
      r.relay.shaped(),
    )
    assert.equal(statSync(r.relay.file).mode & 0o777, 0o600)
  })

  it('shapes and resets a pushed device by the calls masond writes for the engine, before and after a masond restart', async () => {
    const r = await rig()
    r.gateway.devices = [{ mac: 'aa:bb:cc:00:00:01', ip: '10.10.5.10' }]
    const home = path.join(r.dir, 'daemon')
    mkdirSync(home, { recursive: true })
    const engine = {
      home,
      setPathPrefix: (): void => undefined,
    } as unknown as EngineSupervisor
    const logs: string[] = []
    const masond = (): { node: TestDevicesNode; relay: ConditionerRelay } => {
      const relay: ConditionerRelay = new ConditionerRelay({
        dir: r.dir,
        credentials: () => node.conditioners(),
        device: async (id) => await Promise.resolve(phone(id, '10.10.5.10')),
        leases: async () => await Promise.resolve([]),
        log: (line) => logs.push(line),
      })
      const node: TestDevicesNode = new TestDevicesNode({
        dir: r.dir,
        engine: (): EngineSupervisor => engine,
        report: (): boolean => true,
        log: (line): void => {
          logs.push(line)
        },
        relay: () => relay.endpoint,
      })
      return { node, relay }
    }
    const json = (file: string): Record<string, unknown> =>
      JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>
    /** Makes a call as the engine does: from config.json, with the token its secretsFile holds. */
    const call = async (
      name: 'setTrafficShape' | 'resetTrafficShape',
      body?: string,
    ): Promise<Response> => {
      const config = json(path.join(home, 'config.json'))
      const secrets = json(config.secretsFile as string)
      assert.deepEqual(Object.keys(secrets), ['CONDITIONER_RELAY'])
      const [device] = config.hubDevices as Array<{
        id: string
        trafficShaping: Record<
          string,
          { method: string; url: string; headers: Record<string, string> }
        >
      }>
      const { method, url, headers } = device!.trafficShaping[name]!
      return await fetch(url.replace('${deviceId}', device!.id), {
        method,
        headers: Object.fromEntries(
          Object.entries(headers).map(([header, value]) => [
            header,
            value.replace(
              /\{\{secret:(\w+)\}\}/g,
              (_, secret: string) => secrets[secret] as string,
            ),
          ]),
        ),
        ...(body == null ? {} : { body }),
      })
    }
    const shapeAndReset = async (): Promise<void> => {
      const set = await call('setTrafficShape', SET_BODY)
      assert.equal(set.status, 200, await set.text())
      assert.equal(r.gateway.active.get('10.10.5.10')?.latencyMs, 100)
      const reset = await call('resetTrafficShape')
      assert.equal(reset.status, 200, await reset.text())
      assert.deepEqual([...r.gateway.active.keys()], [])
    }
    const first = masond()
    await first.relay.listen()
    try {
      await first.node.apply({
        revision: 1,
        devices: [{ id: 'p1', shaping: { conditioner: 7 }, offered: true }],
        engine: {
          leaseMaxSeconds: 28800,
          reservationLeadSeconds: 86400,
          installAppHosts: [],
        },
        secrets: { conditioners: { '7': r.credentials } },
      })
      await shapeAndReset()
    } finally {
      await first.node.stop()
      await first.relay.close()
    }
    // As Mason 2.19 left the file: a shaping secret beside the token.
    const file = path.join(r.dir, 'test-secrets', 'shaping.json')
    writeFileSync(
      file,
      JSON.stringify({ ...json(file), ROUTER_TOKEN: 'router' }),
      { mode: 0o600 },
    )
    const second = masond()
    await second.relay.listen()
    try {
      second.node.start()
      await shapeAndReset()
    } finally {
      await second.node.stop()
      await second.relay.close()
    }
  })

  it('maps download to down and upload to up, and passes both through', async () => {
    const r = await rig()
    r.devices.set('p1', phone('p1', '10.10.5.10'))
    for (const [direction, side] of [
      ['download', 'down'],
      ['upload', 'up'],
      ['both', 'both'],
    ]) {
      const answer = await r.send(
        'POST',
        'p1',
        JSON.stringify({
          mbit: 1.5,
          lossPct: 0,
          latencyMs: 0,
          jitterMs: 0,
          direction,
        }),
      )
      assert.equal(answer.status, 200, answer.text)
      const last = r.shapeBodies().at(-1)!.shapes.at(-1) as {
        direction: string
        mbit: number
      }
      assert.equal(last.direction, side)
      assert.equal(last.mbit, 1.5)
    }
  })

  it('refuses a value as a string, a negative value, a missing one or another direction with 400, sending nothing', async () => {
    const r = await rig()
    r.devices.set('p1', phone('p1', '10.10.5.10'))
    const good = JSON.parse(SET_BODY) as Record<string, unknown>
    for (const bad of [
      { ...good, latencyMs: '100' },
      { ...good, mbit: -1 },
      { ...good, jitterMs: undefined },
      { ...good, direction: 'sideways' },
      { ...good, direction: '' },
    ]) {
      const answer = await r.send('POST', 'p1', JSON.stringify(bad))
      assert.equal(answer.status, 400, JSON.stringify(bad))
    }
    assert.equal((await r.send('POST', 'p1', '[1]')).status, 400)
    assert.equal((await r.send('POST', 'p1', 'not json')).status, 400)
    assert.equal(
      r.gateway.requests.length,
      2,
      'only the pairing and the key list',
    )
    assert.throws(() => shapeValues(null), /JSON object/)
    assert.throws(
      () => shapeValues({ ...good, lossPct: Number.POSITIVE_INFINITY }),
      /lossPct/,
    )
  })

  it('fails a device with no address known, with its reason, and sends nothing to the conditioner', async () => {
    const r = await rig()
    r.devices.set(
      'p2',
      phone('p2', undefined, 'no Wi-Fi IPv4 address; join the test network'),
    )
    const before = r.gateway.requests.length
    let answer = await r.send('POST', 'p2', SET_BODY)
    assert.equal(answer.status, 409)
    assert.equal(
      answer.text,
      'no address known for p2: no Wi-Fi IPv4 address; join the test network',
    )
    r.devices.set('p3', phone('p3'))
    answer = await r.send('POST', 'p3', SET_BODY)
    assert.match(
      answer.text,
      /^no address known for p3: its Wi-Fi address has not been read$/,
    )
    answer = await r.send('POST', 'gone', SET_BODY)
    assert.match(
      answer.text,
      /^no address known for gone: the engine does not list it$/,
    )
    assert.equal(r.gateway.requests.length, before)
  })

  it('follows the learned MAC to a new IPv4 within the lease, clearing the old one; with no matching entry it shapes the discovered address', async () => {
    const r = await rig()
    r.devices.set('p1', phone('p1', '10.10.5.10'))
    r.gateway.devices = [{ mac: 'aa:bb:cc:00:00:01', ip: '10.10.5.10' }]
    assert.equal((await r.send('POST', 'p1', SET_BODY)).status, 200)
    // DHCP moved it; discovery has not read it again.
    r.gateway.devices = [{ mac: 'aa:bb:cc:00:00:01', ip: '10.10.5.11' }]
    const answer = await r.send('POST', 'p1', SET_BODY)
    assert.equal(answer.text, 'shaped 10.10.5.11')
    assert.deepEqual(r.shapeBodies().at(-1)!.shapes, [
      { ip: '10.10.5.10' },
      {
        ip: '10.10.5.11',
        direction: 'both',
        mbit: 0,
        latencyMs: 100,
        jitterMs: 0,
        lossPct: 0,
      },
    ])
    assert.deepEqual(r.relay.shaped().shapedIps, { p1: ['10.10.5.11'] })
    assert.deepEqual([...r.gateway.active.keys()], ['10.10.5.11'])
    // No entry for a device: its discovered address, and no MAC learned.
    r.devices.set('p4', phone('p4', '10.10.6.40'))
    assert.equal(
      (await r.send('POST', 'p4', SET_BODY)).text,
      'shaped 10.10.6.40',
    )
    assert.equal(r.relay.shaped().gatewayMac.p4, undefined)
  })

  it('fails closed when the gateway no longer lists the learned MAC: 409, nothing shaped, and the lease’s old address cleared', async () => {
    const r = await rig()
    r.devices.set('p1', phone('p1', '10.10.5.161'))
    r.devices.set('p2', phone('p2', '10.10.5.20'))
    r.gateway.devices = [
      { mac: 'aa:bb:cc:00:00:01', ip: '10.10.5.161' },
      { mac: 'aa:bb:cc:00:00:02', ip: '10.10.5.20' },
    ]
    assert.equal((await r.send('POST', 'p1', SET_BODY)).status, 200)
    assert.equal((await r.send('POST', 'p2', SET_BODY)).status, 200)
    // The phone joined the other SSID mid-lease: a new MAC and address the
    // gateway lists, none under the learned MAC; discovery still has the old.
    r.gateway.devices = [
      { mac: 'aa:bb:cc:00:00:99', ip: '10.10.6.12' },
      { mac: 'aa:bb:cc:00:00:02', ip: '10.10.5.20' },
    ]
    const sent = r.gateway.shapes.length
    const answer = await r.send('POST', 'p1', SET_BODY)
    assert.equal(answer.status, 409)
    assert.match(
      answer.text,
      /p1 is no longer at the address it was prepared with \(10\.10\.5\.161\).*left the network or changed SSID/,
    )
    // One merge clearing the old address; nothing shaped at the stale one.
    assert.equal(r.gateway.shapes.length, sent + 1)
    assert.deepEqual(r.shapeBodies().at(-1), {
      merge: true,
      shapes: [{ ip: '10.10.5.161' }],
    })
    assert.deepEqual([...r.gateway.active.keys()], ['10.10.5.20'])
    assert.deepEqual(r.relay.shaped().shapedIps, {
      p1: [],
      p2: ['10.10.5.20'],
    })
    // Again: still refused, and nothing more is sent.
    assert.equal((await r.send('POST', 'p1', SET_BODY)).status, 409)
    assert.equal(r.gateway.shapes.length, sent + 1)
    // A reset, the other device's shaping and the lease's end still work.
    assert.equal((await r.send('DELETE', 'p1')).status, 200)
    r.relay.onEvent({ type: 'lease.released', device: 'p1' })
    await until(() => r.relay.shaped().gatewayMac.p1 == null, 'the end')
    assert.deepEqual([...r.gateway.active.keys()], ['10.10.5.20'])
  })

  describe('an Android phone read again at each set', function () {
    const OLD_MAC = 'be:e4:9f:a0:0b:38'
    const NEW_MAC = '72:cc:33:14:94:ad'
    const pixel = (ipv4: string, mac?: string): DiscoveredDevice => ({
      id: 'px',
      platform: 'android',
      kind: 'device',
      prep: { state: 'ready' },
      address: {
        ipv4,
        ...(mac == null ? {} : { mac }),
        source: 'adb',
        readAt: '2026-12-09T00:00:00Z',
      },
    })
    /** A rig whose engine reads the phone `now` gives, as the engine's listing then shows it. */
    const androidRig = async (): Promise<{
      r: Rig
      reads: string[]
      now: { device: DiscoveredDevice | Error }
    }> => {
      const reads: string[] = []
      const now: { device: DiscoveredDevice | Error } = {
        device: pixel('10.10.21.235', OLD_MAC),
      }
      const r = await rig({
        addressNow: async (id) => {
          reads.push(id)
          if (now.device instanceof Error) throw now.device
          r.devices.set(id, now.device)
          return await Promise.resolve(now.device)
        },
      })
      r.devices.set('px', pixel('10.10.21.235', OLD_MAC))
      r.gateway.devices = [{ mac: OLD_MAC, ip: '10.10.21.235' }]
      return { r, reads, now }
    }

    it('unchanged: reads it, then shapes as before and learns its MAC', async () => {
      const { r, reads } = await androidRig()
      assert.equal(
        (await r.send('POST', 'px', SET_BODY)).text,
        'shaped 10.10.21.235',
      )
      assert.equal(
        (await r.send('POST', 'px', SET_BODY)).text,
        'shaped 10.10.21.235',
      )
      assert.deepEqual(reads, ['px', 'px'])
      assert.equal(r.relay.shaped().gatewayMac.px, OLD_MAC)
      assert.deepEqual([...r.gateway.active.keys()], ['10.10.21.235'])
    })

    it('on another SSID the gateway lists: shapes the new address, clears the old and learns the new MAC, though the old MAC is still listed', async () => {
      const { r, now } = await androidRig()
      assert.equal((await r.send('POST', 'px', SET_BODY)).status, 200)
      now.device = pixel('10.10.8.105', NEW_MAC)
      // The gateway keeps the old neighbour entry REACHABLE.
      r.gateway.devices = [
        { mac: OLD_MAC, ip: '10.10.21.235' },
        { mac: NEW_MAC, ip: '10.10.8.105' },
      ]
      const answer = await r.send('POST', 'px', SET_BODY)
      assert.equal(answer.text, 'shaped 10.10.8.105')
      assert.deepEqual(r.shapeBodies().at(-1)!.shapes, [
        { ip: '10.10.21.235' },
        {
          ip: '10.10.8.105',
          direction: 'both',
          mbit: 0,
          latencyMs: 100,
          jitterMs: 0,
          lossPct: 0,
        },
      ])
      assert.deepEqual([...r.gateway.active.keys()], ['10.10.8.105'])
      assert.equal(r.relay.shaped().gatewayMac.px, NEW_MAC)
      assert.ok(r.logs.some((line) => line.includes('px moved to 10.10.8.105')))
      // The next set is unchanged against the learned MAC.
      assert.equal(
        (await r.send('POST', 'px', SET_BODY)).text,
        'shaped 10.10.8.105',
      )
    })

    it('on another SSID the gateway does not list: 409, nothing shaped, the old address cleared, though the gateway still lists the old MAC there', async () => {
      const { r, now } = await androidRig()
      assert.equal((await r.send('POST', 'px', SET_BODY)).status, 200)
      now.device = pixel('10.10.8.105', NEW_MAC)
      const sent = r.gateway.shapes.length
      let answer = await r.send('POST', 'px', SET_BODY)
      assert.equal(answer.status, 409)
      assert.equal(
        answer.text,
        "px is no longer on the network it was prepared on: it is at 10.10.8.105 (MAC 72:cc:33:14:94:ad) now, not 10.10.21.235, and the conditioner's gateway does not list it. Nothing was shaped",
      )
      assert.equal(r.gateway.shapes.length, sent + 1)
      assert.deepEqual(r.shapeBodies().at(-1), {
        merge: true,
        shapes: [{ ip: '10.10.21.235' }],
      })
      assert.deepEqual([...r.gateway.active.keys()], [])
      assert.equal(r.relay.shaped().gatewayMac.px, OLD_MAC)
      // Again, now that the engine lists the new address: still refused
      // (another MAC than the learned one), nothing more sent.
      answer = await r.send('POST', 'px', SET_BODY)
      assert.equal(answer.status, 409)
      assert.equal(
        answer.text,
        "px is no longer on the network it was prepared on: it is at 10.10.8.105 (MAC 72:cc:33:14:94:ad) now, not under the MAC be:e4:9f:a0:0b:38 it was shaped under, and the conditioner's gateway does not list it. Nothing was shaped",
      )
      // A read with no MAC: the learned MAC is listed at another address.
      now.device = pixel('10.10.8.105')
      answer = await r.send('POST', 'px', SET_BODY)
      assert.equal(answer.status, 409)
      assert.match(answer.text, /no longer on the network it was prepared on/)
      assert.equal(r.gateway.shapes.length, sent + 1)
      assert.deepEqual([...r.gateway.active.keys()], [])
    })

    it('with no Wi-Fi address now, or a read that fails, nothing is shaped; an iPhone is not read', async () => {
      const { r, now, reads } = await androidRig()
      assert.equal((await r.send('POST', 'px', SET_BODY)).status, 200)
      now.device = {
        id: 'px',
        platform: 'android',
        prep: {
          state: 'ready',
          reason: 'no Wi-Fi IPv4 address; join the test network',
        },
      }
      let answer = await r.send('POST', 'px', SET_BODY)
      assert.equal(answer.status, 409)
      assert.equal(
        answer.text,
        'px is no longer on the network it was prepared on: it has no Wi-Fi address now (no Wi-Fi IPv4 address; join the test network). Nothing was shaped',
      )
      assert.deepEqual([...r.gateway.active.keys()], [])
      now.device = new Error(
        'the engine answered 409: device px is having its address read; try again',
      )
      const before = r.gateway.requests.length
      answer = await r.send('POST', 'px', SET_BODY)
      assert.equal(answer.status, 409)
      assert.equal(
        answer.text,
        "could not read px's Wi-Fi address now: the engine answered 409: device px is having its address read; try again. Nothing was shaped",
      )
      assert.equal(r.gateway.requests.length, before)
      const count = reads.length
      r.devices.set('ip1', {
        id: 'ip1',
        platform: 'ios',
        kind: 'device',
        address: { ipv4: '10.10.21.40', source: 'wda', readAt: '2' },
      })
      assert.equal(
        (await r.send('POST', 'ip1', SET_BODY)).text,
        'shaped 10.10.21.40',
      )
      assert.equal(reads.length, count)
    })
  })

  it('a warning that the IP is not on a test network fails the step and records the IP the gateway applied; a conditioner error is passed through', async () => {
    const r = await rig()
    r.devices.set('p1', phone('p1', '192.168.1.5'))
    r.gateway.shapeWarnings = [
      '192.168.1.5 is not on a shaped network (br0); its traffic never reaches the shaper',
      'Shaping tree was missing and has been rebuilt',
    ]
    let answer = await r.send('POST', 'p1', SET_BODY)
    assert.equal(answer.status, 409)
    assert.match(
      answer.text,
      /did not shape 192\.168\.1\.5: 192\.168\.1\.5 is not on a shaped network/,
    )
    assert.doesNotMatch(answer.text, /rebuilt/)
    // The gateway applied it all the same: the lease's end clears it.
    assert.deepEqual(r.relay.shaped().shapedIps, { p1: ['192.168.1.5'] })
    r.gateway.shapeWarnings = []
    r.gateway.shapeStatus = 500
    answer = await r.send('POST', 'p1', SET_BODY)
    assert.equal(answer.status, 502)
    assert.match(answer.text, /POST \/v1\/shape: tc failed/)
    // The conditioner unreachable.
    await r.gateway.stop()
    answer = await r.send('POST', 'p1', SET_BODY)
    assert.equal(answer.status, 502)
    assert.match(answer.text, /The conditioner refused or failed/)
  })

  it('a warning about another IP that only starts like this one does not fail the step', async () => {
    const r = await rig()
    r.devices.set('p1', phone('p1', '10.10.6.2'))
    r.gateway.shapeWarnings = [
      'No free slot for 10.10.6.25; 64 shapes is the maximum',
      '10.10.6.21 is not on a shaped network (br0); its traffic never reaches the shaper',
    ]
    const answer = await r.send('POST', 'p1', SET_BODY)
    assert.equal(answer.status, 200, answer.text)
    assert.deepEqual(r.relay.shaped().shapedIps, { p1: ['10.10.6.2'] })
    assert.equal(
      mentionsIp('No free slot for 10.10.6.2; 64 shapes', '10.10.6.2'),
      true,
    )
    assert.equal(mentionsIp('ends with 10.10.6.2.', '10.10.6.2'), true)
    assert.equal(mentionsIp('No free slot for 10.10.6.25', '10.10.6.2'), false)
    assert.equal(mentionsIp('No free slot for 110.10.6.2', '10.10.6.2'), false)
    assert.equal(mentionsIp('No free slot for 10.10.6.2.4', '10.10.6.2'), false)
  })

  it('resets every recorded IP with merge, keeps the learned MAC for the lease, and a reset with nothing recorded sends nothing', async () => {
    const r = await rig()
    r.devices.set('p1', phone('p1', '10.10.5.10'))
    r.gateway.devices = [{ mac: 'aa:bb:cc:00:00:01', ip: '10.10.5.10' }]
    await r.send('POST', 'p1', SET_BODY)
    const answer = await r.send('DELETE', 'p1')
    assert.equal(answer.status, 200)
    assert.deepEqual(r.shapeBodies().at(-1), {
      merge: true,
      shapes: [{ ip: '10.10.5.10' }],
    })
    assert.equal(r.gateway.active.size, 0)
    assert.deepEqual(r.relay.shaped().shapedIps, { p1: [] })
    assert.equal(r.relay.shaped().gatewayMac.p1, 'aa:bb:cc:00:00:01')
    const sent = r.gateway.shapes.length
    assert.equal((await r.send('DELETE', 'p1')).status, 200)
    assert.equal((await r.send('DELETE', 'never')).status, 200)
    assert.equal(r.gateway.shapes.length, sent)
    // A reset that fails keeps the record, and says why.
    await r.send('POST', 'p1', SET_BODY)
    r.gateway.shapeStatus = 500
    const failed = await r.send('DELETE', 'p1')
    assert.equal(failed.status, 502)
    assert.deepEqual(r.relay.shaped().shapedIps, { p1: ['10.10.5.10'] })
  })

  it('a lease-end event resets its device and forgets it; other events and devices are left alone', async () => {
    const r = await rig()
    r.devices.set('p1', phone('p1', '10.10.5.10'))
    r.devices.set('p2', phone('p2', '10.10.5.12'))
    await r.send('POST', 'p1', SET_BODY)
    await r.send('POST', 'p2', SET_BODY)
    r.relay.onEvent({ type: 'lease.granted', device: 'p1' })
    r.relay.onEvent({ type: 'lease.released' })
    r.relay.onEvent({ type: 'lease.released', device: 'p1@w' })
    await until(() => r.relay.shaped().shapedIps.p1 == null, 'the reset')
    assert.deepEqual(r.shapeBodies().at(-1), {
      merge: true,
      shapes: [{ ip: '10.10.5.10' }],
    })
    assert.deepEqual([...r.gateway.active.keys()], ['10.10.5.12'])
    r.relay.onEvent({ type: 'lease.expired', device: 'p2' })
    await until(() => r.relay.shaped().shapedIps.p2 == null, 'the expiry')
    assert.deepEqual(r.relay.shaped(), {
      shapedIps: {},
      gatewayMac: {},
      conditioners: {},
    })
    assert(r.logs.some((line) => line.includes('reset p2 (lease.expired)')))
    // An unrecorded device sends nothing.
    const sent = r.gateway.shapes.length
    r.relay.onEvent({ type: 'lease.released', device: 'p9' })
    await new Promise((resolve) => setTimeout(resolve, 50))
    assert.equal(r.gateway.shapes.length, sent)
  })

  it('reports the conditioners it has addresses shaped on as they change, and retries after a push a lease-end reset that had no credentials', async () => {
    let changes = 0
    const r = await rig({ changed: () => changes++ })
    r.devices.set('p1', phone('p1', '10.10.5.10'))
    r.devices.set('p2', phone('p2', '10.10.5.12'))
    assert.deepEqual(r.relay.shapedOn(), [])
    await r.send('POST', 'p1', SET_BODY)
    assert.deepEqual(r.relay.shapedOn(), [7])
    assert.equal(changes, 1)
    // Another device on the same conditioner changes nothing reported.
    await r.send('POST', 'p2', SET_BODY)
    assert.equal(changes, 1)
    await r.send('DELETE', 'p2')
    assert.equal(changes, 1)
    // A push dropped conditioner 7 mid-lease (p1's shaping set to None,
    // before the master saw the relay's report): the lease's end cannot
    // clear it, and keeps the record.
    delete r.conditioners['7']
    r.leases.list = []
    r.relay.onEvent({ type: 'lease.released', device: 'p1' })
    await until(
      () => r.logs.some((line) => line.includes('could not reset p1')),
      'the failed reset',
    )
    assert.deepEqual(r.relay.shapedOn(), [7])
    assert.deepEqual([...r.gateway.active.keys()], ['10.10.5.10'])
    // The master, seeing the report, pushes 7's credentials again.
    r.conditioners['7'] = r.credentials
    await r.relay.retry()
    assert.deepEqual([...r.gateway.active.keys()], [])
    assert.deepEqual(r.relay.shaped(), {
      shapedIps: {},
      gatewayMac: {},
      conditioners: {},
    })
    assert.deepEqual(r.relay.shapedOn(), [])
    assert.equal(changes, 2)
    // A retry while the engine stops leaves it to the next READY.
    let running = false
    const stopped = await rig({ engineRunning: () => running })
    stopped.devices.set('p1', phone('p1', '10.10.5.10'))
    running = true
    await stopped.send('POST', 'p1', SET_BODY)
    running = false
    stopped.leases.list = []
    await stopped.relay.retry()
    assert.equal(stopped.leases.asked, 0)
    assert.deepEqual(stopped.relay.shapedOn(), [7])
  })

  it('a lease end on a device a started lease still holds (a reservation cancelled or missed) keeps its shape; with no listing it resets', async () => {
    const r = await rig()
    r.devices.set('p1', phone('p1', '10.10.5.10'))
    await r.send('POST', 'p1', SET_BODY)
    const sent = r.gateway.shapes.length
    // Holder B cancels a later reservation on p1, then one is missed,
    // while holder A's lease on it runs shaped.
    r.leases.active = ['p1@w']
    r.relay.onEvent({ type: 'lease.released', device: 'p1' })
    r.relay.onEvent({ type: 'lease.expired', device: 'p1' })
    await until(
      () =>
        r.logs.filter((line) =>
          line.includes('p1 keeps its shape (lease.expired)'),
        ).length === 1,
      'the kept shape',
    )
    assert(
      r.logs.some((line) => line.includes('keeps its shape (lease.released)')),
    )
    assert.equal(r.gateway.shapes.length, sent)
    assert.deepEqual(r.relay.shaped().shapedIps, { p1: ['10.10.5.10'] })
    assert.deepEqual([...r.gateway.active.keys()], ['10.10.5.10'])
    // A's lease ends: only a reservation is left, so p1 is reset.
    r.leases.active = []
    r.relay.onEvent({ type: 'lease.released', device: 'p1' })
    await until(() => r.relay.shaped().shapedIps.p1 == null, 'the reset')
    assert.deepEqual([...r.gateway.active.keys()], [])
    // A listing that does not answer resets: the event is a lease's end.
    await r.send('POST', 'p1', SET_BODY)
    r.leases.active = undefined
    r.relay.onEvent({ type: 'lease.released', device: 'p1' })
    await until(() => r.relay.shaped().shapedIps.p1 == null, 'the reset')
  })

  it('the end of a lease that had begun resets its device though the next holder’s lease is already active, unless that lease shaped it since', async () => {
    const r = await rig()
    r.devices.set('p1', phone('p1', '10.10.5.10'))
    await r.send('POST', 'p1', SET_BODY)
    // A's lease expires; the sweep starts B's reservation on p1 at once.
    r.leases.active = ['p1@w']
    r.relay.onEvent({
      type: 'lease.expired',
      device: 'p1',
      leaseStarted: true,
      time: new Date().toISOString(),
    })
    await until(() => r.relay.shaped().shapedIps.p1 == null, 'the reset')
    assert.deepEqual([...r.gateway.active.keys()], [])
    assert(r.logs.some((line) => line.includes('reset p1 (lease.expired)')))
    // B shapes p1 before the event of A's end reaches the relay: B keeps it.
    const ended = new Date(Date.now() - 1000).toISOString()
    await r.send('POST', 'p1', SET_BODY)
    r.relay.onEvent({
      type: 'lease.released',
      device: 'p1',
      leaseStarted: true,
      time: ended,
    })
    await until(
      () =>
        r.logs.some((line) =>
          line.includes(
            'p1 keeps its shape (lease.released): the next lease shaped it after this one ended',
          ),
        ),
      'the kept shape',
    )
    assert.deepEqual([...r.gateway.active.keys()], ['10.10.5.10'])
    // A reservation on p1 cancelled meanwhile does not clear B's shape.
    r.relay.onEvent({
      type: 'lease.released',
      device: 'p1',
      time: new Date().toISOString(),
    })
    await until(
      () =>
        r.logs.some((line) =>
          line.includes('p1 keeps its shape (lease.released): a started lease'),
        ),
      'the reservation kept',
    )
    assert.deepEqual([...r.gateway.active.keys()], ['10.10.5.10'])
    // B's own end resets it.
    r.relay.onEvent({
      type: 'lease.released',
      device: 'p1',
      leaseStarted: true,
      time: new Date().toISOString(),
    })
    await until(() => r.relay.shaped().shapedIps.p1 == null, 'B reset')
    assert.deepEqual([...r.gateway.active.keys()], [])
  })

  it('at READY resets each recorded device no engine lease holds, keeps a restored lease’s shape, and resets nothing when the leases do not list', async () => {
    const r = await rig()
    r.devices.set('kept', phone('kept', '10.10.5.10'))
    r.devices.set('expired', phone('expired', '10.10.5.11'))
    await r.send('POST', 'kept', SET_BODY)
    await r.send('POST', 'expired', SET_BODY)
    // masond restarts: the record is read back from shaped.json.
    await r.relay.close()
    const next = await rig({ dir: r.dir, gateway: r.gateway })
    next.devices.set('kept', phone('kept', '10.10.5.10'))
    assert.deepEqual(Object.keys(next.relay.shaped().shapedIps).sort(), [
      'expired',
      'kept',
    ])
    // A listing that does not answer resets nothing.
    next.leases.list = undefined
    await next.relay.startReset()
    assert.equal(r.gateway.active.size, 2)
    assert(next.logs.some((line) => line.includes('did not list its leases')))
    next.leases.list = ['kept']
    await next.relay.startReset()
    assert.deepEqual([...r.gateway.active.keys()], ['10.10.5.10'])
    assert.deepEqual(next.relay.shaped().shapedIps, { kept: ['10.10.5.10'] })
    // The restored lease shapes through the restarted relay's own token; the old one is refused.
    const old = await next.send('POST', 'kept', SET_BODY, r.relay.token)
    assert.equal(old.status, 401)
    const again = await next.send(
      'POST',
      'kept',
      SET_BODY.replace('"latencyMs":100', '"latencyMs":150'),
    )
    assert.equal(again.status, 200, again.text)
    assert.equal(
      (r.gateway.active.get('10.10.5.10') as { latencyMs: number }).latencyMs,
      150,
    )
    // Nothing recorded: the leases are not even asked.
    const empty = await rig()
    await empty.relay.startReset()
    assert.equal(empty.leases.asked, 0)
    // A leases call that throws counts as no listing.
    next.leases.list = undefined
    const relay = next.relay as unknown as {
      options: { leases: () => Promise<string[] | undefined> }
    }
    relay.options.leases = async (): Promise<string[] | undefined> => {
      throw new Error('socket closed')
    }
    await next.relay.startReset()
    assert.deepEqual(next.relay.shaped().shapedIps, { kept: ['10.10.5.10'] })
  })

  it('leaves a shape through masond’s or the engine’s stop, for READY to keep a restored lease’s and reset an ended one’s', async () => {
    let running = true
    const r = await rig({ engineRunning: () => running })
    r.devices.set('kept', phone('kept', '10.10.5.10'))
    r.devices.set('ended', phone('ended', '10.10.5.11'))
    await r.send('POST', 'kept', SET_BODY)
    await r.send('POST', 'ended', SET_BODY)
    // The engine restarting: its session-end reset and the lease end it
    // publishes as it stops reset nothing.
    running = false
    await r.send('DELETE', 'kept')
    r.relay.onEvent({ type: 'lease.released', device: 'kept' })
    // masond stopping (a service restart, an update, a reboot): the
    // engine's session-end cleanup DELETEs, then it publishes the end.
    running = true
    r.relay.stopping()
    await r.send('DELETE', 'kept')
    await r.send('DELETE', 'ended')
    r.relay.onEvent({ type: 'lease.released', device: 'kept' })
    r.relay.onEvent({ type: 'lease.released', device: 'ended' })
    await new Promise((resolve) => setTimeout(resolve, 50))
    assert.equal(r.gateway.active.size, 2)
    assert.deepEqual(r.relay.shaped().shapedIps, {
      kept: ['10.10.5.10'],
      ended: ['10.10.5.11'],
    })
    assert(
      r.logs.some((line) =>
        line.includes("kept is left shaped through the engine's stop (reset)"),
      ),
    )
    assert(
      r.logs.some((line) =>
        line.includes("kept is left shaped through the engine's stop"),
      ),
    )
    // The next start: the engine restored only kept's lease.
    await r.relay.close()
    const next = await rig({ dir: r.dir, gateway: r.gateway })
    next.leases.list = ['kept']
    await next.relay.startReset()
    assert.deepEqual([...r.gateway.active.keys()], ['10.10.5.10'])
    assert.deepEqual(next.relay.shaped().shapedIps, { kept: ['10.10.5.10'] })
    // While it runs, a lease end resets as ever.
    next.relay.onEvent({ type: 'lease.released', device: 'kept' })
    await until(() => r.gateway.active.size === 0, 'the reset')
  })

  it('a set through another conditioner than the device was shaped through clears the old one’s addresses there and forgets its gateway’s MAC', async () => {
    const r = await rig()
    r.devices.set('p1', phone('p1', '10.10.5.10'))
    r.gateway.devices = [{ mac: 'aa:bb:cc:00:00:01', ip: '10.10.5.10' }]
    assert.equal((await r.send('POST', 'p1', SET_BODY)).status, 200)
    assert.equal(r.relay.shaped().gatewayMac.p1, 'aa:bb:cc:00:00:01')
    // A push moves p1's shaping to conditioner 8, a gateway that lists it
    // under another MAC.
    const other = await fakeConditioner()
    gateways.push(other)
    r.conditioners['8'] = await pairedForNode(other)
    other.devices = [{ mac: 'aa:bb:cc:00:00:02', ip: '10.10.5.10' }]
    const endpoint = r.relay.endpoint!
    const moved = await fetch(
      `http://127.0.0.1:${endpoint.port}/conditioners/8/devices/p1/shape`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${endpoint.token}`,
          'Content-Type': 'application/json',
        },
        body: SET_BODY,
      },
    )
    assert.deepEqual(
      { status: moved.status, text: await moved.text() },
      { status: 200, text: 'shaped 10.10.5.10' },
    )
    // The old gateway shapes nothing now; the new one shapes p1.
    assert.deepEqual([...r.gateway.active.keys()], [])
    assert.deepEqual(r.shapeBodies().at(-1), {
      merge: true,
      shapes: [{ ip: '10.10.5.10' }],
    })
    assert.deepEqual([...other.active.keys()], ['10.10.5.10'])
    assert.deepEqual(r.relay.shaped(), {
      shapedIps: { p1: ['10.10.5.10'] },
      gatewayMac: { p1: 'aa:bb:cc:00:00:02' },
      conditioners: { p1: 8 },
    })
    // The lease's end resets it on conditioner 8.
    r.relay.onEvent({ type: 'lease.released', device: 'p1' })
    await until(() => other.active.size === 0, 'the reset')
    // A conditioner this node has no key for now is only logged.
    r.devices.set('p2', phone('p2', '10.10.5.20'))
    await r.send('POST', 'p2', SET_BODY)
    Reflect.deleteProperty(r.conditioners, '7')
    other.devices = []
    const away = await fetch(
      `http://127.0.0.1:${endpoint.port}/conditioners/8/devices/p2/shape`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${endpoint.token}` },
        body: SET_BODY,
      },
    )
    assert.equal(away.status, 200)
    assert(
      r.logs.some((line) =>
        line.includes('10.10.5.20 stays shaped on conditioner 7'),
      ),
    )
    assert.deepEqual(r.relay.shaped().conditioners, { p2: 8 })
  })

  it('never sends a shape without merge: true', async () => {
    const r = await rig()
    r.devices.set('p1', phone('p1', '10.10.5.10'))
    await r.send('POST', 'p1', SET_BODY)
    await r.send('DELETE', 'p1')
    await r.send('POST', 'p1', SET_BODY)
    r.relay.onEvent({ type: 'lease.released', device: 'p1' })
    await until(() => r.relay.shaped().shapedIps.p1 == null, 'the reset')
    assert(r.shapeBodies().length >= 4)
    for (const body of r.shapeBodies()) assert.equal(body.merge, true)
  })

  it('answers 404 for another route or method, 409 for a conditioner it has no key for, and starts empty from an unreadable record', async () => {
    const r = await rig()
    const endpoint = r.relay.endpoint!
    const other = await fetch(`http://127.0.0.1:${endpoint.port}/v1/shape`, {
      headers: { Authorization: `Bearer ${endpoint.token}` },
    })
    assert.equal(other.status, 404)
    const put = await fetch(
      `http://127.0.0.1:${endpoint.port}/conditioners/7/devices/p1/shape`,
      { method: 'PUT', headers: { Authorization: `Bearer ${endpoint.token}` } },
    )
    assert.equal(put.status, 404)
    const bad = await fetch(
      `http://127.0.0.1:${endpoint.port}/conditioners/7/devices/%E0%A4%A/shape`,
      {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${endpoint.token}` },
      },
    )
    assert.equal(bad.status, 400)
    const big = await r.send(
      'POST',
      'p1',
      JSON.stringify({ pad: 'x'.repeat(20_000) }),
    )
    assert.equal(big.status, 413)
    r.devices.set('p1', phone('p1', '10.10.5.10'))
    const unknown = await fetch(
      `http://127.0.0.1:${endpoint.port}/conditioners/8/devices/p1/shape`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${endpoint.token}` },
        body: SET_BODY,
      },
    )
    assert.equal(unknown.status, 409)
    assert.equal(
      await unknown.text(),
      'conditioner 8 is not paired for this node',
    )
    // An unreadable shaped.json starts empty, said in the log.
    const { mkdirSync, writeFileSync } = await import('node:fs')
    mkdirSync(path.dirname(r.relay.file), { recursive: true })
    writeFileSync(r.relay.file, 'not json', { mode: 0o600 })
    const fresh = new ConditionerRelay({
      dir: r.dir,
      credentials: (): Record<string, PushedConditioner> => ({}),
      device: async (): Promise<undefined> => await Promise.resolve(undefined),
      leases: async (): Promise<string[]> => await Promise.resolve([]),
      log: (line): number => r.logs.push(line),
    })
    assert.deepEqual(fresh.shaped(), {
      shapedIps: {},
      gatewayMac: {},
      conditioners: {},
    })
    assert(r.logs.some((line) => line.includes('is not readable')))
    await fresh.close()
  })
})
