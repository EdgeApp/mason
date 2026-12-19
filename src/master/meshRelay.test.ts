import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import { createServer, type AddressInfo, type Server } from 'node:net'
import type { Duplex } from 'node:stream'
import { afterEach, describe, it } from 'mocha'
import { Link, streamDuplex, type MethodTable } from '../link/link.js'
import { memoryPair } from '../link/wire.js'
import { streamPair } from './relay/relay.js'
import {
  MeshRelay,
  meshRelayMethods,
  meshRelayOpen,
  type MeshRelayOptions,
} from './meshRelay.js'
import { IN_PROCESS, type NodeRecord } from './nodes.js'

const node = (
  fields: Partial<NodeRecord> & { fingerprint: string },
): NodeRecord => ({
  id: 1,
  role: 'worker',
  host: '127.0.0.1',
  port: 9310,
  name: 'node',
  type: '',
  labels: [],
  slots: 1,
  workspaceRoots: [],
  version: '2.0.0',
  addedAt: 0,
  connected: true,
  meshName: 'alpha',
  meshPort: null,
  ...fields,
})

/** An echo server: what a peer's mesh listener would be, answering each write with `echo:<bytes>`. */
async function echoServer(): Promise<{ server: Server; port: number }> {
  const server = createServer((socket) => {
    socket.on('data', (chunk: Buffer) => {
      socket.write(Buffer.concat([Buffer.from('echo:'), chunk]))
    })
    socket.on('error', () => undefined)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return { server, port: (server.address() as AddressInfo).port }
}

/** The far end of a fake `relay.forward`: echoes, and records the call. */
function fakeForward(): {
  calls: Array<[string, number]>
  ends: Duplex[]
  away: Set<string>
  forward: MeshRelayOptions['forward']
} {
  const calls: Array<[string, number]> = []
  const ends: Duplex[] = []
  const away = new Set<string>()
  return {
    calls,
    ends,
    away,
    forward: async (machine, port): Promise<Duplex> => {
      calls.push([machine, port])
      if (away.has(machine)) throw new Error(`The machine ${machine} is away`)
      const [near, far] = streamPair()
      far.on('data', (chunk: Buffer) => {
        far.write(Buffer.concat([Buffer.from('echo:'), chunk]))
      })
      far.on('error', () => undefined)
      ends.push(far)
      return near
    },
  }
}

/** The far end of a fake `Pools.tunnel`: echoes, and records the call; `hosts` names each VM's host. */
function fakeVms(): {
  calls: Array<[string, number]>
  ends: Duplex[]
  hosts: Map<string, string>
  vms: MeshRelayOptions['vms']
} {
  const calls: Array<[string, number]> = []
  const ends: Duplex[] = []
  const hosts = new Map<string, string>()
  return {
    calls,
    ends,
    hosts,
    vms: {
      tunnel: async (host, port): Promise<Duplex> => {
        calls.push([host, port])
        if (!hosts.has(host)) throw new Error(`No VM host machine for ${host}`)
        const [near, far] = streamPair()
        far.on('data', (chunk: Buffer) => {
          far.write(Buffer.concat([Buffer.from('echo:'), chunk]))
        })
        far.on('error', () => undefined)
        ends.push(far)
        return near
      },
      hostOf: (host): string | undefined => hosts.get(host),
    },
  }
}

/** The master's side of a member's link (`peer` its fingerprint) with `methods`, and the member's side. */
function memberLink(
  fingerprint: string,
  methods: MethodTable,
): { master: Link; member: Link } {
  const [a, b] = memoryPair()
  const master = new Link(a, {
    localRole: 'master',
    peerRole: 'worker',
    dialer: true,
    methods,
    peer: { fingerprint, version: '2.0.0' },
  })
  const member = new Link(b, {
    localRole: 'worker',
    peerRole: 'master',
    dialer: false,
    methods: {},
  })
  return { master, member }
}

/** A `mesh.relay` stream from the member's side; its abort is the test's to see, not an error. */
function open(member: Link, method: string, params: unknown): Duplex {
  const duplex = streamDuplex(member.openStream(method, params))
  duplex.on('error', () => undefined)
  return duplex
}

/** Resolves when `duplex` has closed. */
const closed = async (duplex: Duplex): Promise<void> =>
  await new Promise<void>((resolve) => duplex.once('close', () => resolve()))

/** Reads from `duplex` until `want` bytes have arrived. */
async function read(duplex: Duplex, want: number): Promise<string> {
  let text = ''
  while (text.length < want) {
    const [chunk] = (await once(duplex, 'data')) as [Buffer]
    text += chunk.toString()
  }
  return text
}

async function until(check: () => boolean, ms = 5000): Promise<void> {
  const deadline = Date.now() + ms
  while (!check()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting')
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

describe('The master’s mesh relay (mesh.relay)', function () {
  const closers: Array<() => unknown> = []
  afterEach(async () => {
    for (const close of closers.splice(0).reverse()) await close()
  })

  function setup(
    extra: Partial<MeshRelayOptions> = {},
    nodes: NodeRecord[] = [],
  ): {
    relay: MeshRelay
    logged: string[]
    machines: EventEmitter
    registry: EventEmitter
    fake: ReturnType<typeof fakeForward>
    vms: ReturnType<typeof fakeVms>
    clock: { now: number }
  } {
    const logged: string[] = []
    const machines = new EventEmitter()
    const registry = new EventEmitter()
    const fake = fakeForward()
    const vms = fakeVms()
    const clock = { now: 1_000_000 }
    const relay = new MeshRelay({
      nodes: (): NodeRecord[] => nodes,
      masterName: (): string => 'main',
      forward: fake.forward,
      machines,
      vms: vms.vms,
      registry,
      log: (line): void => {
        logged.push(line)
      },
      now: (): number => clock.now,
      ...extra,
    })
    closers.push(() => relay.stop())
    return { relay, logged, machines, registry, fake, vms, clock }
  }

  const members = (): NodeRecord[] => [
    node({ fingerprint: 'mldsa65:a', meshName: 'alpha', meshPort: 19822 }),
    node({
      fingerprint: 'mldsa65:v',
      meshName: 'vee',
      host: 'machine:tm-abcdef2345',
      meshPort: 19826,
    }),
  ]

  it('U4.5 from a member for a relayed peer: relay.forward(machine, meshPort), bytes piped both ways, open and close lines with the counts; kind bulk names a bulk link, none a control link', async () => {
    const t = setup({}, members())
    const { master, member } = memberLink(
      'mldsa65:a',
      meshRelayMethods({ meshRelay: t.relay }),
    )
    closers.push(() => master.close())
    // A bulk link.
    const bulk = open(member, 'mesh.relay', { peer: 'vee', kind: 'bulk' })
    bulk.write('hello')
    assert.equal(await read(bulk, 10), 'echo:hello')
    assert.deepEqual(t.fake.calls, [['tm-abcdef2345', 19826]])
    assert.deepEqual(t.logged, [
      'mesh bulk link alpha → vee through the relay opened',
    ])
    t.clock.now += 3_000
    bulk.end()
    t.fake.ends[0]!.end()
    await until(() => t.logged.length === 2)
    assert.equal(
      t.logged[1],
      'mesh bulk link alpha → vee through the relay closed after 3 s, 5 bytes in, 10 bytes out',
    )
    // No kind: a control link.
    const control = open(member, 'mesh.relay', { peer: 'vee' })
    control.write('hi')
    assert.equal(await read(control, 7), 'echo:hi')
    assert.equal(
      t.logged[2],
      'mesh control link alpha → vee through the relay opened',
    )
    control.destroy()
    await until(() => t.logged.length === 4)
    assert.match(
      t.logged[3]!,
      /^mesh control link alpha → vee through the relay closed after 0 s, 2 bytes in, 7 bytes out$/,
    )
  })

  it('U4.5 bytes the caller writes before the far end opens arrive; a stream the caller drops while it opens closes the far end with no lines', async () => {
    const t = setup({}, members())
    // relay.forward answers only when the test lets it.
    const gates: Array<() => void> = []
    const forward = t.fake.forward
    const slow: MeshRelayOptions['forward'] = async (machine, port) => {
      await new Promise<void>((resolve) => gates.push(resolve))
      return await forward(machine, port)
    }
    const relay = new MeshRelay({
      nodes: members,
      masterName: (): string => 'main',
      forward: slow,
      machines: t.machines,
      vms: t.vms.vms,
      registry: t.registry,
      log: (line): void => {
        t.logged.push(line)
      },
    })
    closers.push(() => relay.stop())
    const { master, member } = memberLink(
      'mldsa65:a',
      meshRelayMethods({ meshRelay: relay }),
    )
    closers.push(() => master.close())
    const early = open(member, 'mesh.relay', { peer: 'vee' })
    early.write('hello')
    await until(() => gates.length === 1)
    await new Promise((resolve) => setTimeout(resolve, 20))
    gates.shift()!()
    assert.equal(await read(early, 10), 'echo:hello')
    early.destroy()
    await until(() => t.logged.length === 2)
    // Dropped while its far end opens.
    const dropped = open(member, 'mesh.relay', { peer: 'vee' })
    dropped.write('gone')
    await until(() => gates.length === 1)
    dropped.destroy()
    await new Promise((resolve) => setTimeout(resolve, 20))
    gates.shift()!()
    await until(() => t.fake.ends.length === 2)
    await until(() => t.fake.ends[1]!.destroyed)
    assert.equal(t.logged.length, 2)
  })

  it('U4.6 for a direct peer: a TCP connection to its mesh address; for the master: its own engine’s mesh port', async () => {
    const peer = await echoServer()
    const own = await echoServer()
    closers.push(
      () => peer.server.close(),
      () => own.server.close(),
    )
    const t = setup({ meshPort: own.port }, [
      node({
        fingerprint: 'mldsa65:v',
        meshName: 'vee',
        host: 'machine:tm-abcdef2345',
        meshPort: 19826,
      }),
      node({
        fingerprint: 'mldsa65:a',
        meshName: 'alpha',
        host: '127.0.0.1',
        meshPort: peer.port,
      }),
    ])
    const { master, member } = memberLink(
      'mldsa65:v',
      meshRelayMethods({ meshRelay: t.relay }),
    )
    closers.push(() => master.close())
    const direct = open(member, 'mesh.relay', {
      peer: 'alpha',
      kind: 'control',
    })
    direct.write('a')
    assert.equal(await read(direct, 6), 'echo:a')
    const toMaster = open(member, 'mesh.relay', { peer: 'main' })
    toMaster.write('m')
    assert.equal(await read(toMaster, 6), 'echo:m')
    assert.deepEqual(t.fake.calls, [])
    assert.deepEqual(t.logged, [
      'mesh control link vee → alpha through the relay opened',
      'mesh control link vee → main through the relay opened',
    ])
    direct.destroy()
    toMaster.destroy()
  })

  it('U4.7 refused from a non-member, for an unknown peer, for the caller itself, or for a relayed peer whose machine is away: aborted with the reason, one log line each', async () => {
    const t = setup({}, [
      ...members(),
      node({
        fingerprint: 'mldsa65:in',
        meshName: null,
        host: IN_PROCESS,
      }),
    ])
    t.fake.away.add('tm-abcdef2345')
    const refused = async (
      fingerprint: string,
      params: unknown,
    ): Promise<string> => {
      const { master, member } = memberLink(
        fingerprint,
        meshRelayMethods({ meshRelay: t.relay }),
      )
      closers.push(() => master.close())
      const stream = member.openStream('mesh.relay', params)
      const [reason] = (await once(stream, 'abort')) as [string]
      return reason
    }
    assert.equal(
      await refused('mldsa65:stranger', { peer: 'vee' }),
      'the caller is not a mesh member',
    )
    assert.equal(
      await refused('mldsa65:in', { peer: 'vee' }),
      'the caller is not a mesh member',
    )
    assert.equal(
      await refused('mldsa65:a', { peer: 'nobody' }),
      'unknown peer nobody',
    )
    assert.equal(
      await refused('mldsa65:a', { peer: 'alpha' }),
      'a node cannot relay to itself',
    )
    assert.equal(
      await refused('mldsa65:a', { peer: 'vee' }),
      'vee cannot be reached: The machine tm-abcdef2345 is away',
    )
    assert.equal(await refused('mldsa65:a', { peer: 3 }), 'unreadable params')
    assert.deepEqual(t.logged, [
      'mesh.relay refused: the caller is not a mesh member',
      'mesh.relay refused: the caller is not a mesh member',
      'mesh.relay refused: unknown peer nobody',
      'mesh.relay refused: a node cannot relay to itself',
      'mesh.relay refused: vee cannot be reached: The machine tm-abcdef2345 is away',
      'mesh.relay refused: unreadable params',
    ])
  })

  it('U4.7 a peer with no mesh port, a direct peer that does not answer, and the master without an engine are refused', async () => {
    const closed = await echoServer()
    const port = closed.port
    await new Promise((resolve) => closed.server.close(resolve))
    const t = setup({}, [
      ...members(),
      node({ fingerprint: 'mldsa65:n', meshName: 'nope', meshPort: null }),
      node({ fingerprint: 'mldsa65:d', meshName: 'down', meshPort: port }),
    ])
    await assert.rejects(
      meshRelayOpen({ meshRelay: t.relay }, 'alpha', 'nope', 'control'),
      /nope has no mesh port/,
    )
    await assert.rejects(
      meshRelayOpen({ meshRelay: t.relay }, 'alpha', 'down', 'control'),
      new RegExp(`127.0.0.1:${port} cannot be reached`),
    )
    await assert.rejects(
      meshRelayOpen({ meshRelay: t.relay }, 'alpha', 'main', 'control'),
      /the master runs no engine/,
    )
    assert.equal(t.logged.length, 3)
    assert(t.logged.every((line) => line.startsWith('mesh.relay refused: ')))
  })

  it('a direct peer whose connects go unanswered is refused after the connect timeout, with the usual line', async () => {
    // TEST-NET-1 (RFC 5737): nothing answers, so the connect waits.
    const t = setup({ connectMs: 200 }, [
      ...members(),
      node({
        fingerprint: 'mldsa65:s',
        meshName: 'silent',
        host: '192.0.2.1',
        meshPort: 19822,
      }),
    ])
    const started = Date.now()
    await assert.rejects(
      meshRelayOpen({ meshRelay: t.relay }, 'alpha', 'silent', 'control'),
      /192\.0\.2\.1:19822 cannot be reached/,
    )
    const waited = Date.now() - started
    assert(waited < 5_000, `refused after ${waited} ms`)
    assert.equal(t.logged.length, 1)
    assert.match(
      t.logged[0]!,
      /^mesh\.relay refused: 192\.0\.2\.1:19822 cannot be reached: /,
    )
  })

  it('a relayed peer whose forward never settles is refused after the connect timeout, with the usual line; a forward that opens after that is closed', async () => {
    const t = setup({}, members())
    const late: Array<(socket: Duplex) => void> = []
    const relay = new MeshRelay({
      nodes: members,
      masterName: (): string => 'main',
      // The onward connection is half dead: the forward answers only when
      // the test lets it.
      forward: async (): Promise<Duplex> =>
        await new Promise<Duplex>((resolve) => late.push(resolve)),
      machines: t.machines,
      vms: t.vms.vms,
      registry: t.registry,
      connectMs: 200,
      log: (line): void => {
        t.logged.push(line)
      },
    })
    closers.push(() => relay.stop())
    const started = Date.now()
    await assert.rejects(
      meshRelayOpen({ meshRelay: relay }, 'alpha', 'vee', 'control'),
      /vee cannot be reached: no answer after 200 ms/,
    )
    const waited = Date.now() - started
    assert(waited < 5_000, `refused after ${waited} ms`)
    assert.deepEqual(t.logged, [
      'mesh.relay refused: vee cannot be reached: no answer after 200 ms',
    ])
    const [socket] = streamPair()
    late.shift()!(socket)
    await until(() => socket.destroyed)
    assert.equal(t.logged.length, 1)
  })

  it('the far end’s last bytes before it closes reach the caller, then a clean end, not an abort', async () => {
    // A peer that writes a tail far larger than the link's window, then
    // closes: its close comes while most of the tail is still queued.
    const tail = Buffer.alloc(4 * 1024 * 1024, 0x61)
    const server = createServer((socket) => {
      socket.on('error', () => undefined)
      socket.end(tail)
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    closers.push(() => server.close())
    const t = setup({}, [
      ...members(),
      node({
        fingerprint: 'mldsa65:t',
        meshName: 'talker',
        meshPort: (server.address() as AddressInfo).port,
      }),
    ])
    const { master, member } = memberLink(
      'mldsa65:a',
      meshRelayMethods({ meshRelay: t.relay }),
    )
    closers.push(() => master.close())
    const link = open(member, 'mesh.relay', { peer: 'talker' })
    let received = 0
    link.on('data', (chunk: Buffer) => {
      received += chunk.length
    })
    await new Promise<void>((resolve, reject) => {
      link.once('end', () => resolve())
      link.once('close', () =>
        reject(new Error(`closed after ${received} bytes, with no end`)),
      )
    })
    assert.equal(received, tail.length)
    link.end()
    await until(() => t.logged.length === 2)
    assert.match(
      t.logged[1]!,
      new RegExp(`closed after \\d+ s, 0 bytes in, ${tail.length} bytes out$`),
    )
  })

  it('U4.8 a machine destroying or held: its open mesh.relay streams close; others stay open', async () => {
    const peer = await echoServer()
    closers.push(() => peer.server.close())
    const t = setup({}, [
      node({
        fingerprint: 'mldsa65:a',
        meshName: 'alpha',
        meshPort: peer.port,
      }),
      node({
        fingerprint: 'mldsa65:v',
        meshName: 'vee',
        host: 'machine:tm-abcdef2345',
        meshPort: 19826,
      }),
      node({
        fingerprint: 'mldsa65:w',
        meshName: 'wee',
        host: 'machine:tm-bcdefg3456',
        meshPort: 19826,
      }),
    ])
    const { master, member } = memberLink(
      'mldsa65:a',
      meshRelayMethods({ meshRelay: t.relay }),
    )
    closers.push(() => master.close())
    const toVee = open(member, 'mesh.relay', { peer: 'vee' })
    const toWee = open(member, 'mesh.relay', { peer: 'wee' })
    toVee.write('x')
    toWee.write('y')
    await read(toVee, 6)
    await read(toWee, 6)
    const veeClosed = closed(toVee)
    t.machines.emit('destroying', 'tm-abcdef2345')
    await veeClosed
    assert(!toWee.destroyed)
    toWee.write('z')
    assert.equal(await read(toWee, 6), 'echo:z')
    const weeClosed = closed(toWee)
    t.machines.emit('held', 'tm-bcdefg3456')
    await weeClosed
    assert.equal(
      t.logged.filter((line) => line.includes(' closed after ')).length,
      2,
    )
  })

  /** A member, and two VM-host pool machines on one host and one on another. */
  const vmMembers = (): NodeRecord[] => [
    node({ fingerprint: 'mldsa65:a', meshName: 'alpha', meshPort: 19822 }),
    node({
      fingerprint: 'mldsa65:t',
      meshName: 'tart-1',
      host: 'vm:mason-pool-tag-tart-gpu-10',
      port: 9310,
      meshPort: 9330,
    }),
    node({
      fingerprint: 'mldsa65:t2',
      meshName: 'tart-2',
      host: 'vm:mason-pool-tag-tart-gpu-11',
      port: 9310,
      meshPort: 9330,
    }),
    node({
      fingerprint: 'mldsa65:p',
      meshName: 'pve-1',
      host: 'vm:mason-pool-tag-pve-browsers-3',
      port: 9310,
      meshPort: 9330,
    }),
  ]

  it('M6 for a VM-host pool machine (vm:<name>): Pools.tunnel(vm:<name>, meshPort) through its VM host, never the SSH relay, bytes piped both ways, the usual lines; from the master’s own engine too', async () => {
    const t = setup({}, vmMembers())
    t.vms.hosts.set('vm:mason-pool-tag-tart-gpu-10', 'mldsa65:tart-host')
    const { master, member } = memberLink(
      'mldsa65:a',
      meshRelayMethods({ meshRelay: t.relay }),
    )
    closers.push(() => master.close())
    const bulk = open(member, 'mesh.relay', { peer: 'tart-1', kind: 'bulk' })
    bulk.write('hello')
    assert.equal(await read(bulk, 10), 'echo:hello')
    assert.deepEqual(t.vms.calls, [['vm:mason-pool-tag-tart-gpu-10', 9330]])
    assert.deepEqual(t.fake.calls, [])
    assert.deepEqual(t.logged, [
      'mesh bulk link alpha → tart-1 through the relay opened',
    ])
    t.clock.now += 2_000
    bulk.end()
    t.vms.ends[0]!.end()
    await until(() => t.logged.length === 2)
    assert.equal(
      t.logged[1],
      'mesh bulk link alpha → tart-1 through the relay closed after 2 s, 5 bytes in, 10 bytes out',
    )
    // The master's own engine, in process, reaches it the same way.
    const own = await meshRelayOpen(
      { meshRelay: t.relay },
      'main',
      'tart-1',
      'control',
    )
    own.write('own')
    assert.equal(await read(own, 8), 'echo:own')
    assert.deepEqual(t.vms.calls[1], ['vm:mason-pool-tag-tart-gpu-10', 9330])
    own.destroy()
    await until(() => t.logged.length === 4)
  })

  it('M6 a VM-host pool machine its VM host cannot reach is refused with the reason, one log line', async () => {
    const t = setup({}, vmMembers())
    const { master, member } = memberLink(
      'mldsa65:a',
      meshRelayMethods({ meshRelay: t.relay }),
    )
    closers.push(() => master.close())
    // No machine with that VM: Pools.tunnel's own refusal.
    const stream = open(member, 'mesh.relay', { peer: 'pve-1' })
    await closed(stream)
    assert.deepEqual(t.logged, [
      'mesh.relay refused: pve-1 cannot be reached: No VM host machine for vm:mason-pool-tag-pve-browsers-3',
    ])
  })

  it('M6 a VM-host pool machine retired (its node removed) or its VM host’s link dropped: the streams into it close; others stay open', async () => {
    const t = setup({}, vmMembers())
    t.vms.hosts.set('vm:mason-pool-tag-tart-gpu-10', 'mldsa65:tart-host')
    t.vms.hosts.set('vm:mason-pool-tag-tart-gpu-11', 'mldsa65:tart-host')
    t.vms.hosts.set('vm:mason-pool-tag-pve-browsers-3', 'mldsa65:pve-host')
    const { master, member } = memberLink(
      'mldsa65:a',
      meshRelayMethods({ meshRelay: t.relay }),
    )
    closers.push(() => master.close())
    const toTart = open(member, 'mesh.relay', { peer: 'tart-1' })
    const toTart2 = open(member, 'mesh.relay', { peer: 'tart-2' })
    const toPve = open(member, 'mesh.relay', { peer: 'pve-1' })
    for (const [stream, text] of [
      [toTart, 'a'],
      [toTart2, 'b'],
      [toPve, 'c'],
    ] as const) {
      stream.write(text)
      assert.equal(await read(stream, 6), `echo:${text}`)
    }
    // A test machine's events touch no VM's stream.
    t.machines.emit('destroying', 'mason-pool-tag-tart-gpu-10')
    // Another node removed, or a link that is no VM host's, closes nothing.
    t.registry.emit('removed', 'mldsa65:a')
    t.registry.emit('disconnected', 'mldsa65:t')
    // tart-1 retires: its node is removed.
    const tartClosed = closed(toTart)
    t.registry.emit('removed', 'mldsa65:t')
    await tartClosed
    for (const stream of [toTart2, toPve]) {
      assert(!stream.destroyed)
      stream.write('z')
      assert.equal(await read(stream, 6), 'echo:z')
    }
    // The Proxmox host's link drops: pve-1's stream closes, tart-2's on the Tart host stays.
    const pveClosed = closed(toPve)
    t.registry.emit('disconnected', 'mldsa65:pve-host')
    await pveClosed
    assert(!toTart2.destroyed)
    toTart2.write('y')
    assert.equal(await read(toTart2, 6), 'echo:y')
    // The Tart host's link drops: tart-2's closes.
    const tart2Closed = closed(toTart2)
    t.registry.emit('disconnected', 'mldsa65:tart-host')
    await tart2Closed
    assert.equal(
      t.logged.filter((line) => line.includes(' closed after ')).length,
      3,
    )
  })

  it('U4.12 on the master, meshRelayOpen serves its own engine in process: no link, the same lines', async () => {
    const t = setup({}, members())
    const duplex = await meshRelayOpen(
      { meshRelay: t.relay },
      'main',
      'vee',
      'bulk',
    )
    duplex.write('own')
    assert.equal(await read(duplex, 8), 'echo:own')
    assert.deepEqual(t.fake.calls, [['tm-abcdef2345', 19826]])
    assert.deepEqual(t.logged, [
      'mesh bulk link main → vee through the relay opened',
    ])
    duplex.destroy()
    await until(() => t.logged.length === 2)
    assert.match(
      t.logged[1]!,
      /^mesh bulk link main → vee through the relay closed after 0 s, 3 bytes in, 8 bytes out$/,
    )
    // stop() closes whatever is still open.
    const again = await meshRelayOpen(
      { meshRelay: t.relay },
      'main',
      'vee',
      'control',
    )
    again.on('error', () => undefined)
    const againClosed = closed(again)
    t.relay.stop()
    await againClosed
  })
})
