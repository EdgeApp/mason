// Role and permission names the server and the web app share. Which role
// each permission needs is the master's policy table
// (src/master/permissions.ts), typed against these names so the two cannot
// drift; the web app learns the viewer's set from GET /api/v2/session.

/** Account roles, lowest first; each includes everything below it. */
export const roles = ['tester', 'developer', 'manager', 'admin'] as const
export type Role = (typeof roles)[number]

/** Every action the master's API, UI and host replication check. */
export const permissions = [
  'builds.read',
  'devices.register',
  'apps.read',
  'projects.read',
  'runs.read',
  'runs.request',
  'runs.approve',
  'keys.create',
  'projects.change',
  'secrets.read',
  'secrets.change',
  'buildNumbers.seed',
  'settings.read',
  'settings.change',
  'nodes.read',
  'nodes.change',
  'keys.read',
  'keys.revoke',
  'apple.change',
  'backups.run',
  'groups.read',
  'groups.change',
  'people.read',
  'people.change',
  'signIn.change',
  'hosts.change',
  'backups.key',
  'testDevices.read',
  'testDevices.lease',
  'testDevices.manage',
  'testDevices.cloud',
  'testDevices.shell',
  'testMachines.lease',
  'testMachines.manage',
  'testStorage.use',
  'testStorage.admin',
  'audit.read',
] as const
export type Permission = (typeof permissions)[number]

/**
 * Permissions about the cluster's machines, devices and test storage, not
 * about a project: a key's project and branch scopes do not restrict them. Later
 * cluster permissions are appended here.
 */
export const clusterPermissions = [
  'testDevices.read',
  'testDevices.lease',
  'testDevices.manage',
  'testDevices.cloud',
  'testDevices.shell',
  'testMachines.lease',
  'testMachines.manage',
  'testStorage.use',
  'testStorage.admin',
  'audit.read',
] as const satisfies readonly Permission[]

/** Whether a permission is one a key's scopes do not restrict. */
export const isClusterPermission = (name: string): boolean =>
  (clusterPermissions as readonly string[]).includes(name)

/** Whether a value is a permission's name. */
export const isPermission = (value: unknown): value is Permission =>
  (permissions as readonly unknown[]).includes(value)

/** One group of the key form's permission checkboxes. */
export interface PermissionArea {
  area: string
  label: string
  names: string[]
}

/**
 * The form's areas, in this order, and the name prefixes each holds. A
 * prefix not listed here gets an area of its own, named by the prefix and
 * shown after these, until it is given a label.
 */
const areaTable: ReadonlyArray<{
  area: string
  label: string
  prefixes: string[]
}> = [
  {
    area: 'builds',
    label: 'Builds and apps',
    prefixes: ['builds', 'devices', 'apps'],
  },
  {
    area: 'runs',
    label: 'Projects and runs',
    prefixes: ['projects', 'runs', 'buildNumbers'],
  },
  { area: 'keys', label: 'API keys', prefixes: ['keys'] },
  { area: 'secrets', label: 'Secrets', prefixes: ['secrets'] },
  {
    area: 'settings',
    label: 'Settings and nodes',
    prefixes: ['settings', 'nodes', 'apple', 'backups', 'signIn', 'hosts'],
  },
  {
    area: 'people',
    label: 'People and groups',
    prefixes: ['groups', 'people'],
  },
  { area: 'testDevices', label: 'Test devices', prefixes: ['testDevices'] },
  { area: 'testMachines', label: 'Test machines', prefixes: ['testMachines'] },
  { area: 'testStorage', label: 'Test storage', prefixes: ['testStorage'] },
  { area: 'audit', label: 'Audit log', prefixes: ['audit'] },
]

/** Permission names grouped into the form's areas, each name once, in the given order within an area. */
export function permissionAreasOf(names: readonly string[]): PermissionArea[] {
  const known = areaTable.map(({ area, label }) => ({
    area,
    label,
    names: [] as string[],
  }))
  const extra: PermissionArea[] = []
  for (const name of new Set(names)) {
    const prefix = name.split('.')[0]!
    const index = areaTable.findIndex((entry) =>
      entry.prefixes.includes(prefix),
    )
    if (index !== -1) {
      known[index]!.names.push(name)
      continue
    }
    let own = extra.find((entry) => entry.area === prefix)
    if (own == null) {
      own = { area: prefix, label: prefix, names: [] }
      extra.push(own)
    }
    own.names.push(name)
  }
  return [...known, ...extra].filter((entry) => entry.names.length !== 0)
}

/** Every permission, grouped for the key form. */
export const permissionAreas: PermissionArea[] = permissionAreasOf(permissions)

/** Whether a value is a role's name. */
export const isRole = (value: unknown): value is Role =>
  (roles as readonly unknown[]).includes(value)
