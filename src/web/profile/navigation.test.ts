import assert from 'node:assert/strict'
import { describe, it } from 'mocha'
import { BUDGET_PATH } from '../../shared/routes.js'
import { nodeInfo, permissionsOf } from '../test/render.js'
import {
  audience,
  currentNav,
  homeFor,
  NAV,
  navFor,
  navItem,
  navSections,
  TAB_BAR_MAX,
  tabBar,
} from './navigation.js'
import {
  asAnyNodeInfo,
  hostProfile,
  masterProfile,
  profileFor,
  workerProfile,
} from './NodeProfile.js'
import { routesFor } from './routes.js'
import { visibleTabs } from '../pages/testDevices/tabs.js'

const labels = (
  node: 'master' | 'host',
  role: 'tester' | 'developer' | 'manager' | 'admin',
): string[] => navFor(node, permissionsOf(role)).map((entry) => entry.label)

describe('Navigation per node and role', () => {
  it('lists the design language’s destinations in order, by section', () => {
    assert.deepEqual(
      NAV.map((entry) => `${entry.section}:${entry.label}`),
      [
        'Build:Projects & apps',
        'Build:Artifacts',
        'Distribute:Install apps',
        'Distribute:Devices',
        'Cluster:Topology',
        'Cluster:Cloud',
        'Cluster:Nodes',
        'Cluster:Test devices',
        'Cluster:Logs',
        'Admin:People',
        'Admin:Groups',
        'Admin:Settings',
        'Admin:Backups',
      ],
    )
  })

  it('gives each role on the master what its permissions open', () => {
    assert.deepEqual(labels('master', 'tester'), [
      'Install apps',
      'Devices',
      'Test devices',
    ])
    assert.deepEqual(labels('master', 'developer'), [
      'Projects & apps',
      'Artifacts',
      'Install apps',
      'Devices',
      'Test devices',
    ])
    const all = NAV.map((entry) => entry.label)
    assert.deepEqual(labels('master', 'manager'), all)
    assert.deepEqual(labels('master', 'admin'), all)
  })

  it('never lists the master’s administration on the host, whatever the role', () => {
    assert.deepEqual(labels('host', 'tester'), [
      'Install apps',
      'Devices',
      'Test devices',
    ])
    assert.deepEqual(labels('host', 'admin'), [
      'Projects & apps',
      'Artifacts',
      'Install apps',
      'Devices',
      'Test devices',
    ])
  })

  it('M4 lists Logs last in Cluster for audit.read, on the master only', () => {
    const cluster = (
      items: readonly { section: string; label: string }[],
    ): string[] =>
      items.filter((e) => e.section === 'Cluster').map((e) => e.label)
    assert.deepEqual(cluster(NAV), [
      'Topology',
      'Cloud',
      'Nodes',
      'Test devices',
      'Logs',
    ])
    const logs = navItem('logs')!
    assert.deepEqual(
      [logs.href, logs.permission, logs.least, logs.masterOnly, logs.icon],
      ['/logs', 'audit.read', 'manager', true, 'receipt_long'],
    )
    // Hidden without audit.read, even with everything else a manager has.
    const noAudit = permissionsOf('manager').filter((p) => p !== 'audit.read')
    assert(!navFor('master', noAudit).some((e) => e.key === 'logs'))
    assert(!labels('master', 'developer').includes('Logs'))
    // Hidden on the host for a manager, who holds audit.read.
    assert(permissionsOf('manager').includes('audit.read'))
    assert(!labels('host', 'manager').includes('Logs'))
    assert(labels('master', 'manager').includes('Logs'))
  })

  it('U9 lists Topology first in Cluster for managers and administrators, on the master only', () => {
    const topology = navItem('topology')!
    assert.deepEqual(
      [
        topology.href,
        topology.permission,
        topology.least,
        topology.masterOnly,
        topology.icon,
      ],
      ['/topology', 'nodes.read', 'manager', true, 'graph_2_turned'],
    )
    for (const role of ['manager', 'admin'] as const) {
      const cluster = navFor('master', permissionsOf(role)).filter(
        (e) => e.section === 'Cluster',
      )
      assert.equal(cluster[0]!.key, 'topology')
      assert(!labels('host', role).includes('Topology'))
    }
    for (const role of ['developer', 'tester'] as const)
      assert(!labels('master', role).includes('Topology'))
  })

  it('groups by section, dropping empty ones', () => {
    assert.deepEqual(
      navSections(navFor('master', permissionsOf('admin'))).map(
        (s) => `${s.section} ${s.items.length}`,
      ),
      ['Build 2', 'Distribute 2', 'Cluster 5', 'Admin 4'],
    )
    assert.deepEqual(
      navSections(navFor('host', permissionsOf('tester'))).map(
        (s) => s.section,
      ),
      ['Distribute', 'Cluster'],
    )
  })

  it('fills the tab bar with at most three: Projects, Install apps and More', () => {
    assert.equal(TAB_BAR_MAX, 3)
    const shorts = (items: readonly { short: string }[]): string[] =>
      items.map((entry) => entry.short)
    const admin = tabBar(navFor('master', permissionsOf('admin')))
    assert.deepEqual(shorts(admin.tabs), ['Projects', 'Install'])
    assert.deepEqual(
      admin.more.map((entry) => entry.label),
      [
        'Artifacts',
        'Devices',
        'Topology',
        'Cloud',
        'Nodes',
        'Test devices',
        'Logs',
        'People',
        'Groups',
        'Settings',
        'Backups',
      ],
    )
    for (const node of ['master', 'host'] as const) {
      const developer = tabBar(navFor(node, permissionsOf('developer')))
      assert.deepEqual(shorts(developer.tabs), ['Projects', 'Install'], node)
      assert.deepEqual(
        shorts(developer.more),
        ['Artifacts', 'Devices', 'Test'],
        node,
      )
      const tester = tabBar(navFor(node, permissionsOf('tester')))
      assert.deepEqual(
        shorts(tester.tabs),
        ['Install', 'Devices', 'Test'],
        node,
      )
      assert.deepEqual(tester.more, [], node)
    }
    // Three or fewer: every one a tab, no More.
    const three = tabBar(NAV.slice(0, 3))
    assert.deepEqual(shorts(three.tabs), ['Projects', 'Artifacts', 'Install'])
    assert.deepEqual(three.more, [])
    // Without Projects or Install apps, the first two, and More the rest.
    const admin2 = tabBar(NAV.slice(6))
    assert.deepEqual(shorts(admin2.tabs), ['Nodes', 'Test'])
    assert.deepEqual(shorts(admin2.more), [
      'Logs',
      'People',
      'Groups',
      'Settings',
      'Backups',
    ])
  })

  it('knows the current destination by its path, the home of each role and who a page is for', () => {
    const items = navFor('master', permissionsOf('admin'))
    assert.equal(currentNav('/projects/fixture/runs', items)?.key, 'dashboard')
    assert.equal(currentNav('/groups', items)?.key, 'groups')
    assert.equal(currentNav('/groupsx', items), undefined)
    assert.equal(currentNav('/account', items), undefined)
    // The app draws / only as the master's Projects & apps.
    assert.equal(currentNav('/', items)?.key, 'dashboard')
    assert.equal(homeFor(items), '/projects')
    assert.equal(homeFor(navFor('host', permissionsOf('tester'))), '/apps')
    assert.equal(homeFor([]), '/account')
    assert.equal(navItem('backups')?.least, 'manager')
    assert.equal(navItem('nowhere'), undefined)
    assert.equal(audience('tester'), 'everyone signed in')
    assert.equal(
      audience('developer'),
      'developers, managers and administrators',
    )
    assert.equal(audience('manager'), 'managers and administrators')
    assert.equal(audience('admin'), 'administrators')
  })
})

describe('Node profiles', () => {
  it('holds what differs between the master and the host', () => {
    const master = profileFor(nodeInfo('master'))
    assert.deepEqual(
      { ...master, signIn: master.signIn('/_web/projects') },
      { ...masterProfile('0.6.0'), signIn: '/sign-in' },
    )
    // The page a pop-up opens comes back after sign-in.
    assert.equal(
      master.signIn(BUDGET_PATH),
      `/sign-in?return=${encodeURIComponent(BUDGET_PATH)}`,
    )
    assert.equal(master.name, 'Mason Master')
    assert.equal(master.clusterChips, true)
    const host = profileFor(nodeInfo('host'))
    assert.deepEqual(
      { ...host, signIn: undefined },
      { ...hostProfile('0.6.0'), signIn: undefined },
    )
    assert.equal(host.name, 'Mason Host')
    assert.equal(host.short, 'Host')
    assert.equal(
      host.signIn('/_web/apps?platform=ios'),
      '/auth/login?return=%2F_web%2Fapps%3Fplatform%3Dios',
    )
    assert.equal(host.clusterChips || host.secrets || host.admin, false)
  })

  it('gives a worker its own profile: no sign-in of its own, no admin, no nav or routes', () => {
    const node = {
      role: 'worker',
      version: '0.9.0',
      state: 'waitingForMaster',
      cli: { oldest: '0.9.0' },
    } as const
    assert.deepEqual(JSON.parse(JSON.stringify(asAnyNodeInfo(node))), node)
    assert.equal(asAnyNodeInfo(nodeInfo('host')).role, 'host')
    const worker = profileFor(node)
    assert.deepEqual(
      { ...worker, signIn: undefined },
      { ...workerProfile('0.9.0'), signIn: undefined },
    )
    assert.equal(worker.role, 'worker')
    assert.equal(worker.name, 'Mason Worker')
    assert.equal(worker.signIn('/?x=1'), '/?x=1')
    assert.equal(worker.clusterChips || worker.secrets || worker.admin, false)
    assert.deepEqual(navFor('worker', permissionsOf('admin')), [])
    assert.deepEqual(routesFor('worker'), [])
    assert.deepEqual(visibleTabs('worker', permissionsOf('admin')), [])
  })
})
