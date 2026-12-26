import assert from 'node:assert/strict'
import {
  act,
  cleanup,
  createEvent,
  fireEvent,
  render,
  screen,
} from '@testing-library/react'
import { userEvent } from '@testing-library/user-event'
import { afterEach, beforeEach, describe, it } from 'mocha'
import { clientParameters } from '../../../auth/passwordProtocol.js'
import { absoluteTime, tryAgainAt, zoneName } from '../../../shared/format.js'
import { safeReturn } from '../../../shared/routes.js'
import { FLOW_META, type SignInFlow } from '../../../shared/api/index.js'
import { ApiClient, ApiError } from '../../api/client.js'
import { App } from '../../main.js'
import {
  fakeHasher,
  fakeNode,
  nodeInfo,
  renderApp,
  until,
  where,
  type Reply,
} from '../../test/render.js'
import { workerHasher, type HashWorker } from '../../workers/hasher.js'
import type { HashRequest, HashResponse } from '../../workers/password.js'
import { FlowPage, readFlow } from './Flow.js'
import { welcome } from './Invite.js'
import { codeProblem } from './Setup.js'
import { refusal, unavailable } from './SignedOut.js'
import { providerHref, shortly } from './SignIn.js'

const PARAMETERS = clientParameters('ab'.repeat(16))

/** A reply that records the JSON body it was sent. */
function recording(
  bodies: unknown[],
  status: number,
  body: unknown,
): (url: string, init: RequestInit) => Response {
  return (_url, init) => {
    bodies.push(JSON.parse(String(init.body)))
    return new Response(JSON.stringify(body), { status })
  }
}

const heading = async (name: string): Promise<HTMLElement> =>
  await screen.findByRole('heading', { level: 1, name })

/** Types into a field found by its label. */
async function fill(label: string | RegExp, text: string): Promise<void> {
  const field = screen.getByLabelText(label)
  await userEvent.clear(field)
  if (text !== '') await userEvent.type(field, text)
}

const press = async (name: string | RegExp): Promise<void> => {
  await userEvent.click(screen.getByRole('button', { name }))
}

afterEach(() => {
  cleanup()
  document.head.innerHTML = ''
})

describe('Sign in', () => {
  it('hashes the password in the worker and signs in on the master, then leaves with a full load', async () => {
    const bodies: unknown[] = []
    // The real hasher, talking to a worker that answers as the bundle's does.
    const seen: HashRequest[] = []
    const worker: HashWorker = {
      onmessage: null,
      postMessage(message) {
        seen.push(message)
        const reply: HashResponse = { clientHash: 'cd'.repeat(32) }
        setTimeout(() => worker.onmessage?.({ data: reply }))
      },
    }
    const app = renderApp({
      path: '/sign-in',
      hasher: workerHasher(() => worker),
      replies: {
        'POST /api/v2/session/parameters': recording(bodies, 200, PARAMETERS),
        'POST /api/v2/session': recording(bodies, 200, {
          name: 'Paul Puey',
          role: 'admin',
          csrf: 'proof',
        }),
      },
    })
    await heading('Sign in')
    assert.equal(document.title, 'Sign in · Mason')
    // No providers: no divider, no provider buttons.
    assert.equal(screen.queryByText('or with a username or email'), null)
    screen.getByText(
      'Mason hashes your password in this browser before sending it.',
    )
    await fill('Username or email', ' paul ')
    await fill('Password', 'Correct-Horse-9')
    await press('Sign in')
    await until(() => app.left.length > 0, 'the sign-in')
    assert.deepEqual(app.left, ['/'])
    assert.deepEqual(bodies, [
      { identifier: 'paul' },
      { identifier: 'paul', clientHash: 'cd'.repeat(32) },
    ])
    assert.deepEqual(seen, [
      { kind: 'hash', password: 'Correct-Horse-9', parameters: PARAMETERS },
    ])
  })

  it('asks for what is missing before asking the node', async () => {
    const app = renderApp({ path: '/sign-in', replies: {} })
    await heading('Sign in')
    await press('Sign in')
    screen.getByText('Enter your username or email')
    screen.getByText('Enter your password')
    // Focus moves to the first field to fix.
    assert.equal(
      document.activeElement,
      screen.getByLabelText('Username or email'),
    )
    assert.equal(
      screen.getByLabelText('Password').getAttribute('aria-invalid'),
      'true',
    )
    assert.deepEqual(app.node.requests, [])
  })

  it('says when a locked sign-in may try again, in the design language’s time, and focuses it', async () => {
    const retryAt = Date.now() + 5 * 60_000
    const hasher = fakeHasher()
    renderApp({
      path: '/sign-in',
      hasher,
      replies: {
        'POST /api/v2/session/parameters': PARAMETERS,
        'POST /api/v2/session': {
          status: 429,
          body: { error: 'The username or password is wrong', retryAt },
        },
      },
    })
    await heading('Sign in')
    await fill('Username or email', 'paul')
    await fill('Password', 'Wrong-Horse-9')
    await press('Sign in')
    const alert = await screen.findByText(
      `The username or password is wrong. ${tryAgainAt(retryAt, Date.now())}.`,
    )
    await until(
      () => document.activeElement === alert.closest('p'),
      'focus on the error',
    )
    assert.deepEqual(hasher.calls, [`hash Wrong-Horse-9 ${'ab'.repeat(16)}`])
    // The button is pressable again, and the typed values stay.
    assert.equal(
      screen.getByRole('button', { name: 'Sign in' }).getAttribute('aria-busy'),
      null,
    )
    assert.equal(
      (screen.getByLabelText('Username or email') as HTMLInputElement).value,
      'paul',
    )
  })

  it('shows and hides the typed password', async () => {
    renderApp({ path: '/sign-in', replies: {} })
    await heading('Sign in')
    const field = screen.getByLabelText('Password')
    assert.equal(field.getAttribute('type'), 'password')
    assert.equal(field.getAttribute('autocomplete'), 'current-password')
    // One name, its pressed state saying whether the password shows.
    const reveal = screen.getByRole('button', { name: 'Show password' })
    assert.equal(reveal.getAttribute('aria-pressed'), 'false')
    await press('Show password')
    assert.equal(field.getAttribute('type'), 'text')
    assert.equal(reveal.getAttribute('aria-pressed'), 'true')
    assert.match(reveal.className, /m-reveal/)
    await press('Show password')
    assert.equal(field.getAttribute('type'), 'password')
    assert.equal(reveal.getAttribute('aria-pressed'), 'false')
  })

  it('offers the master’s providers at its public origin, then the password', async () => {
    renderApp({
      path: '/sign-in',
      node: nodeInfo('master', {
        masterOrigin: 'https://mason.example.test',
        signIn: {
          password: true,
          providers: [{ id: 'teamstation', name: 'TeamStation' }],
        },
      }),
      replies: {},
    })
    await heading('Sign in')
    assert.equal(
      screen
        .getByRole('link', { name: 'Sign in with TeamStation' })
        .getAttribute('href'),
      'https://mason.example.test/auth/start/teamstation?return=%2F',
    )
    screen.getByText('or with a username or email')
  })

  it('signs in on the host through its own session, back to the page that sent the browser', async () => {
    const app = renderApp({
      path: '/auth/login?return=%2Fapps%2F3',
      node: nodeInfo('host', {
        signIn: { password: true, providers: [{ id: 'gh', name: 'GitHub' }] },
      }),
      replies: {
        'POST /api/v2/session/parameters': PARAMETERS,
        'POST /api/v2/session': { name: 'Tess', role: 'tester', csrf: 'p' },
      },
    })
    await heading('Sign in')
    assert.equal(
      screen
        .getByRole('link', { name: 'Sign in with GitHub' })
        .getAttribute('href'),
      '/auth/start/gh?return=%2Fapps%2F3',
    )
    await fill('Username or email', 'tess')
    await fill('Password', 'Tess-Horse-9-long')
    await press('Sign in')
    await until(() => app.left.length > 0, 'the sign-in')
    assert.deepEqual(app.left, ['/apps/3'])
    assert.deepEqual(app.node.requests, [
      'POST /api/v2/session/parameters',
      'POST /api/v2/session',
    ])
  })

  it('never returns to another origin, and says the browser signed out', async () => {
    // A tab or newline is dropped by the URL parser: `/\t/evil.example` is `//evil.example`.
    for (const hostile of [
      '%2F%2Fevil.example',
      '%2F%09%2Fevil.example',
      '%2F%0A%2Fevil.example',
    ]) {
      const app = renderApp({
        path: `/auth/login?return=${hostile}&signed_out=1`,
        node: nodeInfo('host'),
        replies: {
          'POST /api/v2/session/parameters': PARAMETERS,
          'POST /api/v2/session': { name: 'Tess', role: 'tester', csrf: 'p' },
        },
      })
      await heading('Sign in')
      screen.getByText('You are signed out.')
      await fill('Username or email', 'tess')
      await fill('Password', 'Tess-Horse-9-long')
      await press('Sign in')
      await until(() => app.left.length > 0, 'the sign-in')
      assert.deepEqual(app.left, ['/'], hostile)
      cleanup()
    }
    for (const value of [
      '//evil.example',
      '/\\evil.example',
      '/\t/evil.example',
      '/\n/evil.example',
      '/\u007f/evil.example',
      '/x#fragment',
      '/auth/start/gh',
      'https://evil.example',
      '/' + 'x'.repeat(1024),
      null,
    ])
      assert.equal(safeReturn(value), '/', String(value))
    assert.equal(safeReturn('/apps/3?platform=ios'), '/apps/3?platform=ios')
  })

  it('says when password sign-in needs the master, and when the host has no copy of the account yet', async () => {
    const node = nodeInfo('host')
    const replies: Record<string, Reply> = {
      'POST /api/v2/session/parameters': {
        status: 503,
        body: { error: 'Password sign-in needs the master; try again shortly' },
      },
    }
    const app = renderApp({ path: '/auth/login', node, replies })
    await heading('Sign in')
    await fill('Username or email', 'tess')
    await fill('Password', 'Tess-Horse-9-long')
    await press('Sign in')
    const card = await screen.findByRole('region', {
      name: 'Password sign-in needs the master',
    })
    assert.match(card.textContent!, /Try again shortly\./)
    app.node.set('POST /api/v2/session/parameters', PARAMETERS)
    app.node.set('POST /api/v2/session', {
      status: 401,
      body: { error: 'This account is not on the host yet; try again shortly' },
    })
    await press('Sign in')
    await screen.findByRole('region', {
      name: 'This account is not on the host yet',
    })
    // Any other refusal is the form's own error.
    app.node.set('POST /api/v2/session', {
      status: 401,
      body: { error: 'The username or password is wrong.' },
    })
    await press('Sign in')
    await screen.findByText('The username or password is wrong')
  })

  it('names provider buttons by where they start', () => {
    assert.equal(
      providerHref(nodeInfo('master'), 'a b', '/'),
      '/auth/start/a%20b?return=%2F',
    )
    assert.equal(shortly('Done'), undefined)
    assert.deepEqual(
      shortly('Invitations need the master; try again shortly'),
      ['Invitations need the master', 'Try again shortly.'],
    )
  })
})

describe('A refusal on a signed-out page', () => {
  it('is the node’s message, with when to retry, and an outage is a warning', () => {
    assert.equal(refusal(new Error('Nope.')), 'Nope')
    const now = Date.parse('2026-11-12T22:30:00Z')
    assert.equal(
      refusal(new ApiError(429, 'Wait', now + 60_000), now),
      `Wait. ${tryAgainAt(now + 60_000, now)}.`,
    )
    assert.equal(unavailable(new ApiError(503, 'x')), true)
    assert.equal(unavailable(new ApiError(0, 'x')), true)
    assert.equal(unavailable(new ApiError(401, 'x')), false)
    assert.equal(unavailable(new Error('x')), false)
  })
})

describe('First-run setup', () => {
  const fresh = nodeInfo('master', { setupNeeded: true })

  it('checks the setup code, username and password before asking the master', async () => {
    assert.equal(codeProblem('123456'), undefined)
    for (const code of ['', '12345', '1234567', '12a456'])
      assert.equal(
        codeProblem(code),
        'Enter the six digits this master printed',
      )
    const app = renderApp({ path: '/', node: fresh, replies: {} })
    await heading('Set up this master')
    assert.equal(document.title, 'Set up this master · Mason')
    // Validated when a typed field loses focus.
    await fill('Setup code', '12a')
    await userEvent.tab()
    screen.getByText('Enter the six digits this master printed')
    await press('Create account')
    screen.getByText('Choose a username')
    screen.getByText('Use at least 12 characters')
    assert.deepEqual(app.node.requests, [])
    const code = screen.getByLabelText('Setup code')
    assert.equal(code.getAttribute('inputmode'), 'numeric')
    assert.equal(code.getAttribute('autocomplete'), 'one-time-code')
    assert.equal(
      screen.getByLabelText('Password').getAttribute('autocomplete'),
      'new-password',
    )
  })

  it('creates the first administrator from a calibrated hash, then opens Backups', async () => {
    const bodies: unknown[] = []
    const hasher = fakeHasher()
    const app = renderApp({
      path: '/',
      node: fresh,
      hasher,
      replies: {
        'POST /api/setup': recording(bodies, 201, {
          accountId: 1,
          username: 'owner',
        }),
      },
    })
    await heading('Set up this master')
    await fill('Setup code', '12 34 56')
    await fill('Username', 'owner')
    await fill('Password', 'Owner-Horse-9-long')
    await press('Create account')
    await until(() => app.left.length > 0, 'the setup')
    assert.deepEqual(app.left, ['/backups'])
    assert.deepEqual(hasher.calls, ['new Owner-Horse-9-long'])
    const sent = bodies[0] as Record<string, unknown>
    assert.equal(sent.code, '123456')
    assert.equal(sent.username, 'owner')
    assert.equal(sent.clientHash, 'new:Owner-Horse-9-long')
    assert.equal(
      (sent.clientParameters as { salt: string }).salt,
      '07'.repeat(16),
    )
    assert.equal('password' in sent, false)
  })

  it('says a wrong setup code’s wait, and keeps what was typed', async () => {
    const retryAt = Date.now() + 10_000
    const hasher = fakeHasher()
    renderApp({
      path: '/',
      node: fresh,
      hasher,
      replies: {
        'POST /api/setup': {
          status: 429,
          body: { error: 'That is not the setup code', retryAt },
        },
      },
    })
    await heading('Set up this master')
    await fill('Setup code', '000000')
    await fill('Username', 'owner')
    await fill('Password', 'Owner-Horse-9-long')
    await press('Create account')
    await screen.findByText(
      `That is not the setup code. ${tryAgainAt(retryAt, Date.now())}.`,
    )
    assert.equal(
      (screen.getByLabelText('Username') as HTMLInputElement).value,
      'owner',
    )
    // A worker that cannot hash says so the same way.
    hasher.fail = 'This browser could not prepare the password'
    await press('Create account')
    await screen.findByText('This browser could not prepare the password')
  })

  it('U13.31c grows the create form’s progress and refusal in and out, in the restore form’s way', async () => {
    let answer: (reply: Response) => void = () => undefined
    renderApp({
      path: '/',
      node: fresh,
      hasher: fakeHasher(),
      replies: {
        'POST /api/setup': () =>
          new Promise<Response>((resolve) => {
            answer = resolve
          }),
      },
    })
    await heading('Set up this master')
    await fill('Setup code', '123456')
    await fill('Username', 'owner')
    await fill('Password', 'Owner-Horse-9-long')
    const status = document.querySelector('.m-formstatus')!
    const opened = (element: Element): boolean =>
      element.closest('.m-grow')!.hasAttribute('data-open')
    assert.equal(status.textContent, '')
    for (let round = 0; round < 2; round++) {
      await press('Create account')
      const line = await screen.findByText('Creating the account…')
      assert(opened(line))
      assert(line.matches('.m-resize > .m-swap'))
      assert.equal(screen.queryByRole('alert'), null)
      await act(async () => {
        answer(
          new Response(JSON.stringify({ error: 'That name is taken' }), {
            status: 400,
          }),
        )
      })
      const failure = await screen.findByRole('alert')
      assert(opened(failure))
      assert.equal(document.activeElement, failure)
      assert.equal(document.querySelector('.m-formstatus')!, status)
      assert.equal(status.textContent, '')
    }
  })

  it('restores from a backup: the key file by picker or by drop, an optional date, then sign-in', async () => {
    const bodies: unknown[] = []
    const app = renderApp({
      path: '/',
      node: fresh,
      replies: {
        'POST /api/setup/restore': recording(bodies, 202, {
          restored: { accounts: 12 },
          restart: true,
        }),
      },
    })
    await heading('Set up this master')
    await press('Restore from a backup instead')
    await heading('Restore this master')
    assert.equal(where.path, '/?restore')
    // The swapped card is announced: focus is on its heading.
    await until(
      () => document.activeElement?.textContent === 'Restore this master',
      'focus on the new heading',
    )
    // It warns to stop the master the backup came from.
    screen.getByText(
      /It comes back as the same master, so its nodes reconnect: stop the master the backup came from first\./,
    )
    await press('Restore')
    screen.getByText('Enter the six digits this master printed')
    assert.equal(document.activeElement, screen.getByLabelText('Setup code'))
    screen.getByText('Enter the backup’s git repository')
    screen.getByText('Choose the backup key file')
    const input = screen.getByLabelText('Backup key file') as HTMLInputElement
    assert.equal(input.type, 'file')
    // Dropped on the zone.
    const zone = input.closest('label')!
    fireEvent.dragOver(zone)
    assert.match(zone.className, /m-dropzone--over/)
    fireEvent.dragLeave(zone)
    assert.doesNotMatch(zone.className, /m-dropzone--over/)
    const dropped = new File(['DROPPED\n'], 'dropped.key')
    fireEvent.drop(zone, { dataTransfer: { files: [dropped] } })
    screen.getByText('dropped.key')
    assert.equal(screen.queryByText('Choose the backup key file'), null)
    fireEvent.drop(zone, { dataTransfer: { files: [] } })
    screen.getByText('dropped.key')
    // Chosen with the picker instead.
    await userEvent.upload(
      input,
      new File(['  MASON-BACKUP-KEY\n'], 'mason-backup.key'),
    )
    screen.getByText('mason-backup.key')
    await fill('Setup code', '123456')
    await fill('Backup repository', 'git@github.com:owner/mason-backup.git')
    const date = screen.getByLabelText(/^Date/) as HTMLInputElement
    assert.equal(date.type, 'date')
    fireEvent.change(date, { target: { value: '2026-11-01' } })
    await press('Restore')
    await until(() => app.left.length > 0, 'the restore')
    assert.deepEqual(app.left, ['/sign-in'])
    assert.deepEqual(bodies, [
      {
        code: '123456',
        repository: 'git@github.com:owner/mason-backup.git',
        key: 'MASON-BACKUP-KEY',
        date: new Date('2026-11-01T23:59:59.999').toISOString(),
      },
    ])
  })

  describe('U13.31 a restore to a time, in the viewer’s zone', () => {
    const zone = process.env.TZ
    beforeEach(() => {
      process.env.TZ = 'America/Los_Angeles'
    })
    afterEach(() => {
      if (zone == null) delete process.env.TZ
      else process.env.TZ = zone
    })
    /** The restore form with all but the date filled in. */
    const form = async (
      reply: Reply,
    ): Promise<{
      app: ReturnType<typeof renderApp>
      date: HTMLInputElement
      time: HTMLInputElement
    }> => {
      const app = renderApp({
        path: '/?restore',
        node: fresh,
        replies: { 'POST /api/setup/restore': reply },
      })
      await heading('Restore this master')
      await fill('Setup code', '123456')
      await fill('Backup repository', 'git@github.com:o/b.git')
      await userEvent.upload(
        screen.getByLabelText('Backup key file'),
        new File(['KEY'], 'k.key'),
      )
      return {
        app,
        date: screen.getByLabelText(/^Date/) as HTMLInputElement,
        time: screen.getByLabelText(/^Time/) as HTMLInputElement,
      }
    }
    const change = (field: HTMLInputElement, value: string): void => {
      fireEvent.change(field, { target: { value } })
    }
    const restored = { restored: { accounts: 1 }, restart: true }

    it('sends the end of the chosen day or minute, and nothing without a date', async () => {
      for (const [date, time, sent] of [
        // Summer time there, then standard time.
        ['2026-07-04', '', '2026-07-05T06:59:59.999Z'],
        ['2026-12-24', '', '2026-12-25T07:59:59.999Z'],
        ['2026-12-24', '14:22', '2026-12-24T22:22:59.999Z'],
        ['', '', undefined],
      ] as const) {
        const bodies: unknown[] = []
        const { app, ...fields } = await form(recording(bodies, 202, restored))
        assert.deepEqual([fields.date.type, fields.time.type], ['date', 'time'])
        change(fields.date, date)
        change(fields.time, time)
        await press('Restore')
        await until(() => app.left.length > 0, 'the restore')
        assert.deepEqual(app.left, ['/sign-in'])
        assert.deepEqual(bodies, [
          {
            code: '123456',
            repository: 'git@github.com:o/b.git',
            key: 'KEY',
            ...(sent == null ? {} : { date: sent }),
          },
        ])
        cleanup()
      }
    })

    it('takes the second of a time that comes twice as the clocks go back', async () => {
      for (const [zone, date, time, sent] of [
        ['America/Los_Angeles', '2026-11-01', '00:59', '2026-11-01T07:59'],
        ['America/Los_Angeles', '2026-11-01', '01:00', '2026-11-01T09:00'],
        ['America/Los_Angeles', '2026-11-01', '01:30', '2026-11-01T09:30'],
        ['America/Los_Angeles', '2026-11-01', '02:00', '2026-11-01T10:00'],
        ['America/Los_Angeles', '2026-10-31', '', '2026-11-01T06:59'],
        // The clocks go forward: 02:30 is not there.
        ['America/Los_Angeles', '2026-03-08', '02:30', '2026-03-08T10:30'],
        // By half an hour, and at midnight, over the end of the day.
        ['Australia/Lord_Howe', '2026-04-05', '01:45', '2026-04-04T15:15'],
        ['America/Nuuk', '2026-10-24', '', '2026-10-25T01:59'],
      ] as const) {
        process.env.TZ = zone
        const bodies: unknown[] = []
        const { app, ...fields } = await form(recording(bodies, 202, restored))
        change(fields.date, date)
        change(fields.time, time)
        await press('Restore')
        await until(() => app.left.length > 0, 'the restore')
        assert.equal(
          (bodies[0] as { date: string }).date,
          `${sent}:59.999Z`,
          `${zone} ${date} ${time}`,
        )
        cleanup()
      }
    })

    it('names the zone in both helps, on the chosen day', async () => {
      const { date } = await form(() => assert.fail('nothing is sent'))
      // The formatters keep the zone they were first made in, which another
      // test of this process may have done.
      const name = zoneName(new Date('2026-07-04T12:00:00Z'))
      assert.notEqual(name, '')
      const helps = (): void => {
        screen.getByText(
          `The newest backup of that day (${name}) or before it; without one, the latest backup.`,
        )
        screen.getByText(
          `In ${name}. The newest backup at or before this time of that day.`,
        )
      }
      helps()
      change(date, '2026-07-04')
      helps()
      // What a browser gives as a year is typed, and on its fifth digit.
      for (const typed of ['0002', '0020', '0202', '2026', '12026']) {
        change(date, `${typed}-07-04`)
        assert.equal(date.value, `${typed}-07-04`)
        helps()
      }
    })

    it('names the zone of the chosen time on the day the clocks change', async () => {
      process.env.TZ = 'Europe/Berlin'
      // The page's formatters keep the zone they were first made in.
      const { formatToParts } = Intl.DateTimeFormat.prototype
      const berlin = new Intl.DateTimeFormat('en-US', {
        timeZone: 'Europe/Berlin',
        timeZoneName: 'short',
      })
      Intl.DateTimeFormat.prototype.formatToParts = function (
        at,
      ): Intl.DateTimeFormatPart[] {
        return formatToParts.call(
          this.resolvedOptions().timeZoneName == null ? this : berlin,
          at,
        )
      }
      try {
        const { date, time } = await form(() => assert.fail('nothing is sent'))
        change(date, '2026-10-25')
        for (const [chosen, name] of [
          ['', 'GMT+1'],
          ['01:30', 'GMT+2'],
          ['01:59', 'GMT+2'],
          // It comes twice, and is the second.
          ['02:30', 'GMT+1'],
          ['03:30', 'GMT+1'],
        ] as const) {
          change(time, chosen)
          screen.getByText(/^The newest backup of that day \(GMT\+1\)/)
          screen.getByText(
            `In ${name}. The newest backup at or before this time of that day.`,
          )
        }
      } finally {
        Intl.DateTimeFormat.prototype.formatToParts = formatToParts
      }
    })

    it('refuses a year out of range at its field, until the date changes', async () => {
      const { date, time } = await form(() => assert.fail('nothing is sent'))
      const refused = (): boolean =>
        screen.queryByText('Enter a year from 2000 to 2999') != null
      for (const [year, next] of [
        ['12026', '2026-12-20'],
        ['0202', ''],
        ['1999', '2000-01-01'],
        // West of UTC, the end of the last four-digit year has five.
        ['9999', '2999-12-31'],
      ] as const) {
        change(date, `${year}-12-20`)
        await press('Restore')
        assert(refused(), year)
        assert.equal(document.activeElement, date)
        assert.equal(date.getAttribute('aria-invalid'), 'true')
        // Emptying the time does not mend the date.
        change(time, '14:22')
        change(time, '')
        assert(refused(), year)
        change(date, next)
        assert(!refused(), next)
      }
    })

    it('asks for the date of a time, until a date is chosen or the time is emptied', async () => {
      const { date, time } = await form(() => assert.fail('nothing is sent'))
      const asked = (): boolean =>
        screen.queryByText('Choose the date too') != null
      for (const clear of [
        (): void => change(time, ''),
        (): void => change(date, '2026-12-24'),
      ]) {
        change(time, '14:22')
        await press('Restore')
        assert(asked())
        assert.equal(document.activeElement, date)
        assert.equal(date.getAttribute('aria-invalid'), 'true')
        clear()
        assert(!asked())
      }
    })

    it('keeps asking when Enter in another field moves the focus to the date', async () => {
      const { date, time } = await form(() => assert.fail('nothing is sent'))
      change(time, '14:22')
      await userEvent.type(screen.getByLabelText('Setup code'), '{Enter}')
      screen.getByText('Choose the date too')
      assert.equal(document.activeElement, date)
    })

    /** Leaves a field half typed, or not: a browser then has no value, and says so in `validity` alone. */
    const half = (field: HTMLInputElement, badInput: boolean): void => {
      if (field.value !== '') change(field, '')
      Object.defineProperty(field, 'validity', {
        configurable: true,
        value: { badInput },
      })
    }
    const shown = (): Array<string | null> =>
      screen
        .queryAllByRole('alert')
        // After its icon.
        .map((alert) => alert.lastChild!.textContent)

    it('refuses a half-typed time or date at its field, until it is whole or emptied', async () => {
      const bodies: unknown[] = []
      const { app, date, time } = await form(recording(bodies, 202, restored))
      const wholeTime = 'Enter the whole time'
      const wholeDate = 'Enter a complete, valid date'
      change(date, '2026-12-24')
      half(time, true)
      assert.deepEqual(shown(), [])
      await press('Restore')
      assert.deepEqual(shown(), [wholeTime])
      assert.equal(document.activeElement, time)
      assert.equal(time.getAttribute('aria-invalid'), 'true')
      // A key that leaves it half typed changes nothing; one that empties it does.
      fireEvent.keyUp(time)
      assert.deepEqual(shown(), [wholeTime])
      half(time, false)
      fireEvent.keyUp(time)
      assert.deepEqual(shown(), [])
      half(time, true)
      await press('Restore')
      assert.deepEqual(shown(), [wholeTime])
      half(time, false)
      change(time, '10:30')
      assert.deepEqual(shown(), [])

      // Without a time, a half-typed date would restore the latest backup.
      change(time, '')
      half(date, true)
      await press('Restore')
      assert.deepEqual(shown(), [wholeDate])
      assert.equal(document.activeElement, date)
      half(date, false)
      fireEvent.keyUp(date)
      assert.deepEqual(shown(), [])

      // Cleared in the browser's picker: no key, and no change of the value.
      for (const [field, error] of [
        [date, wholeDate],
        [time, wholeTime],
      ] as const) {
        change(date, '2026-12-24')
        half(field, true)
        fireEvent.blur(field)
        assert.deepEqual(shown(), [], 'leaving it adds no error')
        await press('Restore')
        assert.deepEqual(shown(), [error])
        fireEvent.blur(field)
        assert.deepEqual(shown(), [error])
        half(field, false)
        fireEvent.blur(field)
        assert.deepEqual(shown(), [])
      }
      change(date, '')

      // A half-typed time asks for its date too.
      half(time, true)
      await press('Restore')
      assert.deepEqual(shown(), ['Choose the date too', wholeTime])
      assert.equal(document.activeElement, date)
      half(time, false)
      fireEvent.keyUp(time)
      assert.deepEqual(shown(), [])
      assert.equal(bodies.length, 0)

      change(date, '2026-12-24')
      change(time, '10:30')
      await press('Restore')
      await until(() => app.left.length > 0, 'the restore')
      assert.equal(
        (bodies[0] as { date: string }).date,
        '2026-12-24T18:30:59.999Z',
      )
    })

    it('says what is wrong with the date now, once an error shows', async () => {
      const { date, time } = await form(() => assert.fail('nothing is sent'))
      change(time, '14:22')
      change(date, '0202-12-24')
      await press('Restore')
      assert.deepEqual(shown(), ['Enter a year from 2000 to 2999'])
      // A key that changes nothing, as Tab on its way in, leaves it.
      fireEvent.keyUp(date)
      assert.deepEqual(shown(), ['Enter a year from 2000 to 2999'])
      half(date, true)
      fireEvent.keyUp(date)
      assert.deepEqual(shown(), ['Enter a complete, valid date'])
      half(date, false)
      fireEvent.keyUp(date)
      assert.deepEqual(shown(), ['Choose the date too'])
      assert.equal(date.getAttribute('aria-invalid'), 'true')
      change(date, '2026-12-24')
      assert.deepEqual(shown(), [])
      // Emptied at once, as by a browser's own clear button.
      change(date, '12026-12-24')
      await press('Restore')
      change(date, '')
      assert.deepEqual(shown(), ['Choose the date too'])
    })

    it('shows a refusal’s times in that zone', async () => {
      const [asked, oldest] = [
        '2025-01-02T07:59:59.999Z',
        '2025-06-05T12:00:00.000Z',
      ]
      const { date } = await form({
        status: 400,
        body: {
          error: `No backup on or before ${asked}; the oldest is of ${oldest}`,
        },
      })
      change(date, '2025-01-01')
      await press('Restore')
      const [when, first] = [asked, oldest].map((time) =>
        absoluteTime(Date.parse(time), Date.now()),
      )
      await screen.findByText(
        `No backup on or before ${when}; the oldest is of ${first}`,
      )
    })

    it('U13.31b each change of the card’s height is in a Reveal or a Resize', async () => {
      let answer: (reply: Response) => void = () => undefined
      const { app } = await form(
        () =>
          new Promise<Response>((resolve) => {
            answer = resolve
          }),
      )
      const status = document.querySelector('.m-formstatus')!
      const opened = (element: Element): boolean =>
        element.closest('.m-grow')!.hasAttribute('data-open')
      assert.equal(status.textContent, '')
      for (let round = 0; round < 2; round++) {
        await press('Restore')
        assert.equal(screen.queryByRole('alert'), null)
        assert.equal(document.querySelector('.m-formstatus')!, status)
        assert(
          opened(
            screen.getByText(
              'Restoring: the master starts again with the backup’s data.',
            ),
          ),
        )
        await act(async () => {
          answer(
            new Response(JSON.stringify({ error: 'No such backup' }), {
              status: 400,
            }),
          )
        })
        const failure = await screen.findByRole('alert')
        assert.match(failure.textContent!, /No such backup/)
        assert(opened(failure))
        assert.equal(document.activeElement, failure)
        assert.equal(document.querySelector('.m-formstatus')!, status)
        assert.equal(status.textContent, '')
      }
      assert.deepEqual(app.left, [])
    })
  })

  it('U13.31b a chosen key file swaps the drop zone’s content, icon included, and so does another', async () => {
    renderApp({ path: '/?restore', node: fresh, replies: {} })
    await heading('Restore this master')
    const input = screen.getByLabelText('Backup key file')
    const zone = input.closest('label')!
    const resize = zone.querySelector(':scope > .m-resize')!
    const swap = (): Element => {
      const swaps = resize.querySelectorAll(':scope > .m-swap')
      assert.equal(swaps.length, 1)
      assert(swaps[0]!.querySelector('.m-icon'))
      return swaps[0]!
    }
    const seen = [swap()]
    assert.match(seen[0]!.textContent!, /Choose the key file or drop it here/)
    for (const name of ['first.key', 'second.key']) {
      await userEvent.upload(input, new File(['KEY'], name))
      const now = swap()
      assert(now.textContent!.includes(name))
      assert(!seen.includes(now))
      seen.push(now)
      // Drawn again, the same file stays.
      fireEvent.dragOver(zone)
      assert.equal(swap(), now)
    }
    // Moving over something in the zone does not leave it.
    const leave = (to: Element): void => {
      const event = createEvent.dragLeave(zone)
      // jsdom has no DragEvent, which would take it when made.
      Object.defineProperty(event, 'relatedTarget', { value: to })
      fireEvent(zone, event)
    }
    leave(swap())
    assert.match(zone.className, /m-dropzone--over/)
    leave(document.body)
    assert.doesNotMatch(zone.className, /m-dropzone--over/)
  })

  it('says why a restore failed, and goes back to creating an account', async () => {
    renderApp({
      path: '/?restore',
      node: fresh,
      replies: {
        'POST /api/setup/restore': {
          status: 404,
          body: { error: 'Restore is not available' },
        },
      },
    })
    await heading('Restore this master')
    await fill('Setup code', '123456')
    await fill('Backup repository', 'git@github.com:o/b.git')
    await userEvent.upload(
      screen.getByLabelText('Backup key file'),
      new File(['KEY'], 'k.key'),
    )
    await press('Restore')
    await screen.findByText('Restore is not available')
    await press('Create the first account instead')
    await heading('Set up this master')
    assert.equal(where.path, '/')
  })
})

describe('An invitation', () => {
  const lookup = (person: unknown, bodies: unknown[] = []): Reply =>
    recording(bodies, 200, person)

  it('reads the token from the fragment, drops it from the address, and welcomes the person', async () => {
    const bodies: unknown[] = []
    renderApp({
      path: '/auth/invite#tok-123',
      node: nodeInfo('host'),
      replies: {
        'POST /auth/invite/lookup': lookup(
          { name: 'Ada', usernameRequired: false },
          bodies,
        ),
      },
    })
    await screen.findByText(
      'Welcome, Ada. Choose a password (and a username, if you want one) to sign in to Mason.',
    )
    assert.deepEqual(bodies, [{ token: 'tok-123' }])
    assert.equal(where.hash, '')
    assert.equal(where.path, '/auth/invite')
    screen.getByText('(optional)')
    assert.equal(
      screen.getByLabelText(/^Username/).getAttribute('aria-required'),
      null,
    )
  })

  it('words the welcome for what the person already has', () => {
    assert.equal(
      welcome({ name: 'Bo', username: 'bo' }),
      'Welcome, Bo. Choose a password to sign in to Mason.',
    )
    assert.equal(
      welcome({ name: 'Cy', usernameRequired: true }),
      'Welcome, Cy. Choose a password and a username to sign in to Mason.',
    )
  })

  it('keeps a username the person has, checks the rules and the confirmation, then sets the password and signs in', async () => {
    const bodies: unknown[] = []
    const hasher = fakeHasher()
    const app = renderApp({
      path: '/auth/invite#tok',
      hasher,
      replies: {
        'POST /auth/invite/lookup': { name: 'Bo', username: 'bo' },
        'POST /auth/invite': recording(bodies, 200, { signedIn: true }),
      },
    })
    await screen.findByText(
      'Welcome, Bo. Choose a password to sign in to Mason.',
    )
    const name = screen.getByLabelText('Username') as HTMLInputElement
    assert.equal(name.value, 'bo')
    assert(name.readOnly)
    screen.getByText('Your username stays as it is.')
    await fill('Password', 'short')
    await userEvent.tab()
    screen.getByText(
      'Use at least 8 characters with uppercase, lowercase and a number, or use 17 or more characters',
    )
    await fill('Password', 'Bo-Horse-9-long')
    await fill('Confirm', 'Bo-Horse-9-lonG')
    await press('Set password and sign in')
    screen.getByText('The passwords do not match')
    assert.equal(document.activeElement, screen.getByLabelText('Confirm'))
    assert.deepEqual(hasher.calls, [])
    await fill('Confirm', 'Bo-Horse-9-long')
    await press('Set password and sign in')
    await until(() => app.left.length > 0, 'the acceptance')
    assert.deepEqual(app.left, ['/'])
    assert.deepEqual(bodies, [
      {
        token: 'tok',
        username: 'bo',
        clientHash: 'new:Bo-Horse-9-long',
        clientParameters: (await fakeHasher().create('x')).clientParameters,
      },
    ])
  })

  it('asks for a username when the person must choose one, by the master’s rule', async () => {
    renderApp({
      path: '/auth/invite#tok',
      replies: {
        'POST /auth/invite/lookup': { name: 'Cy', usernameRequired: true },
        'POST /auth/invite': {
          status: 409,
          body: { error: 'That username is taken' },
        },
      },
    })
    await screen.findByText(
      'Welcome, Cy. Choose a password and a username to sign in to Mason.',
    )
    await press('Set password and sign in')
    screen.getByText('Choose a username')
    await fill('Username', '.cy')
    await press('Set password and sign in')
    screen.getByText(
      'Use up to 64 letters, digits, dots, dashes and underscores, starting with a letter or digit',
    )
    await fill('Username', 'cy')
    await fill('Password', 'Cy-Horse-9-long')
    await fill('Confirm', 'Cy-Horse-9-long')
    await press('Set password and sign in')
    await screen.findByText('That username is taken')
  })

  it('says a link is incomplete without asking anyone', async () => {
    const app = renderApp({ path: '/auth/invite', replies: {} })
    await screen.findByRole('region', {
      name: 'This invitation link is incomplete',
    })
    screen.getByText('Copy all of it from the message you were sent.')
    assert.deepEqual(app.node.requests, [])
  })

  it('says an expired or used link cannot be used', async () => {
    renderApp({
      path: '/auth/invite#old',
      replies: {
        'POST /auth/invite/lookup': {
          status: 404,
          body: { error: 'This invitation link is not valid or has expired' },
        },
      },
    })
    const card = await screen.findByRole('region', {
      name: 'This invitation cannot be used',
    })
    assert.match(
      card.textContent!,
      /This invitation link is not valid or has expired\. Ask whoever invited you for a new link\./,
    )
  })

  it('asks to try again while the host cannot reach the master, and carries on when it can', async () => {
    const app = renderApp({
      path: '/auth/invite#tok',
      node: nodeInfo('host'),
      replies: {
        'POST /auth/invite/lookup': {
          status: 503,
          body: { error: 'Invitations need the master; try again shortly' },
        },
      },
    })
    await screen.findByRole('region', { name: 'Invitations need the master' })
    app.node.set('POST /auth/invite/lookup', { name: 'Ada' })
    await press('Try again')
    await screen.findByText(
      'Welcome, Ada. Choose a password and a username to sign in to Mason.',
    )
    // The acceptance needs the master too.
    app.node.set('POST /auth/invite', {
      status: 503,
      body: { error: 'Invitations need the master; try again shortly' },
    })
    await fill('Username', 'ada')
    await fill('Password', 'Ada-Horse-9-long')
    await fill('Confirm', 'Ada-Horse-9-long')
    await press('Set password and sign in')
    await screen.findByRole('region', { name: 'Invitations need the master' })
  })

  it('says the password is set when the host does not have the account yet', async () => {
    renderApp({
      path: '/auth/invite#tok',
      node: nodeInfo('host'),
      replies: {
        'POST /auth/invite/lookup': { name: 'Ada', username: 'ada' },
        'POST /auth/invite': {
          status: 400,
          body: { error: 'Your password is set; sign in with it in a moment' },
        },
      },
    })
    await screen.findByText(
      'Welcome, Ada. Choose a password to sign in to Mason.',
    )
    await fill('Password', 'Ada-Horse-9-long')
    await fill('Confirm', 'Ada-Horse-9-long')
    await press('Set password and sign in')
    await screen.findByRole('region', { name: 'Your password is set' })
    assert.equal(
      screen.getByRole('link', { name: 'Sign in' }).getAttribute('href'),
      '/auth/login?return=%2F',
    )
  })

  it('treats an unreachable node as a warning to try again', async () => {
    renderApp({
      path: '/auth/invite#tok',
      replies: {
        'POST /auth/invite/lookup': () =>
          Promise.reject(new TypeError('fetch failed')),
      },
    })
    const card = await screen.findByRole('region', {
      name: 'Mason could not be reached',
    })
    assert.match(card.textContent!, /Try again shortly\./)
  })
})

describe('A provider sign-in’s pages', () => {
  const draw = (
    flow: SignInFlow,
    replace = (_url: string): void => {},
  ): ReturnType<typeof render> =>
    render(<FlowPage flow={flow} replace={replace} />)

  it('reads the state the node put in the page, and nothing else', () => {
    assert.equal(readFlow(document), undefined)
    const meta = document.createElement('meta')
    meta.name = FLOW_META
    meta.content = '{not json'
    document.head.append(meta)
    assert.equal(readFlow(document), undefined)
    meta.content = JSON.stringify({ state: 'signedIn' })
    assert.equal(readFlow(document), undefined)
    meta.content = JSON.stringify({ state: 'signedIn', next: '/runs/1' })
    assert.deepEqual(readFlow(document), { state: 'signedIn', next: '/runs/1' })
  })

  it('moves on at once once signed in, from the node’s own origin, with Continue as a fallback', async () => {
    const replaced: string[] = []
    draw({ state: 'signedIn', next: '/projects' }, (url) => replaced.push(url))
    await heading('Signed in')
    screen.getByText('Continuing to Mason…')
    assert.deepEqual(replaced, ['/projects'])
    assert.equal(
      screen.getByRole('link', { name: 'Continue' }).getAttribute('href'),
      '/projects',
    )
  })

  it('says why a sign-in failed or is unavailable, with the way back to sign in', async () => {
    draw({ state: 'failed', message: 'No Mason account has a@b.test for gh' })
    await heading('Sign-in failed')
    screen.getByText('No Mason account has a@b.test for gh')
    assert.equal(
      screen.getByRole('link', { name: 'Sign in again' }).getAttribute('href'),
      '/sign-in',
    )
    cleanup()
    draw({ state: 'unavailable' })
    await heading('Sign-in unavailable')
    screen.getByText(
      'This master offers only its username and password sign-in.',
    )
    assert.equal(
      screen.getByRole('link', { name: 'Sign in' }).getAttribute('href'),
      '/sign-in',
    )
    cleanup()
    draw({
      state: 'invalid',
      message: 'The request is invalid or has expired.',
    })
    await heading('Request could not be completed')
    assert.equal(
      screen.getByRole('link', { name: 'Sign in' }).getAttribute('href'),
      '/auth/login',
    )
  })

  it('asks a signed-in visitor before switching accounts, by a form post with the session’s proof', async () => {
    draw({
      state: 'switch',
      name: 'Tess Tester',
      provider: { id: 'team station', name: 'TeamStation' },
      csrf: 'proof',
      return: '/apps',
    })
    await heading('Switch account')
    screen.getByText('You are signed in as Tess Tester')
    screen.getByText('Continue to choose an account with TeamStation.')
    const form = screen
      .getByRole('button', { name: 'Continue and switch account' })
      .closest('form')!
    assert.equal(form.getAttribute('method'), 'post')
    assert.equal(form.getAttribute('action'), '/auth/switch/team%20station')
    assert.equal(
      (form.elements.namedItem('csrf') as HTMLInputElement).value,
      'proof',
    )
    assert.equal(
      (form.elements.namedItem('return') as HTMLInputElement).value,
      '/apps',
    )
    cleanup()
    draw({ state: 'switchUnavailable' })
    await heading('Switch account unavailable')
    screen.getByText(/does not have an account switching method configured/)
    cleanup()
    draw({
      state: 'chooseAccount',
      provider: 'TeamStation',
      target: 'https://id.example.test/authorize?prompt=select_account',
    })
    await heading('Choose an account')
    assert.equal(
      screen
        .getByRole('link', { name: 'Continue to TeamStation' })
        .getAttribute('href'),
      'https://id.example.test/authorize?prompt=select_account',
    )
  })

  it('is what the app draws when the node answered with one', async () => {
    const node = fakeNode({})
    render(
      <App
        node={nodeInfo('master')}
        client={new ApiClient({ signIn: '/sign-in', fetch: node.fetch })}
        flow={{ state: 'unavailable' }}
      />,
    )
    await heading('Sign-in unavailable')
    assert.deepEqual(node.requests, [])
    await act(async () => undefined)
  })
})
