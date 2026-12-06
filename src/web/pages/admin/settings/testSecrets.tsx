// Settings → Test secrets, for testDevices.manage: what nodes cache to use
// their devices — each node's screen credentials, the named secrets traffic
// shaping calls use (`{{secret:NAME}}`), and the AI-check keys. Every value
// is write-only: the card shows only whether it is set, takes a new value,
// or clears it. Each change writes the whole area, keeping every other
// value with `{keep: true}`.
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
import { StatusPill } from '../../../ui/StatusPill.js'
import { useToast } from '../../../ui/Toast.js'
import { Failure, Read, SettingsCard, useActions } from './parts.js'

/** A value kept as it is stored. */
const KEEP = { keep: true } as const

/** The write that keeps every stored value: the area as it reads, each `{set: true}` kept. */
export function keptSecrets(read: TestSecretsSetting): {
  screens: Record<string, Record<string, unknown>>
  shaping: Record<string, unknown>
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
    shaping: Object.fromEntries(
      Object.keys(read.shaping).map((name) => [name, KEEP]),
    ),
    ai: {
      ...(read.ai.jev == null ? {} : { jev: KEEP }),
      ...(read.ai.anthropic == null ? {} : { anthropic: KEEP }),
    },
  }
}

/** A secret's name, as `{{secret:NAME}}` names it. */
export const SECRET_NAME = /^[A-Z][A-Z0-9_]{0,63}$/

const AI_KEYS = [
  { key: 'jev', label: 'Jev API key' },
  { key: 'anthropic', label: 'Anthropic API key' },
] as const

/** One stored secret's line: its name, Set, and Clear. */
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
    <li className="m-list__row">
      <div className="m-list__main">
        <span className="m-list__title">{label}</span>
        {detail != null && <span className="m-list__sub">{detail}</span>}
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
    </li>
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
  const [shapingName, setShapingName] = useState('')
  const [shapingValue, setShapingValue] = useState('')
  const [nameError, setNameError] = useState<string | undefined>()
  const [screenNode, setScreenNode] = useState('')
  const [vnc, setVnc] = useState('')
  const [macos, setMacos] = useState('')
  const [user, setUser] = useState('')
  const [ai, setAi] = useState<Record<string, string>>({})
  const write = async (
    key: string,
    change: (body: ReturnType<typeof keptSecrets>) => void,
    done: string,
  ): Promise<boolean> => {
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
  const addShaping = async (event: FormEvent): Promise<void> => {
    event.preventDefault()
    const name = shapingName.trim()
    if (!SECRET_NAME.test(name)) {
      setNameError('A–Z, 0–9 and _, starting with a letter.')
      return
    }
    setNameError(undefined)
    if (shapingValue === '') return
    const ok = await write(
      'shaping',
      (body) => {
        body.shaping[name] = shapingValue
      },
      `Saved ${name}`,
    )
    if (ok) {
      setShapingName('')
      setShapingValue('')
    }
  }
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
  const nodeChoices = [...names.entries()].sort((a, b) =>
    a[1].localeCompare(b[1]),
  )
  return (
    <div className="m-card__body m-stack m-stack--lg">
      <p className="m-t-callout m-secondary">
        Nodes cache only their own: a node’s screen credentials when its screen
        is shared, the secrets its devices’ traffic shaping names, and the AI
        keys when AI checks are on. Values are never shown.
      </p>
      <section className="m-stack" aria-label="Shaping secrets">
        <h3 className="m-t-headline">Shaping secrets</h3>
        {Object.keys(secrets.shaping).length === 0 ? (
          <p className="m-secondary">None yet.</p>
        ) : (
          <ul className="m-list">
            {Object.keys(secrets.shaping)
              .sort()
              .map((name) => (
                <SetLine
                  key={name}
                  label={name}
                  detail={`{{secret:${name}}}`}
                  busy={actions.busy === `clear:${name}`}
                  onClear={() =>
                    void write(
                      `clear:${name}`,
                      (body) => {
                        delete body.shaping[name]
                      },
                      `Cleared ${name}`,
                    )
                  }
                />
              ))}
          </ul>
        )}
        <form
          className="m-stack"
          aria-label="Add a shaping secret"
          noValidate
          onSubmit={(event) => void addShaping(event)}
        >
          <div className="m-formsection__grid">
            <TextInput
              label="Secret name"
              value={shapingName}
              onChange={setShapingName}
              error={nameError}
              help="A new name adds it; an existing one replaces its value."
              autoComplete="off"
              mono
              verbatim
            />
            <PasswordInput
              label="Value"
              value={shapingValue}
              onChange={setShapingValue}
              autoComplete="new-password"
            />
          </div>
          <Failure actions={actions} name="shaping" />
          <div className="m-form__actions">
            <Button
              variant="primary"
              type="submit"
              icon="check"
              busy={actions.busy === 'shaping'}
            >
              Save secret
            </Button>
          </div>
        </form>
      </section>
      <section className="m-stack" aria-label="Screen credentials">
        <h3 className="m-t-headline">Screen credentials</h3>
        {Object.keys(secrets.screens).length === 0 ? (
          <p className="m-secondary">None yet.</p>
        ) : (
          <ul className="m-list">
            {Object.entries(secrets.screens).map(([node, entry]) => (
              <SetLine
                key={node}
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
            ))}
          </ul>
        )}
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
                ...nodeChoices.map(([value, label]) => ({ value, label })),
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
          <Failure actions={actions} name="screen" />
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
      </section>
      <section className="m-stack" aria-label="AI keys">
        <h3 className="m-t-headline">AI keys</h3>
        <ul className="m-list">
          {AI_KEYS.map(({ key, label }) =>
            secrets.ai[key] == null ? (
              <li key={key} className="m-list__row">
                <div className="m-list__main">
                  <span className="m-list__title">{label}</span>
                </div>
                <form
                  className="m-list__end"
                  aria-label={`Set the ${label}`}
                  noValidate
                  onSubmit={(event) => {
                    event.preventDefault()
                    const value = ai[key] ?? ''
                    if (value === '') return
                    void write(
                      `ai:${key}`,
                      (body) => {
                        body.ai[key] = value
                      },
                      `Saved the ${label}`,
                    ).then((ok) => {
                      if (ok) setAi({ ...ai, [key]: '' })
                    })
                  }}
                >
                  <StatusPill status="unchecked" label="Not set" quiet />
                  <PasswordInput
                    label={label}
                    value={ai[key] ?? ''}
                    onChange={(value) => setAi({ ...ai, [key]: value })}
                    autoComplete="new-password"
                  />
                  <Button
                    size="sm"
                    variant="primary"
                    type="submit"
                    busy={actions.busy === `ai:${key}`}
                  >
                    Save
                  </Button>
                </form>
              </li>
            ) : (
              <SetLine
                key={key}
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
            ),
          )}
        </ul>
        {AI_KEYS.map(({ key }) => (
          <Failure key={key} actions={actions} name={`ai:${key}`} />
        ))}
      </section>
      {Object.keys(secrets.shaping).map((name) => (
        <Failure key={name} actions={actions} name={`clear:${name}`} />
      ))}
    </div>
  )
}

/** Settings → Test secrets. */
export function TestSecretsCard(): JSX.Element {
  const read = useResource(TEST_SECRETS_SETTINGS_PATH, asTestSecretsSetting)
  return (
    <SettingsCard id="testSecrets" icon="key" title="Test secrets">
      <Read read={read} what="The test secrets">
        {(secrets) => <SecretsBody secrets={secrets} reload={read.reload} />}
      </Read>
    </SettingsCard>
  )
}
