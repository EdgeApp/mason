// Cloud nodes (screen-09b-nodes-host): permanent workers the master keeps
// on DigitalOcean, each with its state, type, labels, place and error;
// Create a node on an account (a form sheet), Reconcile, and Remove (tier
// 3: its name typed). Without `settings.change` the cards are read-only.
// Rows and the card itself grow in and out (`Reveal`, `useLeaving`), and
// the card eases from its skeleton to its list (`Resize`).
import { useId, useState, type FormEvent, type JSX } from 'react'
import { asUnknown } from 'cleaners'
import type { CloudAccountView } from '../../../../shared/api/cloud.js'
import {
  asCloudMachine,
  asNamed,
  CLOUD_NODES_PATH,
  BUILDER_LABEL,
  CLOUD_TYPE,
  cloudNodePath,
  SETUP_LABEL,
  type CloudMachine,
  type CloudNodeRequest,
} from '../../../../shared/api/nodes.js'
import { useApi } from '../../../api/context.js'
import type { Resource } from '../../../hooks/useResource.js'
import { Alert } from '../../../ui/Alert.js'
import { Button } from '../../../ui/Button.js'
import { EmptyState } from '../../../ui/EmptyState.js'
import { TextInput } from '../../../ui/Field.js'
import { KeyedGroup, Resize, Reveal, useLeaving } from '../../../ui/Grow.js'
import { Icon } from '../../../ui/Icon.js'
import { Sheet } from '../../../ui/Sheet.js'
import { useToast } from '../../../ui/Toast.js'
import { digitalOcean } from './host.js'
import {
  CardError,
  CardLoading,
  CatalogFailure,
  listOf,
  machineLine,
  MachineError,
  MachineFields,
  readState,
  RevealedSubmitError,
  SLUG,
  StatePill,
  SwapText,
  UpdatingNotice,
  useCatalog,
  useSubmit,
  type MachineChoice,
} from './parts.js'

interface NodeForm extends MachineChoice {
  name: string
  type: string
  labels: string
}

const NODE_START: NodeForm = {
  name: '',
  // A permanent node on a cloud account is the cloud's, and builds.
  type: CLOUD_TYPE,
  labels: BUILDER_LABEL,
  region: 'sfo3',
  size: 's-1vcpu-1gb',
  image: 'ubuntu-24-04-x64',
}

/** Create a permanent node on one DigitalOcean account. */
export function CreateNodeSheet({
  account,
  open,
  onClose,
  onCreated,
}: {
  account: CloudAccountView
  open: boolean
  onClose: () => void
  onCreated: () => void
}): JSX.Element {
  const client = useApi()
  const toast = useToast()
  const submit = useSubmit()
  const formId = useId()
  const catalog = useCatalog(account, open)
  const [form, setForm] = useState(NODE_START)
  const [errors, setErrors] = useState<{ name?: string; type?: string }>({})
  const set = (fields: Partial<NodeForm>): void =>
    setForm((was) => ({ ...was, ...fields }))
  const close = (): void => {
    setForm(NODE_START)
    setErrors({})
    submit.clear()
    onClose()
  }
  const create = async (event: FormEvent): Promise<void> => {
    event.preventDefault()
    const slug = 'Lowercase letters, digits and dashes, up to 40.'
    const wrong = {
      ...(SLUG.test(form.name) ? {} : { name: slug }),
      ...(SLUG.test(form.type) ? {} : { type: slug }),
    }
    setErrors(wrong)
    if (Object.keys(wrong).length > 0) return
    const body: CloudNodeRequest = {
      account: account.id,
      name: form.name,
      type: form.type,
      labels: listOf(form.labels),
      region: form.region,
      size: form.size,
      image: form.image,
    }
    if (
      await submit.run(async () => {
        await client.post(CLOUD_NODES_PATH, asNamed, { body })
      })
    ) {
      toast({ text: `Making the node ${form.name}`, icon: 'cloud' })
      close()
      onCreated()
    }
  }
  return (
    <Sheet
      open={open}
      onClose={close}
      title={`Create a node on ${account.name}`}
      dirty={JSON.stringify(form) !== JSON.stringify(NODE_START)}
      footer={(requestClose) => (
        <>
          <Button variant="secondary" onClick={requestClose}>
            Cancel
          </Button>
          <Button
            variant="primary"
            type="submit"
            form={formId}
            icon="add"
            busy={submit.busy}
          >
            Create node
          </Button>
        </>
      )}
    >
      <form
        noValidate
        id={formId}
        className="m-stack"
        onSubmit={(event) => void create(event)}
      >
        <p className="m-t-subhead m-secondary m-nodes__flush">
          A DigitalOcean machine that stays a worker until you remove it. It
          needs no public address: only this master reaches it, on its link
          port.
        </p>
        <TextInput
          label="Name"
          value={form.name}
          onChange={(name) => set({ name })}
          required
          mono
          verbatim
          autoComplete="off"
          placeholder="linux-node"
          help="The node’s name on this master and its droplet’s."
          error={errors.name}
        />
        <TextInput
          label="Node type"
          value={form.type}
          onChange={(type) => set({ type })}
          required
          mono
          verbatim
          autoComplete="off"
          placeholder="linux-x86"
          help="Type of node as specified in the Masonfile."
          error={errors.type}
        />
        <TextInput
          label="Labels"
          optional
          value={form.labels}
          onChange={(labels) => set({ labels })}
          mono
          verbatim
          autoComplete="off"
          help={`Labels it carries, comma-separated, for stages that ask for them. A node or pool labelled ${BUILDER_LABEL} takes builds; one labelled ${SETUP_LABEL} runs setup.`}
        />
        <CatalogFailure account={account} catalog={catalog} />
        <Resize>
          <div className="m-stack">
            <MachineFields
              catalog={catalog}
              value={form}
              onChange={(choice) => set(choice)}
            />
          </div>
        </Resize>
        <RevealedSubmitError submit={submit} />
      </form>
    </Sheet>
  )
}

/** One cloud node: its facts, and a manager's Reconcile and Remove. */
function CloudNodeRow({
  node,
  canChange,
  onChanged,
}: {
  node: CloudMachine
  canChange: boolean
  onChanged: () => void
}): JSX.Element {
  const client = useApi()
  const toast = useToast()
  const reconcile = useSubmit()
  const remove = useSubmit()
  const [removing, setRemoving] = useState(false)
  const kind = [node.node_type ?? '', ...node.labels].filter(
    (part) => part !== '',
  )
  return (
    <div className="m-list__row m-nodes__row" data-cloud-node={node.name}>
      <span className="m-list__main m-stack m-nodes__tight m-nodes__pool">
        <span className="m-row">
          <span className="m-t-mono m-nodes__name">{node.name}</span>
          <StatePill status={node.state} quiet />
        </span>
        <SwapText
          text={machineLine(node, kind)}
          className="m-list__sub m-t-mono-sm"
        />
        <Reveal open={node.state === 'updating' && node.version != null}>
          <UpdatingNotice machine={node} />
        </Reveal>
        <Reveal open={node.error != null}>
          <MachineError machine={node} />
        </Reveal>
        <RevealedSubmitError submit={reconcile} />
        <RevealedSubmitError submit={remove} />
      </span>
      {canChange && (
        <span className="m-list__end">
          <Button
            variant="secondary"
            size="sm"
            icon="refresh"
            busy={reconcile.busy}
            aria-label={`Reconcile ${node.name}`}
            onClick={() =>
              void reconcile
                .run(async () => {
                  await client.post(
                    cloudNodePath(node.name, 'reconcile'),
                    asCloudMachine,
                  )
                })
                .then((done) => {
                  if (!done) return
                  toast({ text: `${node.name} checked again`, icon: 'refresh' })
                  onChanged()
                })
            }
          >
            Reconcile
          </Button>
          <Button
            variant="danger"
            size="sm"
            icon="delete"
            aria-haspopup="dialog"
            aria-label={`Remove ${node.name}`}
            busy={remove.busy}
            onClick={() => setRemoving(true)}
          >
            Remove
          </Button>
          <Alert
            open={removing}
            title={`Remove the node ${node.name}?`}
            message="Its droplet is destroyed and it is unpaired. A stage it runs now fails."
            confirm="Remove node"
            tone="danger"
            typeToConfirm={node.name}
            busy={remove.busy}
            onCancel={() => setRemoving(false)}
            onConfirm={() =>
              void remove
                .run(async () => {
                  await client.delete(cloudNodePath(node.name), asUnknown, {
                    body: { confirm: node.name },
                  })
                })
                .then((done) => {
                  setRemoving(false)
                  if (!done) return
                  toast({ text: `${node.name} removed`, icon: 'delete' })
                  onChanged()
                })
            }
          />
        </span>
      )}
    </div>
  )
}

/** The cloud nodes' rows, each growing in as it is made and collapsing as it goes. */
function CloudNodeRows({
  nodes,
  canChange,
  onChanged,
}: {
  nodes: CloudMachine[]
  canChange: boolean
  onChanged: () => void
}): JSX.Element {
  const rows = useLeaving(nodes, (node) => node.name)
  return (
    <ul className="m-list m-nodes__rows">
      {rows.map(({ key, item, present, onClosed }) => (
        <li key={key}>
          <Reveal open={present} onClosed={onClosed}>
            <CloudNodeRow
              node={item}
              canChange={canChange}
              onChanged={onChanged}
            />
          </Reveal>
        </li>
      ))}
    </ul>
  )
}

/** The Cloud nodes card: hidden while there are none and none may be made. */
export function CloudNodesCard({
  read,
  accounts,
  canChange,
  onChanged,
}: {
  read: Resource<CloudMachine[]>
  accounts: CloudAccountView[]
  canChange: boolean
  onChanged: () => void
}): JSX.Element {
  const [creating, setCreating] = useState<string | undefined>()
  const ocean = canChange ? digitalOcean(accounts) : []
  const empty = read.data?.length === 0
  const state = empty ? 'empty' : readState(read)
  return (
    <>
      <Reveal open={!empty || ocean.length > 0} unclipped>
        <section className="m-card" aria-labelledby="nodes-cloud-title">
          <header className="m-card__header">
            <div className="m-card__title">
              <Icon name="dns" />
              <h2 className="m-t-title3" id="nodes-cloud-title">
                Cloud nodes
              </h2>
            </div>
            <KeyedGroup
              id={ocean.map((account) => account.id).join(' ')}
              className="m-btngroup"
            >
              {ocean.map((account) => (
                <Button
                  key={account.id}
                  variant="tinted"
                  size="sm"
                  icon="add"
                  data-action={account.id}
                  aria-haspopup="dialog"
                  onClick={() => setCreating(account.id)}
                >
                  Create a node on {account.name}
                </Button>
              ))}
            </KeyedGroup>
          </header>
          <Resize>
            <div key={state} className="m-swap">
              {state === 'loading' && (
                <CardLoading label="Loading the cloud nodes" />
              )}
              {state === 'failed' && (
                <CardError
                  what="The cloud nodes"
                  message={read.error?.message ?? ''}
                  retry={read.reload}
                />
              )}
              {state === 'empty' && (
                <EmptyState icon="dns" title="None yet.">
                  A DigitalOcean machine that stays a worker until you remove
                  it.
                </EmptyState>
              )}
              {state === 'read' && (
                <CloudNodeRows
                  nodes={read.data ?? []}
                  canChange={canChange}
                  onChanged={onChanged}
                />
              )}
            </div>
          </Resize>
        </section>
      </Reveal>
      {ocean.map((account) => (
        <CreateNodeSheet
          key={account.id}
          account={account}
          open={creating === account.id}
          onClose={() => setCreating(undefined)}
          onCreated={onChanged}
        />
      ))}
    </>
  )
}
