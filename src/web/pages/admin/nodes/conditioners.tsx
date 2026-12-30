// UDM conditioners on the Nodes page: a card per gateway the master paired
// with a `masonudm1:` key, with its version, each test network bridge it
// shapes, its slots in use, when the master last read its signed health and
// why that failed; and an Edit sheet to rename or remove it. Pairing one is
// Pair a node's.
import { asUnknown } from 'cleaners'
import { useState, type FormEvent, type JSX } from 'react'
import {
  asConditionerView,
  conditionerInterfaces,
  conditionerPath,
  type ConditionerInterface,
  type ConditionerView,
} from '../../../../shared/api/conditioners.js'
import { relativeTime } from '../../../../shared/format.js'
import { useApi } from '../../../api/context.js'
import type { Resource } from '../../../hooks/useResource.js'
import { Alert } from '../../../ui/Alert.js'
import { Button } from '../../../ui/Button.js'
import { TextInput } from '../../../ui/Field.js'
import { Resize, Reveal, useLeaving } from '../../../ui/Grow.js'
import { Icon } from '../../../ui/Icon.js'
import { Sheet } from '../../../ui/Sheet.js'
import { useToast } from '../../../ui/Toast.js'
import {
  CardError,
  RevealedSubmitError,
  StatePill,
  SwapText,
  useSubmit,
} from './parts.js'

/** The master reads each conditioner's health every minute: three missed reads make it stale. */
export const CONDITIONER_STALE_MS = 3 * 60_000

/** `host:port`, an IPv6 host in brackets. */
export const conditionerAt = (view: ConditionerView): string =>
  `${view.host.includes(':') ? `[${view.host}]` : view.host}:${view.port}`

/** Its status: no answer to the last read, not read for a while, or OK. */
export const conditionerStatus = (
  view: ConditionerView,
  now: number,
): 'noanswer' | 'offline' | 'ok' =>
  view.lastError != null
    ? 'noanswer'
    : view.lastSeen == null || now - view.lastSeen > CONDITIONER_STALE_MS
      ? 'offline'
      : 'ok'

/** `br5 (test1): hooked`, `br6: present, not hooked`, `br7: missing on the gateway`. */
export const interfaceLine = (item: ConditionerInterface): string =>
  `${item.name}${item.ssid == null || item.ssid === '' ? '' : ` (${item.ssid})`}: ${
    !item.present
      ? 'missing on the gateway'
      : item.hooked
        ? 'hooked'
        : 'present, not hooked'
  }`

/** One paired conditioner. */
export function ConditionerCard({
  conditioner,
  now,
  onEdit,
}: {
  conditioner: ConditionerView
  now: number
  /** A manager's Edit; none hides it. */
  onEdit?: (() => void) | undefined
}): JSX.Element {
  const titleId = `conditioner-${conditioner.id}`
  const interfaces = conditionerInterfaces(conditioner)
  const networks = useLeaving(interfaces, (item) => item.name)
  const { activeCount, maxSlots, lastError } = conditioner
  const shapes = activeCount != null && maxSlots != null
  const stale =
    conditioner.lastSeen != null &&
    now - conditioner.lastSeen > CONDITIONER_STALE_MS
  return (
    <article
      className="m-card m-nodes__node"
      aria-labelledby={titleId}
      data-conditioner={conditioner.name}
    >
      <header className="m-card__header m-nodes__nodehead m-nodes__statushead">
        <span className="m-glyphbox">
          <Icon name="speed" />
        </span>
        <div className="m-list__main">
          <Resize>
            <h3
              key={conditioner.name}
              className="m-t-title3 m-wrap-any m-arrive"
              id={titleId}
            >
              {conditioner.name}
            </h3>
          </Resize>
          <span className="m-t-mono-sm m-secondary">
            UDM conditioner · {conditionerAt(conditioner)}
          </span>
        </div>
        <StatePill status={conditionerStatus(conditioner, now)} />
        {onEdit != null && (
          <Button
            variant="secondary"
            size="sm"
            icon="edit"
            aria-haspopup="dialog"
            aria-label={`Edit ${conditioner.name}`}
            onClick={onEdit}
          >
            Edit
          </Button>
        )}
      </header>
      <div className="m-card__body m-stack">
        {/* Keyed by its rows, as a paired node's facts: one more cross-fades in while the height eases. */}
        <Resize>
          <div className="m-swap" key={shapes ? 'shaping' : ''}>
            <dl className="m-kv">
              <dt>Version</dt>
              <dd className="m-t-mono-sm">
                <SwapText text={conditioner.version ?? 'Not reported yet'} />
              </dd>
              {shapes && (
                <>
                  <dt>Shaping</dt>
                  <dd>
                    <SwapText
                      text={`${activeCount} of ${maxSlots} slots in use`}
                    />
                  </dd>
                </>
              )}
              <dt>Last seen</dt>
              <dd>
                <SwapText
                  text={`${
                    conditioner.lastSeen == null
                      ? 'Never'
                      : relativeTime(conditioner.lastSeen, now)
                  }${stale ? ' · stale: the master reads it every minute' : ''}`}
                />
              </dd>
            </dl>
          </div>
        </Resize>
        <Reveal open={lastError != null}>
          <SwapText
            text={`Unreachable — ${lastError}. If the gateway was updated or reinstalled, rerun the install command on it.`}
            className="m-t-subhead m-nodes__error"
          />
        </Reveal>
        <Reveal
          open={interfaces.length > 0}
          // The list settled closed: the networks that left with it are gone.
          onClosed={() => {
            for (const row of networks) if (!row.present) row.onClosed()
          }}
        >
          <h4 className="m-t-eyebrow m-nodes__checktitle">Test networks</h4>
          <ul className="m-checklist m-nodes__checklist">
            {networks.map(({ key, item, present, onClosed }) => (
              <li key={key}>
                <Reveal open={present} onClosed={onClosed}>
                  <div className="m-nodes__check">
                    <Resize axis="width">
                      <Icon
                        key={item.hooked ? 'done' : 'todo'}
                        name={item.hooked ? 'check_circle' : 'warning'}
                        className={`m-arrive ${item.hooked ? 'done' : 'todo'}`}
                        label={item.hooked ? 'Hooked' : 'Not hooked'}
                      />
                    </Resize>
                    <div className="m-list__main">
                      <SwapText
                        text={interfaceLine(item)}
                        className="m-t-mono-sm"
                      />
                    </div>
                  </div>
                </Reveal>
              </li>
            ))}
          </ul>
        </Reveal>
      </div>
    </article>
  )
}

/** Rename a conditioner, or remove it. */
export function EditConditionerSheet({
  conditioner,
  onClose,
  onSaved,
}: {
  conditioner: ConditionerView | undefined
  onClose: () => void
  onSaved: () => void
}): JSX.Element {
  const client = useApi()
  const toast = useToast()
  const submit = useSubmit()
  const remove = useSubmit()
  const [removing, setRemoving] = useState(false)
  const [form, setForm] = useState<{ for: number | undefined; name: string }>({
    for: undefined,
    name: '',
  })
  const [error, setError] = useState<string | undefined>()
  // A conditioner opened anew starts from its name.
  if (conditioner != null && form.for !== conditioner.id) {
    setForm({ for: conditioner.id, name: conditioner.name })
    setError(undefined)
    submit.clear()
    remove.clear()
  }
  const dirty =
    conditioner != null &&
    form.for === conditioner.id &&
    form.name !== conditioner.name
  const close = (): void => {
    setForm((was) => ({ ...was, for: undefined }))
    onClose()
  }
  const save = async (event: FormEvent): Promise<void> => {
    event.preventDefault()
    if (conditioner == null) return
    const name = form.name.trim()
    setError(name === '' ? 'Enter a name.' : undefined)
    if (name === '') return
    if (
      await submit.run(async () => {
        await client.patch(conditionerPath(conditioner.id), asConditionerView, {
          body: { name },
        })
      })
    ) {
      toast({ text: `${name} saved`, icon: 'check_circle' })
      close()
      onSaved()
    }
  }
  return (
    <Sheet
      open={conditioner != null}
      onClose={close}
      title={`Edit ${conditioner?.name ?? ''}`}
      dirty={dirty}
      footer={(requestClose) => (
        <>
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
          <Button variant="secondary" onClick={requestClose}>
            Cancel
          </Button>
          <Button
            variant="primary"
            type="submit"
            form="conditioner-edit"
            busy={submit.busy}
          >
            Save
          </Button>
        </>
      )}
    >
      <Alert
        open={removing}
        title={`Remove the conditioner ${conditioner?.name ?? ''}?`}
        message="The master unpairs it: the gateway stops taking the master’s and its nodes’ requests, and makes a new pairing key. To pair it again, run mason-udm-conditioner pairing-key on the gateway and pair with the key it prints."
        confirm="Remove conditioner"
        tone="danger"
        busy={remove.busy}
        onCancel={() => setRemoving(false)}
        onConfirm={() => {
          if (conditioner == null) return
          const name = conditioner.name
          void remove
            .run(async () => {
              await client.delete(conditionerPath(conditioner.id), asUnknown)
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
        id="conditioner-edit"
        className="m-stack"
        onSubmit={(e) => void save(e)}
      >
        <RevealedSubmitError submit={remove} />
        <TextInput
          label="Name"
          value={form.name}
          onChange={(name) => setForm({ ...form, name })}
          required
          maxLength={128}
          autoComplete="off"
          error={error}
        />
        {conditioner != null && (
          <p className="m-t-subhead m-secondary m-nodes__flush">
            At <span className="m-t-mono-sm">{conditionerAt(conditioner)}</span>
            , certificate{' '}
            <span className="m-t-mono-sm m-wrap-any">
              {conditioner.certHash}
            </span>
            .
          </p>
        )}
        <RevealedSubmitError submit={submit} />
      </form>
    </Sheet>
  )
}

/** The conditioners' cards, each growing in as it is paired and collapsing as it goes. */
function ConditionerCards({
  conditioners,
  onEdit,
}: {
  conditioners: ConditionerView[]
  onEdit: ((conditioner: ConditionerView) => void) | undefined
}): JSX.Element {
  const cards = useLeaving(conditioners, (conditioner) => conditioner.id)
  const now = Date.now()
  return (
    <>
      {cards.map(({ key, item, present, onClosed }) => (
        <Reveal key={key} open={present} onClosed={onClosed} unclipped>
          <ConditionerCard
            conditioner={item}
            now={now}
            onEdit={onEdit == null ? undefined : (): void => onEdit(item)}
          />
        </Reveal>
      ))}
    </>
  )
}

/**
 * The UDM conditioners section: hidden while it loads, while none is
 * paired, and on a node that pairs none (404); a failed read shows why,
 * with Retry.
 */
export function ConditionersSection({
  read,
  canChange,
  onChanged,
}: {
  read: Resource<ConditionerView[]>
  canChange: boolean
  onChanged: () => void
}): JSX.Element {
  const [editing, setEditing] = useState<ConditionerView | undefined>()
  const failed =
    read.data == null && read.error != null && read.error.status !== 404
  return (
    <>
      <Reveal
        open={failed || (read.data != null && read.data.length > 0)}
        unclipped
      >
        <section
          className="m-stack m-stack--lg"
          aria-labelledby="nodes-conditioners-title"
        >
          <div className="m-card">
            <header className="m-card__header">
              <div className="m-card__title">
                <Icon name="speed" />
                <h2
                  className="m-t-title3 m-wrap-any"
                  id="nodes-conditioners-title"
                >
                  UDM conditioners
                </h2>
              </div>
            </header>
            <Reveal open={failed}>
              <CardError
                what="The UDM conditioners"
                message={read.error?.message ?? ''}
                retry={read.reload}
              />
            </Reveal>
          </div>
          <ConditionerCards
            conditioners={read.data ?? []}
            onEdit={canChange ? setEditing : undefined}
          />
        </section>
      </Reveal>
      {canChange && (
        <EditConditionerSheet
          conditioner={editing}
          onClose={() => setEditing(undefined)}
          onSaved={onChanged}
        />
      )}
    </>
  )
}
