// The Test devices page's Nodes tab, on the master for testDevices.manage:
// the master's own engine and every paired node, each with how many devices
// it shares, whether it applied its configuration, and WebDriverAgent's
// signing when it shares an iPhone. Each opens the node's editor
// (NodeEditor.tsx).
import { useEffect, useState, type JSX } from 'react'
import { asNodeViews, NODES_PATH } from '../../../shared/api/admin.js'
import {
  asNodeDevicesView,
  MASTER_NODE,
  nodeDevicesPath,
  type NodeDevicesView,
} from '../../../shared/api/testDevices.js'
import { useResource, type Resource } from '../../hooks/useResource.js'
import { Button } from '../../ui/Button.js'
import { Card } from '../../ui/Card.js'
import { EmptyState } from '../../ui/EmptyState.js'
import { StatusPill } from '../../ui/StatusPill.js'
import { NodeEditor } from './NodeEditor.js'

/** How often a node's view is read again while it settles; a test shortens it. */
export const settling = { ms: 2_000 }

/**
 * A node's configuration view, read again every `settling.ms` while a
 * connected node has not applied its last change or WebDriverAgent builds,
 * and with `every` (the open editor) every that many ms otherwise.
 */
export function useNodeView(
  fingerprint: string,
  options: { every?: number } = {},
): Resource<NodeDevicesView> {
  const read = useResource(nodeDevicesPath(fingerprint), asNodeDevicesView)
  const view = read.data
  const busy =
    view != null &&
    ((view.pending && view.node.connected) || view.wda?.state === 'building')
  const { reload } = read
  const every = busy ? settling.ms : options.every
  useEffect(() => {
    if (every == null) return undefined
    const timer = setInterval(reload, every)
    return (): void => clearInterval(timer)
  }, [every, reload])
  return read
}

/** Where a node's configuration stands, as the tab says it. */
export function appliedState(view: NodeDevicesView): {
  status: string
  label: string
} {
  if (view.notice != null) return { status: 'attention', label: view.notice }
  if (view.applied?.error != null)
    return { status: 'error', label: view.applied.error }
  if (view.pending || view.applied == null)
    return view.node.connected
      ? { status: 'updating', label: `Waiting for ${view.node.name}` }
      : {
          status: 'offline',
          label: `Waiting for ${view.node.name} (offline)`,
        }
  return { status: 'ready', label: 'Applied' }
}

/** WebDriverAgent's signing as the tab says it. */
export function wdaState(view: NodeDevicesView): {
  status: string
  label: string
} | null {
  const wda = view.wda
  if (wda == null) return null
  switch (wda.state) {
    case 'ready':
      return { status: 'ready', label: 'WebDriverAgent ready' }
    case 'building':
      return { status: 'installing', label: 'WebDriverAgent building' }
    case 'needsTeam':
      return {
        status: 'attention',
        label: 'WebDriverAgent needs an Apple team (Settings → Test devices)',
      }
    case 'pending':
      return { status: 'unchecked', label: 'WebDriverAgent not built yet' }
    default:
      return {
        status: 'error',
        label: `WebDriverAgent failed${wda.error == null ? '' : `: ${wda.error}`}`,
      }
  }
}

/** One node's line: its name, shared count, applied state and WDA, and Edit. */
function NodeLine({
  fingerprint,
  onEdit,
}: {
  fingerprint: string
  onEdit: (fingerprint: string) => void
}): JSX.Element {
  const read = useNodeView(fingerprint)
  const view = read.data
  if (view == null)
    return (
      <li className="m-list__row">
        <span className="m-secondary">{read.error?.message ?? 'Loading…'}</span>
      </li>
    )
  const applied = appliedState(view)
  const wda = wdaState(view)
  const shared = view.shared.length
  return (
    <li className="m-list__row">
      <div className="m-list__main">
        <strong>
          {view.node.name}
          {view.node.role === 'master' && (
            <span className="m-secondary"> · master</span>
          )}
        </strong>
        <span className="m-secondary">
          {shared === 1 ? '1 shared device' : `${shared} shared devices`}
          {view.node.meshName != null && ` · ${view.node.meshName}`}
        </span>
        <div className="m-row">
          <StatusPill status={applied.status} label={applied.label} quiet />
          {wda != null && (
            <StatusPill status={wda.status} label={wda.label} quiet />
          )}
        </div>
      </div>
      <Button
        size="sm"
        variant="tinted"
        icon="edit"
        aria-label={`Edit ${view.node.name}`}
        onClick={() => onEdit(fingerprint)}
      >
        Edit
      </Button>
    </li>
  )
}

export function NodesTab(): JSX.Element {
  const nodes = useResource(NODES_PATH, asNodeViews)
  // The master's own fingerprint, which its in-process co-worker shares.
  const own = useResource(nodeDevicesPath(MASTER_NODE), asNodeDevicesView)
  const [editing, setEditing] = useState<string | undefined>()
  const [generation, setGeneration] = useState(0)
  const paired = (nodes.data ?? []).filter(
    // The in-process co-worker is the master's own engine, listed first.
    (node) => node.fingerprint !== own.data?.node.fingerprint,
  )
  const fingerprints = [
    MASTER_NODE,
    ...paired
      .map((node) => node.fingerprint)
      .filter((fingerprint, n, all) => all.indexOf(fingerprint) === n),
  ]
  return (
    <>
      <Card flush title="Nodes" label="Nodes">
        {nodes.error != null && nodes.data == null ? (
          <EmptyState icon="error" tone="danger" title="The nodes did not load">
            {nodes.error.message}
          </EmptyState>
        ) : (
          <ul className="m-list" key={generation}>
            {fingerprints.map((fingerprint) => (
              <NodeLine
                key={fingerprint}
                fingerprint={fingerprint}
                onEdit={setEditing}
              />
            ))}
          </ul>
        )}
      </Card>
      {editing != null && (
        <NodeEditor
          fingerprint={editing}
          onClose={() => {
            setEditing(undefined)
            setGeneration((n) => n + 1)
            nodes.reload()
          }}
        />
      )}
    </>
  )
}
