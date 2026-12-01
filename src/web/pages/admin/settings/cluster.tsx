// Settings → Cluster (screen-10b-settings-more): what every node of the
// cluster shares. The offline grace is how long the host serves from its
// cache, and a worker honours its copy of the keys, while they cannot reach
// the master. Everyone with settings.change reads it as a sentence; only an
// administrator (signIn.change) edits it, in whole hours from 1 to 720.
import { useState, type FormEvent, type JSX } from 'react'
import {
  asClusterSetting,
  settingsPath,
  type ClusterSetting,
} from '../../../../shared/api/settings.js'
import { useApi } from '../../../api/context.js'
import { useResource } from '../../../hooks/useResource.js'
import { Button } from '../../../ui/Button.js'
import { TextInput } from '../../../ui/Field.js'
import { useToast } from '../../../ui/Toast.js'
import { Failure, Read, SettingsCard, useActions } from './parts.js'

/** The grace's bounds, in hours: an hour to 30 days. */
export const GRACE_MIN = 1
export const GRACE_MAX = 720

/** The grace as the card says it. */
export const graceSentence = (cluster: ClusterSetting): string =>
  `Offline grace: ${cluster.offlineGraceHours} ${
    cluster.offlineGraceHours === 1 ? 'hour' : 'hours'
  }`

/** Typed hours, when they are whole hours in bounds. */
export function graceHours(text: string): number | undefined {
  if (!/^[0-9]+$/.test(text.trim())) return undefined
  const hours = Number(text.trim())
  return hours >= GRACE_MIN && hours <= GRACE_MAX ? hours : undefined
}

/** An administrator's form: the grace in hours. */
function ClusterForm({
  cluster,
  done,
  cancel,
}: {
  cluster: ClusterSetting
  done: () => void
  cancel: () => void
}): JSX.Element {
  const client = useApi()
  const toast = useToast()
  const actions = useActions()
  const [text, setText] = useState(String(cluster.offlineGraceHours))
  const [error, setError] = useState<string | undefined>()
  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault()
    const hours = graceHours(text)
    if (hours == null) {
      setError('Enter whole hours from 1 to 720.')
      return
    }
    setError(undefined)
    const ok = await actions.run('cluster', async () => {
      await client.put(settingsPath('cluster'), asClusterSetting, {
        body: { offlineGraceHours: hours },
      })
    })
    if (!ok) return
    toast({ text: 'Cluster saved', icon: 'check_circle' })
    done()
  }
  return (
    <form
      className="m-card__body m-stack"
      aria-label="Cluster"
      noValidate
      onSubmit={(event) => void submit(event)}
    >
      <div className="m-formsection__grid">
        <TextInput
          label="Offline grace hours"
          value={text}
          onChange={setText}
          error={error}
          help="How long the host and the workers keep working on their copies while they cannot reach the master. 1–720."
          inputMode="numeric"
          autoComplete="off"
          mono
          required
        />
      </div>
      <Failure actions={actions} name="cluster" />
      <div className="m-form__actions">
        <Button variant="secondary" onClick={cancel}>
          Cancel
        </Button>
        <Button
          variant="primary"
          type="submit"
          icon="check"
          busy={actions.busy === 'cluster'}
        >
          Save
        </Button>
      </div>
    </form>
  )
}

/** Settings → Cluster: the grace, and its form for an administrator. */
export function ClusterCard({
  admin,
}: {
  /** An administrator (signIn.change): Edit, else only the sentence. */
  admin: boolean
}): JSX.Element {
  const read = useResource(settingsPath('cluster'), asClusterSetting)
  const [editing, setEditing] = useState(false)
  return (
    <SettingsCard
      id="cluster"
      icon="lan"
      title="Cluster"
      actions={
        admin ? (
          !editing &&
          read.data != null && (
            <Button
              variant="tinted"
              size="sm"
              icon="edit"
              onClick={() => setEditing(true)}
            >
              Edit
            </Button>
          )
        ) : (
          <span className="m-t-subhead m-tertiary">
            Administrators change this
          </span>
        )
      }
    >
      <Read read={read} what="The cluster">
        {(cluster) => (
          <>
            <div className="m-card__body m-stack">
              <p className="m-t-callout m-secondary">
                How long the host serves from its cache, and a worker trusts its
                copy of the keys, while they cannot reach the master. Past it
                they answer only that the master is away.
              </p>
              {!editing && (
                <p className="m-t-callout m-settings__readonly">
                  {graceSentence(cluster)}
                </p>
              )}
            </div>
            {admin && editing && (
              <ClusterForm
                cluster={cluster}
                cancel={() => setEditing(false)}
                done={() => {
                  setEditing(false)
                  read.reload()
                }}
              />
            )}
          </>
        )}
      </Read>
    </SettingsCard>
  )
}
