import assert from 'node:assert/strict'
import { cleanup, fireEvent, screen, within } from '@testing-library/react'
import { afterEach, describe, it } from 'mocha'
import type {
  DeviceCommandRecord,
  SshSessionRecord,
  SystemLogLine,
} from '../../../shared/api/logs.js'
import {
  nodeInfo,
  renderApp,
  shellReplies,
  until,
  where,
  type Reply,
} from '../../test/render.js'
import { argsText, redactedWords, withBefore } from './records.js'

afterEach(() => cleanup())

const NOW = Date.now()
const at = (minutesAgo: number): string =>
  new Date(NOW - minutesAgo * 60_000).toISOString()

const record = (
  n: number,
  fields: Partial<DeviceCommandRecord> = {},
): DeviceCommandRecord => ({
  id: `s1:${n}`,
  at: at(n),
  node: 'w1',
  deviceId: 'w1-1@w1',
  deviceModel: 'Pixel 8',
  platform: 'android',
  principal: 'key:k1',
  kind: 'command',
  name: 'tapOn',
  argsRedacted: { text: 'Login' },
  result: 'ok',
  durationMs: 120,
  ...fields,
})

const TYPED = record(1, {
  kind: 'step',
  name: 'inputText',
  argsRedacted: { text: { redacted: 12 } },
  flowId: 'f1',
  leaseId: 'l1@w1',
  clientLabel: 'e4',
  clientAddress: '127.0.0.1',
  entryNode: 'm',
})
const VARS = record(2, {
  name: 'vars',
  argsRedacted: {
    vars: { API_HOST: 'e4-host', E4_PASSWORD: { redacted: 12 } },
  },
  result: 'refused',
  error: 'no lease',
  costUsd: 0.0123,
  spoolDropped: 2,
  durationMs: 2400,
})
const FLOW = record(3, {
  kind: 'flow',
  name: 'flow',
  flowId: 'f1',
  deviceModel: '',
  result: 'unsure',
})
const OLDER = record(9, { name: 'swipe', result: 'failed' })

const session = (
  id: string,
  fields: Partial<SshSessionRecord> = {},
): SshSessionRecord => ({
  id,
  node: 'm',
  principal: 'key:k1',
  machine: 'mac-1',
  transport: 'websocket',
  address: '10.0.0.7',
  start: at(5),
  end: at(4),
  bytesIn: 2048,
  bytesOut: 512,
  forwards: [{ host: '127.0.0.1', port: 5900, bytes: 4096 }],
  ...fields,
})

const line = (
  n: number,
  fields: Partial<SystemLogLine> = {},
): SystemLogLine => ({
  id: `w1:masond:${n}`,
  at: at(n),
  node: 'w1',
  role: 'worker',
  source: 'masond',
  text: `listening ${n}`,
  ...fields,
})

const STATUS = {
  store: 'local',
  retentionDays: 30,
  oldest: at(600),
  counts: { deviceCommands: 4, sshSessions: 1 },
  outbox: { master: 0 },
  systemSource: 'link',
}

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status })

/** The device-commands read: the first page, then OLDER after the cursor; a flow filter narrows. */
const commands: Reply = (url: string) => {
  const query = new URL(url, 'https://mason.test').searchParams
  if (query.get('before') === 'page2') return json(200, { records: [OLDER] })
  if (query.get('flow') === 'f1') return json(200, { records: [TYPED, FLOW] })
  if (query.get('device') === 'none@w1') return json(200, { records: [] })
  if (query.get('kind') === 'nope')
    return json(400, { error: 'Invalid kind: one of command, step' })
  return json(200, { records: [TYPED, VARS, FLOW], next: 'page2' })
}

const replies = (extra: Record<string, Reply> = {}): Record<string, Reply> =>
  shellReplies('manager', 'master', {
    '/api/v2/logs/status': STATUS,
    '/api/v2/logs/device-commands': commands,
    ...extra,
  })

describe('The Logs page', () => {
  it('M4 lists device commands, opens a row’s detail with typed text and a secret as their lengths, and pages with Older', async () => {
    const app = renderApp({ path: '/logs', replies: replies() })
    await screen.findByRole('heading', { level: 1, name: 'Logs' })
    const table = await screen.findByRole('region', { name: 'Device commands' })
    await within(table).findByText('inputText')
    // The status line: the local store, 30 days, the oldest record.
    await screen.findByText(/Local store, 30 days/)
    assert.equal(
      screen.getByLabelText('Log store').querySelector('time')?.dateTime,
      STATUS.oldest,
    )
    // The row: device and model, principal and label, the redacted vars value as its length.
    within(table).getByText(argsText(VARS.argsRedacted))
    assert.match(argsText(TYPED.argsRedacted), /\[redacted, 12 characters\]/)
    within(table).getByText(argsText(TYPED.argsRedacted))
    assert.match(argsText(VARS.argsRedacted), /"API_HOST":"e4-host"/)
    assert.match(argsText(VARS.argsRedacted), /\[redacted, 12 characters\]/)
    assert.doesNotMatch(argsText(VARS.argsRedacted), /redacted":12/)
    assert.equal(within(table).getAllByText('Pixel 8').length, 2)
    within(table).getByText('e4')
    within(table).getByText('Refused')
    within(table).getByText('Unsure')
    within(table).getByText('2.4 s')
    assert.equal(within(table).getAllByText('120 ms').length, 2)
    // Both details open: every field, typed text and the secret as their lengths.
    fireEvent.click(
      within(table).getByRole('button', {
        name: `Details of inputText at ${TYPED.at}`,
      }),
    )
    fireEvent.click(
      within(table).getByRole('button', {
        name: `Details of vars at ${VARS.at}`,
      }),
    )
    const detail = (id: string): HTMLElement =>
      within(table).getByLabelText(`Record ${id}`)
    const typedDetail = within(detail(TYPED.id))
    typedDetail.getByText(/"text": "\[redacted, 12 characters\]"/)
    typedDetail.getByText('l1@w1')
    typedDetail.getByText('127.0.0.1')
    typedDetail.getByText('m')
    const varsDetail = within(detail(VARS.id))
    varsDetail.getByText(/"E4_PASSWORD": "\[redacted, 12 characters\]"/)
    varsDetail.getByText('no lease')
    varsDetail.getByText('$0.0123')
    varsDetail.getByText('2 records')
    // A second click closes it.
    fireEvent.click(
      within(table).getByRole('button', {
        name: `Details of vars at ${VARS.at}`,
      }),
    )
    assert.equal(within(table).queryByLabelText(`Record ${VARS.id}`), null)
    // Older appends the next page, read with the cursor; then no more.
    fireEvent.click(within(table).getByRole('button', { name: 'Older' }))
    await within(table).findByText('swipe')
    assert(
      app.node.requests.includes(
        `GET ${withBefore('/api/v2/logs/device-commands', 'page2')}`,
      ),
    )
    assert.equal(within(table).queryByRole('button', { name: 'Older' }), null)
    within(table).getByText('Failed')
  })

  it('M4 filters, links a flow id to its records, and shows a refused filter', async () => {
    const app = renderApp({ path: '/logs', replies: replies() })
    const table = await screen.findByRole('region', { name: 'Device commands' })
    await within(table).findByText('inputText')
    // A flow id leads to the same tab, filtered by it.
    fireEvent.click(within(table).getAllByRole('link', { name: 'Flow f1' })[0]!)
    await until(() => where.path === '/logs?flow=f1', 'the flow filter')
    await until(
      () => screen.queryByText('vars') == null,
      'the flow’s records only',
    )
    screen.getByText('inputText')
    assert.equal(
      (screen.getByRole('textbox', { name: /Flow/ }) as HTMLInputElement).value,
      'f1',
    )
    // The detail's flow is a link too.
    fireEvent.click(
      screen.getByRole('button', { name: `Details of flow at ${FLOW.at}` }),
    )
    within(screen.getByLabelText(`Record ${FLOW.id}`)).getByRole('link', {
      name: 'f1',
    })
    // Filter by device: the query carries it, and an empty answer says so.
    fireEvent.click(screen.getByRole('button', { name: 'Clear' }))
    await until(() => where.path === '/logs', 'cleared')
    fireEvent.change(screen.getByRole('textbox', { name: /Device/ }), {
      target: { value: ' none@w1 ' },
    })
    fireEvent.change(screen.getByRole('textbox', { name: /Since/ }), {
      target: { value: '2h' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Apply' }))
    await screen.findByText('No device commands match.')
    assert.equal(where.path, '/logs?device=none%40w1&since=2h')
    assert(
      app.node.requests.includes(
        'GET /api/v2/logs/device-commands?device=none%40w1&since=2h',
      ),
    )
    // A kind the API refuses: its words, and Retry.
    cleanup()
    renderApp({ path: '/logs?kind=nope', replies: replies() })
    await screen.findByText('Device commands could not be read')
    screen.getByText('Invalid kind: one of command, step')
  })

  it('M4 lists SSH sessions with their bytes and forwards, open ones as open, filtered', async () => {
    const app = renderApp({
      path: '/logs',
      replies: replies({
        '/api/v2/logs/ssh-sessions': (url: string) =>
          new URL(url, 'https://mason.test').searchParams.get('machine') ===
          'none'
            ? json(200, { records: [] })
            : json(200, {
                records: [
                  session('r1'),
                  session('r2', {
                    end: undefined,
                    address: undefined,
                    forwards: [],
                  }),
                ],
              }),
      }),
    })
    await screen.findByRole('region', { name: 'Device commands' })
    fireEvent.click(screen.getByRole('link', { name: 'SSH sessions' }))
    const table = await screen.findByRole('region', { name: 'SSH sessions' })
    await within(table).findByText('open')
    assert.equal(where.path, '/logs?tab=ssh')
    within(table).getByText('127.0.0.1:5900 (4.1 KB)')
    assert.equal(within(table).getAllByText('2.0 KB').length, 2)
    assert.equal(within(table).getAllByText('mac-1').length, 2)
    fireEvent.change(screen.getByRole('textbox', { name: /Machine/ }), {
      target: { value: 'none' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Apply' }))
    await screen.findByText('No SSH sessions in these days.')
    assert.equal(where.path, '/logs?tab=ssh&machine=none')
    assert(
      app.node.requests.includes('GET /api/v2/logs/ssh-sessions?machine=none'),
    )
  })

  it('M4 reads a node’s system lines from the mesh’s picker, notes the link, and shows a disconnected node’s 503', async () => {
    renderApp({
      path: '/logs?tab=system',
      replies: replies({
        '/api/v2/mesh': {
          members: [
            { name: 'm', role: 'master' },
            { name: 'w1', role: 'worker' },
          ],
        },
        '/api/v2/logs/system': (url: string) => {
          const query = new URL(url, 'https://mason.test').searchParams
          if (query.get('node') === 'w1' && query.get('q') == null)
            return json(200, {
              records: [line(1), line(2, { source: 'engine', level: 'warn' })],
              next: 'more',
            })
          if (query.get('q') === 'nothing') return json(200, { records: [] })
          return json(503, { error: 'node w1 is not connected' })
        },
      }),
    })
    await screen.findByText('Pick a node to read its system log.')
    const picker = (await screen.findByRole('combobox', {
      name: /Node/,
    })) as HTMLSelectElement
    assert.deepEqual(
      [...picker.options].map((o) => o.value),
      ['', 'm', 'w1'],
    )
    fireEvent.change(picker, { target: { value: 'w1' } })
    fireEvent.change(screen.getByRole('combobox', { name: /Source/ }), {
      target: { value: '' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Apply' }))
    const lines = await screen.findByRole('region', {
      name: 'System log of w1',
    })
    within(lines).getByText('listening 1')
    within(lines).getByText('engine warn')
    within(lines).getByRole('button', { name: 'Older' })
    screen.getByText(/Lines are read from w1 over its link/)
    // Text that matches nothing.
    fireEvent.change(screen.getByRole('textbox', { name: /Text/ }), {
      target: { value: 'nothing' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Apply' }))
    await screen.findByText('No lines match.')
    assert.equal(where.path, '/logs?tab=system&node=w1&q=nothing')
    // The node stops: its 503 note.
    fireEvent.change(screen.getByRole('textbox', { name: /Text/ }), {
      target: { value: 'gone' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Apply' }))
    await screen.findByText('w1 cannot be read now')
    screen.getByText('node w1 is not connected')
    screen.getByRole('button', { name: 'Retry' })
  })

  it('M4 types the node when the mesh is not readable, and words another failure plainly', async () => {
    renderApp({
      path: '/logs?tab=system&node=ghost',
      replies: replies({
        '/api/v2/logs/status': {
          ...STATUS,
          store: 'opensearch',
          systemSource: 'opensearch',
        },
        '/api/v2/mesh': { status: 403, body: { error: 'Forbidden' } },
        '/api/v2/logs/system': {
          status: 404,
          body: { error: 'unknown node ghost' },
        },
      }),
    })
    await screen.findByText('System lines could not be read')
    screen.getByText('unknown node ghost')
    const field = screen.getByRole('textbox', {
      name: /Node/,
    }) as HTMLInputElement
    assert.equal(field.value, 'ghost')
    await screen.findByText(/OpenSearch, 30 days/)
    assert.equal(screen.queryByText(/over its link/), null)
  })

  it('M4 is hidden from the nav without audit.read, and hidden on the host for a manager', async () => {
    const navLabels = (): string[] =>
      [...document.querySelectorAll('.m-sidebar nav .m-navitem')].map(
        (a) => a.textContent ?? '',
      )
    renderApp({ path: '/logs', replies: replies() })
    await screen.findByRole('heading', { level: 1, name: 'Logs' })
    assert(navLabels().some((text) => text.includes('Logs')))
    cleanup()
    renderApp({
      path: '/logs',
      replies: shellReplies('developer', 'master'),
    })
    await screen.findByRole('heading', {
      name: 'Logs is for managers and administrators',
    })
    assert(!navLabels().some((text) => text.includes('Logs')))
    cleanup()
    renderApp({
      node: nodeInfo('host'),
      path: '/logs',
      replies: shellReplies('manager', 'host'),
    })
    await screen.findByRole('heading', { level: 1, name: 'Not found' })
    assert(!navLabels().some((text) => text.includes('Logs')))
    assert.equal(redactedWords(1), '[redacted, 1 character]')
  })
})
