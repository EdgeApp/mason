// The web app on a worker's own listener: its one page, behind a device
// ticket's session. No signed-in shell (the worker serves no status,
// notifications, search or nav), and no live socket: the page reads what
// it shows every 10 s.
import { useEffect, type JSX, type ReactNode } from 'react'
import { BrowserRouter, Route, Routes } from 'react-router'
import {
  asSessionInfo,
  type WorkerNodeInfo,
} from '../../../shared/api/index.js'
import type { ApiClient } from '../../api/client.js'
import { ApiProvider } from '../../api/context.js'
import { useResource } from '../../hooks/useResource.js'
import { BareShell } from '../../layout/BareShell.js'
import { PAGE_TITLE_ID } from '../../ui/PageHeader.js'
import { ProfileContext, workerProfile } from '../../profile/NodeProfile.js'
import { EmptyState } from '../../ui/EmptyState.js'
import { ButtonLink } from '../../ui/Button.js'
import { ToastProvider } from '../../ui/Toast.js'
import { WorkerHome } from './WorkerHome.js'

/** The worker's frame: the brand, its version and the signed-in account's name. */
function WorkerShell({ children }: { children: ReactNode }): JSX.Element {
  const session = useResource('/api/v2/session', asSessionInfo)
  return (
    <BareShell
      wide
      {...(session.data == null ? {} : { account: session.data.name })}
    >
      {children}
    </BareShell>
  )
}

/** Any other address on a worker: its page is `/`. */
function WorkerNotFound(): JSX.Element {
  useEffect(() => {
    document.title = 'Not found · Mason'
  }, [])
  return (
    <section className="m-card">
      <EmptyState
        icon="search"
        title="There is no such page"
        titleAs="h1"
        titleId={PAGE_TITLE_ID}
        actions={
          <ButtonLink variant="primary" to="/">
            This worker
          </ButtonLink>
        }
      >
        A worker serves one page: its devices, its master and its runs.
      </EmptyState>
    </section>
  )
}

export interface WorkerAppProps {
  node: WorkerNodeInfo
  client: ApiClient
  basename?: string
}

/** The app on a worker, in every state of its link: `/` is its page, anything else is not found. */
export function WorkerApp({
  node,
  client,
  basename,
}: WorkerAppProps): JSX.Element {
  return (
    <ApiProvider client={client}>
      <ProfileContext.Provider value={workerProfile(node.version)}>
        <ToastProvider>
          <BrowserRouter basename={basename}>
            <Routes>
              <Route
                path="/"
                element={
                  <WorkerShell>
                    <WorkerHome node={node} />
                  </WorkerShell>
                }
              />
              <Route
                path="*"
                element={
                  <WorkerShell>
                    <WorkerNotFound />
                  </WorkerShell>
                }
              />
            </Routes>
          </BrowserRouter>
        </ToastProvider>
      </ProfileContext.Provider>
    </ApiProvider>
  )
}
