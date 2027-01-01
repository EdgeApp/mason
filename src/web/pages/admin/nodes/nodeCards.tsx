// The paired nodes (screen-09-nodes): a card per node with its kind,
// platform, type, slots and labels under its name, its status, what it runs
// and reported, its checklist, its last hour of load as a graph, and how busy
// it is now; one row of switches over the cards for every graph; Edit as a
// form sheet, what it cannot change above its fields (a host has only its
// name); and Pair a node, the how-to and its fields in a sheet.
import { asUnknown } from 'cleaners'
import { memo, useId, useState, type FormEvent, type JSX } from 'react'
import { Link } from 'react-router'
import {
  asPairAnswer,
  CONDITIONER_PORT,
  isConditionerKey,
} from '../../../../shared/api/conditioners.js'
import {
  asNamed,
  BUILDER_LABEL,
  IN_PROCESS,
  nodePath,
  ON_PREM_TYPE,
  SETUP_LABEL,
  type NodeCard as Node,
  type NodeChange,
  type NodePairing,
} from '../../../../shared/api/nodes.js'
import { NODES_PATH } from '../../../../shared/api/admin.js'
import { bytes } from '../../../../shared/format.js'
import { useApi } from '../../../api/context.js'
import type { Resource } from '../../../hooks/useResource.js'
import { Alert } from '../../../ui/Alert.js'
import { Button } from '../../../ui/Button.js'
import { EmptyState } from '../../../ui/EmptyState.js'
import { StepperInput, TextInput } from '../../../ui/Field.js'
import { Resize, Reveal, showsEmpty, useLeaving } from '../../../ui/Grow.js'
import { Icon } from '../../../ui/Icon.js'
import { LoadGraph, LoadKeys, LoadStroke } from '../../../ui/LoadGraph.js'
import type { IconName } from '../../../ui/icons.js'
import { Sheet } from '../../../ui/Sheet.js'
import { useToast } from '../../../ui/Toast.js'
import { Cpu, Memory, monitorFigures, Network } from './monitor.js'
import {
  CardError,
  CardLoading,
  ConditionerInstallStepBody,
  InstallStepBody,
  labelledAs,
  labelsOf,
  LabelsInput,
  sameForm,
  sameLabels,
  type Labelled,
  NODE_TYPE,
  readState,
  RevealedSubmitError,
  StatePill,
  SwapText,
  useSubmit,
  type Release,
} from './parts.js'

/** An operating system's name as people write it. */
const OS_NAMES: Record<string, string> = {
  macos: 'macOS',
  darwin: 'macOS',
  linux: 'Linux',
  windows: 'Windows',
}

/** Its operating system as people write it: `macOS`, `Linux`, `plan9`. */
export const osName = (os: string): string => OS_NAMES[os] ?? os

/** `macOS arm64`, `Linux x64`: the platform it reported; empty before it reports. */
export const nodePlatform = (node: Node): string =>
  [
    node.inventory?.os == null ? '' : osName(node.inventory.os),
    node.inventory?.arch ?? '',
  ]
    .filter((part) => part !== '')
    .join(' ')

/** A node's kind, the role it was installed as: `Worker` or `Host`. */
export const nodeKind = (node: Node): string =>
  node.role === 'host' ? 'Host' : 'Worker'

/**
 * `worker · macOS arm64 · type macos-arm64 · 2 slots · setup, mac-signing`:
 * its kind, platform, type, slots (`disabled` for none) and labels.
 */
export const nodeSummary = (node: Node): string =>
  [
    node.role,
    nodePlatform(node),
    node.type === '' ? '' : `type ${node.type}`,
    node.role !== 'worker'
      ? ''
      : node.slots === 0
        ? 'disabled'
        : `${node.slots} slot${node.slots === 1 ? '' : 's'}`,
    node.labels.join(', '),
  ]
    .filter((part) => part !== '')
    .join(' · ')

/** `macOS 15.1 arm64`: its system, version and architecture; empty with no system. */
const nodeSystem = (node: Node): string => {
  const inventory = node.inventory
  return inventory?.os == null
    ? ''
    : [osName(inventory.os), inventory.osVersion ?? '', inventory.arch ?? '']
        .filter((part) => part !== '')
        .join(' ')
}

/** `Mason 0.6.0 · macOS 15.1 arm64 · 120.4 GB free`: what it runs and reported. */
export const nodeFacts = (node: Node): string[] =>
  [
    node.version === '' ? '' : `Mason ${node.version}`,
    nodeSystem(node),
    node.inventory?.freeDisk == null
      ? ''
      : `${bytes(node.inventory.freeDisk)} free`,
  ].filter((part) => part !== '')

/**
 * Where the master reaches it: `192.168.1.20:9310`, `[fd00::1]:9310`, or a
 * NoMac or test-machine node's `nomac:<session>:9310` / `machine:<id>:9310`
 * as pairing takes it; the master's own in-process worker has no address.
 */
export const nodeAddress = (node: Node): string => {
  if (node.host === IN_PROCESS) return 'This master (in process)'
  // An IPv6 literal (two or more colons, hex digits, an optional zone), not
  // a `nomac:` or `machine:` host, which has one colon and letters.
  const ipv6 = /^[0-9a-f:.]+(%.+)?$/i.test(node.host) && /:.*:/.test(node.host)
  return `${ipv6 ? `[${node.host}]` : node.host}:${node.port}`
}

/**
 * What the edit sheet shows above its fields and cannot change: the kind
 * (fixed by how the node was installed, and checked at every handshake),
 * the platform, Mason, the address and the fingerprint; a host's type and
 * labels too, which it does not take.
 */
function NodeAbout({ node }: { node: Node }): JSX.Element {
  const system = nodeSystem(node)
  const platform = system === '' ? nodePlatform(node) : system
  const worker = node.role === 'worker'
  return (
    <dl className="m-kv m-kv--sm" aria-label={`About ${node.name}`}>
      <dt>Kind</dt>
      <dd>{nodeKind(node)}</dd>
      <dt>Platform</dt>
      <dd>{platform === '' ? 'Not reported yet' : platform}</dd>
      {node.version !== '' && (
        <>
          <dt>Mason</dt>
          <dd className="m-t-mono-sm">{node.version}</dd>
        </>
      )}
      <dt>Address</dt>
      <dd className="m-t-mono-sm">{nodeAddress(node)}</dd>
      <dt>Fingerprint</dt>
      <dd className="m-t-mono-sm">{node.fingerprint}</dd>
      {!worker && node.type !== '' && (
        <>
          <dt>Type</dt>
          <dd className="m-t-mono-sm">{node.type}</dd>
        </>
      )}
      {!worker && node.labels.length > 0 && (
        <>
          <dt>Labels</dt>
          <dd className="m-t-mono-sm">{node.labels.join(', ')}</dd>
        </>
      )}
    </dl>
  )
}

/** Up to six tools and their versions: `node 24.1 · java 21`. */
export const nodeTools = (tools: Record<string, unknown>): string =>
  Object.entries(tools)
    .flatMap(([name, value]) => {
      const versions = Array.isArray(value)
        ? value.map(String)
        : typeof value === 'object' && value != null && 'version' in value
          ? [String((value as { version: unknown }).version)]
          : value == null || value === ''
            ? []
            : [String(value)]
      return versions.length === 0 ? [] : [`${name} ${versions.join(', ')}`]
    })
    .slice(0, 6)
    .join(' · ')

/** The glyph for what a node is. */
const nodeIcon = (node: Node): IconName =>
  node.role === 'host'
    ? 'cloud'
    : node.inventory?.os === 'macos' || node.inventory?.os === 'darwin'
      ? 'desktop_mac'
      : node.inventory?.os === 'windows'
        ? 'desktop_windows'
        : 'dns'

/** The stage it runs: `<run id> <stage>`, the run linked. */
function Running({ stage }: { stage: string }): JSX.Element {
  const [run = '', ...rest] = stage.split(' ')
  return (
    <>
      Running{' '}
      <Link className="m-t-mono-sm" to={`/runs/${encodeURIComponent(run)}`}>
        {run} {rest.join(' ')}
      </Link>
    </>
  )
}

/** How busy a node is, as it last said, at its card's end; dashes while it has said nothing. */
function NodeMonitor({ node }: { node: Node }): JSX.Element {
  const figures = node.monitor == null ? {} : monitorFigures(node.monitor)
  return (
    <div className="m-table-wrap m-nodes__monitor">
      <table className="m-table" aria-label={`How busy ${node.name} is`}>
        <colgroup>
          <col className="m-nodes__cpu" />
          <col className="m-nodes__memory" />
          <col className="m-nodes__network" />
        </colgroup>
        <thead>
          <tr>
            <th scope="col">
              <LoadStroke line="cpu" />
              CPU
            </th>
            <th scope="col">
              <LoadStroke line="memory" />
              Memory
            </th>
            <th scope="col">Network</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <td>
              <Cpu figures={figures} />
            </td>
            <td>
              <Memory figures={figures} />
            </td>
            <td>
              <Network figures={figures} strokes />
            </td>
          </tr>
        </tbody>
      </table>
    </div>
  )
}

/** One paired node, drawn again only when its read answers. */
const NodeCard = memo(function NodeCard({
  node,
  onEdit,
}: {
  node: Node
  /** A manager's Edit; none hides it. */
  onEdit: ((node: Node) => void) | undefined
}): JSX.Element {
  const facts = nodeFacts(node)
  const xcodes = (node.inventory?.xcodes ?? []).map((xcode) => xcode.version)
  const tools = nodeTools(node.inventory?.tools ?? {})
  const now =
    node.stage == null
      ? node.status.charAt(0).toUpperCase() + node.status.slice(1)
      : `Running ${node.stage}`
  const checklist = useLeaving(node.checklist, (item) => item.id ?? item.title)
  const titleId = `node-${node.id}`
  return (
    <article
      className="m-card m-nodes__node"
      aria-labelledby={titleId}
      data-node={node.name}
    >
      <header className="m-card__header m-nodes__nodehead m-nodes__statushead">
        <span className="m-glyphbox">
          <Icon name={nodeIcon(node)} />
        </span>
        <div className="m-list__main">
          <Resize>
            <h2
              key={node.name}
              className="m-t-title3 m-t-mono m-wrap-any m-arrive"
              id={titleId}
            >
              {node.name}
            </h2>
          </Resize>
          <SwapText
            text={nodeSummary(node)}
            className="m-t-mono-sm m-secondary"
          />
        </div>
        <StatePill status={node.status} />
        {onEdit != null && (
          <Button
            variant="secondary"
            size="sm"
            icon="edit"
            aria-haspopup="dialog"
            aria-label={`Edit ${node.name}`}
            onClick={() => onEdit(node)}
          >
            Edit
          </Button>
        )}
      </header>
      <div className="m-card__body m-nodes__body">
        <div className="m-stack m-nodes__facts">
          {/* Keyed by its rows: one more cross-fades in while the height eases. */}
          <Resize>
            <div
              className="m-swap"
              key={`${xcodes.length > 0 ? 'xcode' : ''} ${tools !== '' ? 'tools' : ''}`}
            >
              <dl className="m-kv">
                <dt>Now</dt>
                <dd>
                  <SwapText text={[now, ...facts].join(' · ')}>
                    {node.stage == null ? now : <Running stage={node.stage} />}
                    {facts.map((fact) => ` · ${fact}`).join('')}
                  </SwapText>
                </dd>
                {xcodes.length > 0 && (
                  <>
                    <dt>Xcode</dt>
                    <dd className="m-t-mono-sm">
                      <SwapText text={xcodes.join(', ')} />
                    </dd>
                  </>
                )}
                {tools !== '' && (
                  <>
                    <dt>Tools</dt>
                    <dd className="m-t-mono-sm">
                      <SwapText text={tools} />
                    </dd>
                  </>
                )}
              </dl>
            </div>
          </Resize>
          <Reveal
            open={node.checklist.length > 0}
            // The list settled closed: the items that left with it are gone.
            onClosed={() => {
              for (const row of checklist) if (!row.present) row.onClosed()
            }}
          >
            <h3 className="m-t-eyebrow m-nodes__checktitle">Checklist</h3>
            <ul className="m-checklist m-nodes__checklist">
              {checklist.map(({ key, item, present, onClosed }) => (
                <li key={key}>
                  <Reveal open={present} onClosed={onClosed}>
                    <div className="m-nodes__check">
                      <Resize axis="width">
                        <Icon
                          key={item.done ? 'done' : 'todo'}
                          name={item.done ? 'check_circle' : 'warning'}
                          className={`m-arrive ${item.done ? 'done' : 'todo'}`}
                          label={item.done ? 'Done' : 'To do'}
                        />
                      </Resize>
                      <span>{item.title}</span>
                    </div>
                  </Reveal>
                </li>
              ))}
            </ul>
          </Reveal>
        </div>
        <LoadGraph
          name={node.name}
          history={node.history ?? []}
          at={node.monitor?.at}
          offline={node.status === 'offline'}
        />
      </div>
      <NodeMonitor node={node} />
    </article>
  )
})

/** Edit a node: its name; a worker's type, labels and slots too; or remove it. Its kind, platform and address show above, read-only. */
export function EditNodeSheet({
  node,
  onClose,
  onSaved,
}: {
  node: Node | undefined
  onClose: () => void
  onSaved: () => void
}): JSX.Element {
  const client = useApi()
  const toast = useToast()
  const labelsId = `${useId()}-labels`
  const submit = useSubmit()
  const remove = useSubmit()
  const [removing, setRemoving] = useState(false)
  const [form, setForm] = useState<{
    for: string | undefined
    name: string
    type: string
    labelled: Labelled
    slots: number
  }>({
    for: undefined,
    name: '',
    type: '',
    labelled: { on: [], other: '' },
    slots: 1,
  })
  const [errors, setErrors] = useState<{ name?: string; type?: string }>({})
  // A node opened anew starts from what it has.
  if (node != null && form.for !== node.fingerprint) {
    setForm({
      for: node.fingerprint,
      name: node.name,
      type: node.type,
      labelled: labelledAs(node.labels, 'node'),
      slots: node.slots,
    })
    setErrors({})
    submit.clear()
    remove.clear()
  }
  const worker = node?.role === 'worker'
  const dirty =
    node != null &&
    form.for === node.fingerprint &&
    (form.name !== node.name ||
      form.type !== node.type ||
      !sameLabels(labelsOf(form.labelled), node.labels) ||
      form.slots !== node.slots)
  const close = (): void => {
    setForm((was) => ({ ...was, for: undefined }))
    onClose()
  }
  const save = async (event: FormEvent): Promise<void> => {
    event.preventDefault()
    if (node == null) return
    const name = form.name.trim()
    const wrong = {
      ...(name === '' ? { name: 'Enter a name.' } : {}),
      ...(worker && form.type !== '' && !NODE_TYPE.test(form.type)
        ? {
            type: 'Up to 64 letters, digits, dots, dashes and underscores.',
          }
        : {}),
    }
    setErrors(wrong)
    if (Object.keys(wrong).length > 0) return
    const body: NodeChange = worker
      ? {
          name,
          type: form.type,
          labels: labelsOf(form.labelled),
          slots: form.slots,
        }
      : { name }
    if (
      await submit.run(async () => {
        await client.put(nodePath(node.fingerprint), asNamed, { body })
      })
    ) {
      toast({ text: `${name} saved`, icon: 'check_circle' })
      close()
      onSaved()
    }
  }
  return (
    <Sheet
      open={node != null}
      onClose={close}
      title={`Edit ${node?.name ?? ''}`}
      dirty={dirty}
      footer={(requestClose) => (
        <>
          {/* The master's worker, a pool's machine or a cloud node is removed by what made it. */}
          {node?.managedBy == null && (
            <Button
              variant="danger"
              icon="delete"
              className="m-formsheet__lead"
              aria-haspopup="dialog"
              busy={remove.busy}
              onClick={() => setRemoving(true)}
            >
              Remove
            </Button>
          )}
          <Button variant="secondary" onClick={requestClose}>
            Cancel
          </Button>
          <Button
            variant="primary"
            type="submit"
            form="node-edit"
            busy={submit.busy}
          >
            Save
          </Button>
        </>
      )}
    >
      <Alert
        open={removing}
        title={`Remove the node ${node?.name ?? ''}?`}
        message="It is unpaired: no more stages go to it, and a stage it runs now fails. To use it again, install it anew and pair it with its new pairing key."
        confirm="Remove node"
        tone="danger"
        busy={remove.busy}
        onCancel={() => setRemoving(false)}
        onConfirm={() => {
          if (node == null) return
          const name = node.name
          void remove
            .run(async () => {
              await client.delete(nodePath(node.fingerprint), asUnknown)
            })
            .then((done) => {
              setRemoving(false)
              if (!done) return
              toast({ text: `${name} removed`, icon: 'delete' })
              close()
              onSaved()
            })
        }}
      />
      <form
        noValidate
        id="node-edit"
        className="m-stack"
        onSubmit={(e) => void save(e)}
      >
        <RevealedSubmitError submit={remove} />
        {node != null && <NodeAbout node={node} />}
        <TextInput
          label="Name"
          value={form.name}
          onChange={(name) => setForm({ ...form, name })}
          required
          maxLength={128}
          autoComplete="off"
          error={errors.name}
        />
        {worker && (
          <>
            <TextInput
              label="Node type"
              optional
              value={form.type}
              onChange={(type) => setForm({ ...form, type })}
              mono
              verbatim
              autoComplete="off"
              placeholder="linux-x86"
              help="The type a Masonfile selects it by."
              error={errors.type}
            />
            <LabelsInput
              id={labelsId}
              kind="node"
              value={form.labelled}
              onChange={(labelled) => setForm({ ...form, labelled })}
            />
            <StepperInput
              label="Slots"
              value={form.slots}
              onChange={(slots) => setForm({ ...form, slots })}
              min={0}
              max={64}
              unit="slots"
              help="Stages it runs at a time, 0–64. With 0 it is disabled: it stays paired but runs nothing."
            />
          </>
        )}
        <RevealedSubmitError submit={submit} />
      </form>
    </Sheet>
  )
}

/**
 * A conditioner's address as it is paired: `:10443` appended to a host typed
 * without a port (a bracketed IPv6 address too); one with a port as typed.
 */
export const conditionerAddress = (address: string): string => {
  const typed = address.trim()
  return typed.includes(':') && !/^\[[^\]]*\]$/.test(typed)
    ? typed
    : `${typed}:${CONDITIONER_PORT}`
}

/** The labels the master gives a paired worker that is sent none. */
const PAIRED_LABELS = [BUILDER_LABEL, SETUP_LABEL]

/**
 * Pair a node: install it, then its address, key, and optionally its type
 * and labels. A `masonudm1:` key pairs a UDM conditioner instead: the sheet
 * gives the gateway's install command, and asks only its address.
 */
export function PairNodeSheet({
  open,
  release,
  onClose,
  onPaired,
}: {
  open: boolean
  release: Release
  onClose: () => void
  onPaired: () => void
}): JSX.Element {
  const client = useApi()
  const toast = useToast()
  const labelsId = `${useId()}-labels`
  const submit = useSubmit()
  // A worker paired as shown is on-prem and builds and runs setup.
  const blank = {
    address: '',
    key: '',
    type: ON_PREM_TYPE,
    labelled: labelledAs(PAIRED_LABELS, 'node'),
    bridges: '',
  }
  const [form, setForm] = useState(blank)
  const [errors, setErrors] = useState<{
    address?: string
    key?: string
    type?: string
  }>({})
  const labels = labelsOf(form.labelled)
  const relabelled = !sameLabels(labels, PAIRED_LABELS)
  const dirty = !sameForm(form, blank)
  const conditioner = isConditionerKey(form.key)
  const close = (): void => {
    setForm(blank)
    setErrors({})
    submit.clear()
    onClose()
  }
  const pair = async (event: FormEvent): Promise<void> => {
    event.preventDefault()
    const wrong = {
      ...(form.address.trim() === ''
        ? {
            address: conditioner
              ? 'Enter the gateway’s address.'
              : 'Enter the node’s address and port.',
          }
        : {}),
      ...(form.key.trim() === '' ? { key: 'Enter the pairing key.' } : {}),
      ...(!conditioner && form.type !== '' && !NODE_TYPE.test(form.type)
        ? {
            type: 'Up to 64 letters, digits, dots, dashes and underscores.',
          }
        : {}),
    }
    setErrors(wrong)
    if (Object.keys(wrong).length > 0) return
    // A conditioner pairs with its address and key only. A node sends a
    // type or labels only when they differ from the defaults the master
    // gives a worker, so a host still pairs with the fields left as shown.
    const body: NodePairing = conditioner
      ? { address: conditionerAddress(form.address), key: form.key.trim() }
      : {
          address: form.address.trim(),
          key: form.key.trim(),
          ...(form.type === ON_PREM_TYPE ? {} : { type: form.type }),
          ...(relabelled ? { labels } : {}),
        }
    let name: string | undefined
    if (
      await submit.run(async () => {
        name = (await client.post(NODES_PATH, asPairAnswer, { body })).name
      })
    ) {
      toast({
        text: `${name ?? (conditioner ? 'The conditioner' : 'The node')} paired`,
        icon: 'lan',
      })
      close()
      onPaired()
    }
  }
  return (
    <Sheet
      open={open}
      onClose={close}
      title="Pair a node"
      dirty={dirty}
      footer={(requestClose) => (
        <>
          <Button variant="secondary" onClick={requestClose}>
            Cancel
          </Button>
          <Button
            variant="primary"
            type="submit"
            form="node-pair"
            icon="lan"
            busy={submit.busy}
          >
            {conditioner ? 'Pair conditioner' : 'Pair node'}
          </Button>
        </>
      )}
    >
      {/* The intro and the install step are keyed by what is being paired,
          so a conditioner's key cross-fades them as their boxes resize. */}
      <Resize>
        <div className="m-swap" key={conditioner ? 'conditioner' : 'node'}>
          <p className="m-t-subhead m-secondary m-nodes__flush">
            {conditioner
              ? 'Add a UDM conditioner, which shapes the network of the test devices on the gateway’s test networks. Install it on the gateway, then pair it with the key it prints.'
              : 'Add a node, which Mason can use for building, signing, and testing apps, or any other pipeline tasks. Run the following commands to start Mason on a Linux or macOS computer (Windows coming).'}
          </p>
        </div>
      </Resize>
      <form noValidate id="node-pair" onSubmit={(e) => void pair(e)}>
        <ol className="m-howto">
          <li>
            <Resize>
              <div
                className="m-swap"
                key={conditioner ? 'conditioner' : 'node'}
              >
                {conditioner ? (
                  <ConditionerInstallStepBody
                    release={release}
                    bridges={form.bridges}
                    onBridges={(bridges) => setForm({ ...form, bridges })}
                  />
                ) : (
                  <InstallStepBody
                    release={release}
                    role="worker"
                    where="On the new computer."
                  />
                )}
              </div>
            </Resize>
          </li>
          <li>
            <div>
              <span className="m-t-headline">Pair it here</span>
              <TextInput
                label="Address and port"
                value={form.address}
                onChange={(address) => setForm({ ...form, address })}
                required
                mono
                verbatim
                autoComplete="off"
                placeholder={
                  conditioner
                    ? `10.10.7.1:${CONDITIONER_PORT}`
                    : '192.168.1.20:9310'
                }
                error={errors.address}
              />
              <TextInput
                label="Pairing key"
                value={form.key}
                onChange={(key) => setForm({ ...form, key })}
                required
                mono
                verbatim
                autoComplete="off"
                placeholder="mason1:…"
                error={errors.key}
              />
              <Reveal open={!conditioner}>
                <div className="m-stack m-stack--tight">
                  <TextInput
                    label="Node type"
                    optional
                    value={form.type}
                    onChange={(type) => setForm({ ...form, type })}
                    mono
                    verbatim
                    autoComplete="off"
                    placeholder="linux-x86"
                    help="The type a Masonfile selects it by."
                    error={errors.type}
                  />
                  <LabelsInput
                    id={labelsId}
                    kind="node"
                    value={form.labelled}
                    onChange={(labelled) => setForm({ ...form, labelled })}
                  />
                </div>
              </Reveal>
              <RevealedSubmitError submit={submit} />
            </div>
          </li>
        </ol>
      </form>
    </Sheet>
  )
}

/**
 * Every paired node, or why none shows. When a later read fails the cards
 * stay, under the reason: their figures may no longer be current. The load
 * graphs' switches come with the first card and go with the last.
 */
export function NodeList({
  read,
  canChange,
  onPair,
  onEdit,
}: {
  read: Resource<Node[]>
  canChange: boolean
  onPair: () => void
  onEdit: (node: Node) => void
}): JSX.Element {
  const state = readState(read)
  const failure = (
    <section className="m-card" aria-label="Nodes">
      <CardError
        what="The nodes"
        message={read.error?.message ?? ''}
        retry={read.reload}
      />
    </section>
  )
  return (
    <>
      <Reveal open={state === 'read' && read.error != null} unclipped>
        {failure}
      </Reveal>
      <Reveal open={state === 'read' && (read.data ?? []).length > 0} reach>
        <div className="m-nodes__keys">
          <LoadKeys label="Last hour" />
        </div>
      </Reveal>
      <Resize>
        <div key={state} className="m-swap m-stack m-stack--lg">
          {state === 'read' && (
            <NodeCards
              nodes={read.data ?? []}
              canChange={canChange}
              onPair={onPair}
              onEdit={onEdit}
            />
          )}
          {state === 'failed' && failure}
          {state === 'loading' && (
            <section className="m-card" aria-label="Nodes">
              <CardLoading label="Loading the nodes" />
            </section>
          )}
        </div>
      </Resize>
    </>
  )
}

/** The paired nodes' cards, each growing in as it is paired, or how to pair the first. */
function NodeCards({
  nodes,
  canChange,
  onPair,
  onEdit,
}: {
  nodes: Node[]
  canChange: boolean
  onPair: () => void
  onEdit: (node: Node) => void
}): JSX.Element {
  const cards = useLeaving(nodes, (node) => node.fingerprint)
  return (
    <>
      <Reveal open={showsEmpty(cards, nodes.length)} unclipped>
        <section className="m-card" aria-label="Nodes">
          <EmptyState
            icon="dns"
            title="No nodes are paired."
            actions={
              canChange && (
                <Button
                  variant="primary"
                  size="sm"
                  icon="lan"
                  aria-haspopup="dialog"
                  onClick={onPair}
                >
                  Pair a node
                </Button>
              )
            }
          >
            Install Mason as a worker on a Mac or Linux machine, then pair it
            here.
          </EmptyState>
        </section>
      </Reveal>
      {cards.map(({ key, item, present, onClosed }) => (
        <Reveal key={key} open={present} onClosed={onClosed} unclipped>
          <NodeCard node={item} onEdit={canChange ? onEdit : undefined} />
        </Reveal>
      ))}
    </>
  )
}
