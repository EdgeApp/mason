import assert from 'node:assert/strict'
import { act, cleanup, fireEvent, screen, within } from '@testing-library/react'
import { afterEach, describe, it } from 'mocha'
import type { OpenSearchStatus } from '../../../../shared/api/logShipping.js'
import { until } from '../../../test/render.js'
import {
  ACCOUNTS,
  accountsFixture,
  card,
  LOG_SHIPPING,
  LOGS_STATUS,
  logsStatus,
  openSettings,
  provisionedCluster,
  recorder,
  requested,
  text,
  toasted,
} from '../../../test/settings.js'
import {
  formKey,
  LOGS_REFRESH_MS,
  logsPending,
  queueBytes,
  queueSentence,
  retentionDays,
  storeSentence,
  switchPercent,
} from './logs.js'

afterEach(() => cleanup())

const CHECK = 'POST /api/v2/logs/opensearch/check'
const OPTIONS = '/api/v2/logs/opensearch/options'
const PROVISION = 'POST /api/v2/logs/opensearch/provision'
const PROVISIONED = 'DELETE /api/v2/logs/opensearch/provisioned'

/**
 * A connected cluster, made per call so its last write, 30 seconds before
 * the call, reads as "now" however long the suite has run.
 */
const connected = (): OpenSearchStatus =>
  logsStatus({
    store: 'opensearch',
    connection: {
      host: 'logs.example.com:9200',
      username: 'mason',
      version: '2.19.8',
      clusterName: 'mason-logs',
      health: 'green',
      ism: true,
    },
    retentionDays: 45,
    retention: 'ism',
    systemSource: 'opensearch',
    lastWrite: { at: Date.now() - 30_000, ok: true },
  })

const storedSetting = {
  store: 'local',
  url: 'https://logs.example.com:9200',
  username: 'mason',
  password: { set: true },
  indexPrefix: 'mason',
  retentionDays: 30,
  tailMb: 4,
  queueMb: 1024,
}

const type = (
  scope: HTMLElement,
  label: string | RegExp,
  value: string,
): void => {
  fireEvent.change(within(scope).getByLabelText(label), { target: { value } })
}

/** The Logs card, once its status is drawn. */
const logsCard = async (): Promise<HTMLElement> => {
  const logs = await card('Logs')
  await until(
    () => logs.querySelector('[data-logs="store"]') != null,
    'the store',
  )
  return logs
}

const part = (logs: HTMLElement, name: string): string =>
  text(logs.querySelector(`[data-logs="${name}"]`))

/** Runs a test with setInterval recorded: each timer's period, callback and whether it was cleared. */
async function withTimers(
  run: (
    timers: Array<{ ms: number; tick: () => void; cleared: boolean }>,
  ) => Promise<void>,
): Promise<void> {
  const timers: Array<{ ms: number; tick: () => void; cleared: boolean }> = []
  const real = globalThis.setInterval
  const realClear = globalThis.clearInterval
  globalThis.setInterval = ((tick: () => void, ms: number) => {
    timers.push({ ms, tick, cleared: false })
    return timers.length as unknown as ReturnType<typeof setInterval>
  }) as typeof setInterval
  globalThis.clearInterval = ((handle: number) => {
    const timer = timers[handle - 1]
    if (timer != null) timer.cleared = true
  }) as unknown as typeof clearInterval
  try {
    await run(timers)
  } finally {
    globalThis.setInterval = real
    globalThis.clearInterval = realClear
  }
}

describe('Settings → Logs, its words', () => {
  it('says the store, the queue, the retention and the switch’s share', () => {
    assert.equal(storeSentence(logsStatus()), 'Local store, 30 days')
    assert.equal(
      storeSentence(connected()),
      'OpenSearch logs.example.com:9200, 2.19.8, health green, 45 days, retention by ISM',
    )
    assert.equal(
      storeSentence(
        logsStatus({
          store: 'opensearch',
          connection: { host: 'h:9200', username: 'u' },
          retentionDays: 30,
        }),
      ),
      'OpenSearch h:9200, 30 days, retention by the master',
    )
    assert.equal(
      storeSentence(logsStatus({ store: 'opensearch', retentionDays: 60 })),
      'OpenSearch, 60 days, retention by the master',
    )
    assert.equal(
      queueSentence({
        rows: 0,
        bytes: 0,
        boundBytes: 1_073_741_824,
        droppedSystem: 0,
      }),
      'Queue: 0 rows, 0 B of 1 GB',
    )
    assert.equal(
      queueSentence({
        rows: 1,
        bytes: 2_500_000,
        boundBytes: 67_108_864,
        droppedSystem: 1,
      }),
      'Queue: 1 row, 2.4 MB of 64 MB, 1 system line dropped',
    )
    assert.equal(
      queueSentence({
        rows: 1200,
        bytes: 10,
        boundBytes: 10,
        droppedSystem: 3400,
      }),
      'Queue: 1,200 rows, 10 B of 10 B, 3,400 system lines dropped',
    )
    assert.equal(queueBytes(1023), '1023 B')
    assert.equal(queueBytes(1024), '1 KB')
    assert.equal(queueBytes(1_048_576), '1 MB')
    assert.equal(queueBytes(1_610_612_736), '1.5 GB')
    assert.equal(queueBytes(2 ** 50), '1024 TB')
    assert.equal(retentionDays('29'), undefined)
    assert.equal(retentionDays('30'), 30)
    assert.equal(retentionDays(' 365 '), 365)
    assert.equal(retentionDays('366'), undefined)
    assert.equal(retentionDays('4.5'), undefined)
    assert.equal(retentionDays(''), undefined)
    assert.equal(switchPercent(0, 0), 0)
    assert.equal(switchPercent(50, 200), 25)
    assert.equal(switchPercent(300, 200), 100)
    assert.notEqual(
      formKey({ store: 'local', retentionDays: 30 }),
      formKey({ store: 'local', retentionDays: 45 }),
    )
    assert.equal(
      formKey({ store: 'local', provisioned: provisionedCluster() }),
      formKey({ store: 'local' }),
    )
    assert.equal(logsPending(undefined), false)
    assert.equal(logsPending(logsStatus()), false)
    const started = {
      to: 'opensearch' as const,
      copied: 0,
      total: 10,
      startedAt: 0,
    }
    assert.equal(
      logsPending(logsStatus({ switch: { ...started, phase: 'copy' } })),
      true,
    )
    assert.equal(
      logsPending(logsStatus({ switch: { ...started, phase: 'done' } })),
      false,
    )
    assert.equal(
      logsPending(
        logsStatus({ provisioned: provisionedCluster({ state: 'creating' }) }),
      ),
      true,
    )
    assert.equal(
      logsPending(logsStatus({ provisioned: provisionedCluster() })),
      false,
    )
  })
})

describe('Settings → Logs', () => {
  it('shows the local store with its queue, and a manager reads it without controls', async () => {
    openSettings({}, 'manager')
    const logs = await logsCard()
    assert.equal(part(logs, 'store'), 'Local store, 30 days')
    assert.equal(part(logs, 'queue'), 'Queue: 0 rows, 0 B of 1 GB')
    within(logs).getByText('Administrators change this')
    assert.equal(within(logs).queryByRole('button'), null)
    assert.equal(within(logs).queryByLabelText('URL'), null)
    assert.equal(
      within(logs).queryByRole('form', { name: 'OpenSearch connection' }),
      null,
    )
  })

  it('shows a connected cluster: health, retention by ISM or the master, the last write, rejected rows', async () => {
    openSettings({ [LOGS_STATUS]: connected() })
    let logs = await logsCard()
    assert.equal(
      part(logs, 'store'),
      'OpenSearch logs.example.com:9200, 2.19.8, health green, 45 days, retention by ISM',
    )
    within(logs).getByText('Health green')
    assert.equal(part(logs, 'last-write'), 'Last write now')
    within(logs).getByRole('button', { name: 'Disconnect' })
    within(logs).getByRole('button', { name: 'Save' })
    assert.equal(
      within(logs).queryByRole('button', { name: 'Create on DigitalOcean' }),
      null,
    )
    assert.equal(logs.querySelector('[data-logs="rejected"]'), null)
    cleanup()
    openSettings({
      [LOGS_STATUS]: logsStatus({
        ...connected(),
        connection: {
          ...connected().connection!,
          health: 'yellow',
          ism: false,
        },
        retention: 'master',
        retentionMessage:
          'The cluster has no ISM: the master deletes indices past 45 days.',
        rejected: 2,
        lastWrite: { at: Date.now() - 120_000, ok: false, error: 'HTTP 500' },
      }),
    })
    logs = await logsCard()
    assert.match(
      part(logs, 'store'),
      /health yellow, 45 days, retention by the master$/,
    )
    within(logs).getByText(
      'The cluster has no ISM: the master deletes indices past 45 days.',
    )
    assert.equal(part(logs, 'last-write'), 'Last write 2m ago failed: HTTP 500')
    assert.equal(
      part(logs, 'rejected'),
      '2 malformed rows kept aside in the rejected index',
    )
  })

  it('shows an unreachable cluster’s last error', async () => {
    openSettings({
      [LOGS_STATUS]: logsStatus({
        ...connected(),
        connection: { host: 'logs.example.com:9200', username: 'mason' },
        unreachableSince: Date.now() - 600_000,
        lastProbe: {
          at: Date.now(),
          ok: false,
          error: 'OpenSearch is unreachable: connect ECONNREFUSED',
        },
        rejected: 1,
      }),
    })
    const logs = await logsCard()
    within(logs).getByText(
      'OpenSearch unreachable since 10m ago: OpenSearch is unreachable: connect ECONNREFUSED',
    )
    assert.equal(
      part(logs, 'rejected'),
      '1 malformed row kept aside in the rejected index',
    )
  })

  it('shows a switch’s progress and its error, and reads again every 2 s while it runs', async () => {
    await withTimers(async (timers) => {
      const app = openSettings({
        [LOGS_STATUS]: logsStatus({
          switch: {
            to: 'opensearch',
            phase: 'copy',
            copied: 1200,
            total: 4800,
            startedAt: Date.now(),
            error: 'OpenSearch is unreachable: timeout',
          },
        }),
      })
      const logs = await logsCard()
      assert.equal(
        part(logs, 'switch').split('OpenSearch is')[0],
        'Switching to OpenSearch: copy, 1,200 of 4,800 records copied',
      )
      const bar = within(logs).getByRole('progressbar')
      assert.equal(bar.getAttribute('aria-valuenow'), '25')
      within(logs).getByText('OpenSearch is unreachable: timeout')
      const timer = timers.find((entry) => entry.ms === LOGS_REFRESH_MS)
      assert.ok(timer, 'the refresh')
      const before = app.node.requests.filter(
        (r) => r === `GET ${LOGS_STATUS}`,
      ).length
      await act(async () => timer.tick())
      await until(
        () =>
          app.node.requests.filter((r) => r === `GET ${LOGS_STATUS}`).length >
          before,
        'a second read',
      )
    })
    cleanup()
    // A finished switch with no error shows no bar.
    openSettings({
      [LOGS_STATUS]: logsStatus({
        ...connected(),
        switch: {
          to: 'opensearch',
          phase: 'done',
          copied: 10,
          total: 10,
          startedAt: 0,
        },
      }),
    })
    const logs = await logsCard()
    assert.equal(within(logs).queryByRole('progressbar'), null)
  })

  it('shows a cluster being created, online, or failed with its message; Create again only when the failed one was never created; no connection form while creating', async () => {
    for (const [cluster, words] of [
      [
        provisionedCluster({
          state: 'creating',
          createdAt: Date.now() - 120_000,
        }),
        'DigitalOcean cluster mason-logs-master00 in nyc3, creating since 2m ago',
      ],
      [
        provisionedCluster(),
        'DigitalOcean cluster mason-logs-master00 in nyc3',
      ],
      [
        provisionedCluster({
          state: 'failed',
          databaseId: '',
          error:
            'DigitalOcean POST /databases: 422 You have reached the database cluster limit for your account',
        }),
        'DigitalOcean cluster mason-logs-master00 in nyc3: DigitalOcean POST /databases: 422 You have reached the database cluster limit for your account',
      ],
      [
        provisionedCluster({
          state: 'failed',
          error:
            'mason-logs-master00 is still not online after 45 minutes; the cluster is left in your DigitalOcean account',
        }),
        'DigitalOcean cluster mason-logs-master00 in nyc3: mason-logs-master00 is still not online after 45 minutes; the cluster is left in your DigitalOcean account',
      ],
    ] as const) {
      const app = openSettings({
        [LOGS_STATUS]: logsStatus({ provisioned: cluster }),
      })
      const logs = await logsCard()
      // The master connects a cluster being created, and refuses another
      // connection meanwhile.
      if (cluster.state === 'creating') {
        await within(logs).findByText(
          'mason-logs-master00 is connected once it is online. To connect another cluster, delete it first.',
        )
        await until(
          () => app.node.requests.includes(`GET ${LOG_SHIPPING}`),
          'the setting read',
        )
        assert.equal(within(logs).queryByLabelText('URL'), null)
      } else await within(logs).findByLabelText('URL')
      const line = logs.querySelector('[data-logs="cluster"]')!
      assert.equal(text(line.querySelector('p')), words)
      assert.equal(text(line.querySelector('.m-status')), cluster.state)
      // Create again only after a failure that left no cluster in the
      // account; one that did is deleted first.
      assert.equal(
        within(logs).queryByRole('button', {
          name: 'Create on DigitalOcean',
        }) != null,
        cluster.state === 'failed' && cluster.databaseId === '',
      )
      assert.notEqual(
        within(logs).queryByRole('button', { name: 'Delete cluster' }),
        null,
      )
      cleanup()
    }
  })

  it('Test connection shows the version or the error, with the stored password kept', async () => {
    const check = recorder((_body, n) =>
      n === 1
        ? { status: 400, body: { error: 'OpenSearch refused the credentials' } }
        : {
            status: 200,
            body: {
              ok: true,
              version: '2.19.8',
              clusterName: 'mason-logs',
              health: 'green',
              ism: true,
            },
          },
    )
    openSettings({ [LOG_SHIPPING]: storedSetting, [CHECK]: check.reply })
    const logs = await logsCard()
    await within(logs).findByLabelText('URL')
    assert.equal(
      (within(logs).getByLabelText('URL') as HTMLInputElement).value,
      'https://logs.example.com:9200',
    )
    within(logs).getByText('Set')
    fireEvent.click(
      within(logs).getByRole('button', { name: 'Test connection' }),
    )
    await within(logs).findByText('OpenSearch refused the credentials')
    fireEvent.click(
      within(logs).getByRole('button', { name: 'Test connection' }),
    )
    await within(logs).findByText(
      'Reached OpenSearch 2.19.8, cluster mason-logs, health green, with ISM',
    )
    assert.deepEqual(check.bodies[1], {
      url: 'https://logs.example.com:9200',
      username: 'mason',
      password: { keep: true },
    })
  })

  it('Connect sends the form, keeping an unchanged password; the retention refuses 29 and 366', async () => {
    const save = recorder(() => ({ status: 200, body: {} }))
    const app = openSettings({
      [LOG_SHIPPING]: storedSetting,
      [`PUT ${LOG_SHIPPING}`]: save.reply,
    })
    const logs = await logsCard()
    const form = await within(logs).findByRole('form', {
      name: 'OpenSearch connection',
    })
    for (const days of ['29', '366']) {
      type(form, 'Retention days', days)
      fireEvent.click(within(form).getByRole('button', { name: 'Connect' }))
      await within(form).findByText('Enter whole days from 30 to 365.')
    }
    assert.equal(save.bodies.length, 0)
    type(form, 'Retention days', '45')
    type(
      form,
      /CA certificate/,
      ' -----BEGIN CERTIFICATE-----\nAA\n-----END CERTIFICATE----- ',
    )
    fireEvent.click(within(form).getByRole('button', { name: 'Connect' }))
    await toasted('Connecting OpenSearch')
    assert.deepEqual(save.bodies, [
      {
        store: 'opensearch',
        url: 'https://logs.example.com:9200',
        username: 'mason',
        password: { keep: true },
        caCertificate:
          '-----BEGIN CERTIFICATE-----\nAA\n-----END CERTIFICATE-----',
        retentionDays: 45,
      },
    ])
    await until(
      () =>
        app.node.requests.filter((r) => r === `GET ${LOGS_STATUS}`).length >= 2,
      'the status read again',
    )
  })

  it('Connect needs a URL, a username and a password, and clears an emptied certificate', async () => {
    const save = recorder((_body, n) =>
      n === 1
        ? { status: 400, body: { error: 'OpenSearch refused the credentials' } }
        : { status: 200, body: {} },
    )
    openSettings({
      [LOG_SHIPPING]: {
        ...storedSetting,
        url: undefined,
        username: undefined,
        password: { set: false },
      },
      [`PUT ${LOG_SHIPPING}`]: save.reply,
    })
    const logs = await logsCard()
    const form = await within(logs).findByRole('form', {
      name: 'OpenSearch connection',
    })
    fireEvent.click(within(form).getByRole('button', { name: 'Connect' }))
    await within(form).findByText('Enter the cluster’s https address.')
    within(form).getByText('Enter the username.')
    within(form).getByText('Enter the password.')
    fireEvent.click(
      within(form).getByRole('button', { name: 'Test connection' }),
    )
    assert.equal(save.bodies.length, 0)
    type(form, 'URL', 'https://127.0.0.1:19690')
    type(form, 'Username', 'admin')
    type(form, 'Password', 'pw')
    fireEvent.click(within(form).getByRole('button', { name: 'Connect' }))
    await within(form).findByText('OpenSearch refused the credentials')
    assert.deepEqual(save.bodies[0], {
      store: 'opensearch',
      url: 'https://127.0.0.1:19690',
      username: 'admin',
      password: 'pw',
      retentionDays: 30,
    })
    cleanup()
    // Connected with a stored certificate: Save, and an emptied field clears it.
    const again = recorder(() => ({ status: 200, body: {} }))
    openSettings({
      [LOGS_STATUS]: connected(),
      [LOG_SHIPPING]: {
        ...storedSetting,
        store: 'opensearch',
        caCertificate: 'PEM',
      },
      [`PUT ${LOG_SHIPPING}`]: again.reply,
    })
    const card2 = await logsCard()
    const form2 = await within(card2).findByRole('form', {
      name: 'OpenSearch connection',
    })
    type(form2, /CA certificate/, '')
    fireEvent.click(within(form2).getByRole('button', { name: 'Save' }))
    await toasted('OpenSearch saved')
    assert.deepEqual(again.bodies[0], {
      store: 'opensearch',
      url: 'https://logs.example.com:9200',
      username: 'mason',
      password: { keep: true },
      retentionDays: 30,
      caCertificate: '',
    })
    // The stored password is not sent toward another URL or username.
    type(form2, 'URL', 'https://elsewhere.example.com:9200')
    fireEvent.click(within(form2).getByRole('button', { name: 'Save' }))
    await within(form2).findByText('Enter the password for the new URL.')
    type(form2, 'URL', 'https://logs.example.com:9200')
    type(form2, 'Username', 'someone-else')
    fireEvent.click(
      within(form2).getByRole('button', { name: 'Test connection' }),
    )
    await within(form2).findByText('Enter the password for the new username.')
    assert.equal(again.bodies.length, 1)
  })

  it('after Connect it reads the status every 2 s for a while, and the form takes what is then stored', async () => {
    await withTimers(async (timers) => {
      const app = openSettings({
        [LOG_SHIPPING]: { ...storedSetting, url: undefined },
        [`PUT ${LOG_SHIPPING}`]: { status: 200, body: {} },
      })
      const logs = await logsCard()
      const form = await within(logs).findByRole('form', {
        name: 'OpenSearch connection',
      })
      assert.equal(
        timers.filter((entry) => entry.ms === LOGS_REFRESH_MS).length,
        0,
      )
      type(form, 'URL', 'https://127.0.0.1:19690')
      // A new URL takes its password: the stored one stays with its URL.
      type(form, 'Password', 'pw')
      type(form, 'Retention days', '45')
      // The master has switched: the status and the setting say so.
      app.node.set(LOGS_STATUS, connected())
      app.node.set(LOG_SHIPPING, {
        ...storedSetting,
        store: 'opensearch',
        url: 'https://127.0.0.1:19690',
        retentionDays: 45,
      })
      fireEvent.click(within(form).getByRole('button', { name: 'Connect' }))
      await toasted('Connecting OpenSearch')
      await until(
        () => timers.some((entry) => entry.ms === LOGS_REFRESH_MS),
        'the refresh',
      )
      await until(
        () => part(logs, 'store').startsWith('OpenSearch logs.example.com'),
        'connected',
      )
      const again = await within(logs).findByRole('form', {
        name: 'OpenSearch connection',
      })
      await until(
        () =>
          (within(again).getByLabelText('Retention days') as HTMLInputElement)
            .value === '45',
        'the stored retention',
      )
      assert.equal(
        (within(again).getByLabelText('URL') as HTMLInputElement).value,
        'https://127.0.0.1:19690',
      )
      within(again).getByRole('button', { name: 'Save' })
      const reads = app.node.requests.filter(
        (r) => r === `GET ${LOGS_STATUS}`,
      ).length
      const timer = timers
        .filter((entry) => entry.ms === LOGS_REFRESH_MS)
        .at(-1)!
      await act(async () => timer.tick())
      await until(
        () =>
          app.node.requests.filter((r) => r === `GET ${LOGS_STATUS}`).length >
          reads,
        'a read on the tick',
      )
    })
  })

  it('keeps reading a while after the master connects a cluster it created, until the health is known', async () => {
    await withTimers(async (timers) => {
      const app = openSettings({
        [LOGS_STATUS]: logsStatus({
          provisioned: provisionedCluster({ state: 'creating' }),
        }),
      })
      const logs = await logsCard()
      const live = (): Array<{ tick: () => void }> =>
        timers.filter((entry) => entry.ms === LOGS_REFRESH_MS && !entry.cleared)
      await until(() => live().length === 1, 'the refresh while creating')
      // Online and connected, before the master has read the cluster.
      app.node.set(
        LOGS_STATUS,
        logsStatus({
          ...connected(),
          connection: { host: 'logs.example.com:9200', username: 'mason' },
          provisioned: provisionedCluster(),
        }),
      )
      await act(async () => live()[0]!.tick())
      await until(
        () => part(logs, 'store').startsWith('OpenSearch logs.example.com'),
        'connected',
      )
      assert.equal(live().length, 1, 'still reading')
      app.node.set(
        LOGS_STATUS,
        logsStatus({ ...connected(), provisioned: provisionedCluster() }),
      )
      await act(async () => live()[0]!.tick())
      await until(() => /health green/.test(part(logs, 'store')), 'the health')
      await until(
        () =>
          app.node.requests.filter((r) => r === `GET ${LOG_SHIPPING}`).length >=
          2,
        'the setting read again',
      )
    })
  })

  it('Disconnect asks first, then keeps the logs on this master', async () => {
    const save = recorder((_body, n) =>
      n === 1
        ? { status: 500, body: { error: 'The master is busy' } }
        : { status: 200, body: {} },
    )
    openSettings({
      [LOGS_STATUS]: connected(),
      [LOG_SHIPPING]: { ...storedSetting, store: 'opensearch' },
      [`PUT ${LOG_SHIPPING}`]: save.reply,
    })
    const logs = await logsCard()
    fireEvent.click(within(logs).getByRole('button', { name: 'Disconnect' }))
    let alert = await screen.findByRole('alertdialog')
    within(alert).getByText(
      'New records will be kept on this master. OpenSearch keeps its history.',
    )
    fireEvent.click(within(alert).getByRole('button', { name: 'Cancel' }))
    await until(() => screen.queryByRole('alertdialog') == null, 'closed')
    assert.equal(save.bodies.length, 0)
    fireEvent.click(within(logs).getByRole('button', { name: 'Disconnect' }))
    alert = await screen.findByRole('alertdialog')
    fireEvent.click(within(alert).getByRole('button', { name: 'Disconnect' }))
    await within(logs).findByText('The master is busy')
    fireEvent.click(within(logs).getByRole('button', { name: 'Disconnect' }))
    alert = await screen.findByRole('alertdialog')
    fireEvent.click(within(alert).getByRole('button', { name: 'Disconnect' }))
    await toasted('Logs kept on this master')
    assert.deepEqual(save.bodies, [{ store: 'local' }, { store: 'local' }])
  })

  it('Create on DigitalOcean loads the chosen account’s options, needs a region and a size, confirms and posts', async () => {
    const provision = recorder(() => ({
      status: 202,
      body: { provisioned: provisionedCluster({ state: 'creating' }) },
    }))
    const app = openSettings({
      [ACCOUNTS]: [
        ...accountsFixture(),
        {
          id: 'do-2',
          name: 'DigitalOcean 2',
          provider: 'digitalocean',
          key: { set: true },
          adminKeyed: true,
        },
      ],
      [OPTIONS]: (url: string) =>
        new Response(
          JSON.stringify({
            account: new URL(url, 'https://m').searchParams.get('account'),
            regions: ['nyc3', 'sfo3'],
            versions: ['1', '2'],
            sizes: ['db-s-1vcpu-2gb', 'db-s-2vcpu-4gb'],
          }),
        ),
      [PROVISION]: provision.reply,
    })
    const logs = await logsCard()
    fireEvent.click(
      within(logs).getByRole('button', { name: 'Create on DigitalOcean' }),
    )
    const sheet = await screen.findByRole('dialog', {
      name: 'Create on DigitalOcean',
    })
    await requested(app, `GET ${OPTIONS}?account=do-main`)
    await until(
      () =>
        !(within(sheet).getByLabelText('Region') as HTMLSelectElement).disabled,
      'the options',
    )
    fireEvent.change(within(sheet).getByLabelText('Account'), {
      target: { value: 'do-2' },
    })
    await requested(app, `GET ${OPTIONS}?account=do-2`)
    await until(
      () =>
        !(within(sheet).getByLabelText('Region') as HTMLSelectElement).disabled,
      'the second account’s options',
    )
    assert.deepEqual(
      [
        ...(within(sheet).getByLabelText('Version') as HTMLSelectElement)
          .options,
      ].map((option) => option.value),
      ['', '2', '1'],
    )
    fireEvent.click(
      within(sheet).getByRole('button', { name: 'Create cluster' }),
    )
    await within(sheet).findByText('Choose a region.')
    within(sheet).getByText('Choose a size.')
    assert.equal(screen.queryByRole('alertdialog'), null)
    fireEvent.change(within(sheet).getByLabelText('Region'), {
      target: { value: 'sfo3' },
    })
    fireEvent.change(within(sheet).getByLabelText('Size'), {
      target: { value: 'db-s-1vcpu-2gb' },
    })
    fireEvent.click(
      within(sheet).getByRole('button', { name: 'Create cluster' }),
    )
    let alert = await screen.findByRole('alertdialog')
    within(alert).getByText(
      'This creates a billed Managed OpenSearch cluster in DigitalOcean 2.',
    )
    fireEvent.click(within(alert).getByRole('button', { name: 'Cancel' }))
    await until(() => screen.queryByRole('alertdialog') == null, 'closed')
    assert.equal(provision.bodies.length, 0)
    fireEvent.change(within(sheet).getByLabelText('Version'), {
      target: { value: '1' },
    })
    fireEvent.click(
      within(sheet).getByRole('button', { name: 'Create cluster' }),
    )
    alert = await screen.findByRole('alertdialog')
    fireEvent.click(
      within(alert).getByRole('button', { name: 'Create cluster' }),
    )
    await toasted('Creating the cluster')
    assert.deepEqual(provision.bodies, [
      { account: 'do-2', region: 'sfo3', size: 'db-s-1vcpu-2gb', version: '1' },
    ])
  })

  it('Create on DigitalOcean shows a refusal and an unreadable options list in the sheet', async () => {
    openSettings({
      [OPTIONS]: {
        status: 401,
        body: { error: 'DigitalOcean refused the key' },
      },
    })
    const logs = await logsCard()
    fireEvent.click(
      within(logs).getByRole('button', { name: 'Create on DigitalOcean' }),
    )
    const sheet = await screen.findByRole('dialog', {
      name: 'Create on DigitalOcean',
    })
    await within(sheet).findByText(
      'DigitalOcean’s options could not be read: DigitalOcean refused the key',
    )
    cleanup()
    openSettings({
      [OPTIONS]: {
        account: 'do-main',
        regions: ['nyc3'],
        versions: ['2'],
        sizes: ['db-s-1vcpu-2gb'],
      },
      [PROVISION]: {
        status: 409,
        body: { error: 'A cluster is already being created' },
      },
    })
    const again = await logsCard()
    fireEvent.click(
      within(again).getByRole('button', { name: 'Create on DigitalOcean' }),
    )
    const sheet2 = await screen.findByRole('dialog', {
      name: 'Create on DigitalOcean',
    })
    await until(
      () =>
        !(within(sheet2).getByLabelText('Region') as HTMLSelectElement)
          .disabled,
      'the options',
    )
    fireEvent.change(within(sheet2).getByLabelText('Region'), {
      target: { value: 'nyc3' },
    })
    fireEvent.change(within(sheet2).getByLabelText('Size'), {
      target: { value: 'db-s-1vcpu-2gb' },
    })
    fireEvent.click(
      within(sheet2).getByRole('button', { name: 'Create cluster' }),
    )
    const alert = await screen.findByRole('alertdialog')
    fireEvent.click(
      within(alert).getByRole('button', { name: 'Create cluster' }),
    )
    await within(sheet2).findByText('A cluster is already being created')
    fireEvent.click(within(sheet2).getByRole('button', { name: 'Cancel' }))
  })

  it('with no DigitalOcean account the sheet links to Cloud', async () => {
    openSettings({
      [ACCOUNTS]: accountsFixture().filter(
        (account) => account.provider !== 'digitalocean',
      ),
    })
    const logs = await logsCard()
    fireEvent.click(
      within(logs).getByRole('button', { name: 'Create on DigitalOcean' }),
    )
    const sheet = await screen.findByRole('dialog', {
      name: 'Create on DigitalOcean',
    })
    await within(sheet).findByText(
      /Add a DigitalOcean account under Cloud first/,
    )
    assert.equal(
      within(sheet)
        .getByRole('link', { name: /Cloud accounts/ })
        .getAttribute('href'),
      '/cloud',
    )
    assert.equal(
      within(sheet).queryByRole('button', { name: 'Create cluster' }),
      null,
    )
  })

  it('the sheet offers only DigitalOcean accounts an administrator keyed, and with none of them says the key must be re-entered', async () => {
    const managers = {
      id: 'do-manager',
      name: 'Manager’s DigitalOcean',
      provider: 'digitalocean' as const,
      key: { set: true },
      adminKeyed: false,
    }
    const app = openSettings({
      [ACCOUNTS]: [...accountsFixture(), managers],
      [OPTIONS]: {
        account: 'do-main',
        regions: ['nyc3'],
        versions: ['2'],
        sizes: ['db-s-1vcpu-2gb'],
      },
    })
    const logs = await logsCard()
    fireEvent.click(
      within(logs).getByRole('button', { name: 'Create on DigitalOcean' }),
    )
    const sheet = await screen.findByRole('dialog', {
      name: 'Create on DigitalOcean',
    })
    await requested(app, `GET ${OPTIONS}?account=do-main`)
    assert.deepEqual(
      [
        ...(within(sheet).getByLabelText('Account') as HTMLSelectElement)
          .options,
      ].map((option) => option.value),
      ['do-main'],
    )
    within(sheet).getByText('Only accounts whose key an administrator entered.')
    cleanup()
    openSettings({
      [ACCOUNTS]: [
        ...accountsFixture().filter(
          (account) => account.provider !== 'digitalocean',
        ),
        managers,
      ],
    })
    const again = await logsCard()
    fireEvent.click(
      within(again).getByRole('button', { name: 'Create on DigitalOcean' }),
    )
    const sheet2 = await screen.findByRole('dialog', {
      name: 'Create on DigitalOcean',
    })
    await within(sheet2).findByText(
      /An administrator must re-enter a DigitalOcean account’s key under Cloud/,
    )
    assert.equal(
      within(sheet2)
        .getByRole('link', { name: /Cloud accounts/ })
        .getAttribute('href'),
      '/cloud',
    )
    assert.equal(
      within(sheet2).queryByRole('button', { name: 'Create cluster' }),
      null,
    )
    assert.equal(within(sheet2).queryByLabelText('Account'), null)
  })

  it('Delete cluster shows only for a cluster Mason created with the local store, and sends only after its name is typed', async () => {
    // Connected to it: no Delete cluster.
    openSettings({
      [LOGS_STATUS]: logsStatus({
        ...connected(),
        provisioned: provisionedCluster(),
      }),
    })
    let logs = await logsCard()
    assert.equal(
      within(logs).queryByRole('button', { name: 'Delete cluster' }),
      null,
    )
    cleanup()
    // No cluster Mason created: none either.
    openSettings()
    logs = await logsCard()
    assert.equal(
      within(logs).queryByRole('button', { name: 'Delete cluster' }),
      null,
    )
    cleanup()
    const remove = recorder((_body, n) =>
      n === 1
        ? { status: 409, body: { error: 'Disconnect the cluster first' } }
        : { status: 204, body: undefined },
    )
    openSettings({
      [LOGS_STATUS]: logsStatus({ provisioned: provisionedCluster() }),
      [PROVISIONED]: remove.reply,
    })
    logs = await logsCard()
    fireEvent.click(
      within(logs).getByRole('button', { name: 'Delete cluster' }),
    )
    let alert = await screen.findByRole('alertdialog')
    within(alert).getByText(
      'This deletes mason-logs-master00 and every record in it from DigitalOcean.',
    )
    const confirm = within(alert).getByRole('button', {
      name: 'Delete cluster',
    })
    assert.equal((confirm as HTMLButtonElement).disabled, true)
    fireEvent.change(within(alert).getByLabelText(/to confirm/), {
      target: { value: 'mason-logs' },
    })
    assert.equal((confirm as HTMLButtonElement).disabled, true)
    fireEvent.change(within(alert).getByLabelText(/to confirm/), {
      target: { value: 'mason-logs-master00' },
    })
    assert.equal((confirm as HTMLButtonElement).disabled, false)
    fireEvent.click(confirm)
    await within(logs).findByText('Disconnect the cluster first')
    fireEvent.click(
      within(logs).getByRole('button', { name: 'Delete cluster' }),
    )
    alert = await screen.findByRole('alertdialog')
    fireEvent.change(within(alert).getByLabelText(/to confirm/), {
      target: { value: 'mason-logs-master00' },
    })
    fireEvent.click(
      within(alert).getByRole('button', { name: 'Delete cluster' }),
    )
    await toasted('mason-logs-master00 deleted')
    assert.deepEqual(remove.bodies, [
      { confirm: 'mason-logs-master00' },
      { confirm: 'mason-logs-master00' },
    ])
    fireEvent.click(
      within(logs).getByRole('button', { name: 'Delete cluster' }),
    )
    alert = await screen.findByRole('alertdialog')
    fireEvent.click(within(alert).getByRole('button', { name: 'Cancel' }))
  })

  it('shows why the status could not be read, with Retry', async () => {
    openSettings({ [LOGS_STATUS]: { status: 500, body: { error: 'boom' } } })
    const logs = await card('Logs')
    await within(logs).findByText('The log store could not be read: boom')
    within(logs).getByRole('button', { name: 'Retry' })
  })
})
