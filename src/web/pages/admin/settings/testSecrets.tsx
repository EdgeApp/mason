// Settings → Screens and AI keys (the testSecrets area), for
// testDevices.manage: what nodes cache to use their devices — each node's
// screen credentials and the AI-check keys. Every value is write-only: the
// card shows only whether it is set, takes a new value, or clears it. Each
// change writes the whole area, keeping every other value with
// `{keep: true}`.
import { useState, type FormEvent, type JSX } from 'react'
import { asNodeViews, NODES_PATH } from '../../../../shared/api/admin.js'
import {
  asNodeDevicesView,
  asTestSecretsSetting,
  MASTER_NODE,
  nodeDevicesPath,
  TEST_SECRETS_SETTINGS_PATH,
  type TestSecretsSetting,
} from '../../../../shared/api/testDevices.js'
import { useApi } from '../../../api/context.js'
import { useResource } from '../../../hooks/useResource.js'
import { Button } from '../../../ui/Button.js'
import { PasswordInput, SelectInput, TextInput } from '../../../ui/Field.js'
import { Resize, Reveal, showsEmpty, useLeaving } from '../../../ui/Grow.js'
import { StatusPill } from '../../../ui/StatusPill.js'
import { useToast } from '../../../ui/Toast.js'
import { readState, SwapText } from '../nodes/parts.js'
import { Read, RevealedFailure, SettingsCard, useActions } from './parts.js'

/** A value kept as it is stored. */
const KEEP = { keep: true } as const

/** The write that keeps every stored value: the area as it reads, each `{set: true}` kept. */
export function keptSecrets(read: TestSecretsSetting): {
  screens: Record<string, Record<string, unknown>>
  ai: Record<string, unknown>
} {
  return {
    screens: Object.fromEntries(
      Object.entries(read.screens).map(([node, entry]) => [
        node,
        {
          vncPassword: KEEP,
          macosPassword: KEEP,
          ...(entry.macosUser == null ? {} : { macosUser: entry.macosUser }),
        },
      ]),
    ),
    ai: {
      ...(read.ai.jev == null ? {} : { jev: KEEP }),
      ...(read.ai.anthropic == null ? {} : { anthropic: KEEP }),
    },
  }
}

const AI_KEYS = [
  { key: 'jev', label: 'Jev API key' },
  { key: 'anthropic', label: 'Anthropic API key' },
] as const

/** One stored secret's line: its name, Set, and Clear. A node's name read after it, or another macOS user, fades in over what it said. */
function SetLine({
  label,
  detail,
  busy,
  onClear,
}: {
  label: string
  detail?: string
  busy: boolean
  onClear: () => void
}): JSX.Element {
  return (
    <div className="m-list__row">
      <div className="m-list__main">
        <SwapText text={label} className="m-list__title" />
        {detail != null && <SwapText text={detail} className="m-list__sub" />}
      </div>
      <div className="m-list__end">
        <StatusPill status="ready" label="Set" quiet />
        <Button
          size="sm"
          variant="secondary"
          busy={busy}
          aria-label={`Clear ${label}`}
          onClick={onClear}
        >
          Clear
        </Button>
      </div>
    </div>
  )
}

/** Writes the area with one change; whether the master took it. */
type Write = (
  key: string,
  change: (body: ReturnType<typeof keptSecrets>) => void,
  done: string,
) => Promise<boolean>

/** A node's screen credentials to set. The form holds its own fields, so typing draws no row of the list. */
function ScreenForm({
  nodes,
  write,
  actions,
}: {
  /** Each node's fingerprint and name. */
  nodes: Array<[string, string]>
  write: Write
  actions: ReturnType<typeof useActions>
}): JSX.Element {
  const [screenNode, setScreenNode] = useState('')
  const [vnc, setVnc] = useState('')
  const [macos, setMacos] = useState('')
  const [user, setUser] = useState('')
  const addScreen = async (event: FormEvent): Promise<void> => {
    event.preventDefault()
    if (screenNode === '' || vnc === '' || macos === '') return
    const ok = await write(
      'screen',
      (body) => {
        body.screens[screenNode] = {
          vncPassword: vnc,
          macosPassword: macos,
          ...(user.trim() === '' ? {} : { macosUser: user.trim() }),
        }
      },
      'Saved the screen credentials',
    )
    if (ok) {
      setVnc('')
      setMacos('')
      setUser('')
    }
  }
  return (
    <form
      className="m-stack"
      aria-label="Set a node’s screen credentials"
      noValidate
      onSubmit={(event) => void addScreen(event)}
    >
      <div className="m-formsection__grid">
        <SelectInput
          label="Node"
          value={screenNode}
          onChange={setScreenNode}
          options={[
            { value: '', label: 'Choose a node' },
            ...nodes.map(([value, label]) => ({ value, label })),
          ]}
        />
        <PasswordInput
          label="VNC password"
          value={vnc}
          onChange={setVnc}
          autoComplete="new-password"
        />
        <PasswordInput
          label="macOS password"
          value={macos}
          onChange={setMacos}
          autoComplete="new-password"
        />
        <TextInput
          label="macOS user"
          optional
          value={user}
          onChange={setUser}
          autoComplete="off"
          mono
          verbatim
        />
      </div>
      <RevealedFailure actions={actions} name="screen" />
      <div className="m-form__actions">
        <Button
          variant="primary"
          type="submit"
          icon="check"
          busy={actions.busy === 'screen'}
        >
          Save credentials
        </Button>
      </div>
    </form>
  )
}

/** An AI key that is not set, and the field that sets it. */
function AiKeyForm({
  name,
  label,
  write,
  actions,
}: {
  name: (typeof AI_KEYS)[number]['key']
  label: string
  write: Write
  actions: ReturnType<typeof useActions>
}): JSX.Element {
  const [value, setValue] = useState('')
  return (
    <div className="m-list__row">
      <div className="m-list__main">
        <span className="m-list__title">{label}</span>
      </div>
      <form
        className="m-list__end"
        aria-label={`Set the ${label}`}
        noValidate
        onSubmit={(event) => {
          event.preventDefault()
          if (value === '') return
          void write(
            `ai:${name}`,
            (body) => {
              body.ai[name] = value
            },
            `Saved the ${label}`,
          ).then((ok) => {
            if (ok) setValue('')
          })
        }}
      >
        <StatusPill status="unchecked" label="Not set" quiet />
        <PasswordInput
          label={label}
          value={value}
          onChange={setValue}
          autoComplete="new-password"
        />
        <Button
          size="sm"
          variant="primary"
          type="submit"
          busy={actions.busy === `ai:${name}`}
        >
          Save
        </Button>
      </form>
    </div>
  )
}

function SecretsBody({
  secrets,
  reload,
}: {
  secrets: TestSecretsSetting
  reload: () => void
}): JSX.Element {
  const client = useApi()
  const toast = useToast()
  const actions = useActions()
  const nodes = useResource(NODES_PATH, asNodeViews)
  const own = useResource(nodeDevicesPath(MASTER_NODE), asNodeDevicesView)
  const names = new Map<string, string>(
    (nodes.data ?? []).map((node) => [node.fingerprint, node.name]),
  )
  if (own.data != null)
    names.set(own.data.node.fingerprint, `${own.data.node.name} (master)`)
  const write: Write = async (key, change, done) => {
    const body = keptSecrets(secrets)
    change(body)
    const ok = await actions.run(key, async () => {
      await client.put(TEST_SECRETS_SETTINGS_PATH, asTestSecretsSetting, {
        body,
      })
    })
    if (ok) {
      toast({ text: done, icon: 'check_circle' })
      reload()
    }
    return ok
  }
  const entries = Object.entries(secrets.screens)
  const screens = useLeaving(entries, ([node]) => node)
  const nodeChoices = [...names.entries()].sort((a, b) =>
    a[1].localeCompare(b[1]),
  )
  return (
    <div className="m-card__body m-stack m-stack--lg">
      <p className="m-t-callout m-secondary">
        Nodes cache only their own: a node’s screen credentials when its screen
        is shared, and the AI keys when AI checks are on. Values are never
        shown.
      </p>
      <section className="m-stack" aria-label="Screen credentials">
        <h3 className="m-t-headline">Screen credentials</h3>
        <Reveal open={showsEmpty(screens, entries.length)}>
          <p className="m-secondary m-settings__none">None yet.</p>
        </Reveal>
        <Reveal
          open={entries.length > 0}
          inertClosing
          // The list settled closed: the rows that left with it are gone.
          onClosed={() => {
            for (const row of screens) if (!row.present) row.onClosed()
          }}
        >
          {screens.length > 0 && (
            <ul className="m-list m-settings__secrets">
              {screens.map(
                ({ key, item: [node, entry], present, onClosed }) => (
                  <li key={key}>
                    <Reveal open={present} onClosed={onClosed} inertClosing>
                      <SetLine
                        label={names.get(node) ?? node}
                        detail={
                          entry.macosUser == null
                            ? 'VNC and macOS passwords'
                            : `VNC and macOS passwords, as ${entry.macosUser}`
                        }
                        busy={actions.busy === `clear:screen:${node}`}
                        onClear={() =>
                          void write(
                            `clear:screen:${node}`,
                            (body) => {
                              delete body.screens[node]
                            },
                            'Cleared the screen credentials',
                          )
                        }
                      />
                    </Reveal>
                  </li>
                ),
              )}
            </ul>
          )}
        </Reveal>
        {screens.map(({ key }) => (
          <RevealedFailure
            key={key}
            actions={actions}
            name={`clear:screen:${key}`}
          />
        ))}
        <ScreenForm nodes={nodeChoices} write={write} actions={actions} />
      </section>
      <section className="m-stack" aria-label="AI keys">
        <h3 className="m-t-headline">AI keys</h3>
        <ul className="m-list m-settings__secrets">
          {AI_KEYS.map(({ key, label }) => (
            <li key={key}>
              <Resize>
                <div
                  className="m-swap"
                  key={secrets.ai[key] == null ? 'form' : 'set'}
                >
                  {secrets.ai[key] == null ? (
                    <AiKeyForm
                      name={key}
                      label={label}
                      write={write}
                      actions={actions}
                    />
                  ) : (
                    <SetLine
                      label={label}
                      busy={actions.busy === `clear:ai:${key}`}
                      onClear={() =>
                        void write(
                          `clear:ai:${key}`,
                          (body) => {
                            delete body.ai[key]
                          },
                          `Cleared the ${label}`,
                        )
                      }
                    />
                  )}
                </div>
              </Resize>
            </li>
          ))}
        </ul>
        {AI_KEYS.flatMap(({ key }) => [`ai:${key}`, `clear:ai:${key}`]).map(
          (name) => (
            <RevealedFailure key={name} actions={actions} name={name} />
          ),
        )}
      </section>
    </div>
  )
}

/** Settings → Screens and AI keys. */
export function TestSecretsCard(): JSX.Element {
  const read = useResource(TEST_SECRETS_SETTINGS_PATH, asTestSecretsSetting)
  return (
    <SettingsCard id="testSecrets" icon="key" title="Screens and AI keys">
      <Resize>
        <div className="m-swap" key={readState(read)}>
          <Read read={read} what="The screens and AI keys">
            {(secrets) => (
              <SecretsBody secrets={secrets} reload={read.reload} />
            )}
          </Read>
        </div>
      </Resize>
    </SettingsCard>
  )
}
