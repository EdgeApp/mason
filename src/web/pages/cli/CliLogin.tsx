// Approve sign-in (`/cli/login?code=`): where `mason login` sends a person
// to approve the CLI's device-code sign-in, on the master or a host. It
// shows what the CLI named itself, where it started from and when the code
// expires, with Approve and Deny. Approving makes a personal key with the
// viewer's role; a tester, who may not make keys, sees why in place of
// Approve and can still deny. Without a code it asks for one.
import { useState, type FormEvent, type JSX } from 'react'
import { useLocation, useNavigate } from 'react-router'
import {
  asCliLoginApproved,
  asCliLoginDenied,
  asCliLoginInfo,
  CLI_LOGIN_EXPIRED,
  CLI_LOGIN_PAGE,
  cliLoginPath,
  cliLoginRoleRefusal,
  type CliLoginApproved,
} from '../../../shared/api/index.js'
import { absoluteTime } from '../../../shared/format.js'
import { ApiError } from '../../api/client.js'
import { useApi } from '../../api/context.js'
import { useResource } from '../../hooks/useResource.js'
import { Page } from '../../layout/Page.js'
import { useShell } from '../../layout/ShellContext.js'
import { Button } from '../../ui/Button.js'
import { EmptyState } from '../../ui/EmptyState.js'
import { FormError, TextInput } from '../../ui/Field.js'
import { Loading } from '../projects/project.js'

const TITLE = 'Approve sign-in'
const CRUMBS = [{ label: TITLE }]

/** A code as the person typed it: capitals, the dash where it belongs. */
export function normalCode(value: string): string {
  const letters = value.toUpperCase().replace(/[^A-Z0-9]/g, '')
  return letters.length === 8
    ? `${letters.slice(0, 4)}-${letters.slice(4)}`
    : value.trim().toUpperCase()
}

/** Asks for the code `mason login` printed. */
function CodeForm(): JSX.Element {
  const navigate = useNavigate()
  const [code, setCode] = useState('')
  const [missing, setMissing] = useState<string | undefined>()
  const submit = (event: FormEvent): void => {
    event.preventDefault()
    const value = normalCode(code)
    if (value === '') {
      setMissing('Enter the code mason login printed')
      return
    }
    void navigate(`${CLI_LOGIN_PAGE}?code=${encodeURIComponent(value)}`)
  }
  return (
    <section className="m-card" aria-label="Enter the code">
      <form
        className="m-card__body m-stack"
        name="cli-login-code"
        noValidate
        onSubmit={submit}
      >
        <TextInput
          id="cli-login-code"
          label="Code"
          help="The code mason login printed, such as ABCD-EFGH."
          value={code}
          onChange={setCode}
          mono
          verbatim
          autoComplete="one-time-code"
          maxLength={16}
          error={missing}
        />
        <div className="m-row">
          <Button type="submit" variant="primary">
            Continue
          </Button>
        </div>
      </form>
    </section>
  )
}

/** A sign-in that has ended, one way or another. */
function Ended({
  icon,
  tone,
  title,
  children,
}: {
  icon: 'check_circle' | 'block' | 'schedule'
  tone?: 'success' | 'danger'
  title: string
  children: string
}): JSX.Element {
  return (
    <section className="m-card" aria-live="polite">
      <EmptyState icon={icon} {...(tone == null ? {} : { tone })} title={title}>
        {children}
      </EmptyState>
    </section>
  )
}

/** One pending sign-in, with Approve and Deny. */
function Pending({ code }: { code: string }): JSX.Element {
  const client = useApi()
  const { session } = useShell()
  const read = useResource(cliLoginPath(code), asCliLoginInfo)
  const [busy, setBusy] = useState<'approve' | 'deny' | undefined>()
  const [failure, setFailure] = useState<string | undefined>()
  const [ended, setEnded] = useState<
    | { state: 'approved'; key: CliLoginApproved['key'] }
    | { state: 'denied' }
    | { state: 'expired' }
    | undefined
  >()
  const act = async (action: 'approve' | 'deny'): Promise<void> => {
    if (busy != null) return
    setBusy(action)
    setFailure(undefined)
    try {
      if (action === 'approve') {
        const reply = await client.post(
          `${cliLoginPath(code)}/approve`,
          asCliLoginApproved,
        )
        setEnded({ state: 'approved', key: reply.key })
      } else {
        await client.post(`${cliLoginPath(code)}/deny`, asCliLoginDenied)
        setEnded({ state: 'denied' })
      }
    } catch (error) {
      if (error instanceof ApiError && error.status === 404)
        setEnded({ state: 'expired' })
      else setFailure((error as Error).message)
    } finally {
      setBusy(undefined)
    }
  }
  const expired =
    ended?.state === 'expired' ||
    (read.error?.status === 404 && read.data == null)
  if (expired)
    return (
      <Ended icon="schedule" title="This sign-in is no longer waiting">
        {CLI_LOGIN_EXPIRED}
      </Ended>
    )
  if (ended?.state === 'approved')
    return (
      <Ended icon="check_circle" tone="success" title="Signed in">
        {`The mason CLI has its key, “${ended.key.name}”, with the ${ended.key.role} role. You can close this page.`}
      </Ended>
    )
  if (ended?.state === 'denied')
    return (
      <Ended icon="block" tone="danger" title="Sign-in denied">
        The mason CLI was not signed in. You can close this page.
      </Ended>
    )
  const data = read.data
  if (data == null)
    return read.error != null ? (
      <section className="m-card" aria-live="polite">
        <EmptyState
          icon="error"
          tone="danger"
          title="The sign-in could not be read"
          actions={
            <Button variant="primary" onClick={read.reload}>
              Try again
            </Button>
          }
        >
          {read.error.message}
        </EmptyState>
      </section>
    ) : (
      <Loading label="Reading the sign-in" />
    )
  return (
    <section className="m-card" aria-label="The sign-in">
      <div className="m-card__body m-stack">
        <p>
          Approve only a sign-in you started yourself: approving gives this
          mason CLI a key that acts as you.
        </p>
        <dl className="m-kv">
          <dt>Code</dt>
          <dd className="m-mono">{code}</dd>
          <dt>Client</dt>
          <dd className="m-mono">{data.client}</dd>
          <dt>Address</dt>
          <dd className="m-mono">{data.address}</dd>
          <dt>Expires</dt>
          <dd>{absoluteTime(data.expiresAt, Date.now())}</dd>
        </dl>
        {failure != null && <FormError>{failure}</FormError>}
        {!data.canApprove && <p>{cliLoginRoleRefusal(session.role)}.</p>}
        <div className="m-row">
          {data.canApprove && (
            <Button
              variant="primary"
              busy={busy === 'approve'}
              onClick={() => void act('approve')}
            >
              Approve
            </Button>
          )}
          <Button
            variant="danger"
            busy={busy === 'deny'}
            onClick={() => void act('deny')}
          >
            Deny
          </Button>
        </div>
      </div>
    </section>
  )
}

/** `/cli/login`, with `?code=` or asking for it. */
export function CliLoginPage(): JSX.Element {
  const code = new URLSearchParams(useLocation().search).get('code')
  const value = code == null ? '' : normalCode(code)
  return (
    <Page
      crumbs={CRUMBS}
      title={TITLE}
      description="A mason CLI asks to sign in as you."
    >
      {value === '' ? <CodeForm /> : <Pending key={value} code={value} />}
    </Page>
  )
}
