// The Test devices page's Nodes tab, on the master for testDevices.manage:
// the master's own engine and every paired node, each with how many devices
// it shares and how many browsers it offers, whether it applied its
// configuration, and WebDriverAgent's signing when it shares an iPhone, and
// the host's iPhone screen-capture permission when it has one. Each opens the
// node's editor (NodeEditor.tsx). Closing the editor reads every line again
// in place: a line keeps its content and height while it reloads.
import { useEffect, useRef, useState, type JSX } from 'react'
import { asNodeViews, NODES_PATH } from '../../../shared/api/admin.js'
import { absoluteTime } from '../../../shared/format.js'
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
import { Resize } from '../../ui/Grow.js'
import { StatusPill } from '../../ui/StatusPill.js'
import { NodeEditor } from './NodeEditor.js'

/**
 * How long after each answer a node's view is read again: `ms` while it
 * settles, and `decidedMs` while a connected node reports a decided capture
 * permission (a revocation or a later grant shows). A read with no answer
 * after `stalledMs` is given up for a new one. A test shortens them.
 */
export const settling = { ms: 2_000, decidedMs: 15_000, stalledMs: 30_000 }

/**
 * A node's configuration view, read again `settling.ms` after each answer
 * while a connected node has not applied its last change, WebDriverAgent
 * builds, or its capture permission is not decided yet (`unknown` before the
 * engine's first answer, `not-determined`, `waiting`), so the first answer
 * shows quickly; `settling.decidedMs` after it while it reports a decided
 * one, so a revocation or a later grant shows, and while it is `unknown`
 * because the engine's checks keep failing (`checkError`), which the sheet
 * says. While it is read again, a read that gets no answer, as on a
 * connection gone dead, is started again every `settling.stalledMs`.
 */
export function useNodeView(fingerprint: string): Resource<NodeDevicesView> {
  const read = useResource(nodeDevicesPath(fingerprint), asNodeDevicesView)
  const view = read.data
  const capture = view?.capture?.state
  const busy =
    view != null &&
    ((view.pending && view.node.connected) ||
      view.wda?.state === 'building' ||
      capture === 'not-determined' ||
      capture === 'waiting' ||
      (capture === 'unknown' && view.capture?.checkError == null))
  const decided =
    !busy &&
    view != null &&
    view.node.connected &&
    capture != null &&
    capture !== 'unsupported'
  const every = busy ? settling.ms : decided ? settling.decidedMs : undefined
  const { reload, loading, data, error } = read
  // The next read starts once the last has landed, since a reload ends the
  // one under way: on a link slower than `every` none would ever land. One
  // that hangs is replaced, again and again (`loading` stays true). An
  // answer that lands before its loading state is drawn is a new `data` or
  // `error`, which arms the next too.
  useEffect(() => {
    if (every == null) return undefined
    const timer = setInterval(reload, loading ? settling.stalledMs : every)
    return (): void => clearInterval(timer)
  }, [every, loading, data, error, reload])
  return read
}

/**
 * The host's iPhone screen-capture permission as the tab and the node's
 * sheet say it: a pill, and the sentence that says what to do. None for a
 * node that reports none, or a host that is not a Mac.
 */
export function captureState(
  view: NodeDevicesView,
  now: number = Date.now(),
): { status: string; label: string; sentence: string } | null {
  const capture = view.capture
  if (capture == null || capture.state === 'unsupported') return null
  const node = view.node.name
  const app = `“${capture.app}”`
  const accept = capture.accept
  switch (capture.state) {
    case 'authorized':
      return {
        status: 'ready',
        label: 'Screen capture: allowed',
        sentence:
          accept?.result === 'accepted'
            ? `Allowed: Mason accepted the camera prompt on ${node} over Screen Sharing at ${absoluteTime(Date.parse(accept.at), now).replace(/^Today /, '')}.`
            : 'Allowed.',
      }
    case 'denied':
    case 'restricted':
      return {
        status: 'error',
        label: 'Screen capture: off',
        sentence: `Camera access for ${app} is off on ${node}. Turn it on in System Settings → Privacy & Security → Camera on that Mac; Mason does not change it.`,
      }
    case 'unknown':
      if (capture.checkError != null)
        return {
          status: 'error',
          label: 'Screen capture: check failed',
          sentence: `Mason could not check ${node}’s camera access for ${app}: ${capture.checkError}. It keeps trying.`,
        }
      return {
        status: 'unchecked',
        label: 'Screen capture: checking',
        sentence: `Mason is checking ${node}’s camera access for ${app}.`,
      }
    case 'not-determined': {
      // No request is in flight, so no prompt is on screen: one that went
      // unanswered closed with its request, and the node asks again after
      // its backoff.
      const failed =
        accept?.result === 'failed'
          ? `; Mason could not accept it over Screen Sharing (${accept.error ?? 'no reason given'})`
          : ''
      return {
        status: 'unconfirmed',
        label: 'Screen capture: not allowed yet',
        sentence:
          capture.promptedAt == null
            ? `macOS has not asked on ${node} for camera access for ${app} yet. Mason will ask shortly, and the prompt then shows on that Mac.`
            : `The camera prompt for ${app} on ${node} closed without an answer${failed}. Mason will ask again, and the prompt then shows on that Mac.`,
      }
    }
    default:
      break
  }
  const ask = `accept on ${node}`
  if (accept?.result === 'failed')
    return {
      status: 'unconfirmed',
      label: `Screen capture: ${ask}`,
      sentence: `Mason could not accept the prompt over Screen Sharing (${accept.error ?? 'no reason given'}). Click Allow on ${node}.`,
    }
  if (capture.state === 'waiting' && capture.accepting === true)
    return {
      status: 'running',
      label: 'Screen capture: Mason is accepting',
      sentence: `Mason is accepting the camera prompt on ${node} over Screen Sharing.`,
    }
  return {
    status: 'unconfirmed',
    label: `Screen capture: ${ask}`,
    sentence: `macOS is asking on ${node} for camera access for ${app}. Click Allow on that Mac so Mason can stream and record its iPhones.`,
  }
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

/** "1 shared device · 3 shared browsers". */
export const sharedCounts = (devices: number, browsers: number): string =>
  `${devices === 1 ? '1 shared device' : `${devices} shared devices`} · ${
    browsers === 1 ? '1 shared browser' : `${browsers} shared browsers`
  }`

/**
 * One node's line: its name, shared devices and browsers, applied state and
 * WDA, and Edit. A change of `reloads` reads it again, keeping what it shows
 * meanwhile; its first load grows from "Loading…" to the line (`Resize`).
 */
function NodeLine({
  fingerprint,
  reloads,
  onEdit,
}: {
  fingerprint: string
  /** Bumped when the editor closes: read the line again in place. */
  reloads: number
  onEdit: (fingerprint: string) => void
}): JSX.Element {
  const read = useNodeView(fingerprint)
  const view = read.data
  const { reload } = read
  const asked = useRef(reloads)
  useEffect(() => {
    if (asked.current === reloads) return
    asked.current = reloads
    reload()
  }, [reloads, reload])
  return (
    <li className="m-list__row">
      <Resize className="m-testdevices__resize">
        {view == null ? (
          <div className="m-testdevices__line" key="loading">
            <span className="m-secondary">
              {read.error?.message ?? 'Loading…'}
            </span>
          </div>
        ) : (
          <Line key="line" view={view} onEdit={() => onEdit(fingerprint)} />
        )}
      </Resize>
    </li>
  )
}

/** A read line's content. */
function Line({
  view,
  onEdit,
}: {
  view: NodeDevicesView
  onEdit: () => void
}): JSX.Element {
  const applied = appliedState(view)
  const wda = wdaState(view)
  const capture = captureState(view)
  return (
    <div className="m-testdevices__line">
      <div className="m-list__main">
        <strong>
          {view.node.name}
          {view.node.role === 'master' && (
            <span className="m-secondary"> · master</span>
          )}
        </strong>
        <span className="m-secondary">
          {sharedCounts(view.shared.length, view.browsers)}
          {view.node.meshName != null && ` · ${view.node.meshName}`}
        </span>
        <div className="m-row">
          <StatusPill status={applied.status} label={applied.label} quiet />
          {wda != null && (
            <StatusPill status={wda.status} label={wda.label} quiet />
          )}
          {capture != null && (
            <StatusPill status={capture.status} label={capture.label} quiet />
          )}
        </div>
      </div>
      <Button
        size="sm"
        variant="tinted"
        icon="edit"
        aria-label={`Edit ${view.node.name}`}
        onClick={onEdit}
      >
        Edit
      </Button>
    </div>
  )
}

export function NodesTab(): JSX.Element {
  const nodes = useResource(NODES_PATH, asNodeViews)
  // The master's own fingerprint, which its in-process co-worker shares.
  const own = useResource(nodeDevicesPath(MASTER_NODE), asNodeDevicesView)
  // The node whose editor is mounted, and whether its sheet is open: Close
  // clears `open` and the sheet plays its exit, then `onExited` unmounts it.
  const [editing, setEditing] = useState<string | undefined>()
  const [open, setOpen] = useState(false)
  const opened = useRef(false)
  opened.current = open
  const [reloads, setReloads] = useState(0)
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
          <ul className="m-list">
            {fingerprints.map((fingerprint) => (
              <NodeLine
                key={fingerprint}
                fingerprint={fingerprint}
                reloads={reloads}
                onEdit={(chosen) => {
                  setEditing(chosen)
                  setOpen(true)
                }}
              />
            ))}
          </ul>
        )}
      </Card>
      {editing != null && (
        <NodeEditor
          key={editing}
          fingerprint={editing}
          open={open}
          onClose={() => {
            setOpen(false)
            setReloads((n) => n + 1)
            nodes.reload()
          }}
          onExited={() => {
            // Opened again (this node or another) while it left: keep it.
            if (!opened.current) setEditing(undefined)
          }}
        />
      )}
    </>
  )
}
