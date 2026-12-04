// The Test devices page's tabs: Devices, Nodes and Test commands, each
// shown on the nodes it names to a viewer holding its permission.
import type { ComponentType } from 'react'
import type { Permission } from '../../../shared/permissions.js'
import { DevicesTab } from './DevicesTab.js'
import { NodesTab } from './NodesTab.js'
import { TestCommandsTab } from './TestCommandsTab.js'

export interface TestDevicesTab {
  /** The `?tab=` value. */
  id: string
  label: string
  /** Hidden without it. */
  permission?: Permission
  profiles: Array<'master' | 'host'>
  Component: ComponentType
}

/** Devices: the live table, on the master and the host, for everyone who reads test devices. */
export const devicesTab: TestDevicesTab = {
  id: 'devices',
  label: 'Devices',
  profiles: ['master', 'host'],
  Component: DevicesTab,
}

/** Nodes: each node's device configuration, on the master, for managers. */
export const nodesTab: TestDevicesTab = {
  id: 'nodes',
  label: 'Nodes',
  permission: 'testDevices.manage',
  profiles: ['master'],
  Component: NodesTab,
}

/** Test commands: the device-command records, on the master and the host, for readers of the audit log. */
export const commandsTab: TestDevicesTab = {
  id: 'commands',
  label: 'Test commands',
  permission: 'audit.read',
  profiles: ['master', 'host'],
  Component: TestCommandsTab,
}

export const testDevicesTabs: TestDevicesTab[] = [
  devicesTab,
  nodesTab,
  commandsTab,
]

/** The tabs a viewer sees on a node, in order. */
export const visibleTabs = (
  node: 'master' | 'host' | 'worker',
  permissions: readonly Permission[],
  tabs: readonly TestDevicesTab[] = testDevicesTabs,
): TestDevicesTab[] =>
  tabs.filter(
    (tab) =>
      node !== 'worker' &&
      tab.profiles.includes(node) &&
      (tab.permission == null || permissions.includes(tab.permission)),
  )
