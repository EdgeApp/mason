// Pop-up notifications on Your account, on the master, for a viewer who may
// read the budget they are about: this browser's own, turned on and off
// here. The key is read and the worker registered as the card is shown, so
// a certificate problem is known before a press, and a press goes straight
// to the browser's question.
import { useCallback, useEffect, useRef, useState, type JSX } from 'react'
import { useApi } from '../../api/context.js'
import { useShell } from '../../layout/ShellContext.js'
import {
  CertificateError,
  isOn,
  preparePush,
  pushSupported,
  renew,
  turnOff,
  turnOn,
  type PushReady,
} from '../../push/pushClient.js'
import { Button } from '../../ui/Button.js'
import { FormError } from '../../ui/Field.js'
import { KeyedGroup, Resize, Reveal } from '../../ui/Grow.js'
import { SkeletonText } from '../../ui/Skeleton.js'
import { CardHeader } from './CardHeader.js'

type PopUpState =
  | { kind: 'checking' | 'blocked' | 'certificate' | 'unsupported' }
  /** The key could not be read, or the worker not registered. */
  | { kind: 'failed'; reason: string }
  | { kind: 'off' | 'on'; ready: PushReady }

/** An iPhone or iPad, which offers push only to a site on its Home Screen. */
const onIosDevice = (): boolean =>
  /iPhone|iPad/.test(navigator.userAgent) ||
  // An iPad asking for desktop sites says it is a Mac; no Mac has a touch screen.
  (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1)

/** The states that only say something: no button would help. */
const words = {
  blocked:
    'This browser blocks notifications from Mason. Allow them in its settings for this site.',
  certificate: (
    <>
      Pop-ups need a certificate this browser trusts, and this master’s is not.
      An administrator can give the master one with{' '}
      <span className="m-account__option">--web-cert</span> and{' '}
      <span className="m-account__option">--web-key</span>.
    </>
  ),
}
const unsupported = (): string =>
  onIosDevice()
    ? 'On an iPhone or iPad, add Mason to the Home Screen and open it from there.'
    : 'This browser cannot show pop-ups from Mason.'

export function PopUpsCard(): JSX.Element {
  const client = useApi()
  const { session } = useShell()
  const [state, setState] = useState<PopUpState>({ kind: 'checking' })
  const [busy, setBusy] = useState(false)
  /** The question was closed without an answer. */
  const [unanswered, setUnanswered] = useState(false)
  const [failure, setFailure] = useState<string | undefined>()
  /** A press or a look is under way: a change of the permission waits for the next one. */
  const working = useRef(false)
  /** The permission the state was found under. */
  const seen = useRef<NotificationPermission | undefined>(undefined)

  const find = useCallback(async (): Promise<PopUpState> => {
    if (!pushSupported()) return { kind: 'unsupported' }
    try {
      const [ready] = await Promise.all([
        preparePush(client),
        renew(client, session),
      ])
      const on = await isOn(client, ready, session.accountId)
      if (Notification.permission === 'denied') return { kind: 'blocked' }
      return { kind: on ? 'on' : 'off', ready }
    } catch (error) {
      if (error instanceof CertificateError) return { kind: 'certificate' }
      return { kind: 'failed', reason: (error as Error).message }
    }
  }, [client, session])

  /** Runs what a press or a look does, one at a time, and shows where it ends. */
  const run = useCallback(
    async (work: () => Promise<PopUpState | undefined>): Promise<void> => {
      if (working.current) return
      working.current = true
      setBusy(true)
      setUnanswered(false)
      setFailure(undefined)
      try {
        const next = await work()
        if (next != null) setState(next)
      } catch (error) {
        setFailure((error as Error).message)
      } finally {
        if (pushSupported()) seen.current = Notification.permission
        working.current = false
        setBusy(false)
      }
    },
    [],
  )

  useEffect(() => {
    void run(find)
  }, [run, find])

  // The permission may change in the browser's own settings meanwhile.
  useEffect(() => {
    if (!pushSupported()) return undefined
    const look = (): void => {
      if (seen.current != null && Notification.permission !== seen.current)
        void run(find)
    }
    let status: PermissionStatus | undefined
    let gone = false
    navigator.permissions?.query({ name: 'notifications' }).then(
      (found) => {
        if (gone) return
        status = found
        status.addEventListener('change', look)
      },
      () => undefined,
    )
    window.addEventListener('focus', look)
    return (): void => {
      gone = true
      status?.removeEventListener('change', look)
      window.removeEventListener('focus', look)
    }
  }, [run, find])

  const pressOn = (ready: PushReady): void => {
    if (working.current) return
    // The browser asks only from the press itself: nothing is awaited first.
    const asked = Notification.requestPermission()
    void run(async () => {
      const answer = await asked
      if (answer === 'denied') return { kind: 'blocked' }
      if (answer !== 'granted') {
        setUnanswered(true)
        return undefined
      }
      await turnOn(client, ready, session.accountId)
      return { kind: 'on', ready }
    })
  }
  const pressOff = (ready: PushReady): void =>
    void run(async () => {
      await turnOff(client, ready)
      return { kind: 'off', ready }
    })

  /** What the state says and offers. */
  const body = (): JSX.Element => {
    switch (state.kind) {
      case 'checking':
        return <SkeletonText lines={2} label="Checking this browser" />
      case 'failed':
        return (
          <>
            <Resize>
              <div className="m-swap" key={state.reason}>
                <FormError>{state.reason}</FormError>
              </div>
            </Resize>
            <div>
              <Button
                variant="secondary"
                size="sm"
                icon="refresh"
                data-action="popups"
                busy={busy}
                onClick={() => void run(find)}
              >
                Retry
              </Button>
            </div>
          </>
        )
      case 'off':
      case 'on': {
        const { kind, ready } = state
        return (
          <>
            <span className="m-t-callout">
              {kind === 'on'
                ? 'On in this browser.'
                : 'Your computer can show Mason’s cloud budget warnings, even with Mason’s window closed.'}
            </span>
            <div>
              <Button
                variant="secondary"
                data-action="popups"
                busy={busy}
                onClick={() => (kind === 'on' ? pressOff : pressOn)(ready)}
              >
                {kind === 'on' ? 'Turn off' : 'Turn on pop-ups'}
              </Button>
            </div>
          </>
        )
      }
      default:
        // Takes the focus a pressed button leaves behind.
        return (
          <span className="m-t-callout" data-action="popups" tabIndex={-1}>
            {state.kind === 'unsupported' ? unsupported() : words[state.kind]}
          </span>
        )
    }
  }
  return (
    <section className="m-card" aria-labelledby="account-popups">
      <CardHeader
        id="account-popups"
        icon="notifications"
        title="Pop-up notifications"
      />
      <div className="m-card__body m-stack">
        <KeyedGroup id={state.kind} className="m-stack">
          {body()}
        </KeyedGroup>
        <Reveal open={unanswered}>
          <p className="m-field__help" role="status">
            The browser was not allowed to show them yet.
          </p>
        </Reveal>
        <Reveal open={failure != null}>
          <FormError>{failure}</FormError>
        </Reveal>
        <Reveal open={state.kind === 'off' || state.kind === 'on'}>
          <p className="m-field__help">
            Shown at 80%, 95% and 100% of the month’s budget, and at 50% in its
            first ten days. The browser must be running, and Chrome on a Mac
            needs a window open. If none shows, check the computer’s own
            notification settings.
          </p>
        </Reveal>
      </div>
    </section>
  )
}
