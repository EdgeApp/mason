// `/test-devices`, on the master and the host: the devices the cluster
// shares, and on the master each node's device configuration and the test
// VMs running. Its tabs come from `testDevicesTabs` (tabs.ts), filtered by node and permission, as the
// project page's link tabs with `?tab=<id>`, which keep the `device` and
// `node` filters; an unknown or hidden tab shows the first one.
import type { JSX } from 'react'
import { Link, useSearchParams } from 'react-router'
import { Page } from '../../layout/Page.js'
import { useShell } from '../../layout/ShellContext.js'
import { useProfile } from '../../profile/NodeProfile.js'
import { testDevicesTabs, visibleTabs } from './tabs.js'

export function TestDevicesPage(): JSX.Element {
  const { session } = useShell()
  const profile = useProfile()
  const [params] = useSearchParams()
  const tabs = visibleTabs(profile.role, session.permissions, testDevicesTabs)
  const asked = params.get('tab')
  const current = tabs.find((tab) => tab.id === asked) ?? tabs[0]
  const Current = current?.Component
  const tabLink = (id: string): string => {
    const next = new URLSearchParams({ tab: id })
    for (const kept of ['device', 'node']) {
      const value = params.get(kept)
      if (value != null) next.set(kept, value)
    }
    return `?${next.toString()}`
  }
  return (
    <Page
      crumbs={[{ label: 'Test devices' }]}
      title="Test devices"
      description="The phones, tablets, screens and VMs the cluster shares: who holds each, and what is reserved next."
    >
      {tabs.length > 1 && (
        <nav className="m-tabs" aria-label="Test devices">
          {tabs.map((tab) => (
            <Link
              key={tab.id}
              className="m-tab"
              to={tabLink(tab.id)}
              aria-current={tab === current ? 'page' : undefined}
            >
              {tab.label}
            </Link>
          ))}
        </nav>
      )}
      {Current != null && <Current />}
    </Page>
  )
}
