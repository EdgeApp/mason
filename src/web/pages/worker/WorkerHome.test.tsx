import assert from 'node:assert/strict'
import { act, cleanup, render, screen, within } from '@testing-library/react'
import { afterEach, describe, it } from 'mocha'
import type {
  EngineDevice,
  WorkerMaster,
  WorkerNodeInfo,
  WorkerRun,
} from '../../../shared/api/index.js'
import { ApiClient } from '../../api/client.js'
import { fakeNode, until, type Reply } from '../../test/render.js'
import { WorkerApp } from './WorkerApp.js'
import { GRACE_OVER, workerPageTiming } from './WorkerHome.js'

const workerNode = (fields: Partial<WorkerNodeInfo> = {}): WorkerNodeInfo => ({
  role: 'worker',
  version: '0.9.0',
  state: 'ok',
  cli: { oldest: '0.9.0' },
  engine: { state: 'running', restarts: 0, version: '4.1.0' },
  ...fields,
})

const master = (fields: Partial<WorkerMaster> = {}): WorkerMaster => ({
  name: 'master.example',
  address: 'https://master.example:19501',
  connected: true,
  // Read at each call: a long run imports this file well before the case runs.
  lastSeen: Date.now() - 30_000,
  state: 'ok',
  ...fields,
})

const device = (
  id: string,
  fields: Partial<EngineDevice> = {},
): EngineDevice => ({
  id,
  platform: 'android',
  kind: 'device',
  name: id.split('@')[0],
  ...fields,
})

const run = (n: number, fields: Partial<WorkerRun> = {}): WorkerRun => ({
  key: `job${n}/page/1`,
  project: 'pages',
  branch: 'master',
  runId: `run${n}`,
  stage: 'page',
  started: Date.now() - 120_000,
  result: 'succeeded',
  finished: Date.now() - 60_000,
  ...fields,
})

/** The worker's page over a fake worker, with these answers over the defaults. */
function open(
  node: WorkerNodeInfo,
  table: Record<string, Reply> = {},
): ReturnType<typeof fakeNode> {
  const fake = fakeNode({
    '/api/v2/node': node,
    '/api/v2/session': {
      accountId: 7,
      name: 'Devon',
      role: 'developer',
      csrf: 'proof',
      permissions: ['testDevices.read'],
      emails: [],
      sub: 'account:7',
    },
    '/api/v2/worker/master': master(),
    '/api/v2/worker/runs': { current: [], recent: [] },
    '/api/v2/test-devices/hub': {
      ok: true,
      hub: { name: 'w1', version: '4.1.0' },
    },
    '/api/v2/test-devices/devices': {
      devices: [
        device('pixel@w1', {
          name: 'Pixel 8',
          lease: {
            holder: 'account:9',
            label: 'e6',
            startsAt: '2025-06-01T00:00:00Z',
            expiresAt: '2030-01-01T00:00:00Z',
          },
        }),
        device('iphone@w1', { platform: 'ios', name: 'iPhone 13 Pro' }),
        device('other@w2', { name: 'Elsewhere' }),
      ],
    },
    ...table,
  })
  const client = new ApiClient({ signIn: (): string => '/', fetch: fake.fetch })
  render(<WorkerApp node={node} client={client} />)
  return fake
}

const heading = async (): Promise<void> => {
  await screen.findByRole('heading', { level: 1, name: 'This worker' })
}

describe('The worker’s page', () => {
  afterEach(() => {
    cleanup()
    workerPageTiming.refreshMs = 10_000
  })

  it('shows its own devices, the master connected, the account and the version; no lease buttons', async () => {
    open(workerNode())
    await heading()
    await screen.findByText('Pixel 8')
    screen.getByText('iPhone 13 Pro')
    assert.equal(screen.queryByText('Elsewhere'), null)
    const row = (id: string): HTMLElement =>
      document.querySelector(`[data-device="${id}"]`) as HTMLElement
    within(row('pixel@w1')).getByText('Leased: e6')
    within(row('iphone@w1')).getByText('Free')
    screen.getByText('Connected')
    screen.getByText('master.example')
    screen.getByText('https://master.example:19501')
    screen.getByText('now')
    await screen.findByText('Devon')
    screen.getByText('v0.9.0')
    await screen.findByText('No runs on this worker yet')
    assert.equal(screen.queryAllByRole('button').length, 0)
    assert.equal(document.title, 'Worker · Mason')
  })

  it('lists current and recent runs, and hides Runs on a 403', async () => {
    open(workerNode(), {
      '/api/v2/worker/runs': {
        current: [run(3, { result: undefined, finished: undefined })],
        recent: [run(1), run(2, { project: 'other', result: 'failed' })],
      },
    })
    const recent = await screen.findByRole('list', { name: 'Recent runs' })
    assert.equal(within(recent).getAllByRole('listitem').length, 2)
    within(recent).getByText('other · page')
    within(recent).getByText('Failed')
    const current = screen.getByRole('list', { name: 'Current runs' })
    within(current).getByText('Running')
    cleanup()
    open(workerNode(), {
      '/api/v2/worker/runs': {
        status: 403,
        body: { error: 'Not allowed for the tester role' },
      },
    })
    await screen.findByText('Pixel 8')
    await until(
      () => screen.queryByRole('heading', { name: 'Runs' }) == null,
      'no Runs section',
    )
    assert.equal(screen.queryByText('Not allowed for the tester role'), null)
  })

  it('waitingForMaster: the master unreachable since its last contact, devices still listed', async () => {
    open(workerNode({ state: 'waitingForMaster' }), {
      '/api/v2/worker/master': master({
        connected: false,
        state: 'waitingForMaster',
      }),
    })
    await screen.findByText(/^Master unreachable since /)
    screen.getByText('Pixel 8')
    assert.equal(screen.queryByText('Connected'), null)
  })

  it('offlineGraceOver as the first state: the sentence, no devices or runs, no reads', async () => {
    const fake = open(workerNode({ state: 'offlineGraceOver' }))
    await heading()
    screen.getByText(GRACE_OVER)
    assert.equal(screen.queryByText('Pixel 8'), null)
    assert.equal(screen.queryByRole('heading', { name: 'Runs' }), null)
    assert(!fake.requests.some((line) => line.includes('/api/v2/worker/')))
  })

  it('a read answering 503 re-reads the node and, past the grace, turns to the sentence', async () => {
    const fake = open(workerNode(), {
      '/api/v2/worker/master': {
        status: 503,
        body: { error: 'This worker has not reached its master for 80 hours' },
      },
    })
    fake.set('/api/v2/node', workerNode({ state: 'offlineGraceOver' }))
    await screen.findByText(GRACE_OVER)
    assert(fake.requests.includes('GET /api/v2/node'))
    assert.equal(screen.queryByText('Pixel 8'), null)
  })

  it('no engine: says so and reads no devices; keeps the master and runs', async () => {
    const node = workerNode()
    delete node.engine
    const fake = open(node)
    await screen.findByText('This worker runs no device engine')
    await screen.findByText('Connected')
    await screen.findByText('No runs on this worker yet')
    assert(!fake.requests.some((line) => line.includes('/api/v2/test-devices')))
  })

  it('an engine starting: says so, and lists the devices once a re-read finds it running', async () => {
    workerPageTiming.refreshMs = 50
    const fake = open(
      workerNode({ engine: { state: 'starting', restarts: 0 } }),
    )
    await screen.findByText('The device engine is starting')
    assert(!fake.requests.some((line) => line.includes('/api/v2/test-devices')))
    fake.set('/api/v2/node', workerNode())
    await screen.findByText('Pixel 8', {}, { timeout: 3000 })
  })

  it('a devices read answering 503 while the node is ok: the sentence in the devices section only', async () => {
    open(workerNode(), {
      '/api/v2/test-devices/devices': {
        status: 503,
        body: { error: 'This node has no device engine' },
      },
    })
    await screen.findByText('This node has no device engine')
    await screen.findByText('Connected')
    await screen.findByText('No runs on this worker yet')
  })

  it('any other address is not found, with a way back', async () => {
    history.replaceState(null, '', '/runs/12')
    try {
      open(workerNode())
      await screen.findByRole('heading', {
        level: 1,
        name: 'There is no such page',
      })
      await act(async () => {
        screen.getByRole('link', { name: 'This worker' }).click()
      })
      await heading()
    } finally {
      history.replaceState(null, '', '/')
    }
  })
})
