import {
  isClusterPermission,
  permissions,
  type Permission,
  type Role,
} from '../shared/permissions.js'
import { matches } from './rules.js'
import { atLeast, Forbidden, type Actor } from './roles.js'

/**
 * The policy table: every action the master's API, UI and host replication
 * check (the names in src/shared/permissions.ts, every one and no other),
 * and the lowest role allowed it. Each role includes the ones below.
 */
export const policy = {
  /** Their groups' published builds; register devices. */
  'builds.read': 'tester',
  'devices.register': 'tester',
  /** Every app, all runs, statuses, stage graphs, steps, full logs and artifacts. */
  'apps.read': 'developer',
  'projects.read': 'developer',
  'runs.read': 'developer',
  /** Request, cancel and restart runs; approvals also check the workflow's roles. */
  'runs.request': 'developer',
  'runs.approve': 'developer',
  /** API keys up to the creator's own role. */
  'keys.create': 'developer',
  /** Configure Mason. */
  'projects.change': 'manager',
  /** A secret's value or file contents; every fetch is audited. */
  'secrets.read': 'manager',
  'secrets.change': 'manager',
  'buildNumbers.seed': 'manager',
  'settings.read': 'manager',
  'settings.change': 'manager',
  'nodes.read': 'manager',
  'nodes.change': 'manager',
  'keys.read': 'manager',
  'keys.revoke': 'manager',
  'apple.change': 'manager',
  'backups.run': 'manager',
  /** Groups: their apps and their people. */
  'groups.read': 'manager',
  'groups.change': 'manager',
  'people.read': 'manager',
  /** Add and remove people and set their roles. */
  'people.change': 'admin',
  /**
   * Sign-in methods and the master's and host's addresses: a method's
   * verified email signs in as whoever has it, and invitation links open at
   * those addresses, so changing them is changing who can become admin.
   */
  'signIn.change': 'admin',
  /**
   * Pair, make, re-make or remove the host: it sets where invitation links
   * open and receives host sign-ins' password hashes, which sign in here.
   */
  'hosts.change': 'admin',
  /** The backup key is shown to administrators only. */
  'backups.key': 'admin',
  /** List the mesh's test devices, their leases and events. */
  'testDevices.read': 'tester',
  /** Lease, reserve and drive test devices. */
  'testDevices.lease': 'developer',
  /** End another principal's lease or reservation. */
  'testDevices.manage': 'manager',
  /** Lease devices from cloud providers, within the cloud budget. */
  'testDevices.cloud': 'developer',
  /** Run shell commands on a test device. */
  'testDevices.shell': 'admin',
  /** Lease test machines. */
  'testMachines.lease': 'manager',
  /** Configure test machines. */
  'testMachines.manage': 'admin',
  /** Make test Spaces, and list, read and delete one's own. */
  'testStorage.use': 'manager',
  /** List, read and delete every test Space. */
  'testStorage.admin': 'admin',
  /** Read the audit log of device commands and SSH sessions, and the nodes' system logs. */
  'audit.read': 'manager',
} as const satisfies Record<Permission, Role>

export type Action = Permission

/** The permissions a role holds, in the shared list's order. */
export function permissionsOf(role: Role): Permission[] {
  return permissions.filter((name) => atLeast(role, policy[name]))
}

/** Whether a role allows an action. */
export function roleCan(role: Role, action: Action): boolean {
  return atLeast(role, policy[action])
}

/**
 * Whether an actor may take an action: its role (for a key, already no
 * higher than its creator's current role) allows it, and a key's
 * permission list, when it has one, names it.
 */
export function can(actor: Actor, action: Action): boolean {
  return (
    roleCan(actor.role, action) &&
    (actor.permissions == null || actor.permissions.includes(action))
  )
}

/** The permissions an actor holds: its role's, cut to a key's list. */
export function actorPermissions(actor: Actor): Permission[] {
  return permissionsOf(actor.role).filter(
    (name) => actor.permissions == null || actor.permissions.includes(name),
  )
}

/**
 * The refusal for an action the actor's list leaves out, or none when the
 * list has it: a key's names its permission list; a worker session, whose
 * list is its ticket's, names the permission it needs.
 */
export function listRefusal(actor: Actor, action: Action): string | undefined {
  if (actor.permissions == null || actor.permissions.includes(action))
    return undefined
  return actor.label.startsWith('key:')
    ? `This key's permission list does not include ${action}`
    : `This needs the ${action} permission`
}

/**
 * Refuses an action the actor may not take, before the request names its
 * project: a list then shows only what a key's scopes cover.
 */
export function allowRole(actor: Actor, action: Action): void {
  if (can(actor, action)) return
  throw new Forbidden(
    listRefusal(actor, action) ?? `Not allowed for the ${actor.role} role`,
  )
}

/** What a request acts on, for a key's project and branch scopes. */
export interface Target {
  project?: string
  branch?: string
}

/** A key with project or branch scopes. */
export function scoped(actor: Actor): boolean {
  const scopes = actor.scopes
  return (
    scopes != null &&
    (scopes.projects.length !== 0 || scopes.branches.length !== 0)
  )
}

/** Whether a key's scopes cover a project and branch; unscoped actors cover everything. */
export function covers(actor: Actor, target: Target): boolean {
  if (!scoped(actor)) return true
  const scopes = actor.scopes!
  if (target.project == null) return false
  if (scopes.projects.length !== 0 && !scopes.projects.includes(target.project))
    return false
  if (
    target.branch != null &&
    scopes.branches.length !== 0 &&
    !scopes.branches.some((pattern) => matches(pattern, target.branch!))
  )
    return false
  return true
}

/**
 * Refuses an action the actor may not take, and one outside a scoped key's
 * projects and branches; a scoped key cannot act on anything that is not
 * about a project. Cluster permissions (test devices, machines and storage) are
 * not about a project, so scopes do not restrict them.
 */
export function allow(actor: Actor, action: Action, target?: Target): void {
  allowRole(actor, action)
  if (isClusterPermission(action)) return
  if (!covers(actor, target ?? {}))
    throw new Forbidden(
      target?.project == null
        ? 'This key is scoped to projects and cannot do that'
        : 'This key does not cover that project or branch',
    )
}
