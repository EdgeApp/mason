import assert from 'node:assert/strict'
import { cleanup, fireEvent, screen } from '@testing-library/react'
import { afterEach, describe, it } from 'mocha'
import { clientParameters } from '../../../auth/passwordProtocol.js'
import { absoluteTime } from '../../../shared/format.js'
import {
  BUDGET_PATH,
  masterReturn,
  masterSignIn,
} from '../../../shared/routes.js'
import {
  nodeInfo,
  renderApp,
  shellReplies,
  until,
  where,
  type Reply,
} from '../../test/render.js'
import { normalCode } from './CliLogin.js'

afterEach(() => cleanup())

const CODE = 'ABCD-EFGH'
const READ = `/api/v2/cli/login/${CODE}`
const created = Date.now()
const pending = (canApprove = true): unknown => ({
  client: 'someone@laptop',
  address: '10.0.0.7',
  createdAt: created,
  expiresAt: created + 600_000,
  canApprove,
})

/** A reply that records the proof each request carried. */
function recording(
  proofs: Array<string | null>,
  status: number,
  body: unknown,
): Reply {
  return (_url: string, init: RequestInit) => {
    proofs.push(new Headers(init.headers).get('X-Mason-CSRF'))
    return new Response(JSON.stringify(body), { status })
  }
}

const heading = async (name: string): Promise<HTMLElement> =>
  await screen.findByRole('heading', { level: 1, name })

describe('Approve sign-in', () => {
  it('M3 shows the code, client, address and expiry, and approves with the session’s proof', async () => {
    const proofs: Array<string | null> = []
    const app = renderApp({
      path: `/cli/login?code=${CODE.toLowerCase()}`,
      replies: shellReplies('developer', 'master', {
        [READ]: pending(),
        [`POST ${READ}/approve`]: recording(proofs, 200, {
          approved: true,
          key: {
            id: 'k1',
            name: 'mason CLI: someone@laptop',
            role: 'developer',
          },
        }),
      }),
    })
    await heading('Approve sign-in')
    await screen.findByText('someone@laptop')
    screen.getByText(CODE)
    screen.getByText('10.0.0.7')
    screen.getByText(absoluteTime(created + 600_000, Date.now()))
    screen.getByRole('button', { name: 'Deny' })
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }))
    await screen.findByRole('heading', { name: 'Signed in' })
    screen.getByText(
      'The mason CLI has its key, “mason CLI: someone@laptop”, with the developer role. You can close this page.',
    )
    assert.deepEqual(proofs, ['proof'])
    assert(app.node.requests.includes(`POST ${READ}/approve`))
  })

  it('M3 denies with the session’s proof', async () => {
    const proofs: Array<string | null> = []
    renderApp({
      path: `/cli/login?code=${CODE}`,
      replies: shellReplies('admin', 'host', {
        [READ]: pending(),
        [`POST ${READ}/deny`]: recording(proofs, 200, { denied: true }),
      }),
      node: nodeInfo('host'),
    })
    await screen.findByText('someone@laptop')
    fireEvent.click(screen.getByRole('button', { name: 'Deny' }))
    await screen.findByRole('heading', { name: 'Sign-in denied' })
    assert.deepEqual(proofs, ['proof'])
  })

  it('M3 a tester sees why in place of Approve, and can still deny', async () => {
    renderApp({
      path: `/cli/login?code=${CODE}`,
      replies: shellReplies('tester', 'master', {
        [READ]: pending(false),
        [`POST ${READ}/deny`]: { denied: true },
      }),
    })
    await screen.findByText('someone@laptop')
    screen.getByText(
      'Your role (tester) cannot make API keys; ask a developer or an administrator to approve this sign-in.',
    )
    assert.equal(screen.queryByRole('button', { name: 'Approve' }), null)
    fireEvent.click(screen.getByRole('button', { name: 'Deny' }))
    await screen.findByRole('heading', { name: 'Sign-in denied' })
  })

  it('M3 says a code no longer waiting is approved, denied or expired, also when it ends before Approve', async () => {
    renderApp({
      path: `/cli/login?code=${CODE}`,
      replies: shellReplies('developer', 'master', {
        [READ]: {
          status: 404,
          body: {
            error:
              'This sign-in is no longer waiting: it was approved, denied or has expired. Run mason login again to sign in.',
          },
        },
      }),
    })
    await screen.findByRole('heading', {
      name: 'This sign-in is no longer waiting',
    })
    screen.getByText(
      'This sign-in is no longer waiting: it was approved, denied or has expired. Run mason login again to sign in.',
    )
    cleanup()
    renderApp({
      path: `/cli/login?code=${CODE}`,
      replies: shellReplies('developer', 'master', {
        [READ]: pending(),
        [`POST ${READ}/approve`]: {
          status: 404,
          body: {
            error:
              'This sign-in is no longer waiting: it was approved, denied or has expired. Run mason login again to sign in.',
          },
        },
      }),
    })
    await screen.findByText('someone@laptop')
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }))
    await screen.findByText(
      'This sign-in is no longer waiting: it was approved, denied or has expired. Run mason login again to sign in.',
    )
  })

  it('M3 shows a refusal other than expiry beside the buttons, and a read failure with Try again', async () => {
    const app = renderApp({
      path: `/cli/login?code=${CODE}`,
      replies: shellReplies('developer', 'master', {
        [READ]: { status: 500, body: { error: 'The master is busy' } },
      }),
    })
    await screen.findByRole('heading', {
      name: 'The sign-in could not be read',
    })
    screen.getByText('The master is busy')
    app.node.set(READ, pending())
    app.node.set(`POST ${READ}/approve`, {
      status: 403,
      body: { error: 'Not allowed for the developer role' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    await screen.findByText('someone@laptop')
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }))
    await screen.findByText('Not allowed for the developer role')
    screen.getByRole('button', { name: 'Approve' })
  })

  it('M3 without a code asks for one, and opens it', async () => {
    renderApp({
      path: '/cli/login',
      replies: shellReplies('developer', 'master', { [READ]: pending() }),
    })
    await heading('Approve sign-in')
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
    await screen.findByText('Enter the code mason login printed')
    fireEvent.change(screen.getByLabelText('Code'), {
      target: { value: 'abcd efgh' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
    await screen.findByText('someone@laptop')
    assert.equal(where.path, `/cli/login?code=${CODE}`)
  })

  it('M3 signed out, it goes to sign-in and comes back, on the master as on the host', async () => {
    for (const role of ['master', 'host'] as const) {
      const app = renderApp({
        path: `/cli/login?code=${CODE}`,
        node: nodeInfo(role),
        replies: { '/api/v2/session': { status: 401, body: { error: 'No' } } },
      })
      await until(() => app.left.length > 0, 'the sign-in redirect')
      assert.equal(
        app.left[0],
        `${role === 'master' ? '/sign-in' : '/auth/login'}?return=${encodeURIComponent(`/cli/login?code=${CODE}`)}`,
      )
      cleanup()
    }
  })

  it('M3 the master’s sign-in returns to the CLI sign-in page, a device ticket or the budget’s page, and opens at home otherwise', async () => {
    const parameters = clientParameters('ab'.repeat(16))
    const signedIn = {
      'POST /api/v2/session/parameters': parameters,
      'POST /api/v2/session': { name: 'Paul Puey', role: 'admin', csrf: 'p' },
    }
    for (const [from, to] of [
      [`/cli/login?code=${CODE}`, `/cli/login?code=${CODE}`],
      ['/device-ticket?node=w&next=%2Fx', '/device-ticket?node=w&next=%2Fx'],
      [BUDGET_PATH, BUDGET_PATH],
      ['/projects', '/'],
    ] as const) {
      const app = renderApp({
        path: `/sign-in?return=${encodeURIComponent(from)}`,
        replies: signedIn,
      })
      await heading('Sign in')
      fireEvent.change(screen.getByLabelText('Username or email'), {
        target: { value: 'paul' },
      })
      fireEvent.change(screen.getByLabelText('Password'), {
        target: { value: 'Correct-Horse-9' },
      })
      fireEvent.click(screen.getByRole('button', { name: 'Sign in' }))
      await until(() => app.left.length > 0, 'the sign-in')
      assert.deepEqual(app.left, [to])
      cleanup()
    }
  })

  it('M3 reads a typed code, and the master’s return is only the CLI sign-in page, a device ticket or the budget’s page', () => {
    assert.equal(normalCode('abcd-efgh'), CODE)
    assert.equal(normalCode(' abcdefgh '), CODE)
    assert.equal(normalCode('abc'), 'ABC')
    assert.equal(masterReturn('/cli/login?code=X'), '/cli/login?code=X')
    assert.equal(masterReturn('/_web/cli/login'), '/_web/cli/login')
    assert.equal(masterReturn('/cli/login/x'), '/')
    assert.equal(masterReturn('//evil/cli/login'), '/')
    assert.equal(masterReturn(null), '/')
    assert.equal(
      masterReturn('/device-ticket?node=w&next=%2Fx'),
      '/device-ticket?node=w&next=%2Fx',
    )
    assert.equal(masterReturn('/device-ticket/x'), '/')
    assert.equal(masterReturn('/projects'), '/')
    assert.equal(
      masterSignIn('/device-ticket?node=w&next=%2Fx'),
      '/sign-in?return=%2Fdevice-ticket%3Fnode%3Dw%26next%3D%252Fx',
    )
    assert.equal(masterReturn(BUDGET_PATH), BUDGET_PATH)
    assert.equal(masterReturn(`/_web${BUDGET_PATH}`), `/_web${BUDGET_PATH}`)
    assert.equal(masterReturn(`${BUDGET_PATH}/x`), '/')
    assert.equal(masterReturn(`${BUDGET_PATH}x`), '/')
    assert.equal(
      masterSignIn(BUDGET_PATH),
      `/sign-in?return=${encodeURIComponent(BUDGET_PATH)}`,
    )
    assert.equal(masterSignIn('/projects'), '/sign-in')
    assert.equal(
      masterSignIn('/cli/login?code=X'),
      '/sign-in?return=%2Fcli%2Flogin%3Fcode%3DX',
    )
  })
})
