import { isIPv4 } from 'node:net'
import type { Duplex } from 'node:stream'
import {
  LinkError,
  streamDuplex,
  type Handler,
  type Link,
  type MethodTable,
} from '../link/link.js'
import type {
  ProxmoxStepResult,
  TartInstallResult,
  VmHostFacts,
} from '../shared/api/vmHosts.js'
import { CapacityError } from '../vmhost/capacity.js'
import type { VmHost, VmWan } from '../vmhost/host.js'
import { ProxmoxHost } from '../vmhost/proxmox.js'

/** A node's VMs: Tart on a Mac, or a Proxmox VE node's. */
export type AnyVmHost = VmHost | ProxmoxHost

/** What a worker gives its VM host's requests. */
export interface VmHostService {
  /** This node's VM host; none on a node that cannot host VMs. */
  host: () => AnyVmHost | undefined
  /** Installs Tart (Homebrew first) through the helper, one install at a time. */
  installTart: () => Promise<TartInstallResult>
  /** Sets Proxmox up for Mason through the helper (Set up Proxmox). */
  proxmoxSetup: (storage: string, bridge: string) => Promise<ProxmoxStepResult>
  /** Makes Mason's template of a distribution through the helper (Add template). */
  proxmoxTemplate: (distro: string) => Promise<ProxmoxStepResult>
  /** Adds or changes one of the node's public addresses, or with `mac: null` removes it. */
  proxmoxWan: (ip: string, mac: string | null) => Promise<ProxmoxStepResult>
  /** After a VM came or went: the node reads its facts again and tells the master. */
  changed: () => Promise<VmHostFacts | undefined>
}

const MAX_SCRIPT = 1024 * 1024

/** The requests that only read: an update does not wait for them. */
const READS = new Set([
  'vmhost.facts',
  'vmhost.get',
  'vmhost.list',
  'vmhost.hasSnapshot',
  'vmhost.snapshots',
  'vmhost.vnc',
])

function field(params: unknown, key: string): unknown {
  return (params as Record<string, unknown> | null | undefined)?.[key]
}

function text(params: unknown, key: string, max = 200): string {
  const value = field(params, key)
  if (typeof value !== 'string' || value === '' || value.length > max)
    throw new Error(`${key} must be a string`)
  return value
}

function whole(params: unknown, key: string, min: number, max: number): number {
  const value = field(params, key)
  if (
    !Number.isInteger(value) ||
    (value as number) < min ||
    (value as number) > max
  )
    throw new Error(`${key} must be a whole number from ${min} to ${max}`)
  return value as number
}

/**
 * A create's or restore's public address: an IPv4 address and whose
 * inbound rules it gets. A MAC is never taken from the request: the node
 * keeps its own for each address.
 */
function wanOf(params: unknown): VmWan | undefined {
  const value = field(params, 'wan')
  if (value == null) return undefined
  if (typeof value !== 'object') throw new Error('wan must be an object')
  const ip = field(value, 'ip')
  if (typeof ip !== 'string' || !isIPv4(ip))
    throw new Error('wan.ip must be an IPv4 address')
  const inbound = field(value, 'inbound')
  if (inbound !== 'open' && inbound !== 'pool')
    throw new Error('wan.inbound must be open or pool')
  const ports = field(value, 'ports')
  if (ports == null) return { ip, inbound }
  if (inbound !== 'pool') throw new Error("wan.ports are only a pool's")
  return {
    ip,
    inbound,
    ports: {
      link: whole(ports, 'link', 1, 65_535),
      mesh: whole(ports, 'mesh', 1, 65_535),
    },
  }
}

/**
 * The `vmhost.*` requests and the `vmhost.tunnel` stream: the master's hands
 * on this node's VMs. A VM that does not fit is refused with `capacity`,
 * which the master reads as a lack of room; any other refusal is `refused`.
 */
export function vmHostMethods(service: VmHostService): Required<
  Pick<MethodTable, 'requests' | 'streams'>
> & {
  /** Whether a request that changes the node's VMs or setup is in flight. */
  busy: () => boolean
} {
  const host = (): AnyVmHost => {
    const found = service.host()
    if (found == null)
      throw new LinkError('This node does not host VMs', 'refused')
    return found
  }
  const proxmox = (): void => {
    if (!(host() instanceof ProxmoxHost))
      throw new LinkError('This node is not a Proxmox node', 'refused')
  }
  /** Tells the master of a VM that came or went, without holding up the answer. */
  const changed = (): void => {
    void service.changed().catch(() => undefined)
  }
  /**
   * Tells the master of a VM that went, before the answer: the master
   * frees a gone VM's public address once the answer comes, so its stored
   * facts must no longer list the VM by then.
   */
  const gone = async (): Promise<void> => {
    await service.changed().catch(() => undefined)
  }
  /**
   * Creates still under way, by VM name. A create goes on when the link
   * that asked for it drops (an image pull can take an hour), and the master
   * then counts it failed: a VM whose destroy came meanwhile, or whose
   * answer has no link left to go to, is removed once it is made, so none
   * is left that the master does not know of.
   */
  const creating = new Map<string, { destroy: boolean }>()
  // An update restarts the worker: one in the middle of a create, restore
  // or setup would leave its VM half made or set aside. Those count as
  // busy, and the update waits for them as it does for a stage.
  let inFlight = 0
  const counted = (table: Record<string, Handler>): Record<string, Handler> =>
    Object.fromEntries(
      Object.entries(table).map(([name, handler]) => [
        name,
        READS.has(name)
          ? handler
          : async (params: unknown, link: Link): Promise<unknown> => {
              inFlight++
              try {
                return await handler(params, link)
              } finally {
                inFlight--
              }
            },
      ]),
    )
  return {
    busy: () => inFlight > 0,
    requests: counted({
      'vmhost.facts': async () => await host().facts(),
      'vmhost.installTart': async (): Promise<unknown> => {
        if (host() instanceof ProxmoxHost)
          throw new LinkError('A Proxmox node runs no Tart', 'refused')
        return await service.installTart()
      },
      'vmhost.proxmoxSetup': async (params): Promise<unknown> => {
        proxmox()
        return await service.proxmoxSetup(
          text(params, 'storage', 100),
          text(params, 'bridge', 100),
        )
      },
      'vmhost.proxmoxTemplate': async (params): Promise<unknown> => {
        proxmox()
        return await service.proxmoxTemplate(text(params, 'distro', 100))
      },
      'vmhost.setWan': async (params): Promise<unknown> => {
        proxmox()
        const mac = field(params, 'mac')
        if (mac !== null && typeof mac !== 'string')
          throw new Error('mac must be a string or null')
        return await service.proxmoxWan(
          text(params, 'ip', 100),
          mac === null ? null : text(params, 'mac', 100),
        )
      },
      'vmhost.pull': async (params): Promise<unknown> => {
        await host().pull(text(params, 'image'))
        return await service.changed()
      },
      'vmhost.create': async (params, link): Promise<unknown> => {
        const image = field(params, 'image')
        const from = field(params, 'from')
        const userData = field(params, 'userData')
        const name = text(params, 'name')
        const wan = wanOf(params)
        if (wan != null) proxmox()
        const entry = { destroy: false }
        creating.set(name, entry)
        let made: unknown
        try {
          made = await host().create({
            name,
            ...(image == null ? {} : { image: text(params, 'image') }),
            ...(from == null ? {} : { from: text(params, 'from') }),
            ...(userData == null
              ? {}
              : { userData: text(params, 'userData', MAX_SCRIPT) }),
            cpus: whole(params, 'cpus', 1, 1024),
            memoryGb: whole(params, 'memoryGb', 1, 4096),
            diskGb: whole(params, 'diskGb', 1, 100_000),
            ...(wan == null ? {} : { wan }),
          })
        } catch (error) {
          if (error instanceof CapacityError)
            throw new LinkError(error.message, 'capacity')
          throw error
        } finally {
          creating.delete(name)
        }
        if (entry.destroy || link.closed) {
          await host()
            .destroy(name)
            .catch(() => undefined)
          changed()
          throw new LinkError(
            `${name} was removed: the master gave up on it while it was made`,
            'refused',
          )
        }
        changed()
        return made
      },
      'vmhost.provision': async (params) =>
        await host().provision(
          text(params, 'name'),
          text(params, 'script', MAX_SCRIPT),
          { asRoot: field(params, 'asRoot') === true },
        ),
      'vmhost.get': async (params) => await host().get(text(params, 'name')),
      'vmhost.list': async (params) =>
        await host().list(text(params, 'prefix')),
      'vmhost.stop': async (params): Promise<null> => {
        await host().stop(text(params, 'name'))
        changed()
        return null
      },
      'vmhost.destroy': async (params): Promise<null> => {
        const name = text(params, 'name')
        // Still being made: it goes as soon as it is, and the master asks
        // again. Answering now would tell it the VM, and its public
        // address's MAC, are gone while they are not.
        const making = creating.get(name)
        if (making != null) {
          making.destroy = true
          throw new Error(
            `${name} is still being made; it is removed once it is, so ask again`,
          )
        }
        // A Proxmox node says whether the VM held one of its public
        // addresses. Only such a VM holds up the answer, until the master
        // can lease the address again: a Mac has none.
        const found = host()
        const released = await found.destroy(name)
        if (found instanceof ProxmoxHost && released === true) await gone()
        else changed()
        return null
      },
      'vmhost.start': async (params): Promise<unknown> => {
        try {
          const started = await host().start(text(params, 'name'))
          changed()
          return started
        } catch (error) {
          if (error instanceof CapacityError)
            throw new LinkError(error.message, 'capacity')
          throw error
        }
      },
      'vmhost.snapshot': async (params): Promise<unknown> => {
        const keep = field(params, 'keep') === true
        const found = host()
        const {
          released,
          ...made
        }: { name: string; diskGb: number; released?: true } =
          await found.snapshot(text(params, 'name'), text(params, 'snapshot'), {
            keep,
          })
        // A pool machine's retirement on a Proxmox node gave up its VM's
        // public address: the answer waits until the master can lease it
        // again. A VM that held none, a test machine's VM that stays as it
        // is, and a Mac's never hold it up.
        if (released === true) await gone()
        else changed()
        return made
      },
      'vmhost.restore': async (params): Promise<unknown> => {
        const name = text(params, 'name')
        const snapshot = text(params, 'snapshot')
        const wan = wanOf(params)
        const found = host()
        // The VM is gone when its new clone fails, but not when it is
        // refused for room or its address beforehand.
        try {
          if (found instanceof ProxmoxHost)
            return await found.restore(
              name,
              snapshot,
              wan == null ? {} : { wan },
            )
          if (wan != null)
            throw new LinkError('This node is not a Proxmox node', 'refused')
          return await found.restore(name, snapshot)
        } catch (error) {
          if (error instanceof CapacityError)
            throw new LinkError(error.message, 'capacity')
          throw error
        } finally {
          changed()
        }
      },
      'vmhost.deleteSnapshot': async (params): Promise<null> => {
        await host().deleteSnapshot(text(params, 'snapshot'))
        return null
      },
      'vmhost.hasSnapshot': async (params) =>
        await host().hasSnapshot(text(params, 'snapshot')),
      'vmhost.snapshots': async (params) =>
        await host().snapshots(text(params, 'prefix')),
      'vmhost.vnc': async (params) => await host().vnc(text(params, 'name')),
    }),
    streams: {
      /** Bytes to a port of one of this node's VMs, or to its VNC server (`vnc: true`). */
      'vmhost.tunnel': async (stream, params): Promise<void> => {
        // Read at once: bytes the master sends while the VM is dialled wait here.
        const near = streamDuplex(stream)
        near.on('error', () => undefined)
        const vnc = field(params, 'vnc') === true
        // A stream that ends meanwhile (its link closed) ends the dial too:
        // a VM that is gone never answers it.
        const dial = new AbortController()
        const giveUp = (): void => dial.abort()
        near.once('close', giveUp)
        let socket: Duplex
        try {
          socket = await host().tunnel(
            text(params, 'name'),
            vnc ? 0 : whole(params, 'port', 1, 65535),
            vnc,
            dial.signal,
          )
        } catch (error) {
          stream.abort((error as Error).message)
          return
        }
        near.off('close', giveUp)
        if (near.destroyed) {
          socket.destroy()
          return
        }
        near.on('error', () => socket.destroy())
        socket.on('error', () => near.destroy())
        near.pipe(socket)
        socket.pipe(near)
      },
    },
  }
}
