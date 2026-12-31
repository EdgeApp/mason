// Settings → Apple ID for Xcode downloads (screen-10-settings,
// screen-10b-settings-more): the Apple ID session in its three states —
// signed out (Apple ID and password), waiting for Apple's two-factor code
// (Send a new code once it expired, or Sign in again), signed in (Sign in
// again reveals the form with the Apple ID filled in) —
// with Apple's notice as a warning, and each team's signing: being set up,
// failed, not set up (Set up) or set up with its key and certificate, and
// Check signing again for a chosen team. Forms need apple.change. One state's
// form gives way to the next's, and the notice, the failures and the parts
// that come and go grow in and collapse.
import {
  useEffect,
  useState,
  type FormEvent,
  type JSX,
  type ReactNode,
} from 'react'
import {
  APPLE_SIGNING_PATH,
  asAppleSigning,
  type AppleSigning,
} from '../../../../shared/api/admin.js'
import {
  APPLE_SESSION_CODE_PATH,
  APPLE_SESSION_PATH,
  APPLE_SESSION_RESEND_PATH,
  APPLE_SETUP_PATH,
  appleTeamConnectionPath,
  asAppleSession,
  asAppleSetupResult,
  asAppleTeamConnection,
  type AppleSession,
} from '../../../../shared/api/settings.js'
import { useApi } from '../../../api/context.js'
import { useResource } from '../../../hooks/useResource.js'
import { Banner } from '../../../ui/Banner.js'
import { Button } from '../../../ui/Button.js'
import {
  FormError,
  PasswordInput,
  SelectInput,
  TextInput,
} from '../../../ui/Field.js'
import { Resize, Reveal } from '../../../ui/Grow.js'
import { Icon } from '../../../ui/Icon.js'
import { StatusPill } from '../../../ui/StatusPill.js'
import { useToast } from '../../../ui/Toast.js'
import {
  bringIntoView,
  HeaderPill,
  readState,
  SwapText,
} from '../nodes/parts.js'
import {
  day,
  Failure,
  Read,
  SettingsCard,
  useActions,
  type Actions,
} from './parts.js'

/** Why a session answer is not a success, if it is not. */
const refusal = (session: AppleSession): string | undefined =>
  session.state === 'failed' || session.state === 'expired'
    ? (session.error ?? session.notice ?? 'Apple refused the sign-in.')
    : undefined

/**
 * A form's inline error, growing in and out: it takes focus, and shows whole
 * once it has grown. The card's forms share the one ref: a failure that
 * collapses lets go of it only while it still holds its own element, not one
 * that has failed since.
 */
function RevealedFailure({
  actions,
  name,
}: {
  actions: Actions
  name: string
}): JSX.Element {
  const message = actions.failed(name)
  const { error } = actions
  const hold = (own: HTMLParagraphElement): (() => void) => {
    error.current = own
    return () => {
      if (error.current === own) error.current = null
    }
  }
  return (
    <Reveal open={message != null} reach>
      {message != null && (
        <div onFocus={(event) => bringIntoView(event.target)}>
          <FormError ref={hold}>{message}</FormError>
        </div>
      )}
    </Reveal>
  )
}

/** The Apple ID and password; signed in, the Apple ID is filled in. */
function SignInForm({
  appleId,
  actions,
  done,
}: {
  appleId: string | undefined
  actions: Actions
  done: () => void
}): JSX.Element {
  const client = useApi()
  const toast = useToast()
  const [id, setId] = useState(appleId ?? '')
  const [password, setPassword] = useState('')
  const [errors, setErrors] = useState<{ id?: string; password?: string }>({})
  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault()
    const wrong = {
      ...(/^\S+@\S+$/.test(id.trim())
        ? {}
        : { id: 'Enter the Apple ID’s email address.' }),
      ...(password === '' ? { password: 'Enter the password.' } : {}),
    }
    setErrors(wrong)
    if (Object.keys(wrong).length > 0) return
    let answer: AppleSession | undefined
    const ok = await actions.run('signIn', async () => {
      answer = await client.post(APPLE_SESSION_PATH, asAppleSession, {
        body: { appleId: id.trim(), password },
      })
      const refused = refusal(answer)
      if (refused != null) throw new Error(refused)
    })
    if (!ok || answer == null) return
    setPassword('')
    toast({
      text:
        answer.state === 'needsCode'
          ? 'Apple sent a code'
          : `Signed in as ${answer.appleId ?? id.trim()}`,
      icon: 'lock',
    })
    done()
  }
  return (
    <form
      className="m-stack m-settings__narrowform"
      aria-label="Sign in to the Apple ID"
      noValidate
      onSubmit={(event) => void submit(event)}
    >
      <TextInput
        label="Apple ID"
        type="email"
        value={id}
        onChange={setId}
        error={errors.id}
        autoComplete="username"
        mono
        verbatim
        required
      />
      <PasswordInput
        label="Password"
        value={password}
        onChange={setPassword}
        error={errors.password}
        autoComplete="current-password"
        required
      />
      <RevealedFailure actions={actions} name="signIn" />
      <div className="m-form__actions">
        <Button
          variant="primary"
          type="submit"
          icon="login"
          busy={actions.busy === 'signIn'}
        >
          Sign in
        </Button>
      </div>
    </form>
  )
}

/** Apple's six-digit code, sent to the devices of the Apple ID. */
function CodeForm({
  actions,
  done,
}: {
  actions: Actions
  done: () => void
}): JSX.Element {
  const client = useApi()
  const toast = useToast()
  const [code, setCode] = useState('')
  const [error, setError] = useState<string | undefined>()
  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault()
    if (!/^[0-9]{6}$/.test(code.trim())) {
      setError('Enter the six-digit code.')
      return
    }
    setError(undefined)
    let answer: AppleSession | undefined
    const ok = await actions.run('code', async () => {
      answer = await client.post(APPLE_SESSION_CODE_PATH, asAppleSession, {
        body: { code: code.trim() },
      })
      const refused = refusal(answer)
      if (refused != null) throw new Error(refused)
    })
    if (!ok || answer == null) return
    toast({
      text: `Signed in as ${answer.appleId ?? 'the Apple ID'}`,
      icon: 'check_circle',
    })
    done()
  }
  return (
    <form
      className="m-stack"
      aria-label="Send the two-factor code"
      noValidate
      onSubmit={(event) => void submit(event)}
    >
      <div className="m-row m-settings__codeform">
        <TextInput
          label="Two-factor code"
          value={code}
          onChange={setCode}
          error={error}
          inputMode="numeric"
          autoComplete="one-time-code"
          pattern="[0-9]{6}"
          maxLength={6}
          code
          required
        />
        <Button
          variant="primary"
          type="submit"
          icon="lock"
          busy={actions.busy === 'code'}
        >
          Send code to the master
        </Button>
      </div>
      <RevealedFailure actions={actions} name="code" />
    </form>
  )
}

/**
 * Sign in again: reveals the sign-in form with the Apple ID filled in.
 * `children` are the actions in its row, before it; `notes` sit between the
 * row and the form.
 */
function SignInAgain({
  appleId,
  actions,
  done,
  variant,
  children,
  notes,
}: {
  appleId: string | undefined
  actions: Actions
  done: () => void
  variant: 'secondary' | 'plain'
  children?: ReactNode
  notes?: ReactNode
}): JSX.Element {
  const [again, setAgain] = useState(false)
  return (
    <>
      <div className="m-row">
        {children}
        <Button
          variant={variant}
          icon="login"
          aria-expanded={again}
          onClick={() => setAgain((was) => !was)}
        >
          Sign in again
        </Button>
      </div>
      {notes}
      <Reveal open={again} reach>
        {again && (
          <SignInForm
            appleId={appleId}
            actions={actions}
            done={() => {
              setAgain(false)
              done()
            }}
          />
        )}
      </Reveal>
    </>
  )
}

/**
 * While Apple waits for a code: a new code once the last one expired or never
 * came (Apple sends one only for a new sign-in, so the master signs the stored
 * Apple ID in again), or a sign-in with another Apple ID or password.
 */
function NewCode({
  appleId,
  actions,
  done,
  sent,
}: {
  appleId: string | undefined
  actions: Actions
  done: () => void
  /** Apple sent a new code: the old one in the code field is void. */
  sent: () => void
}): JSX.Element {
  const client = useApi()
  const toast = useToast()
  const resend = async (): Promise<void> => {
    let answer: AppleSession | undefined
    const ok = await actions.run('resend', async () => {
      answer = await client.post(APPLE_SESSION_RESEND_PATH, asAppleSession, {
        body: {},
      })
      const refused = refusal(answer)
      if (refused != null) throw new Error(refused)
    })
    // Refused, the master may no longer wait for a code: Apple refused the
    // new sign-in (its refusal is then in the card's notice), or the master
    // was signed in or out elsewhere. The card reads its state again; while
    // it still waits for a code, the error stays under the button.
    if (!ok || answer == null) {
      done()
      return
    }
    sent()
    toast({
      text:
        answer.state === 'needsCode'
          ? 'Apple sent a new code'
          : `Signed in as ${answer.appleId ?? 'the Apple ID'}`,
      icon: 'lock',
    })
    done()
  }
  return (
    <div className="m-stack">
      <p className="m-t-subhead m-secondary">
        A code lasts about ten minutes. Send a new code signs the Apple ID in
        again with the password the master keeps, and Apple sends another.
      </p>
      <SignInAgain
        appleId={appleId}
        actions={actions}
        done={done}
        variant="plain"
        notes={<RevealedFailure actions={actions} name="resend" />}
      >
        <Button
          variant="secondary"
          icon="refresh"
          busy={actions.busy === 'resend'}
          onClick={() => void resend()}
        >
          Send a new code
        </Button>
      </SignInAgain>
    </div>
  )
}

/**
 * Teams disconnected from this master that no list above shows, each with
 * Connect: connecting needs only the team's stored key, so they are shown
 * whether or not the Apple ID is signed in.
 */
function DisconnectedTeams({
  signing,
  shown,
  change,
  done,
}: {
  signing: AppleSigning
  /** Teams another list already shows. */
  shown: string[]
  change: boolean
  done: () => void
}): JSX.Element | null {
  const client = useApi()
  const toast = useToast()
  const actions = useActions()
  const teams = signing.disconnected.filter((team) => !shown.includes(team))
  if (teams.length === 0) return null
  const connect = async (team: string, label: string): Promise<void> => {
    await actions.run(`connection-${team}`, async () => {
      await client.post(appleTeamConnectionPath(team), asAppleTeamConnection, {
        body: { connected: true },
      })
      toast({ text: `${label} connected`, icon: 'check_circle' })
    })
    done()
  }
  return (
    <ul
      className="m-list m-settings__teams"
      aria-label="Teams disconnected from this master"
    >
      {teams.map((team) => {
        const label = signing.disconnectedLabels?.[team] ?? team
        return (
          <li
            key={team}
            className="m-list__row m-settings__team"
            data-team={team}
          >
            <StatusPill status="disconnected" />
            <span className="m-list__main">
              <span className="m-t-headline">{label}</span>
              <span className="m-list__sub">
                {`Mason does not use ${label}: no device is registered with it, nothing is made at Apple for it, and its app IDs do not sign. Connect it to use it again.`}
              </span>
            </span>
            {change && (
              <span className="m-list__end">
                <Button
                  variant="secondary"
                  size="sm"
                  icon="link"
                  busy={actions.busy === `connection-${team}`}
                  onClick={() => void connect(team, label)}
                >
                  Connect {label}
                </Button>
              </span>
            )}
          </li>
        )
      })}
    </ul>
  )
}

/** Each team's signing, and checking it again. */
function Signing({
  signing,
  change,
  done,
}: {
  signing: AppleSigning
  change: boolean
  done: () => void
}): JSX.Element | null {
  const client = useApi()
  const toast = useToast()
  const actions = useActions()
  const setup = signing.setup
  // A team App Store Connect lists first: another's check can only fail.
  const settable = setup?.teams.filter((entry) => entry.connect !== false)
  const [team, setTeam] = useState(
    settable?.[0]?.id ?? setup?.teams[0]?.id ?? '',
  )
  if (setup == null) return null
  const check = async (id: string): Promise<void> => {
    await actions.run(`setup-${id}`, async () => {
      const answer = await client.post(APPLE_SETUP_PATH, asAppleSetupResult, {
        body: { team: id },
      })
      toast({
        text: `Signing checked for ${answer.team.name}`,
        icon: 'check_circle',
      })
    })
    // A failed check may have ended the session or left a notice: read it again either way.
    done()
  }
  const connect = async (
    entry: { id: string; name: string },
    connected: boolean,
  ): Promise<void> => {
    await actions.run(`connection-${entry.id}`, async () => {
      await client.post(
        appleTeamConnectionPath(entry.id),
        asAppleTeamConnection,
        { body: { connected } },
      )
      toast({
        text: `${entry.name} ${connected ? 'connected' : 'disconnected'}`,
        icon: connected ? 'check_circle' : 'block',
      })
    })
    done()
  }
  const configured = new Map(setup.configured.map((entry) => [entry.id, entry]))
  // The Apple ID's teams, then any set up before that it no longer lists.
  const teams = [
    ...setup.teams,
    ...setup.configured.filter(
      (entry) => !setup.teams.some((listed) => listed.id === entry.id),
    ),
  ]
  const listed = signing.failures['']
  const chosen = setup.teams.some((entry) => entry.id === team)
    ? team
    : (settable?.[0]?.id ?? setup.teams[0]?.id ?? '')
  return (
    <div className="m-stack m-settings__signing">
      <h3 className="m-t-headline">
        <Icon name="key" /> Signing for a team
      </h3>
      {setup.error != null && <FormError>{setup.error}</FormError>}
      {listed != null && <FormError>{listed}</FormError>}
      {teams.length > 0 && (
        <ul className="m-list m-settings__teams">
          {teams.map((entry) => {
            const done = configured.get(entry.id)
            const failure = signing.failures[entry.id]
            const settingUp = signing.settingUp.includes(entry.id)
            const disconnected = signing.disconnected.includes(entry.id)
            // App Store Connect does not list it to the Apple ID: setting it up can only fail.
            const unlisted =
              'connect' in entry && entry.connect === false && done == null
            const setUp = !disconnected &&
              !settingUp &&
              !unlisted &&
              (failure != null || done == null) && (
                <Button
                  variant="secondary"
                  size="sm"
                  icon="key"
                  busy={actions.busy === `setup-${entry.id}`}
                  onClick={() => void check(entry.id)}
                >
                  Set up {entry.name}
                </Button>
              )
            // A team this master uses can be disconnected, and connected again.
            const connection = (disconnected ||
              done != null ||
              failure != null) && (
              <Button
                variant={disconnected ? 'secondary' : 'plain'}
                size="sm"
                icon={disconnected ? 'link' : 'block'}
                busy={actions.busy === `connection-${entry.id}`}
                onClick={() => void connect(entry, disconnected)}
              >
                {disconnected ? 'Connect' : 'Disconnect'} {entry.name}
              </Button>
            )
            const button = change && (setUp || connection) && (
              <span className="m-list__end">
                {setUp}
                {connection}
              </span>
            )
            const label = `${entry.name} (${entry.id})`
            return (
              <li
                key={entry.id}
                className="m-list__row m-settings__team"
                data-team={entry.id}
              >
                {disconnected ? (
                  <StatusPill status="disconnected" />
                ) : settingUp ? (
                  <StatusPill status="setting_up" />
                ) : failure != null ? (
                  <StatusPill status="failed" />
                ) : done == null ? (
                  <StatusPill status="not_set_up" />
                ) : (
                  <StatusPill status="ready" label="Set up" />
                )}
                <span className="m-list__main">
                  <span className="m-t-headline">
                    {entry.name}{' '}
                    <span className="m-t-mono-sm m-secondary">{entry.id}</span>
                  </span>
                  <span className="m-list__sub">
                    {disconnected
                      ? `Mason does not use ${label}: no device is registered with it, nothing is made at Apple for it, and its app IDs do not sign. Connect it to use it again.`
                      : settingUp
                        ? `Setting signing up for ${label}…`
                        : failure != null
                          ? failure
                          : unlisted
                            ? `App Store Connect does not list ${label} to this Apple ID: add the Apple ID to the team in App Store Connect’s Users and Access, then check signing again.`
                            : done == null
                              ? `Signing is not set up for ${label}.`
                              : `Signing is set up for ${label}: App Store Connect API key ${setup.keyName} (${done.keyId}), ${
                                  done.certificate == null
                                    ? 'no distribution certificate yet'
                                    : `${done.certificate.name}, expires ${day(done.certificate.expiresAt)}`
                                }.`}
                  </span>
                </span>
                {button}
              </li>
            )
          })}
        </ul>
      )}
      <DisconnectedTeams
        signing={signing}
        shown={teams.map((entry) => entry.id)}
        change={change}
        done={done}
      />
      <p className="m-t-subhead m-secondary">
        When the Apple ID signs in, Mason sets up its team by itself: it makes
        the team’s App Store Connect API key{' '}
        <span className="m-t-mono-sm">{setup.keyName}</span> and its
        distribution certificate, and keeps them. With several teams, it sets up
        by itself the only one App Store Connect lists, and those this master
        already uses, with a stored key or an app ID assigned to them; set up
        another here. Checking again asks Apple about a team’s key and
        certificate and replaces only one that is gone; nothing that still works
        is revoked.
      </p>
      {setup.teams.length === 0 ? (
        <p className="m-t-callout">
          This Apple ID belongs to no developer team.
        </p>
      ) : (
        change && (
          <form
            className="m-row m-settings__checkform"
            aria-label="Check signing again"
            onSubmit={(event) => {
              event.preventDefault()
              void check(chosen)
            }}
          >
            <SelectInput
              label="Team"
              value={chosen}
              onChange={setTeam}
              options={setup.teams.map((entry) => ({
                value: entry.id,
                label: `${entry.name} (${entry.id})`,
              }))}
            />
            <Button
              variant="secondary"
              type="submit"
              icon="refresh"
              busy={actions.busy === `setup-${chosen}`}
            >
              Check signing again
            </Button>
          </form>
        )
      )}
      {teams.map((entry) => (
        <Failure key={entry.id} actions={actions} name={`setup-${entry.id}`} />
      ))}
    </div>
  )
}

/** What the card shows of the session, and its forms. */
function AppleBody({
  signing,
  change,
  done,
}: {
  signing: AppleSigning
  change: boolean
  done: () => void
}): JSX.Element {
  const actions = useActions()
  // Each new code Apple sends starts the code field empty.
  const [codes, setCodes] = useState(0)
  const failures = Object.values(signing.failures)
  const signedIn = signing.signedIn && signing.setup != null
  const who = signing.appleId ?? 'the Apple ID'
  return (
    <div className="m-card__body m-stack">
      <SwapText
        text={`${signing.signedIn} ${signing.needsCode} ${who}`}
        className="m-t-callout m-settings__status"
      >
        {signing.signedIn ? (
          <>
            Signed in as <strong>{who}</strong>.
          </>
        ) : signing.needsCode ? (
          <>
            Not signed in. Apple sent a six-digit code to the devices of{' '}
            <strong>{who}</strong>.
          </>
        ) : (
          'Not signed in.'
        )}
      </SwapText>
      <Reveal open={signing.notice != null}>
        {signing.notice != null && (
          <Banner
            tone="warning"
            compact
            title={<SwapText text={signing.notice} />}
          />
        )}
      </Reveal>
      {change && (
        <Resize>
          <div
            className="m-swap"
            key={
              signing.needsCode ? 'code' : signing.signedIn ? 'in' : 'signIn'
            }
          >
            {signing.needsCode ? (
              <>
                <CodeForm key={codes} actions={actions} done={done} />
                <NewCode
                  appleId={signing.appleId}
                  actions={actions}
                  done={done}
                  sent={() => setCodes((was) => was + 1)}
                />
              </>
            ) : signing.signedIn ? (
              <SignInAgain
                appleId={signing.appleId}
                actions={actions}
                done={done}
                variant="secondary"
              />
            ) : (
              <SignInForm
                appleId={signing.appleId}
                actions={actions}
                done={done}
              />
            )}
          </div>
        </Resize>
      )}
      <Reveal open={signedIn} reach>
        {signedIn && <Signing signing={signing} change={change} done={done} />}
      </Reveal>
      {/* Signed out, a team whose setup failed is still shown, and a
          disconnected team can still be connected. */}
      <Reveal
        open={
          !signedIn && (failures.length > 0 || signing.disconnected.length > 0)
        }
        reach
      >
        <div className="m-stack">
          {failures.map((failure) => (
            <div key={failure} className="m-callout m-settings__notice">
              <Icon name="error" />
              <span>{failure}</span>
            </div>
          ))}
          <DisconnectedTeams
            signing={signing}
            shown={[]}
            change={change}
            done={done}
          />
        </div>
      </Reveal>
    </div>
  )
}

/** The card: its state in the header, then the session and signing. */
export function AppleCard({ change }: { change: boolean }): JSX.Element {
  const read = useResource(APPLE_SIGNING_PATH, asAppleSigning)
  const data = read.data
  // While a team is being set up, its outcome (or the session ending) shows
  // within seconds: each read is followed, 3 s after it ends, by the next.
  const settingUp = (data?.settingUp.length ?? 0) > 0
  const { reload, loading } = read
  useEffect(() => {
    if (!settingUp || loading) return
    const timer = setTimeout(reload, 3000)
    return (): void => {
      clearTimeout(timer)
    }
  }, [settingUp, loading, reload])
  return (
    <SettingsCard
      id="apple-session"
      icon="key"
      title="Apple ID for Xcode downloads"
      actions={
        <HeaderPill
          status={
            data == null
              ? undefined
              : data.needsCode
                ? 'needs_code'
                : data.signedIn
                  ? 'signed_in'
                  : 'signed_out'
          }
        />
      }
    >
      <Resize>
        <div className="m-swap" key={readState(read)}>
          <Read read={read} what="The Apple ID">
            {(signing) => (
              <AppleBody signing={signing} change={change} done={read.reload} />
            )}
          </Read>
        </div>
      </Resize>
    </SettingsCard>
  )
}
