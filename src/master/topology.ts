import type {
  HiddenPart,
  NodeCard,
  Pool,
  Topology,
  TopologyHost,
  TopologyLoad,
  TopologyMaster,
  TopologySystem,
} from '../shared/api/index.js'
import { osVersion, platformOs } from '../worker/baseInventory.js'
import { NotFound } from './api.js'
import { allow, can } from './permissions.js'
import { nodeViews } from './reads.js'
import type { Actor } from './roles.js'
import type { Master } from './runtime.js'

let system: TopologySystem | undefined
/** The master's own system: read once, since macOS answers it from a command. */
const ownSystem = (): TopologySystem =>
  (system ??= {
    os: platformOs(),
    version: osVersion(),
    arch: process.arch === 'arm64' ? 'arm64' : 'x64',
  })

/** A settings area's `origin`, when it has one. */
function originOf(master: Master, area: 'master' | 'host'): string | undefined {
  const origin = master.settings.value(area)?.origin
  return typeof origin === 'string' && origin !== '' ? origin : undefined
}

function hostPart(master: Master): TopologyHost | undefined {
  const origin = originOf(master, 'host')
  const [made] = master.cloudHosts.list('host')
  if (origin == null && made == null) return undefined
  return {
    ...(origin == null ? {} : { origin }),
    ...(made == null
      ? {}
      : { account: made.account, region: made.region, size: made.size }),
  }
}

/**
 * `GET /api/v2/topology`: the master, its nodes, and what the caller may
 * read of the host, cloud accounts, pools and temporary VMs, each part left
 * out named in `hidden`. All of it is the master's own database and memory,
 * in a number of queries that does not grow with the cluster.
 */
export function topology(
  master: Master,
  actor: Actor,
  version: string,
): Topology {
  allow(actor, 'nodes.read')
  const nodes = nodeViews(master, { brief: true }) as NodeCard[]
  const worker = nodes.find((node) => node.managedBy === 'master')
  const meshName = master.meshCa.row()?.masterName
  const origin = originOf(master, 'master')
  const monitor = master.nodeMonitors.own()
  const own: TopologyMaster = {
    fingerprint: master.identity.fingerprint,
    name: master.ownName(),
    ...(meshName == null ? {} : { meshName }),
    ...(origin == null ? {} : { origin }),
    system: ownSystem(),
    version,
    ...(monitor == null ? {} : { monitor }),
    ...(worker == null ? {} : { worker }),
  }
  const settings = can(actor, 'settings.read')
  const lease = can(actor, 'testMachines.lease')
  const host = settings ? hostPart(master) : undefined
  const deviceFarmAccount = settings
    ? master.deviceFarmSetting().account
    : undefined
  const hidden: HiddenPart[] = [
    ...(settings
      ? []
      : (['host', 'accounts', 'deviceFarmAccount', 'pools'] as const)),
    ...(lease ? [] : (['vms'] as const)),
  ]
  return {
    master: own,
    nodes: nodes.filter((node) => node !== worker),
    ...(host == null ? {} : { host }),
    ...(settings
      ? {
          accounts: master.cloudAccounts
            .all()
            .map(({ id, name, provider }) => ({ id, name, provider })),
          pools: master.pools.listing() as Pool[],
        }
      : {}),
    ...(deviceFarmAccount == null ? {} : { deviceFarmAccount }),
    ...(lease ? { vms: master.testMachines.topology(actor) } : {}),
    hidden,
  }
}

/** `GET /api/v2/topology/load`: the latest reading and last hour of the one machine named. */
export function topologyLoad(
  master: Master,
  actor: Actor,
  query: Record<string, unknown>,
): TopologyLoad {
  allow(actor, 'nodes.read')
  const given = ['node', 'vm', 'master'].filter((name) => query[name] != null)
  const [kind] = given
  const value = kind == null ? undefined : query[kind]
  if (given.length !== 1 || typeof value !== 'string' || value === '')
    throw new Error('Name one machine: node, vm or master=1')
  const { nodeMonitors, registry, monitors, testMachines } = master
  if (kind === 'master') {
    if (value !== '1') throw new Error('master is 1 or absent')
    const monitor = nodeMonitors.own()
    return {
      ...(monitor == null ? {} : { monitor }),
      history: nodeMonitors.ownHistory(),
    }
  }
  if (kind === 'vm') {
    allow(actor, 'testMachines.lease')
    const reading = testMachines.reading(value)
    if (reading == null) throw new NotFound(`No test machine ${value}`)
    return { ...reading, history: monitors.history(value) }
  }
  if (registry.get(value) == null) throw new NotFound('No such node')
  const monitor = nodeMonitors.view(value)
  return {
    ...(monitor == null ? {} : { monitor }),
    history: nodeMonitors.history(value),
  }
}
