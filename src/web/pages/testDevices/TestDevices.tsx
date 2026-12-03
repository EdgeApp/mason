// `/test-devices`, on the master and the host: the devices the cluster
// shares, and on the master each node's device configuration. Its tabs come
// from `testDevicesTabs` (tabs.ts), filtered by node and permission, as the
// project page's link tabs with `?tab=<id>`; an unknown or hidden tab shows
// the first one.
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
  return (
    <Page
      crumbs={[{ label: 'Test devices' }]}
      title="Test devices"
      description="The phones, tablets and screens the cluster shares: who holds each, and what is reserved next."
    >
      {tabs.length > 1 && (
        <nav className="m-tabs" aria-label="Test devices">
          {tabs.map((tab) => (
            <Link
              key={tab.id}
              className="m-tab"
              to={`?tab=${encodeURIComponent(tab.id)}`}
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
