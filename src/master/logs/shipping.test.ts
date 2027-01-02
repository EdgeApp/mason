import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync } from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { after, afterEach, before, beforeEach, describe, it } from 'mocha'
import type {
  DeviceCommandRecord,
  SshSessionRecord,
} from '../../shared/api/logs.js'
import type {
  ProvisionedCluster,
  SwitchStatus,
} from '../../shared/api/logShipping.js'
import {
  FakeLocalLogStore,
  fakeLogHost,
  openFakeLogs,
  type FakeLogHost,
} from '../../test/fakeLocalLogStore.js'
import {
  FakeOpenSearch,
  fakeOpenSearchCertificates,
} from '../../test/fakeOpenSearch.js'
import { generate } from '../../test/logStoreDriver.js'
import { MasterDatabase } from '../database.js'
import { localOperator, type Actor } from '../roles.js'
import { Settings, type SettingValue } from '../settings.js'
import { detachedLogHost, type LogFlags } from './host.js'
import { OpenSearchClient, type OpenSearchInfo } from './openSearch/client.js'
import { OpenSearchLogStore } from './openSearch/openSearchStore.js'
import {
  checkConnection,
  LogShipping,
  rebaseShipping,
  SWITCH_META,
  UNREACHABLE_NOTICE_MS,
  type ShippingTimers,
} from './shipping.js'
import { LogReadError } from './store.js'
import type { OutboxRow } from './types.js'

const DAY = 86_400_000
const root = (): string =>
  mkdtempSync(
    path.join(realpathSync(process.env.MASON_TEST_ROOT!), 'shipping-'),
  )
const actor = (role: Actor['role']): Actor => ({ role, label: `test ${role}` })
const admin = actor('admin')

/** Timers the test fires: timeouts at once (their delays recorded) unless held. */
class FakeTimers implements ShippingTimers {
  readonly delays: number[] = []
  readonly intervals = new Map<number, () => void>()
  readonly cleared: number[] = []
  readonly held: Array<() => void> = []
  hold = false
  private next = 1
  setTimeout(fn: () => void, ms: number): unknown {
    this.delays.push(ms)
    const id = this.next++
    if (this.hold) this.held.push(fn)
    else setImmediate(fn)
    return id
  }
  clearTimeout(): void {}
  setInterval(fn: () => void, _ms: number): unknown {
    const id = this.next++
    this.intervals.set(id, fn)
    return id
  }
  clearInterval(handle: unknown): void {
    this.cleared.push(handle as number)
    this.intervals.delete(handle as number)
  }
  /** Runs every interval once. */
  tick(): void {
    for (const fn of this.intervals.values()) fn()
  }
}

const until = async (
  check: () => boolean | Promise<boolean>,
  label: string,
  ms = 10_000,
): Promise<void> => {
  const end = Date.now() + ms
  while (!(await check())) {
    if (Date.now() > end) throw new Error(`Timed out: ${label}`)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

/** Records over `days` days and closed sessions, as P7's records. */
function records(
  count: number,
  days: number,
  sessions: number,
  now: number,
): { commands: DeviceCommandRecord[]; sessions: SshSessionRecord[] } {
  const made = generate('t', now, {
    records: count,
    days,
    sessions,
    system: 0,
    nodes: 2,
    pagedDevice: 0,
    malformed: 0,
  })
  return {
    commands: made.commands.map(
      (row) => JSON.parse(row.data) as DeviceCommandRecord,
    ),
    sessions: made.sessionEnds.map(
      (row) => JSON.parse(row.data) as SshSessionRecord,
    ),
  }
}

describe('LogShipping', function () {
  this.timeout(60_000)
  let fake: FakeOpenSearch
  let dir: string
  let db: DatabaseSync
  let local: FakeLocalLogStore
  let host: FakeLogHost
  let timers: FakeTimers
  let clock: number
  let value: SettingValue
  let audits: string[]
  let statuses: Array<SwitchStatus & { source: string }>
  let shipping: LogShipping
  const made: LogShipping[] = []

  const connection = (extra: SettingValue = {}): SettingValue => ({
    store: 'opensearch',
    url: fake.url,
    username: fake.username,
    password: fake.password,
    caCertificate: fake.ca,
    indexPrefix: 'mason',
    retentionDays: 30,
    tailMb: 4,
    queueMb: 1024,
    ...extra,
  })

  const make = (
    options: { onLogConfigure?: false; pageSize?: number } = {},
  ): LogShipping => {
    const next = new LogShipping({
      host,
      setting: (): SettingValue => value,
      audit: (who, action, target): void => {
        audits.push(`${who.label} ${action} ${target}`)
      },
      ...(options.onLogConfigure === false
        ? {}
        : {
            onLogConfigure: (flags: LogFlags): void => {
              host.events.push(`onLogConfigure ${JSON.stringify(flags)}`)
            },
          }),
      log: (): void => undefined,
      now: (): number => clock,
      timers,
      client: { timeoutMs: 3000 },
      pageSize: options.pageSize ?? 100,
      onSwitch: (status): void => {
        statuses.push({ ...status, source: host.systemSource().kind })
      },
    })
    made.push(next)
    return next
  }

  const seed = (count = 640, days = 32, sessions = 12): number => {
    const made = records(count, days, sessions, clock)
    local.insert(made.commands, made.sessions)
    const since = clock - 30 * DAY
    return (
      made.commands.filter((r) => Date.parse(r.at) >= since).length +
      // A session is kept, and copied, by its end, else its start.
      made.sessions.filter((s) => Date.parse(s.end ?? s.start) >= since).length
    )
  }

  const reopen = (): void => {
    host = fakeLogHost(local, db, { tickMs: 5 })
  }

  before(async () => {
    fake = new FakeOpenSearch()
    await fake.start()
  })
  after(async () => {
    await fake.close()
  })
  beforeEach(() => {
    fake.indices.clear()
    fake.templates.clear()
    fake.policies.clear()
    fake.changePolicies.length = 0
    fake.requests.length = 0
    fake.itemStatus = undefined
    fake.failNext.length = 0
    fake.down = false
    fake.password = 'fake-opensearch-password'
    dir = root()
    db = openFakeLogs(path.join(dir, 'logs.sqlite'))
    clock = Date.now()
    local = new FakeLocalLogStore(db, () => clock)
    reopen()
    timers = new FakeTimers()
    value = { store: 'local' }
    audits = []
    statuses = []
    shipping = make()
  })
  afterEach(async () => {
    for (const each of made.splice(0)) await each.stop()
    await host.close()
    db.close()
  })

  const docs = (stream: string): number => fake.docs(`mason-${stream}-*`).length

  it('connects: installs, copies the last 30 days page by page with the drain held, swaps the store and the system source, turns shipping on, clears local', async () => {
    const recent = seed()
    const all = (await local.status()).counts
    await shipping.start()
    assert.deepEqual(host.events, ['resume'])
    host.events.length = 0
    value = connection()
    await shipping.apply(value, admin)
    await shipping.idle()

    // Phases in order, the system source the link's until the swap.
    const phases = statuses.map((s) => s.phase)
    // The install step's save already names the copy.
    assert.deepEqual([...new Set(phases)], ['copy', 'swap', 'clear', 'done'])
    for (const status of statuses)
      if (status.phase === 'copy')
        assert.equal(status.source, 'link', 'the link source during the copy')
    assert.equal(statuses.at(-1)!.source, 'opensearch')
    // total starts at every local row (32 days) and ends equal to copied.
    const copying = statuses.filter((s) => s.phase === 'copy')
    assert.equal(copying[0]!.total, all.deviceCommands + all.sshSessions)
    assert(copying[0]!.total > recent)
    assert(copying.length > 3, 'copied and saved per page')
    for (let i = 1; i < copying.length; i++)
      assert(copying[i]!.copied >= copying[i - 1]!.copied)
    const done = statuses.at(-1)!
    assert.equal(done.phase, 'done')
    assert.equal(done.copied, recent)
    assert.equal(done.total, recent)
    // Templates before any copy.
    const firstBulk = fake.requests.findIndex((r) => r.path === '/_bulk')
    const lastTemplate = fake.requests.findLastIndex((r) =>
      r.path.startsWith('/_index_template/'),
    )
    assert(lastTemplate >= 0 && lastTemplate < firstBulk)
    assert(fake.policies.has('mason-logs'))
    // Only the last 30 days, sessions with their ends.
    assert.equal(docs('device-commands') + docs('ssh'), recent)
    assert(fake.docs('mason-ssh-*').every((doc) => typeof doc.end === 'string'))
    // The host's calls.
    assert.deepEqual(host.events, [
      'pause',
      'useStore opensearch',
      'useSystemSource opensearch',
      'configureNodes {"system":true,"tailMb":4}',
      'onLogConfigure {"system":true,"tailMb":4}',
      'resume',
      'clearLocal',
    ])
    assert.equal(host.current().kind, 'opensearch')
    assert(host.current() instanceof OpenSearchLogStore)
    assert.deepEqual((await local.status()).counts, {
      deviceCommands: 0,
      sshSessions: 0,
    })
    assert.deepEqual(audits, ['test admin logs.store opensearch'])
    const status = shipping.status()
    assert.equal(status.store, 'opensearch')
    assert.equal(status.systemSource, 'opensearch')
    assert.equal(status.retention, 'ism')
    assert.equal(status.connection?.version, '2.19.0')
    assert.equal(status.connection?.health, 'green')
    assert.equal(status.connection?.ism, true)
    assert.equal(status.switch?.phase, 'done')

    // New rows now drain into OpenSearch.
    host.enqueue([
      {
        stream: 'device_command',
        id: 'new-1',
        at: clock,
        data: JSON.stringify({
          ...records(1, 1, 0, clock).commands[0],
          id: 'new-1',
        }),
      },
    ])
    await until(() => host.total.get().rows === 0, 'the drain')
    assert(fake.docs('mason-device-commands-*').some((d) => d.id === 'new-1'))
    assert.equal(shipping.status().lastWrite?.ok, true)
  })

  it('U2.6 the copy writes a session that started 31 days before the switch and ended 2 days before it, and leaves one that ended before the 30 days', async () => {
    const session = (
      id: string,
      startDays: number,
      endDays: number,
    ): SshSessionRecord => ({
      id,
      node: 'm',
      principal: 'key:3',
      machine: 'tm-abcdef2345',
      transport: 'websocket',
      start: new Date(clock - startDays * DAY).toISOString(),
      end: new Date(clock - endDays * DAY).toISOString(),
      bytesIn: 1,
      bytesOut: 2,
      forwards: [],
    })
    local.insert(
      [],
      [session('long', 31, 2), session('fresh', 1, 1), session('gone', 32, 31)],
    )
    await shipping.start()
    value = connection()
    await shipping.apply(value, admin)
    await shipping.idle()
    assert.equal(shipping.status().switch?.phase, 'done')
    // The copy reads and writes both sessions the local store keeps (the
    // base read 'fresh' only, by its start)…
    assert.equal(statuses.at(-1)!.copied, 2)
    // …and OpenSearch's store indexes a session by its start's day, so it
    // keeps only the one whose daily index is within its retention.
    assert.deepEqual(
      fake.docs('mason-ssh-*').map((doc) => doc.id),
      ['fresh'],
    )
  })

  it('resumes a copy from its saved cursor after a restart, with no duplicate', async () => {
    const recent = seed(900, 31, 10)
    value = connection()
    // The first master stops after three pages.
    let pages = 0
    const first = new LogShipping({
      host,
      setting: (): SettingValue => value,
      now: (): number => clock,
      timers,
      log: (): void => undefined,
      pageSize: 100,
      onSwitch: (status): void => {
        if (status.phase === 'copy' && status.copied > 0 && ++pages === 3)
          void first.stop()
      },
    })
    await first.start()
    await first.idle()
    const saved = JSON.parse(host.meta.get(SWITCH_META)!) as SwitchStatus
    assert.equal(saved.phase, 'copy')
    assert.equal(saved.copied, 300)
    assert.equal(host.current().kind, 'local')
    // Restarted: the host starts held on the local store again.
    await host.close()
    reopen()
    const second = make()
    await second.start()
    await second.idle()
    const copying = statuses.filter((s) => s.phase === 'copy')
    assert.equal(copying[0]!.copied, 400, 'continues at page four')
    assert.equal(statuses.at(-1)!.phase, 'done')
    assert.equal(statuses.at(-1)!.copied, recent)
    assert.equal(docs('device-commands') + docs('ssh'), recent)
    const ids = fake.docs('mason-device-commands-*').map((d) => d.id)
    assert.equal(new Set(ids).size, ids.length)
  })

  for (const resumed of [false, true])
    it(`U12 the copy${resumed ? ', resumed after a restart,' : ''} sends typed text as its length and leaves the local rows as they are until they are emptied`, async () => {
      seed(400, 20, 5)
      const stored = (): unknown[] =>
        db.prepare('SELECT * FROM device_commands ORDER BY id').all()
      const before = stored()
      assert(JSON.stringify(before).includes('typed-'))
      let atClear: unknown[] | undefined
      const watchClear = (): void => {
        const clearLocal = host.clearLocal.bind(host)
        host.clearLocal = async (...args): Promise<void> => {
          atClear = stored()
          await clearLocal(...args)
        }
      }
      value = connection()
      if (resumed) {
        const first = new LogShipping({
          host,
          setting: (): SettingValue => value,
          now: (): number => clock,
          timers,
          log: (): void => undefined,
          pageSize: 100,
          onSwitch: (status): void => {
            if (status.phase === 'copy' && status.copied > 0) void first.stop()
          },
        })
        await first.start()
        await first.idle()
        assert.equal(docs('device-commands'), 100)
        await host.close()
        reopen()
      }
      watchClear()
      const next = make()
      await next.start()
      await next.idle()
      assert.equal(statuses.at(-1)!.phase, 'done')
      assert.deepEqual(atClear, before)
      const sent = fake.docs('mason-device-commands-*')
      assert.equal(sent.length, 400)
      assert(!JSON.stringify(sent).includes('typed-'))
      const typed = sent.filter((doc) => doc.name === 'inputText')
      assert.equal(typed.length, 40)
      for (const doc of typed) {
        const n = String(doc.id).split(':').at(-1)!
        assert.deepEqual(doc.argsRedacted, {
          text: { redacted: `typed-${n}`.length },
        })
      }
    })

  it('resumes at install, swap and clear; with clear saved the swap’s calls come before clearLocal; with no record the switch runs at start', async () => {
    seed(200, 5, 4)
    value = connection()
    // Snapshots of the switch at each phase.
    const snapshots = new Map<string, string>()
    const recorder = new LogShipping({
      host,
      setting: (): SettingValue => value,
      now: (): number => clock,
      timers,
      log: (): void => undefined,
      pageSize: 100,
      onSwitch: (status): void => {
        if (!snapshots.has(status.phase))
          snapshots.set(status.phase, host.meta.get(SWITCH_META)!)
      },
    })
    await recorder.start()
    await recorder.idle()
    await recorder.stop()
    assert.deepEqual([...snapshots.keys()], ['copy', 'swap', 'clear', 'done'])
    // An install record: the copy's with phase install and no cursor.
    const install = JSON.parse(snapshots.get('copy')!) as Record<
      string,
      unknown
    >
    install.phase = 'install'
    delete install.cursor
    snapshots.set('install', JSON.stringify(install))

    for (const phase of ['install', 'copy', 'swap', 'clear']) {
      await host.close()
      reopen()
      fake.requests.length = 0
      statuses = []
      host.meta.set(SWITCH_META, snapshots.get(phase))
      const resumed = make()
      await resumed.start()
      await resumed.idle()
      assert.equal(statuses.at(-1)?.phase, 'done', phase)
      assert.equal(host.current().kind, 'opensearch', phase)
      assert.equal(host.systemSource().kind, 'opensearch', phase)
      if (phase === 'clear') {
        const order = host.events.filter((e) =>
          /^(useStore|useSystemSource|clearLocal)/.test(e),
        )
        assert.deepEqual(order, [
          'useStore opensearch',
          'useSystemSource opensearch',
          'clearLocal',
        ])
      }
      if (phase === 'swap' || phase === 'clear')
        assert(
          !fake.requests.some((r) => r.path.startsWith('/_index_template')),
          `${phase} installs nothing`,
        )
      await resumed.stop()
    }

    // No record and store opensearch: the switch runs.
    await host.close()
    reopen()
    host.meta.set(SWITCH_META, undefined)
    statuses = []
    const fresh = make()
    await fresh.start()
    await fresh.idle()
    assert.equal(statuses[0]!.phase, 'copy')
    assert.equal(statuses.at(-1)!.phase, 'done')
  })

  it('a failing copy retries with backoff, shows its error, never swaps; switching back to local resumes the drain on the local store', async () => {
    seed(300, 10, 0)
    timers.hold = true
    fake.itemStatus = (): number => 503
    await shipping.start()
    value = connection()
    await shipping.apply(value, admin)
    await until(() => timers.held.length === 1, 'the first retry wait')
    assert.equal(timers.delays.at(-1), 5000)
    const status = shipping.status()
    assert.equal(status.switch?.phase, 'copy')
    assert.match(status.switch?.error ?? '', /OpenSearch is unreachable/)
    assert(
      shipping
        .notices()
        .some((n) =>
          /Switching the log store to OpenSearch is failing/.test(n),
        ),
    )
    timers.held.shift()!()
    await until(() => timers.held.length === 1, 'the second retry wait')
    assert.equal(timers.delays.at(-1), 10_000)
    timers.held.shift()!()
    await until(() => timers.held.length === 1, 'the third retry wait')
    assert.equal(timers.delays.at(-1), 20_000)
    assert(!host.events.includes('useStore opensearch'))
    assert(!host.events.includes('useSystemSource opensearch'))
    // The local store is still the one in use: its drain runs through the
    // backoff, and each retried copy pauses it again.
    assert.equal(host.held(), false, 'the local drain runs in the backoff')
    assert(host.events.includes('pause'))

    // Back to local during the failing copy: the drain already runs.
    host.events.length = 0
    value = { ...value, store: 'local' }
    await shipping.apply(value, admin)
    assert(!host.events.includes('pause'), host.events.join(', '))
    assert.equal(host.held(), false)
    assert.equal(host.current().kind, 'local')
    assert.equal(host.systemSource().kind, 'link')
    assert.equal(host.meta.get(SWITCH_META), undefined)
    const counts = (await local.status()).counts
    assert.equal(counts.deviceCommands, 300)
    assert.deepEqual(audits, [])
    assert.deepEqual(shipping.notices(), [])
  })

  it('U1.8 a copy that fails after its first page copies the records the drain added in the backoff, so the clear loses none (the local store in use: the cursor restarts)', async () => {
    seed(300, 10, 0)
    timers.hold = true
    let written = 0
    fake.itemStatus = (): number | undefined =>
      ++written > 100 ? 503 : undefined
    await shipping.start()
    value = connection()
    await shipping.apply(value, admin)
    await until(() => timers.held.length === 1, 'the first retry wait')
    assert.equal(shipping.status().switch?.copied, 0)
    assert.equal(docs('device-commands'), 100)

    // The drain runs in the backoff: today's records, newer than the
    // copy's first page, reach the local store.
    assert.equal(host.held(), false)
    const fresh = generate('n', clock, {
      records: 5,
      days: 1,
      sessions: 1,
      system: 0,
      nodes: 2,
      pagedDevice: 0,
      malformed: 0,
    })
    host.enqueue([...fresh.commands, ...fresh.sessionEnds])
    await host.drainOnce()
    assert.equal((await local.status()).counts.deviceCommands, 305)

    fake.itemStatus = undefined
    timers.held.shift()!()
    await shipping.idle()
    assert.equal(statuses.at(-1)?.phase, 'done')
    assert(host.events.includes('clearLocal'))
    assert.equal((await local.status()).counts.deviceCommands, 0)
    const ids = new Set(fake.docs('mason-device-commands-*').map((d) => d.id))
    for (const row of fresh.commands) assert(ids.has(row.id), row.id)
    assert(
      fake.docs('mason-ssh-*').some((d) => d.id === fresh.sessionEnds[0]!.id),
    )
    assert.equal(docs('device-commands'), 305)
  })

  it('a copy into a cluster that cannot create the day’s index (400 validation_exception) never advances, swaps or clears the local store', async () => {
    seed(300, 10, 0)
    timers.hold = true
    fake.itemStatus = (): { status: number; type: string } => ({
      status: 400,
      type: 'validation_exception',
    })
    await shipping.start()
    value = connection()
    await shipping.apply(value, admin)
    await until(() => timers.held.length === 1, 'the first retry wait')
    timers.held.shift()!()
    await until(() => timers.held.length === 1, 'the second retry wait')
    const status = shipping.status()
    assert.equal(status.switch?.phase, 'copy')
    assert.equal(status.switch?.copied, 0)
    assert.match(
      status.switch?.error ?? '',
      /OpenSearch cannot take writes: .*400 validation_exception/,
    )
    assert(!host.events.includes('useStore opensearch'))
    assert(!host.events.includes('clearLocal'))
    assert.equal(fake.docs('mason-*').length, 0)
    assert.equal((await local.status()).counts.deviceCommands, 300)
    fake.itemStatus = undefined
  })

  it('disconnects: the local store and the link source back, shipping off, the OpenSearch store closed, the switch record removed', async () => {
    seed(50, 2, 2)
    value = connection({ tailMb: 8 })
    await shipping.start()
    await shipping.idle()
    host.events.length = 0
    const opensearch = host.current()
    value = { ...value, store: 'local' }
    await shipping.apply(value, admin)
    assert.deepEqual(host.events, [
      'pause',
      'useStore local',
      'useSystemSource link',
      'configureNodes {"system":false,"tailMb":8}',
      'onLogConfigure {"system":false,"tailMb":8}',
      'resume',
    ])
    assert.equal(host.current(), local)
    assert.equal(host.systemSource(), host.linkSource())
    assert.equal(host.meta.get(SWITCH_META), undefined)
    await assert.rejects(
      opensearch.write([
        { seq: 1, stream: 'system', id: 'x', at: clock, data: '{}' },
      ]),
    )
    assert.deepEqual(audits.at(-1), 'test admin logs.store local')
    const status = shipping.status()
    assert.equal(status.store, 'local')
    assert.equal(status.systemSource, 'link')
    assert.equal(status.retentionDays, 30)
    assert.equal(status.switch, undefined)
    // OpenSearch keeps its history.
    assert.equal(docs('device-commands'), 50)
  })

  it('tells the master’s own process the flags right after the nodes: at the swap, at a start on a finished switch, on a tailMb change and at disconnect; with no callback nothing fails', async () => {
    value = connection()
    await shipping.start()
    await shipping.idle()
    value = { ...value, tailMb: 2 }
    await shipping.apply(value)
    value = { ...value, store: 'local' }
    await shipping.apply(value)
    const flagEvents = host.events.filter((e) =>
      /^(configureNodes|onLogConfigure)/.test(e),
    )
    assert.deepEqual(flagEvents, [
      'configureNodes {"system":true,"tailMb":4}',
      'onLogConfigure {"system":true,"tailMb":4}',
      'configureNodes {"system":true,"tailMb":2}',
      'onLogConfigure {"system":true,"tailMb":2}',
      'configureNodes {"system":false,"tailMb":2}',
      'onLogConfigure {"system":false,"tailMb":2}',
    ])
    // A start on a finished switch.
    value = connection()
    await shipping.apply(value)
    await shipping.idle()
    await shipping.stop()
    await host.close()
    reopen()
    const restarted = make()
    await restarted.start()
    assert.deepEqual(
      host.events.filter((e) => /^(configureNodes|onLogConfigure)/.test(e)),
      [
        'configureNodes {"system":true,"tailMb":4}',
        'onLogConfigure {"system":true,"tailMb":4}',
      ],
    )
    await restarted.stop()
    // No callback.
    await host.close()
    reopen()
    const quiet = make({ onLogConfigure: false })
    await quiet.start()
    value = { ...value, store: 'local' }
    await quiet.apply(value)
    assert.equal(host.flags()?.system, false)
  })

  it('a retention change re-installs the policy and moves the indices onto it; the next prune uses it', async () => {
    seed(40, 3, 0)
    value = connection()
    await shipping.start()
    await shipping.idle()
    const minAge = (): unknown =>
      (
        fake.policies.get('mason-logs')!.policy.states as Array<{
          transitions: Array<{ conditions: { min_index_age: string } }>
        }>
      )[0]!.transitions[0]!.conditions.min_index_age
    assert.equal(minAge(), '31d')
    value = { ...value, retentionDays: 90 }
    await shipping.apply(value)
    assert.equal(minAge(), '91d')
    assert.equal(fake.changePolicies.length, 1)
    assert.equal(shipping.status().retentionDays, 90)
    // 40 days on: nothing is past 90 days.
    assert.equal(await host.current().prune(clock + 40 * DAY), 0)
    assert.equal(docs('device-commands'), 40)
    value = { ...value, retentionDays: 30 }
    await shipping.apply(value)
    assert.equal(await host.current().prune(clock + 40 * DAY), 40)
  })

  it('a password or CA change while connected puts a new store and source in use with the new credentials, with no install, copy or switch change', async () => {
    value = connection()
    await shipping.start()
    await shipping.idle()
    const record = host.meta.get(SWITCH_META)
    const before = host.current()
    host.events.length = 0
    fake.requests.length = 0
    fake.password = 'the-new-password'
    value = { ...value, password: 'the-new-password' }
    await shipping.apply(value)
    assert.deepEqual(host.events, [
      'useStore opensearch',
      'useSystemSource opensearch',
    ])
    assert.notEqual(host.current(), before)
    await assert.rejects(
      before.write([
        { seq: 1, stream: 'system', id: 'x', at: clock, data: '{}' },
      ]),
    )
    const auth = `Basic ${Buffer.from(`${fake.username}:the-new-password`).toString('base64')}`
    host.enqueue([
      {
        stream: 'system',
        id: 'w1:masond:1:1',
        at: clock,
        data: JSON.stringify({
          id: 'w1:masond:1:1',
          at: new Date(clock).toISOString(),
          node: 'w1',
          role: 'worker',
          source: 'masond',
          text: 'hello',
        }),
      },
    ])
    await until(() => host.total.get().rows === 0, 'the drain')
    await shipping.probeOnce()
    await host.systemSource().lines({ node: 'w1', limit: 10 })
    for (const path of [
      '/_bulk',
      '/_cluster/health',
      '/mason-system-*/_search',
    ])
      assert.equal(
        fake.requests.findLast((r) => r.path.startsWith(path))?.authorization,
        auth,
        path,
      )
    assert.equal(shipping.status().lastProbe?.ok, true)
    // A CA change: the test CA in a bundle with another.
    host.events.length = 0
    const other = fakeOpenSearchCertificates().ca
    value = { ...value, caCertificate: `${fake.ca}${other}` }
    await shipping.apply(value)
    assert.deepEqual(host.events, [
      'useStore opensearch',
      'useSystemSource opensearch',
    ])
    await host.systemSource().lines({ node: 'w1', limit: 10 })
    assert(!fake.requests.some((r) => r.path.startsWith('/_index_template')))
    assert(
      !fake.requests.some((r) => r.method === 'PUT' && r.path.includes('_ism')),
    )
    assert.equal(host.meta.get(SWITCH_META), record)
  })

  it('a password change during a switch makes its remaining steps use the new store', async () => {
    seed(400, 3, 0)
    value = connection()
    let changed = false
    const switching = new LogShipping({
      host,
      setting: (): SettingValue => value,
      now: (): number => clock,
      timers,
      log: (): void => undefined,
      pageSize: 100,
      onSwitch: (status): void => {
        if (!changed && status.phase === 'copy' && status.copied === 100) {
          changed = true
          fake.password = 'during-the-copy'
          value = { ...value, password: 'during-the-copy' }
          void switching.apply(value)
        }
      },
    })
    made.push(switching)
    await switching.start()
    await switching.idle()
    await until(
      () => JSON.parse(host.meta.get(SWITCH_META)!).phase === 'done',
      'done',
    )
    const auth = `Basic ${Buffer.from(`${fake.username}:during-the-copy`).toString('base64')}`
    assert.equal(
      fake.requests.findLast((r) => r.path === '/_bulk')?.authorization,
      auth,
    )
    assert.equal(docs('device-commands'), 400)
    assert.equal(
      fake.requests.filter(
        (r) => r.path.startsWith('/_index_template/') && r.method === 'PUT',
      ).length,
      4,
      'installed once',
    )
  })

  it('at start: queued rows wait for the store in use; local, done, copy, install and clear', async () => {
    const queued = (n: number, tag: string): number =>
      host.enqueue(
        Array.from({ length: n }, (_, i) => {
          const record = {
            ...records(1, 1, 0, clock).commands[0]!,
            id: `${tag}-${i}`,
          }
          return {
            stream: 'device_command' as const,
            id: record.id,
            at: Date.parse(record.at),
            data: JSON.stringify(record),
          }
        }),
      )
    // Local: nothing moves until start, then the rows reach the local store.
    queued(5, 'local')
    await new Promise((resolve) => setTimeout(resolve, 60))
    assert.equal(host.total.get().rows, 5)
    assert.deepEqual(host.turns, [])
    await shipping.start()
    await until(() => host.total.get().rows === 0, 'the local drain')
    assert.deepEqual(host.turns, [{ store: 'local', rows: 5 }])
    assert.equal((await local.status()).counts.deviceCommands, 5)

    // Done: the first turn goes to OpenSearch, nothing to local.
    value = connection()
    await shipping.apply(value)
    await shipping.idle()
    await shipping.stop()
    await host.close()
    reopen()
    queued(7, 'done')
    await new Promise((resolve) => setTimeout(resolve, 60))
    const done = make()
    await done.start()
    await until(() => host.total.get().rows === 0, 'the drain to OpenSearch')
    assert.deepEqual(host.turns, [{ store: 'opensearch', rows: 7 }])
    assert.equal((await local.status()).counts.deviceCommands, 0)
    await done.stop()

    // Copy saved: nothing reaches local before the copy ends. Install saved:
    // the local store is still the one in use, so its drain runs until the
    // copy, which takes what it wrote; every row reaches OpenSearch either way.
    for (const phase of ['copy', 'install']) {
      fake.indices.clear()
      local.insert(records(150, 2, 0, clock).commands)
      const present = (await local.status()).counts.deviceCommands
      await host.close()
      reopen()
      host.meta.set(
        SWITCH_META,
        JSON.stringify({
          to: 'opensearch',
          phase,
          copied: 0,
          total: 0,
          startedAt: clock,
          since: clock - 30 * DAY,
          target: { url: fake.url, username: fake.username, prefix: 'mason' },
          ...(phase === 'copy' ? { cursor: { stream: 'device_command' } } : {}),
        }),
      )
      queued(3, `queued-${phase}`)
      const resumed = make()
      await resumed.start()
      await resumed.idle()
      await until(() => host.total.get().rows === 0, `${phase} drain`)
      if (phase === 'copy')
        assert(
          (host.turns as Array<{ store: string }>).every(
            (t) => t.store === 'opensearch',
          ),
          phase,
        )
      assert.equal(docs('device-commands'), present + 3, phase)
      await resumed.stop()
    }

    // Clear saved: the swap's calls, then clearLocal; the rows reach OpenSearch.
    await host.close()
    reopen()
    const record = JSON.parse(host.meta.get(SWITCH_META)!) as Record<
      string,
      unknown
    >
    host.meta.set(SWITCH_META, JSON.stringify({ ...record, phase: 'clear' }))
    queued(2, 'clear')
    const clearing = make()
    await clearing.start()
    await clearing.idle()
    await until(() => host.total.get().rows === 0, 'clear drain')
    assert.deepEqual(
      host.events.filter((e) =>
        /^(useStore|useSystemSource|clearLocal)/.test(e),
      ),
      ['useStore opensearch', 'useSystemSource opensearch', 'clearLocal'],
    )
    assert(
      (host.turns as Array<{ store: string }>).every(
        (t) => t.store === 'opensearch',
      ),
    )
  })

  it('with OpenSearch unreachable the master still starts; the notice appears after 5 minutes of failures and clears on success; stop clears the timers', async () => {
    value = connection()
    await shipping.start()
    await shipping.idle()
    await shipping.stop()
    await host.close()
    reopen()
    fake.down = true
    timers = new FakeTimers()
    const down = make()
    await down.start()
    assert.equal(host.current().kind, 'opensearch')
    assert.equal(timers.intervals.size, 1, 'the health probe')
    await down.probeOnce()
    assert.equal(down.status().lastProbe?.ok, false)
    assert.deepEqual(down.notices(), [])
    clock += UNREACHABLE_NOTICE_MS
    timers.tick()
    await until(
      () =>
        down.notices().some((n) => /OpenSearch is unreachable since/.test(n)),
      'the notice',
    )
    assert.match(
      down.notices()[0]!,
      /^OpenSearch is unreachable since \S+Z: 0 rows waiting in the send queue$/,
    )
    fake.down = false
    await down.probeOnce()
    assert.deepEqual(down.notices(), [])
    assert.equal(down.status().unreachableSince, undefined)
    // A failed write counts too.
    fake.down = true
    await assert.rejects(
      host.current().write([
        {
          seq: 1,
          stream: 'device_command',
          id: 'w',
          at: clock,
          data: JSON.stringify({ at: new Date(clock).toISOString() }),
        },
      ]),
    )
    assert.equal(down.status().lastWrite?.ok, false)
    clock += UNREACHABLE_NOTICE_MS
    assert.equal(down.notices().length, 1)
    fake.down = false
    await down.stop()
    assert.equal(timers.intervals.size, 0)
    assert.equal(timers.cleared.length, 1)
  })

  const systemRow = (id: string): OutboxRow => ({
    seq: 1,
    stream: 'system',
    id,
    at: clock,
    data: JSON.stringify({
      id,
      at: new Date(clock).toISOString(),
      node: 'w1',
      role: 'worker',
      source: 'masond',
      text: 'hello',
    }),
  })

  it('a switch to another prefix keeps the store in use until its swap: a password or CA change during it leaves the host alone, and a second switch closes only the first one’s store', async () => {
    value = connection()
    await shipping.start()
    await shipping.idle()
    const inUse = host.current()
    timers.hold = true
    host.events.length = 0
    // B's install fails and waits to retry.
    fake.failNext.push({ status: 503 })
    value = { ...value, indexPrefix: 'b' }
    await shipping.apply(value, admin)
    await until(() => timers.held.length === 1, 'B waits')
    // A CA change rebuilds B, not the store in use.
    value = {
      ...value,
      caCertificate: `${fake.ca}${fakeOpenSearchCertificates().ca}`,
    }
    await shipping.apply(value, admin)
    assert.deepEqual(host.events, [])
    assert.equal(host.current(), inUse)
    // A tailMb change goes to the nodes: the store in use ships.
    value = { ...value, tailMb: 8 }
    await shipping.apply(value, admin)
    assert.deepEqual(host.events, [
      'configureNodes {"system":true,"tailMb":8}',
      'onLogConfigure {"system":true,"tailMb":8}',
    ])
    host.events.length = 0
    // C before B swapped: the store in use still writes.
    fake.failNext.push({ status: 503 })
    value = { ...value, indexPrefix: 'c' }
    await shipping.apply(value, admin)
    await until(() => timers.held.length === 2, 'C waits')
    await inUse.write([systemRow('w1:masond:1:1')])
    assert.equal(host.current(), inUse)
    // C's swap closes the store that was in use.
    timers.held.at(-1)!()
    await until(
      () => JSON.parse(host.meta.get(SWITCH_META)!).phase === 'done',
      'C done',
    )
    assert.notEqual(host.current(), inUse)
    await assert.rejects(inUse.write([systemRow('w1:masond:1:2')]))
    await host.current().write([systemRow('w1:masond:1:3')])
    assert.equal(fake.docs('c-system-*').length, 1)
    assert.equal(fake.docs('b-system-*').length, 0)
  })

  it('a probe that ends after another cluster was connected leaves that cluster’s version and ISM alone', async () => {
    const other = new FakeOpenSearch({ version: '2.19.8', ism: false })
    await other.start()
    const info = Object.getOwnPropertyDescriptor(
      OpenSearchClient.prototype,
      'info',
    )!
    try {
      value = connection()
      await shipping.start()
      await shipping.idle()
      // After a restart the first probe reads the version again; the first
      // cluster's answer waits until the second one is connected.
      await shipping.stop()
      let waiting = false
      let answered = false
      let release = (): void => undefined
      const held = new Promise<void>((resolve) => {
        release = resolve
      })
      OpenSearchClient.prototype.info = async function (
        this: OpenSearchClient,
      ): Promise<OpenSearchInfo> {
        const answer = await (info.value as OpenSearchClient['info']).call(this)
        if (answer.version === fake.version) {
          waiting = true
          await held
          answered = true
        }
        return answer
      }
      shipping = make()
      await shipping.start()
      await until(() => waiting, 'the probe reads the version')
      value = connection({
        url: other.url,
        username: other.username,
        password: other.password,
        caCertificate: other.ca,
      })
      await shipping.apply(value, admin)
      await shipping.idle()
      assert.equal(shipping.status().connection?.version, '2.19.8')
      release()
      await until(() => answered, 'the probe has its answer')
      await new Promise((resolve) => setImmediate(resolve))
      await shipping.probeOnce()
      assert.equal(shipping.status().connection?.version, '2.19.8')
      assert.equal(shipping.status().connection?.ism, false)
    } finally {
      Object.defineProperty(OpenSearchClient.prototype, 'info', info)
      await other.close()
    }
  })

  it('while a switch to another cluster cannot install, or its connection cannot be built, the status shows no version, health or retention of the cluster in use under the saved host', async () => {
    const other = new FakeOpenSearch({ version: '2.19.8', ism: false })
    await other.start()
    try {
      value = connection()
      await shipping.start()
      await shipping.idle()
      assert.equal(shipping.status().connection?.version, '2.19.0')
      assert.equal(shipping.status().retention, 'ism')
      // B is unreachable: its install fails and waits to retry.
      timers.hold = true
      other.down = true
      value = connection({
        url: other.url,
        username: other.username,
        password: other.password,
        caCertificate: other.ca,
      })
      await shipping.apply(value, admin)
      await until(() => timers.held.length === 1, 'B waits')
      // The probe reads the cluster in use: reachable, but not B.
      await shipping.probeOnce()
      const status = shipping.status()
      assert.equal(status.lastProbe?.ok, true)
      assert.deepEqual(status.connection, {
        host: new URL(other.url).host,
        username: other.username,
      })
      assert.equal(status.retention, 'master')
      // Once B installs, the status reads it.
      other.down = false
      timers.hold = false
      timers.held.shift()!()
      await shipping.idle()
      assert.equal(shipping.status().connection?.version, '2.19.8')
      assert.equal(shipping.status().connection?.ism, false)
      // A saved connection that cannot be built keeps B in use: nothing
      // read from B shows under the saved host.
      value = connection({ url: 'http://127.0.0.1:1' })
      await shipping.apply(value, admin)
      await shipping.probeOnce()
      assert.equal(shipping.status().lastProbe?.ok, true)
      assert.deepEqual(shipping.status().connection, {
        host: '127.0.0.1:1',
        username: fake.username,
      })
      assert.equal(shipping.status().retention, 'master')
    } finally {
      await other.close()
    }
  })

  it('U1.8 a switch from one cluster to another whose copy fails runs the drain on the one in use through the backoff, and keeps the copy’s cursor', async () => {
    value = connection()
    await shipping.start()
    await shipping.idle()
    const inUse = host.current()
    assert.equal(inUse.kind, 'opensearch')
    seed(300, 10, 0)
    timers.hold = true
    let written = 0
    fake.itemStatus = (): number | undefined =>
      ++written > 100 ? 503 : undefined
    host.events.length = 0
    value = { ...value, indexPrefix: 'b' }
    await shipping.apply(value, admin)
    await until(() => timers.held.length === 1, 'the first retry wait')
    assert.match(shipping.status().switch?.error ?? '', /OpenSearch/)
    assert(host.events.includes('pause'))
    // The drain runs on the cluster in use, not held through the backoff.
    assert.equal(host.held(), false, 'the drain runs in the backoff')
    assert.equal(host.current(), inUse)
    // It writes nothing the copy reads, so the copy goes on from its page.
    const saved = JSON.parse(host.meta.get(SWITCH_META)!) as {
      phase: string
      copied: number
      cursor?: { stream: string; before?: string }
    }
    assert.equal(saved.phase, 'copy')
    assert.equal(saved.copied, 100)
    assert.equal(saved.cursor?.stream, 'device_command')
    assert.notEqual(saved.cursor?.before, undefined)
    assert.equal(fake.docs('b-device-commands-*').length, 100)
    fake.itemStatus = undefined
    timers.held.shift()!()
    await until(
      () => JSON.parse(host.meta.get(SWITCH_META)!).phase === 'done',
      'B done',
    )
    assert.equal(fake.docs('b-device-commands-*').length, 300)
  })

  it('a switch cancelled during its copy resumes the drain on the store in use', async () => {
    seed(300, 10, 0)
    timers.hold = true
    fake.itemStatus = (): number => 503
    await shipping.start()
    value = connection()
    await shipping.apply(value, admin)
    await until(() => timers.held.length === 1, 'the copy waits')
    // The local store is still in use: its drain runs in the copy's backoff.
    assert.equal(host.held(), false)
    fake.itemStatus = undefined
    // Another prefix whose install keeps failing.
    fake.failNext.push({ status: 503 })
    value = { ...value, indexPrefix: 'b' }
    await shipping.apply(value, admin)
    await until(() => timers.held.length === 2, 'the install waits')
    assert.equal(host.held(), false)
    assert.equal(host.current().kind, 'local')
  })

  it('a run cancelled while it read a page writes nothing into the next target', async () => {
    seed(300, 3, 0)
    timers.hold = true
    await shipping.start()
    const original = local.deviceCommands.bind(local)
    let pages = 0
    local.deviceCommands = async (
      query,
    ): ReturnType<FakeLocalLogStore['deviceCommands']> => {
      const page = await original(query)
      if (++pages === 2) {
        // B's credentials are wrong: its install fails and waits.
        value = { ...value, indexPrefix: 'b', password: 'not-it' }
        await shipping.apply(value, admin)
      }
      return page
    }
    value = connection()
    await shipping.apply(value, admin)
    await until(() => timers.held.length === 1, 'B waits')
    // The cancelled run's page is done with by now.
    await new Promise((resolve) => setTimeout(resolve, 200))
    assert(
      !fake.requests.some(
        (r) => r.path === '/_bulk' && r.body.includes('"_index":"b-'),
      ),
      'nothing bulk-written into b-*',
    )
  })

  it('a stored connection that cannot be built leaves the local store’s drain running, with a notice', async () => {
    value = connection({ url: 'http://127.0.0.1:1' })
    await shipping.start()
    assert.deepEqual(host.events, ['resume'])
    assert.equal(host.held(), false)
    assert.equal(host.current().kind, 'local')
    assert(
      shipping
        .notices()
        .some((n) => /The saved OpenSearch connection cannot be used/.test(n)),
      shipping.notices().join('; '),
    )
    value = { store: 'local' }
    await shipping.apply(value, admin)
    assert.deepEqual(shipping.notices(), [])
  })

  it('the queue’s bound and its notice', async () => {
    value = { store: 'local', queueMb: 64 }
    await shipping.start()
    assert.equal(shipping.status().queue.boundBytes, 64 * 1024 * 1024)
    assert.equal(shipping.bound.decide('system', 'node'), 'accept')
    const big = 'x'.repeat(64 * 1024 * 1024)
    host.total.added(big)
    assert.equal(shipping.bound.decide('system', 'node'), 'drop')
    assert.equal(shipping.bound.decide('device_command', 'node'), 'refuse')
    assert.equal(shipping.bound.decide('device_command', 'master'), 'hold')
    assert.equal(shipping.status().queue.droppedSystem, 1)
    assert.deepEqual(shipping.notices(), [
      'Log send queue at its bound (64 MB): system lines are being dropped, nodes are holding records',
    ])
    host.total.removed(1, big.length)
    assert.deepEqual(shipping.notices(), [])
  })

  it('a start that throws puts the local store back and lets the drain run', async () => {
    value = connection({ store: 'local' })
    const set = host.meta.set.bind(host.meta)
    let fail = true
    host.meta.set = (key, next): void => {
      if (fail) {
        fail = false
        throw new Error('database is locked')
      }
      set(key, next)
    }
    const broken = make()
    await broken.start()
    assert.equal(host.held(), false)
    assert.equal(host.current().kind, 'local')
    await broken.stop()
    host.meta.set = set
  })

  it('a start toward a cluster it cannot reach yet lets the local drain run while the switch installs', async () => {
    value = connection({ url: 'https://127.0.0.1:1' })
    const unreachable = make()
    await unreachable.start()
    assert.equal(host.held(), false)
    assert.equal(host.current().kind, 'local')
    await unreachable.stop()
  })
})

describe('LogShipping on the detached host', function () {
  this.timeout(30_000)
  let fake: FakeOpenSearch
  before(async () => {
    fake = new FakeOpenSearch()
    await fake.start()
  })
  after(async () => {
    await fake.close()
  })

  it('connects with nothing copied and reports itself connected with the OpenSearch system source; its link source answers 503; after disconnect the link source is back', async () => {
    const host = detachedLogHost()
    await assert.rejects(
      host.linkSource().lines({ node: 'w1', limit: 10 }),
      (error: Error) =>
        error instanceof LogReadError &&
        error.status === 503 &&
        error.message === 'node w1 is not connected',
    )
    let value: SettingValue = {
      store: 'opensearch',
      url: fake.url,
      username: fake.username,
      password: fake.password,
      caCertificate: fake.ca,
    }
    const shipping = new LogShipping({
      host,
      setting: (): SettingValue => value,
      log: (): void => undefined,
    })
    await shipping.start()
    await shipping.idle()
    const status = shipping.status()
    assert.equal(status.store, 'opensearch')
    assert.equal(status.switch?.phase, 'done')
    assert.equal(status.switch?.copied, 0)
    assert.equal(status.systemSource, 'opensearch')
    assert.deepEqual(host.flags(), { system: true, tailMb: 4 })
    assert.deepEqual(status.queue, {
      rows: 0,
      bytes: 0,
      boundBytes: 1024 * 1024 * 1024,
      droppedSystem: 0,
    })
    assert.deepEqual((await host.local().status()).counts, {
      deviceCommands: 0,
      sshSessions: 0,
    })
    assert.deepEqual(await host.local().deviceCommands({ limit: 10 }), {
      records: [],
    })
    assert.equal(await host.local().prune(Date.now()), 0)
    await host.local().write([])
    await host.local().close()
    await host.clearLocal()
    await host.pause()
    host.resume()
    value = { ...value, store: 'local' }
    await shipping.apply(value)
    assert.equal(shipping.status().systemSource, 'link')
    assert.deepEqual(host.flags(), { system: false, tailMb: 4 })
    assert.equal(host.meta.get(SWITCH_META), undefined)
    await shipping.stop()
  })
})

describe('The logShipping settings area', function () {
  this.timeout(60_000)
  let fake: FakeOpenSearch
  let database: MasterDatabase
  let settings: Settings
  let touched: number
  let shipping: LogShipping
  const provisioned: ProvisionedCluster = {
    account: 'do',
    databaseId: 'db-1',
    name: 'mason-logs-abcdef12',
    region: 'nyc3',
    size: 'db-s-1vcpu-2gb',
    version: '2',
    state: 'creating',
    createdAt: 1,
  }

  before(async () => {
    fake = new FakeOpenSearch()
    await fake.start()
  })
  after(async () => {
    await fake.close()
  })
  beforeEach(() => {
    database = new MasterDatabase(new DatabaseSync(':memory:'))
    settings = new Settings(database)
    touched = 0
    database.edits.add(() => {
      touched++
    })
    // Not started: the area's checks only.
    shipping = new LogShipping({
      host: detachedLogHost(),
      setting: (): SettingValue | undefined => settings.value('logShipping'),
      save: async (who, input): Promise<unknown> =>
        await settings.set(who, 'logShipping', input),
      log: (): void => undefined,
    })
    settings.register('logShipping', shipping.area())
  })

  const connect = (
    extra: Record<string, unknown> = {},
  ): Record<string, unknown> => ({
    store: 'opensearch',
    url: fake.url,
    username: fake.username,
    password: fake.password,
    caCertificate: fake.ca,
    ...extra,
  })
  const audits = (): string[] =>
    (
      database.db
        .prepare('SELECT action,target,via FROM audit ORDER BY id')
        .all() as Array<{ action: string; target: string; via: string }>
    ).map((row) => `${row.via} ${row.action} ${row.target}`)

  it('reads its defaults, keeps the password write-only and {keep: true} keeps it', async () => {
    assert.deepEqual(settings.get(admin, 'logShipping'), {
      store: 'local',
      indexPrefix: 'mason',
      retentionDays: 30,
      tailMb: 4,
      queueMb: 1024,
      password: { set: false },
    })
    const answer = await settings.set(admin, 'logShipping', connect())
    assert.deepEqual(answer.password, { set: true })
    assert(!JSON.stringify(answer).includes(fake.password))
    await settings.set(admin, 'logShipping', {
      password: { keep: true },
      retentionDays: 40,
    })
    assert.equal(settings.value('logShipping')!.password, fake.password)
    assert.equal(settings.value('logShipping')!.retentionDays, 40)
  })

  it('only an administrator writes it; a manager reads it', async () => {
    for (const role of ['developer', 'tester', 'manager'] as const)
      await assert.rejects(
        settings.set(actor(role), 'logShipping', { retentionDays: 40 }),
        /Not allowed/,
        role,
      )
    assert.equal(settings.get(actor('manager'), 'logShipping').store, 'local')
    assert.throws(() => settings.get(actor('developer'), 'logShipping'))
    await settings.set(admin, 'logShipping', { retentionDays: 40 })
  })

  it('refuses OpenSearch without a URL, user or password, and passes the cluster’s refusals on', async () => {
    await assert.rejects(
      settings.set(admin, 'logShipping', { store: 'opensearch' }),
      /needs a URL, a username and a password/,
    )
    await assert.rejects(
      settings.set(admin, 'logShipping', connect({ password: null })),
      /needs a URL, a username and a password/,
    )
    await assert.rejects(
      settings.set(admin, 'logShipping', connect({ password: 'wrong' })),
      /^Error: OpenSearch refused the credentials$/,
    )
    fake.version = '1.3.0'
    await assert.rejects(
      settings.set(admin, 'logShipping', connect()),
      /Mason needs OpenSearch 2.0 or later; this cluster is opensearch 1.3.0/,
    )
    fake.version = '2.19.0'
    await assert.rejects(
      settings.set(
        admin,
        'logShipping',
        connect({ url: 'https://127.0.0.1:1' }),
      ),
      /OpenSearch is unreachable: /,
    )
    await assert.rejects(
      settings.set(
        admin,
        'logShipping',
        connect({ url: 'http://127.0.0.1:9' }),
      ),
      /must start with https/,
    )
    assert.equal(settings.value('logShipping')!.store, 'local')
  })

  it('makes no cluster call for the local store or a change of retentionDays, tailMb or queueMb alone, or for the same CA sent without its last newline', async () => {
    fake.requests.length = 0
    await settings.set(admin, 'logShipping', {
      store: 'local',
      url: fake.url,
      username: 'mason',
      password: 'p',
    })
    assert.equal(fake.requests.length, 0)
    // DigitalOcean's CA ends with a newline; the card sends it trimmed.
    await settings.set(
      admin,
      'logShipping',
      connect({ caCertificate: `${fake.ca.trim()}\n` }),
    )
    assert.equal(settings.value('logShipping')!.caCertificate, fake.ca.trim())
    const calls = fake.requests.length
    assert(calls > 0)
    await settings.set(admin, 'logShipping', {
      retentionDays: 45,
      tailMb: 8,
      queueMb: 2048,
    })
    await settings.set(admin, 'logShipping', {
      ...connect({ password: { keep: true } }),
      caCertificate: fake.ca.trim(),
      retentionDays: 60,
    })
    assert.equal(fake.requests.length, calls)
  })

  it('is a patch: left-out fields keep their value, null clears each, {store: local} keeps the connection, and clearing the URL while connected is refused', async () => {
    await settings.set(
      admin,
      'logShipping',
      connect({
        indexPrefix: 'mason-b',
        retentionDays: 60,
        tailMb: 2,
        queueMb: 128,
      }),
    )
    const full = settings.value('logShipping')
    await settings.set(admin, 'logShipping', {})
    assert.deepEqual(settings.value('logShipping'), full)
    await assert.rejects(
      settings.set(admin, 'logShipping', { url: null }),
      /needs a URL/,
    )
    await settings.set(admin, 'logShipping', { store: 'local' })
    assert.deepEqual(settings.value('logShipping'), {
      ...full,
      store: 'local',
    })
    await settings.set(admin, 'logShipping', {
      url: null,
      username: null,
      password: null,
      caCertificate: null,
      indexPrefix: null,
      retentionDays: null,
      tailMb: null,
      queueMb: null,
      store: null,
    })
    assert.deepEqual(settings.value('logShipping'), {
      store: 'local',
      indexPrefix: 'mason',
      retentionDays: 30,
      tailMb: 4,
      queueMb: 1024,
    })
    await settings.set(admin, 'logShipping', { caCertificate: fake.ca })
    await settings.set(admin, 'logShipping', { caCertificate: '' })
    assert.equal(settings.value('logShipping')!.caCertificate, undefined)
  })

  it('checks bounds, the prefix, the CA, the fields and endpoints without --test-endpoints', async () => {
    const refused: Array<[Record<string, unknown>, RegExp]> = [
      [{ retentionDays: 29 }, /retentionDays is a whole number from 30 to 365/],
      [{ retentionDays: 366 }, /retentionDays/],
      [{ retentionDays: 30.5 }, /retentionDays/],
      [{ tailMb: 0 }, /tailMb is a whole number from 1 to 64/],
      [{ tailMb: 65 }, /tailMb/],
      [{ queueMb: 63 }, /queueMb is a whole number from 64 to 65536/],
      [{ queueMb: 65537 }, /queueMb/],
      [{ indexPrefix: 'mason-ssh' }, /cannot contain the word ssh/],
      [{ indexPrefix: 7 }, /indexPrefix is a string/],
      [{ store: 'elastic' }, /store is local or opensearch/],
      [{ url: 7 }, /url is a string/],
      [{ url: 'https://u:p@h:9200' }, /cannot hold a username/],
      [{ username: 'a:b' }, /no colon/],
      [{ password: '' }, /password is a string/],
      [{ password: { keep: true } }, /No stored password to keep/],
      [{ caCertificate: 'not a certificate' }, /not a PEM certificate/],
      [{ caCertificate: 'x'.repeat(17 * 1024) }, /at most 16 KiB/],
      [
        { endpoints: { digitalocean: 'http://127.0.0.1:1/v2' } },
        /--test-endpoints/,
      ],
      [{ other: 1 }, /logShipping has no field other/],
    ]
    for (const [input, message] of refused)
      await assert.rejects(
        settings.set(admin, 'logShipping', input),
        message,
        JSON.stringify(input).slice(0, 80),
      )
    await assert.rejects(
      settings.set(admin, 'logShipping', [] as unknown as object),
      /logShipping is an object/,
    )
  })

  it('endpoints only under --test-endpoints, as http(s) URLs; an endpoints-only write keeps the rest', async () => {
    {
      const area = new LogShipping({
        host: detachedLogHost(),
        setting: (): SettingValue | undefined => settings.value('logShipping'),
        testEndpoints: true,
      }).area()
      settings.register('logShipping', area)
      await settings.set(admin, 'logShipping', connect({ retentionDays: 50 }))
      const before = settings.value('logShipping')!
      await settings.set(admin, 'logShipping', {
        endpoints: {
          digitalocean: 'http://127.0.0.1:19680/v2/',
          publicAddressUrl: 'http://127.0.0.1:19680/ip',
        },
      })
      assert.deepEqual(settings.value('logShipping'), {
        ...before,
        endpoints: {
          digitalocean: 'http://127.0.0.1:19680/v2',
          publicAddressUrl: 'http://127.0.0.1:19680/ip',
        },
      })
      for (const endpoints of [
        { publicAddressUrl: '203.0.113.7' },
        { digitalocean: 'ftp://x' },
        { other: 'http://x' },
        'http://x',
      ])
        await assert.rejects(
          settings.set(admin, 'logShipping', { endpoints }),
          /endpoints/,
        )
      await settings.set(admin, 'logShipping', { endpoints: null })
      assert.deepEqual(settings.value('logShipping'), before)
      // http:// clusters are allowed here.
      await assert.rejects(
        settings.set(
          admin,
          'logShipping',
          connect({ url: 'http://127.0.0.1:1' }),
        ),
        /OpenSearch is unreachable/,
      )
    }
  })

  it('provisioned is the Provisioner’s: refused from a caller, kept across other writes, set and cleared by saveProvisioned, each audited and backed up', async () => {
    for (const input of [
      { provisioned },
      { provisioned: null },
      JSON.parse(JSON.stringify({ provisioned, retentionDays: 40 })),
    ])
      await assert.rejects(
        settings.set(admin, 'logShipping', input),
        /provisioned is set by Create on DigitalOcean/,
      )
    touched = 0
    await shipping.saveProvisioned(admin, provisioned)
    assert.deepEqual(settings.value('logShipping')!.provisioned, provisioned)
    await settings.set(admin, 'logShipping', { retentionDays: 40 })
    assert.deepEqual(settings.value('logShipping')!.provisioned, provisioned)
    const online = {
      ...provisioned,
      state: 'online' as const,
      trustedAddress: '203.0.113.7',
    }
    await shipping.saveProvisioned(localOperator, online, connect())
    assert.deepEqual(settings.value('logShipping')!.provisioned, online)
    assert.equal(settings.value('logShipping')!.store, 'opensearch')
    await shipping.saveProvisioned(admin, null, { store: 'local' })
    assert.equal(settings.value('logShipping')!.provisioned, undefined)
    assert.deepEqual(audits(), [
      'test admin settings.set logShipping',
      'test admin settings.set logShipping',
      'local operator settings.set logShipping',
      'test admin settings.set logShipping',
    ])
    assert.equal(touched, 4)
    await assert.rejects(
      new LogShipping({
        host: detachedLogHost(),
        setting: (): undefined => undefined,
      }).saveProvisioned(admin, null),
      /cannot save settings/,
    )
    await assert.rejects(
      shipping.saveProvisioned(admin, {
        ...provisioned,
        state: 'gone',
      } as never),
    )
  })

  it('keeps the stored password only for its URL and username, in a write and in the check', async () => {
    await settings.set(admin, 'logShipping', connect())
    const elsewhere = 'https://localhost:1'
    for (const input of [
      { url: elsewhere },
      { url: elsewhere, password: { keep: true } },
    ])
      await assert.rejects(
        settings.set(admin, 'logShipping', input),
        /Enter the password for the new URL/,
      )
    await assert.rejects(
      settings.set(admin, 'logShipping', { username: 'someone-else' }),
      /Enter the password for the new username/,
    )
    await assert.rejects(
      shipping.check(admin, {
        url: elsewhere,
        username: fake.username,
        password: { keep: true },
      }),
      /Enter the password for the new URL/,
    )
    await assert.rejects(
      shipping.check(admin, {
        url: fake.url,
        username: 'someone-else',
        password: { keep: true },
      }),
      /Enter the password for the new username/,
    )
    const leaked = `Basic ${Buffer.from(`someone-else:${fake.password}`).toString('base64')}`
    assert(!fake.requests.some((r) => r.authorization === leaked))
    const kept = await shipping.check(admin, {
      url: `${fake.url}/`,
      username: fake.username,
      password: { keep: true },
      caCertificate: fake.ca,
    })
    assert.equal(kept.ok, true)
    // Clearing the URL keeps the password.
    await settings.set(admin, 'logShipping', {
      store: 'local',
      url: null,
    })
    assert.equal(settings.value('logShipping')!.password, fake.password)
  })

  it('while a cluster Mason is creating, connecting another by hand is refused, also when the create landed during its check; the cluster’s own save connects it but does not replace a connected cluster', async () => {
    await shipping.saveProvisioned(admin, provisioned)
    await assert.rejects(
      settings.set(admin, 'logShipping', connect()),
      /mason-logs-abcdef12 is being created on DigitalOcean .*Delete cluster/,
    )
    assert.equal(settings.value('logShipping')!.store, 'local')
    // Other fields are written; the cluster's save connects it.
    await settings.set(admin, 'logShipping', { retentionDays: 40 })
    const online = {
      ...provisioned,
      state: 'online' as const,
      trustedAddress: '203.0.113.7',
      url: fake.url,
    }
    await shipping.saveProvisioned(localOperator, online, connect())
    assert.equal(settings.value('logShipping')!.store, 'opensearch')
    assert.equal(settings.value('logShipping')!.retentionDays, 40)
    // A create that lands while a hand connection is checked refuses it.
    await shipping.saveProvisioned(admin, null, { store: 'local' })
    fake.delayMs = 200
    try {
      const connecting = settings.set(admin, 'logShipping', connect())
      await new Promise((resolve) => setTimeout(resolve, 50))
      await shipping.saveProvisioned(admin, provisioned)
      await assert.rejects(connecting, /is being created on DigitalOcean/)
      assert.equal(settings.value('logShipping')!.store, 'local')
    } finally {
      fake.delayMs = 0
    }
    // Logs already kept in another cluster while one is creating (stored
    // before this refusal): the cluster's save does not replace it.
    const elsewhere = 'https://logs.example.test:9200'
    database.db.prepare('UPDATE settings SET value=? WHERE area=?').run(
      JSON.stringify({
        ...settings.value('logShipping'),
        store: 'opensearch',
        url: elsewhere,
        username: 'mason',
        password: 'hand-entered',
      }),
      'logShipping',
    )
    await assert.rejects(
      shipping.saveProvisioned(localOperator, online, connect()),
      /The logs are kept in OpenSearch at https:\/\/logs\.example\.test:9200: mason-logs-abcdef12 is not connected/,
    )
    assert.equal(settings.value('logShipping')!.url, elsewhere)
    // Its failure is still saved.
    await shipping.saveProvisioned(localOperator, {
      ...provisioned,
      state: 'failed',
      error: 'still not online',
    })
    assert.equal(settings.value('logShipping')!.url, elsewhere)
    assert.equal(
      (settings.value('logShipping')!.provisioned as { state: string }).state,
      'failed',
    )
  })

  it('a create is not recorded over a cluster the logs are kept in: connected before its save is validated, or between that and its check', async () => {
    await settings.set(admin, 'logShipping', connect())
    await assert.rejects(
      shipping.saveProvisioned(admin, provisioned),
      /Disconnect first: the logs are kept in OpenSearch at https:/,
    )
    assert.equal(settings.value('logShipping')!.provisioned, undefined)
    assert.equal(settings.value('logShipping')!.store, 'opensearch')
    // Connected between the save's validation and its check.
    const local = { store: 'local', indexPrefix: 'mason' }
    const value: SettingValue = { ...local, provisioned: { ...provisioned } }
    assert.throws(
      () =>
        rebaseShipping(
          value,
          { previous: local, given: ['provisioned'] },
          settings.value('logShipping'),
        ),
      /Disconnect first: the logs are kept in OpenSearch/,
    )
  })

  it('a write whose check was awaited keeps what was saved meanwhile, or refuses when it set the same field or another connection field changed', async () => {
    // A failed create's record: a hand connection is allowed beside it.
    await shipping.saveProvisioned(admin, {
      ...provisioned,
      databaseId: '',
      state: 'failed',
      error: 'DigitalOcean POST /databases: 422',
    })
    fake.delayMs = 200
    try {
      // Delete cluster and a retention change land during the connection's check.
      const connecting = settings.set(admin, 'logShipping', connect())
      await new Promise((resolve) => setTimeout(resolve, 50))
      await shipping.saveProvisioned(admin, null)
      await settings.set(admin, 'logShipping', { retentionDays: 50 })
      await connecting
      const stored = settings.value('logShipping')!
      assert.equal(stored.provisioned, undefined, 'not restored')
      assert.equal(stored.retentionDays, 50)
      assert.equal(stored.store, 'opensearch')
      // Another connection field saved meanwhile refuses the write.
      await settings.set(admin, 'logShipping', { store: 'local' })
      const again = settings.set(
        admin,
        'logShipping',
        connect({ password: fake.password }),
      )
      await new Promise((resolve) => setTimeout(resolve, 50))
      await settings.set(admin, 'logShipping', { indexPrefix: 'other' })
      await assert.rejects(again, /changed while this change was checked/)
      assert.equal(settings.value('logShipping')!.store, 'local')
    } finally {
      fake.delayMs = 0
    }
  })

  it('the check: version, health and ISM, or the reason', async () => {
    const result = await checkConnection({
      url: fake.url,
      username: fake.username,
      password: fake.password,
      caCertificate: fake.ca,
    })
    assert.deepEqual(result, {
      ok: true,
      version: '2.19.0',
      clusterName: 'fake-cluster',
      health: 'green',
      ism: true,
    })
    await assert.rejects(
      checkConnection({ url: 'nope', username: 'a', password: 'b' }),
      /not a URL/,
    )
    await assert.rejects(
      shipping.check(admin, {
        url: fake.url,
        username: fake.username,
        password: { keep: true },
      }),
      /No stored password to keep/,
    )
    await assert.rejects(shipping.check(admin, {}), /url is required/)
    await assert.rejects(
      shipping.check(actor('manager'), { url: fake.url }),
      /Not allowed/,
    )
  })
})
