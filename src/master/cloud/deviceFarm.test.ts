import assert from 'node:assert/strict'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { afterEach, describe, it } from 'mocha'
import {
  deviceFarmMaster,
  DF2_KEY_ID,
  DF2_SECRET,
  DF_KEY_ID,
  DF_SECRET,
  until,
  type DeviceFarmMaster,
} from '../../test/deviceFarmMaster.js'
import {
  failCloudRoutes,
  fakeAdminRequests,
  fakeClosedEventStreams,
  holdFakeAdminLeases,
  fakeCloudPushes,
  FAKE_DEVICE_FARM_MODELS,
  scriptEngineEvents,
  scriptEngineSessions,
} from '../../test/fakeEngine.js'
import { localOperator } from '../roles.js'
import {
  asDeviceFarmSetting,
  changeDeviceFarm,
  DEFAULT_DEVICE_FARM_LIMITS,
  deviceFarmLimits,
  DELETE_TIMEOUT_MS,
  DeviceFarm,
  deviceFarmSpend,
  DeviceFarmConflict,
  type DeviceFarmSetting,
} from './deviceFarm.js'
import { budgetSpent, monthEnd, monthStart } from '../machines/spend.js'
import type { CloudAccount } from './accounts.js'

// Rows and answers are read field by field.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any

const admin = localOperator
const MINUTE = 60_000
const accounts: CloudAccount[] = [
  { id: 'df', name: 'a', provider: 'aws', key: 'k', accessKeyId: DF_KEY_ID },
  { id: 'df2', name: 'b', provider: 'aws', key: 'k', accessKeyId: DF2_KEY_ID },
  { id: 'do', name: 'c', provider: 'digitalocean', key: 'k' },
]
const limits = (extra: Record<string, unknown> = {}): Json => ({
  ...DEFAULT_DEVICE_FARM_LIMITS,
  ...extra,
})

/** An engine event for the ledger. */
const event = (
  type: string,
  ref: string,
  extra: Record<string, unknown> = {},
  cloud: Record<string, unknown> = {},
): Json => ({
  type,
  device: `df-${ref.slice(-8)}`,
  time: new Date().toISOString(),
  ...extra,
  cloud: { provider: 'devicefarm', ref, ...cloud },
})

/** Some fields of a row. */
const pick = (value: Json, keys: string[]): Json =>
  Object.fromEntries(keys.map((key) => [key, value[key]]))

const rows = (f: DeviceFarmMaster): Json[] =>
  f.master.database.db
    .prepare('SELECT * FROM device_farm_sessions ORDER BY started_at, ref')
    .all()
    .map((row) => ({ ...row }))
const row = (f: DeviceFarmMaster, ref: string): Json =>
  rows(f).find((entry) => entry.ref === ref)

/** Sets `cloud.deviceFarm` through the master's change. */
const change = async (f: DeviceFarmMaster, value: unknown): Promise<Json> =>
  await f.master.changeDeviceFarm(admin, value)

/** The browser pools' reads of the master's engine: the mesh stream and the view's two listings. */
const meshReads = (f: DeviceFarmMaster): string[] =>
  fakeAdminRequests(f.home)
    .map((entry) => entry.url)
    .filter(
      (url) =>
        url === '/v1/events' ||
        url.startsWith('/v1/devices') ||
        url.startsWith('/v1/leases'),
    )

const puts = (f: DeviceFarmMaster): Json[] =>
  fakeCloudPushes(f.home).filter(
    (push) => push.path === '/v1/cloud/devicefarm' && push.method === 'PUT',
  )

describe('Device Farm settings (cloud.deviceFarm)', function () {
  this.timeout(60_000)
  let f: DeviceFarmMaster | undefined
  afterEach(async () => {
    await f?.close()
    f = undefined
  })

  it('defaults, bounds, the account and the limits keys are checked, the field named', () => {
    assert.deepEqual(asDeviceFarmSetting(undefined, accounts), {
      account: null,
      limits: {},
    })
    assert.deepEqual(DEFAULT_DEVICE_FARM_LIMITS, {
      maxDevices: 2,
      idleReleaseMinutes: 10,
      sessionMinutes: 150,
      pricePerMinute: 0.17,
      monthlyBudget: null,
    })
    for (const [field, bad] of [
      ['maxDevices', 21],
      ['maxDevices', 1.5],
      ['maxDevices', -1],
      ['idleReleaseMinutes', 0],
      ['idleReleaseMinutes', 151],
      ['sessionMinutes', 4],
      ['sessionMinutes', 151],
      ['pricePerMinute', -0.01],
      ['pricePerMinute', 11],
      ['pricePerMinute', 'cheap'],
      ['monthlyBudget', 100_001],
      ['monthlyBudget', -1],
    ] as const)
      assert.throws(
        () =>
          asDeviceFarmSetting(
            { account: 'df', limits: { df: limits({ [field]: bad }) } },
            accounts,
          ),
        new RegExp(`deviceFarm\\.limits\\.df\\.${field} is`),
      )
    assert.throws(
      () =>
        asDeviceFarmSetting({ limits: { df: { maxDevices: 2 } } }, accounts),
      /deviceFarm\.limits\.df\.idleReleaseMinutes is a whole number/,
    )
    assert.throws(
      () =>
        asDeviceFarmSetting(
          { limits: { df: limits({ colour: 'red' }) } },
          accounts,
        ),
      /deviceFarm\.limits\.df\.colour is not a limit/,
    )
    assert.throws(
      () => asDeviceFarmSetting({ limits: { df: 3 } }, accounts),
      /deviceFarm\.limits\.df is an object of limits/,
    )
    assert.throws(
      () => asDeviceFarmSetting({ account: 'gone' }, accounts),
      /deviceFarm\.account: no cloud account named gone/,
    )
    assert.throws(
      () => asDeviceFarmSetting({ account: 'do' }, accounts),
      /deviceFarm\.account: account do is not an AWS account/,
    )
    assert.throws(
      () => asDeviceFarmSetting({ account: 7 }, accounts),
      /deviceFarm\.account names an AWS cloud account, or null/,
    )
    assert.throws(
      () => asDeviceFarmSetting({ limits: { do: limits() } }, accounts),
      /Device Farm limits name account do, which is not an AWS account/,
    )
    assert.throws(
      () => asDeviceFarmSetting({ limits: { gone: limits() } }, accounts),
      /Device Farm limits name account gone, which is not an AWS account/,
    )
    assert.throws(
      () => asDeviceFarmSetting({ limits: [] }, accounts),
      /deviceFarm\.limits is an object by AWS account id/,
    )
    assert.throws(
      () => asDeviceFarmSetting('df', accounts),
      /deviceFarm is an object/,
    )
    // Two accounts hold their own limits; a third uses the defaults.
    const setting = asDeviceFarmSetting(
      {
        account: 'df',
        limits: {
          df: limits({ maxDevices: 1, monthlyBudget: 50 }),
          df2: limits({ pricePerMinute: 0.25, sessionMinutes: 30 }),
        },
      },
      [...accounts, { id: 'df3', name: 'c', provider: 'aws', key: 'k' }],
    )
    assert.equal(deviceFarmLimits(setting, 'df').maxDevices, 1)
    assert.equal(deviceFarmLimits(setting, 'df').monthlyBudget, 50)
    assert.equal(deviceFarmLimits(setting, 'df2').pricePerMinute, 0.25)
    assert.equal(deviceFarmLimits(setting, 'df2').maxDevices, 2)
    assert.deepEqual(
      deviceFarmLimits(setting, 'df3'),
      DEFAULT_DEVICE_FARM_LIMITS,
    )
    assert.deepEqual(
      deviceFarmLimits(undefined, 'df'),
      DEFAULT_DEVICE_FARM_LIMITS,
    )
    // A change: given fields replace those of the entry, made from the defaults.
    const changed = changeDeviceFarm(setting, {
      limits: { df3: { maxDevices: 5 } },
    })
    assert.deepEqual(changed.limits.df3, limits({ maxDevices: 5 }))
    assert.equal(changed.account, 'df')
    assert.deepEqual(changed.limits.df, setting.limits.df)
    assert.deepEqual(
      changeDeviceFarm(changed, { limits: { df3: null } }).limits.df3,
      undefined,
    )
    assert.deepEqual(
      changeDeviceFarm(setting, { account: null }).limits,
      setting.limits,
    )
    assert.equal(changeDeviceFarm(setting, { account: null }).account, null)
    assert.throws(
      () => changeDeviceFarm(setting, 'x'),
      /The change is an object/,
    )
    assert.throws(
      () => changeDeviceFarm(setting, { limits: [] }),
      /limits is an object by AWS account id/,
    )
    assert.throws(
      () => changeDeviceFarm(setting, { limits: { df: 2 } }),
      /limits\.df is an object of limits, or null/,
    )
  })

  it('the route body changes only the deviceFarm field, through one audited settings write; pools and the budget keep it whole; an account in use or with limits cannot be removed', async () => {
    f = await deviceFarmMaster({ noEngine: true })
    const { master } = f
    await master.settings.set(admin, 'cloud', {
      monthlyBudget: 123,
      pools: [],
    })
    assert.deepEqual(master.deviceFarmSetting(), { account: null, limits: {} })
    const audits = (): number =>
      Number(
        (
          master.database.db
            .prepare(
              "SELECT count(*) AS n FROM audit WHERE action='settings.set' AND target='cloud'",
            )
            .get() as Json
        ).n,
      )
    const before = audits()
    const view = await change(f, { limits: { df2: { maxDevices: 5 } } })
    assert.equal(audits(), before + 1)
    assert.deepEqual(view.setting, {
      account: null,
      limits: { df2: limits({ maxDevices: 5 }) },
    })
    assert.deepEqual(
      view.accounts.map((entry: Json) => [
        entry.id,
        entry.active,
        entry.defaults,
        entry.limits.maxDevices,
      ]),
      [
        ['df', false, true, 2],
        ['df2', false, false, 5],
      ],
    )
    assert.deepEqual(view.engine, {
      error: "The master's engine is not running",
    })
    assert.deepEqual(view.month, {
      dollars: 0,
      minutes: 0,
      sessions: 0,
      running: 0,
    })
    assert.equal(
      (master.settings.value('cloud') as Json).monthlyBudget,
      123,
      'the rest of the area kept',
    )
    // {account} leaves the limits as they were.
    await change(f, { account: 'df' })
    assert.deepEqual(master.deviceFarmSetting(), {
      account: 'df',
      limits: { df2: limits({ maxDevices: 5 }) },
    })
    // A whole-area write without deviceFarm, and the budget's, keep it.
    await master.settings.set(admin, 'cloud', { monthlyBudget: 50, pools: [] })
    assert.equal(master.deviceFarmSetting().account, 'df')
    await master.settings.set(admin, 'cloud', {
      ...(master.settings.value('cloud') ?? {}),
      monthlyBudget: 60,
    })
    assert.deepEqual(
      master.deviceFarmSetting().limits.df2,
      limits({ maxDevices: 5 }),
    )
    // Removing the active account, or one with limits, is refused.
    await assert.rejects(
      master.cloudAccounts.remove(admin, 'df'),
      /^Error: Account df is used by Device Farm; change or remove it first$/,
    )
    await assert.rejects(
      async () =>
        await master.controlHandlers()['cloud.accounts.remove']!({ id: 'df' }),
      /Account df is used by Device Farm; change or remove it first/,
    )
    await assert.rejects(
      master.cloudAccounts.remove(admin, 'df2'),
      /^Error: Account df2 is used by Device Farm limits; change or remove it first$/,
    )
    // A change refused by the area stores nothing.
    await assert.rejects(change(f, { account: 'do' }), /not an AWS account/)
    await assert.rejects(
      change(f, { limits: { df: { maxDevices: 99 } } }),
      /deviceFarm\.limits\.df\.maxDevices is a whole number from 0 to 20/,
    )
    await change(f, { limits: { df: { maxDevices: 3 } } })
    // The control commands answer the same view and take the same change.
    const handlers = master.controlHandlers()
    const got = (await handlers['cloud.deviceFarm.get']!({})) as Json
    assert.equal(got.setting.account, 'df')
    const set = (await handlers['cloud.deviceFarm.set']!({
      value: { account: null, limits: { df2: null } },
    })) as Json
    assert.deepEqual(set.setting, {
      account: null,
      limits: { df: limits({ maxDevices: 3 }) },
    })
    await handlers['cloud.deviceFarm.set']!({
      value: { limits: { df: null } },
    })
    await master.cloudAccounts.remove(admin, 'df2')
    await master.cloudAccounts.remove(admin, 'df')
    assert.deepEqual(
      master.cloudAccounts.all().map((account) => account.id),
      ['do'],
    )
    // A developer may neither read nor change it.
    await assert.rejects(
      master.deviceFarm.view({ role: 'developer', label: 'd' }),
      /Not allowed for the developer role/,
    )
    await assert.rejects(
      master.changeDeviceFarm(
        { role: 'developer', label: 'd' },
        {
          account: null,
        },
      ),
      /Not allowed for the developer role/,
    )
  })
})

describe('Device Farm: the push to the master’s engine', function () {
  this.timeout(60_000)
  let f: DeviceFarmMaster | undefined
  afterEach(async () => {
    await f?.close()
    f = undefined
  })

  it('after READY, on each change (debounced), with the active account’s limits; another account’s entry pushes nothing; null is DELETE; another account is a PUT with its own credentials, limits and budget', async () => {
    f = await deviceFarmMaster()
    const { master } = f
    await until(() => f!.engine.status().state === 'running')
    // Off: nothing is sent.
    await new Promise((resolve) => setTimeout(resolve, 150))
    assert.deepEqual(fakeCloudPushes(f.home), [])
    // The change answers after its push: the view shows the engine it made.
    const first = await change(f, { account: 'df' })
    assert.equal(puts(f).length, 1)
    assert.equal(first.engine.configured, true)
    assert.equal(first.engine.maxDevices, 2)
    assert.deepEqual(puts(f)[0].body, {
      accessKeyId: DF_KEY_ID,
      secretAccessKey: DF_SECRET,
      account: 'df',
      project: 'mason-test',
      maxDevices: 2,
      idleReleaseSec: 600,
      sessionMinutes: 150,
      budget: { open: true },
    })
    // Three quick edits are one push, with the active account's entry
    // (written to the area, which does not wait for the push).
    const quick = async (entry: Json): Promise<void> => {
      await master.settings.set(admin, 'cloud', {
        ...(master.settings.value('cloud') as Json),
        deviceFarm: changeDeviceFarm(master.deviceFarmSetting(), {
          limits: { df: entry },
        }),
      })
    }
    await quick({ maxDevices: 1 })
    await quick({ idleReleaseMinutes: 2 })
    await quick({ sessionMinutes: 10 })
    await until(() => puts(f!).length === 2, 5000, 'the debounced push')
    await new Promise((resolve) => setTimeout(resolve, 150))
    assert.equal(puts(f).length, 2)
    assert.deepEqual(
      [
        puts(f)[1].body.maxDevices,
        puts(f)[1].body.idleReleaseSec,
        puts(f)[1].body.sessionMinutes,
      ],
      [1, 120, 10],
    )
    // Another account's entry pushes nothing.
    await change(f, {
      limits: { df2: { maxDevices: 4, pricePerMinute: 0.25 } },
    })
    await new Promise((resolve) => setTimeout(resolve, 150))
    assert.equal(fakeCloudPushes(f.home).length, 2)
    // A new key for the active account is pushed.
    const replaced = 'Q'.repeat(40)
    await master.cloudAccounts.replaceKey(admin, 'df', { key: replaced })
    await until(() => puts(f!).length === 3, 5000, 'the key push')
    assert.equal(puts(f)[2].body.secretAccessKey, replaced)
    await master.cloudAccounts.replaceKey(admin, 'df', { key: DF_SECRET })
    await until(() => puts(f!).length === 4)
    // Another account: its credentials, its limits.
    await change(f, { account: 'df2' })
    await until(() => puts(f!).length === 5)
    assert.deepEqual(puts(f)[4].body, {
      accessKeyId: DF2_KEY_ID,
      secretAccessKey: DF2_SECRET,
      account: 'df2',
      project: 'mason',
      maxDevices: 4,
      idleReleaseSec: 600,
      sessionMinutes: 150,
      budget: { open: true },
    })
    // The view: the engine's GET, its key id's last four and no secret.
    const view = await master.deviceFarm.view(admin)
    assert.deepEqual(view.engine, {
      configured: true,
      accessKeyId: '…MPLE',
      project: 'mason',
      maxDevices: 4,
      held: 0,
      budget: { open: true },
    })
    assert(!JSON.stringify(view).includes(DF2_SECRET))
    assert(!JSON.stringify(view).includes(DF_SECRET))
    assert.equal(
      view.accounts.find((entry) => entry.id === 'df2')!.active,
      true,
    )
    // Off: DELETE, the only way Device Farm stops; the answer shows it stopped.
    const off = await change(f, { account: null })
    assert.equal(fakeCloudPushes(f.home).at(-1)?.method, 'DELETE')
    assert.deepEqual(off.engine, {
      configured: false,
      held: 0,
      budget: { open: true },
    })
    assert.deepEqual((await master.deviceFarm.view(admin)).engine, {
      configured: false,
      held: 0,
      budget: { open: true },
    })
    // A new engine process holds nothing: it is pushed again at READY.
    await change(f, { account: 'df' })
    await until(() => puts(f!).length === 6)
    const pid = f.engine.status().pid!
    process.kill(pid, 'SIGKILL')
    await until(
      () => puts(f!).length === 7 && f!.engine.status().pid !== pid,
      20_000,
      'the push at the next READY',
    )
    assert.notEqual(puts(f)[6].pid, pid)
    assert.equal(puts(f)[6].body.account, 'df')
    // The secret is in no file of the master's but its database, nor in the engine's argv.
    const walk = (dir: string): string[] =>
      readdirSync(dir).flatMap((name) => {
        const file = path.join(dir, name)
        const stat = statSync(file)
        return stat.isDirectory() ? walk(file) : stat.isFile() ? [file] : []
      })
    for (const file of walk(f.dir))
      if (
        !file.startsWith(f.home) &&
        !/master\.sqlite/.test(path.basename(file))
      )
        assert(
          !readFileSync(file).includes(DF_SECRET),
          `${file} holds the secret`,
        )
    assert(!f.lines.join('\n').includes(DF_SECRET), 'the log holds no secret')
  })

  it('a cloud save calls Device Farm once and still PUTs, with no browser pool, with one saved, and with the browser re-push throwing; the re-push goes to ready browser machines only', async () => {
    f = await deviceFarmMaster()
    const { master } = f
    await until(() => f!.engine.status().state === 'running')
    let calls = 0
    const changed = master.deviceFarm.changed.bind(master.deviceFarm)
    master.deviceFarm.changed = (): void => {
      calls++
      changed()
    }
    const pushed: string[] = []
    master.nodeDevices.schedulePush = (fingerprint: string): void => {
      pushed.push(fingerprint)
    }
    // No browser pool: no mesh event stream either.
    await change(f, { account: 'df' })
    assert.equal(calls, 1)
    assert.equal(puts(f).length, 1)
    assert.deepEqual(pushed, [])
    assert.deepEqual(meshReads(f), [])
    // One browser pool saved, with a ready machine, one still pairing,
    // and a build pool's ready machine.
    const browserPool = {
      name: 'web',
      account: 'do',
      region: 'sfo3',
      size: 's-1vcpu-2gb',
      image: 'ubuntu-24-04-x64',
      browsers: { generic: 2 },
    }
    const machine = (
      pool: string,
      state: string,
      fingerprint: string | null,
      browsers: number,
    ): void => {
      master.database.db
        .prepare(
          "INSERT INTO cloud_machines(pool,state,size,created_at,fingerprint,browsers) VALUES(?,?,'s-1vcpu-2gb',0,?,?)",
        )
        .run(pool, state, fingerprint, browsers)
    }
    machine('web', 'ready', 'fp-web-1', 1)
    machine('web', 'pairing', null, 1)
    machine('linux', 'ready', 'fp-linux-1', 0)
    await master.settings.set(admin, 'cloud', {
      ...(master.settings.value('cloud') as Json),
      pools: [browserPool],
    })
    assert.equal(calls, 2)
    assert.deepEqual(pushed, ['fp-web-1'])
    // The first browser pool opens the mesh event stream, whose connect
    // reads the browsers once.
    await until(
      () => meshReads(f!).length === 3,
      5000,
      'the stream and its refresh',
    )
    assert.deepEqual(meshReads(f).sort(), [
      '/v1/devices?platform=web',
      '/v1/events',
      '/v1/leases',
    ])
    await change(f, { limits: { df: { maxDevices: 1 } } })
    assert.equal(calls, 3)
    await until(
      () => puts(f!).length === 2,
      5000,
      'the PUT with a browser pool',
    )
    assert.equal(puts(f)[1].body.maxDevices, 1)
    assert.deepEqual(pushed, ['fp-web-1', 'fp-web-1'])
    // The browser re-push throws: the save still answers, Device Farm
    // still PUTs, and the failure is logged.
    master.pools.browserNodes = (): string[] => {
      throw new Error('the state index is unreadable')
    }
    const answer = await change(f, { limits: { df: { maxDevices: 2 } } })
    assert.equal(answer.engine.maxDevices, 2)
    assert.equal(calls, 4)
    await until(() => puts(f!).length === 3, 5000, 'the PUT past the throw')
    assert.equal(puts(f)[2].body.maxDevices, 2)
    assert(
      f.lines.includes(
        'Browser pools: the cloud change failed: the state index is unreadable',
      ),
      f.lines.join('\n'),
    )
    // Removing the last browser pool, with the re-push still throwing,
    // closes the stream; Device Farm is called as before.
    await master.settings.set(admin, 'cloud', {
      ...(master.settings.value('cloud') as Json),
      pools: [],
    })
    assert.equal(calls, 5)
    await until(
      () =>
        fakeClosedEventStreams(f!.home).some(
          (entry) => entry.url === '/v1/events',
        ),
      5000,
      'the stream’s close',
    )
    assert.equal(
      fakeAdminRequests(f.home).filter((entry) => entry.url === '/v1/events')
        .length,
      1,
    )
  })

  it('close() with a browser pool stored and a leases read hung resolves, and Device Farm still stops after it: a change just before it pushes nothing', async () => {
    // A long debounce: only Device Farm's stop() clears it.
    f = await deviceFarmMaster({
      master: {
        deviceFarm: { debounceMs: 2000, retryMs: 200, reconcileMs: 3_600_000 },
      },
    })
    const closing = f
    const { master } = closing
    await until(() => closing.engine.status().state === 'running')
    holdFakeAdminLeases(closing.home, true)
    await master.settings.set(admin, 'cloud', {
      ...(master.settings.value('cloud') as Json),
      pools: [
        {
          name: 'web',
          account: 'do',
          region: 'sfo3',
          size: 's-1vcpu-2gb',
          image: 'ubuntu-24-04-x64',
          browsers: { generic: 2 },
        },
      ],
    })
    await until(
      () =>
        fakeAdminRequests(closing.home).some(
          (entry) => entry.url === '/v1/leases',
        ),
      5000,
      'the hung leases read',
    )
    // A Device Farm change, still in its debounce.
    await master.settings.set(admin, 'cloud', {
      ...(master.settings.value('cloud') as Json),
      deviceFarm: changeDeviceFarm(master.deviceFarmSetting(), {
        account: 'df',
      }),
    })
    f = undefined
    const started = Date.now()
    await closing.close()
    assert(Date.now() - started < 5000, `${Date.now() - started} ms`)
    await new Promise((resolve) => setTimeout(resolve, 2500))
    assert.deepEqual(puts(closing), [])
  })

  it('a failing push is a notice and is tried again; a budget change alone sends the budget route', async () => {
    f = await deviceFarmMaster()
    const { master } = f
    await until(() => f!.engine.status().state === 'running')
    failCloudRoutes(f.home, 'the fake engine is unwell')
    await change(f, { account: 'df' })
    await until(
      () =>
        master
          .notices()
          .includes(
            "Device Farm is not running on the master's engine: the fake engine is unwell",
          ),
      5000,
      'the notice',
    )
    const view = await master.deviceFarm.view(admin)
    assert.deepEqual(view.engine, { error: 'the fake engine is unwell' })
    const tries = fakeCloudPushes(f.home).length
    await until(
      () => fakeCloudPushes(f!.home).length > tries + 1,
      5000,
      'retries',
    )
    failCloudRoutes(f.home, undefined)
    await until(
      () =>
        !master
          .notices()
          .some((line) => /Device Farm is not running/.test(line)),
      5000,
      'recovery',
    )
    const count = fakeCloudPushes(f.home).length
    // The instance budget spent: only the budget route goes.
    master.database.db
      .prepare(
        "INSERT INTO device_farm_sessions(ref,account,device,model,platform,started_at,released_at,metered_minutes,total_minutes,price_per_minute) VALUES('arn:b','df','df-b','Pixel','ANDROID',?,?,10,10,0.17)",
      )
      .run(f.now() - 20 * MINUTE, f.now() - 10 * MINUTE)
    await master.settings.set(admin, 'cloud', {
      ...(master.settings.value('cloud') ?? {}),
      monthlyBudget: 1,
    })
    await master.pools.tick()
    await until(() => fakeCloudPushes(f!.home).length > count)
    assert.deepEqual(fakeCloudPushes(f.home).slice(count), [
      {
        method: 'PUT',
        path: '/v1/cloud/devicefarm/budget',
        body: {
          open: false,
          reason: budgetSpent(1, f!.now()),
        },
        pid: f.engine.status().pid,
      },
    ])
    // Raised: open again, with no rebuild.
    await master.settings.set(admin, 'cloud', {
      ...(master.settings.value('cloud') ?? {}),
      monthlyBudget: 200,
    })
    await until(() => fakeCloudPushes(f!.home).length === count + 2)
    assert.deepEqual(fakeCloudPushes(f.home).at(-1)!.body, { open: true })
    assert.equal(
      fakeCloudPushes(f.home).at(-1)!.path,
      '/v1/cloud/devicefarm/budget',
    )
  })

  it('the aws catalog comes from the engine, kept ten minutes, and is 409 for an account Device Farm does not use', async () => {
    f = await deviceFarmMaster()
    const { master } = f
    await until(() => f!.engine.status().state === 'running')
    await assert.rejects(master.deviceFarm.catalog('df'), DeviceFarmConflict)
    await change(f, { account: 'df' })
    const catalog = await master.deviceFarm.catalog('df')
    assert.deepEqual(catalog, { models: FAKE_DEVICE_FARM_MODELS })
    const reads = (): number =>
      fakeAdminRequests(f!.home).filter(
        (entry) => entry.url === '/v1/catalog?location=cloud',
      ).length
    assert.equal(reads(), 1)
    await master.deviceFarm.catalog('df')
    assert.equal(reads(), 1, 'cached')
    f.advance(11 * MINUTE)
    await master.deviceFarm.catalog('df')
    assert.equal(reads(), 2)
    await assert.rejects(
      master.deviceFarm.catalog('df2'),
      /Device Farm uses another account/,
    )
  })

  it('the DELETE that turns it off waits past the engine’s 60 s release of the held devices; other calls keep 10 s', async () => {
    f = await deviceFarmMaster({ noEngine: true })
    let setting: DeviceFarmSetting = { account: 'df', limits: {} }
    const calls: Array<[string, string, number | undefined]> = []
    const push = new DeviceFarm({
      db: f.master.database.db,
      now: f.now,
      setting: (): DeviceFarmSetting => setting,
      accounts: (): CloudAccount[] => accounts,
      budgetReason: (): undefined => undefined,
      debounceMs: 0,
    })
    push.attach({
      status: () => ({ state: 'running' }),
      admin: async (method, requestPath, options) => {
        calls.push([method, requestPath, options?.timeoutMs])
        return { status: 200, body: '{}' }
      },
      events: (): (() => void) => () => {},
    })
    // The push's own calls; the sessions listing that follows a PUT keeps 30 s.
    const pushes = (): typeof calls =>
      calls.filter(([, requestPath]) => requestPath === '/v1/cloud/devicefarm')
    try {
      await until(() => pushes().length === 1, 10_000, 'the PUT')
      setting = { ...setting, account: null }
      push.changed()
      await until(() => pushes().length === 2, 10_000, 'the DELETE')
      assert.deepEqual(pushes(), [
        ['PUT', '/v1/cloud/devicefarm', 10_000],
        ['DELETE', '/v1/cloud/devicefarm', DELETE_TIMEOUT_MS],
      ])
      assert(DELETE_TIMEOUT_MS > 60_000)
    } finally {
      await push.stop()
    }
  })

  it('after a call whose answer was lost, turning Device Farm off sends the DELETE even with nothing known pushed', async () => {
    f = await deviceFarmMaster({ noEngine: true })
    let setting: DeviceFarmSetting = { account: 'df', limits: {} }
    const calls: string[] = []
    const push = new DeviceFarm({
      db: f.master.database.db,
      now: f.now,
      setting: (): DeviceFarmSetting => setting,
      accounts: (): CloudAccount[] => accounts,
      budgetReason: (): undefined => undefined,
      debounceMs: 0,
      retryMs: 3_600_000,
    })
    push.attach({
      status: () => ({ state: 'running' }),
      admin: async (method, requestPath) => {
        if (requestPath !== '/v1/cloud/devicefarm')
          return { status: 200, body: '{}' }
        calls.push(method)
        // The engine applies the PUT, but its answer never arrives.
        if (method === 'PUT')
          throw new Error('the engine did not answer in 10 s')
        return { status: 200, body: '{}' }
      },
      events: (): (() => void) => () => {},
    })
    try {
      await until(() => calls.length === 1, 10_000, 'the PUT')
      await push.settle()
      setting = { ...setting, account: null }
      push.changed()
      await until(() => calls.length === 2, 10_000, 'the DELETE')
      assert.deepEqual(calls, ['PUT', 'DELETE'])
      // Known off now: another change sends nothing.
      push.changed()
      await push.settle()
      assert.deepEqual(calls, ['PUT', 'DELETE'])
    } finally {
      await push.stop()
    }
  })

  it('after a call whose answer was lost, switching back to the account pushed before sends it again; so does turning it back on after a lost DELETE', async () => {
    f = await deviceFarmMaster({ noEngine: true })
    let setting: DeviceFarmSetting = { account: 'df', limits: {} }
    const calls: Array<[string, string | undefined]> = []
    let lose: string | undefined
    const push = new DeviceFarm({
      db: f.master.database.db,
      now: f.now,
      setting: (): DeviceFarmSetting => setting,
      accounts: (): CloudAccount[] => accounts,
      budgetReason: (): undefined => undefined,
      debounceMs: 0,
      retryMs: 3_600_000,
    })
    push.attach({
      status: () => ({ state: 'running' }),
      admin: async (method, requestPath, options) => {
        if (requestPath !== '/v1/cloud/devicefarm')
          return { status: 200, body: '{}' }
        const body = options?.body as { account?: string } | undefined
        calls.push([method, body?.account])
        // The engine applies the call, but its answer never arrives.
        if (method === lose) {
          lose = undefined
          throw new Error('the engine did not answer in 10 s')
        }
        return { status: 200, body: '{}' }
      },
      events: (): (() => void) => () => {},
    })
    const change = async (account: string | null): Promise<void> => {
      setting = { ...setting, account }
      push.changed()
      await push.settle()
    }
    try {
      await until(() => calls.length === 1, 10_000, 'the PUT of df')
      await push.settle()
      // df2's PUT is applied but its answer lost; back to df before the retry.
      lose = 'PUT'
      await change('df2')
      await change('df')
      assert.deepEqual(calls, [
        ['PUT', 'df'],
        ['PUT', 'df2'],
        ['PUT', 'df'],
      ])
      // Known now: the same account again sends nothing.
      await change('df')
      assert.equal(calls.length, 3)
      // The DELETE is applied but its answer lost; turned back on to df.
      lose = 'DELETE'
      await change(null)
      await change('df')
      assert.deepEqual(calls.slice(3), [
        ['DELETE', undefined],
        ['PUT', 'df'],
      ])
    } finally {
      await push.stop()
    }
  })
})

describe('Device Farm: the ledger', function () {
  this.timeout(60_000)
  let f: DeviceFarmMaster | undefined
  afterEach(async () => {
    await f?.close()
    f = undefined
  })

  it('created opens a row at the account’s price; released closes it with metered, total or estimated minutes; repeats change nothing; releasePending stays open until retried', async () => {
    f = await deviceFarmMaster({ noEngine: true })
    await change(f, {
      account: 'df',
      limits: { df2: { pricePerMinute: 0.25 } },
    })
    const { ledger } = f.master.deviceFarm
    const startedAt = new Date(f.now() - 3 * MINUTE).toISOString()
    ledger.apply(
      event(
        'device.created',
        'arn:aaaaaaaa',
        {},
        {
          model: 'Google Pixel 8',
          platform: 'ANDROID',
          holder: 'key:k1',
          startedAt,
        },
      ),
    )
    assert.deepEqual(
      pick(row(f, 'arn:aaaaaaaa'), [
        'ref',
        'account',
        'model',
        'platform',
        'holder',
        'released_at',
        'price_per_minute',
      ]),
      {
        ref: 'arn:aaaaaaaa',
        account: 'df',
        model: 'Google Pixel 8',
        platform: 'ANDROID',
        holder: 'key:k1',
        released_at: null,
        price_per_minute: 0.17,
      },
    )
    assert.equal(row(f, 'arn:aaaaaaaa').started_at, Date.parse(startedAt))
    // A duplicate created is ignored.
    ledger.apply(
      event('device.created', 'arn:aaaaaaaa', {}, { model: 'Other' }),
    )
    assert.equal(row(f, 'arn:aaaaaaaa').model, 'Google Pixel 8')
    // Running: it costs its minutes so far.
    const month = (): Json =>
      deviceFarmSpend(f!.master.database.db, f!.now).month(
        monthStart(f!.now()),
        monthEnd(f!.now()),
      )
    assert.equal(month().running, 1)
    assert(month().dollars > 0.17 * 2.9 && month().dollars < 0.17 * 3.2)
    // Released with metered minutes.
    ledger.apply(
      event('device.released', 'arn:aaaaaaaa', {
        deviceMinutes: { metered: 3, total: 4 },
      }),
    )
    assert.deepEqual(
      [
        row(f, 'arn:aaaaaaaa').metered_minutes,
        row(f, 'arn:aaaaaaaa').total_minutes,
        row(f, 'arn:aaaaaaaa').estimated,
      ],
      [3, 4, 0],
    )
    assert.equal(month().running, 0)
    assert.equal(Math.round(month().dollars * 100), 51)
    // Released again: closed rows are left alone.
    ledger.apply(
      event('device.released', 'arn:aaaaaaaa', {
        deviceMinutes: { metered: 9, total: 9 },
      }),
    )
    assert.equal(row(f, 'arn:aaaaaaaa').metered_minutes, 3)
    // Estimated minutes are marked so.
    ledger.apply(
      event(
        'device.created',
        'arn:bbbbbbbb',
        {},
        { model: 'X', platform: 'IOS' },
      ),
    )
    ledger.apply(
      event('device.released', 'arn:bbbbbbbb', {
        deviceMinutes: { metered: 2, total: 2, estimated: true },
      }),
    )
    assert.equal(row(f, 'arn:bbbbbbbb').estimated, 1)
    // A release that failed leaves the row open; the retried one closes it.
    ledger.apply(
      event(
        'device.created',
        'arn:cccccccc',
        {},
        {
          model: 'Pixel',
          platform: 'ANDROID',
          holder: 'account:3',
          startedAt: new Date(f.now() - 5 * MINUTE).toISOString(),
        },
      ),
    )
    ledger.apply(
      event(
        'device.released',
        'arn:cccccccc',
        {},
        { releasePending: true, model: 'Pixel' },
      ),
    )
    assert.equal(row(f, 'arn:cccccccc').released_at, null)
    assert.equal(month().running, 1)
    ledger.apply(
      event(
        'device.released',
        'arn:cccccccc',
        {
          message: 'retried',
          deviceMinutes: { metered: 6, total: 6 },
        },
        { model: 'Pixel' },
      ),
    )
    assert.equal(row(f, 'arn:cccccccc').metered_minutes, 6)
    // Neither minutes nor pending: its own time, rounded down to a tenth, estimated.
    ledger.apply(
      event(
        'device.created',
        'arn:dddddddd',
        {},
        {
          startedAt: new Date(f.now() - 125_000).toISOString(),
        },
      ),
    )
    ledger.apply(
      event('device.released', 'arn:dddddddd', {
        time: new Date(f.now()).toISOString(),
      }),
    )
    assert.deepEqual(
      [
        row(f, 'arn:dddddddd').metered_minutes,
        row(f, 'arn:dddddddd').total_minutes,
        row(f, 'arn:dddddddd').estimated,
      ],
      [2, 2, 1],
    )
    // Released with no row: launch-failed, orphaned or retried, recorded closed.
    ledger.apply(
      event(
        'device.released',
        'arn:eeeeeeee',
        {
          message: 'launch-failed',
          deviceMinutes: { metered: 1.5, total: 1.5 },
        },
        {
          platform: 'ANDROID',
          startedAt: new Date(f.now() - 2 * MINUTE).toISOString(),
        },
      ),
    )
    assert.deepEqual(
      pick(row(f, 'arn:eeeeeeee'), [
        'model',
        'platform',
        'holder',
        'metered_minutes',
        'account',
      ]),
      {
        model: 'unknown',
        platform: 'ANDROID',
        holder: null,
        metered_minutes: 1.5,
        account: 'df',
      },
    )
    ledger.apply(
      event('device.released', 'arn:ffffffff', { message: 'orphaned' }, {}),
    )
    assert.equal(row(f, 'arn:ffffffff').platform, 'unknown')
    assert.notEqual(row(f, 'arn:ffffffff').released_at, null)
    // A pending one with no row stays open.
    ledger.apply(
      event('device.released', 'arn:gggggggg', {}, { releasePending: true }),
    )
    assert.equal(row(f, 'arn:gggggggg').released_at, null)
    // Other providers and other events are not Device Farm's.
    ledger.apply({
      type: 'device.created',
      cloud: { provider: 'other', ref: 'x' },
    })
    ledger.apply({
      type: 'device.created',
      cloud: { provider: 'devicefarm', ref: '' },
    })
    ledger.apply({
      type: 'lease.granted',
      cloud: { provider: 'devicefarm', ref: 'arn:h' },
    })
    ledger.apply({ type: 'device.attached' })
    assert.equal(rows(f).length, 7)
    // Each row is priced at its own account's price; a later change keeps it.
    await change(f, { account: 'df2' })
    ledger.apply(event('device.created', 'arn:hhhhhhhh', {}, {}))
    assert.equal(row(f, 'arn:hhhhhhhh').price_per_minute, 0.25)
    assert.equal(row(f, 'arn:hhhhhhhh').account, 'df2')
    await change(f, { limits: { df: { pricePerMinute: 1 } } })
    assert.equal(row(f, 'arn:aaaaaaaa').price_per_minute, 0.17)
    const spend = deviceFarmSpend(f.master.database.db, f.now)
    const by = spend.byAccount(monthStart(f.now()), monthEnd(f.now()))
    assert.deepEqual(Object.keys(by).sort(), ['df', 'df2'])
    assert(by.df!.dollars > 1.5 * 0.17)
    const list = spend.rows(monthStart(f.now()), monthEnd(f.now()))
    assert.equal(list.length, 8)
    assert.deepEqual(
      list.find((entry) => entry.owner === 'key:k1'),
      {
        kind: 'deviceFarm',
        owner: 'key:k1',
        account: 'df',
        category: 'deviceFarm',
        dollars: 3 * 0.17,
        minutes: 3,
      },
    )
  })

  it('a session is billed to the account the engine stamped on it, not the one active when its event arrives; a launch’s failed stop is an open row until retried; session.abandoned closes like a release', async () => {
    f = await deviceFarmMaster({ noEngine: true })
    await change(f, {
      account: 'df',
      limits: { df2: { pricePerMinute: 0.25 } },
    })
    const { ledger } = f.master.deviceFarm
    // Launched on df; df2 became active before its device.created arrived.
    await change(f, { account: 'df2' })
    ledger.apply(event('device.created', 'arn:aaaaaaaa', {}, { account: 'df' }))
    assert.deepEqual(
      pick(row(f, 'arn:aaaaaaaa'), ['account', 'price_per_minute']),
      { account: 'df', price_per_minute: 0.17 },
    )
    // An orphan from an earlier account, with no row: on that account too.
    ledger.apply(
      event(
        'device.released',
        'arn:bbbbbbbb',
        { message: 'orphaned', deviceMinutes: { metered: 2, total: 2 } },
        { account: 'df' },
      ),
    )
    assert.equal(row(f, 'arn:bbbbbbbb').account, 'df')
    // No account on the event: the active one.
    ledger.apply(event('device.created', 'arn:cccccccc', {}, {}))
    assert.equal(row(f, 'arn:cccccccc').account, 'df2')
    // A launch failed after its session existed and the stop failed: the
    // row is open and counts while the engine retries; retried closes it.
    ledger.apply(
      event(
        'device.released',
        'arn:dddddddd',
        { message: 'launch-failed' },
        {
          account: 'df2',
          releasePending: true,
          startedAt: new Date(f.now() - 4 * MINUTE).toISOString(),
        },
      ),
    )
    assert.equal(row(f, 'arn:dddddddd').released_at, null)
    const running = (): number =>
      deviceFarmSpend(f!.master.database.db, f!.now).byAccount(
        monthStart(f!.now()),
        monthEnd(f!.now()),
      ).df2?.running ?? 0
    assert.equal(running(), 2)
    ledger.apply(
      event(
        'device.released',
        'arn:dddddddd',
        { message: 'retried', deviceMinutes: { metered: 5, total: 5 } },
        { account: 'df2' },
      ),
    )
    assert.equal(row(f, 'arn:dddddddd').metered_minutes, 5)
    assert.equal(running(), 1)
    // A candidate a launch gave up: closed with its minutes, on its account.
    ledger.apply(
      event(
        'session.abandoned',
        'arn:eeeeeeee',
        { message: 'launch-failed', deviceMinutes: { metered: 1, total: 1 } },
        { account: 'df' },
      ),
    )
    assert.deepEqual(
      pick(row(f, 'arn:eeeeeeee'), ['account', 'metered_minutes']),
      { account: 'df', metered_minutes: 1 },
    )
    assert.notEqual(row(f, 'arn:eeeeeeee').released_at, null)
  })

  it('reconciling closes an ended session from the listing, and a lost one at its account’s session length, as estimated', async () => {
    f = await deviceFarmMaster({ noEngine: true })
    await change(f, { account: 'df', limits: { df: { sessionMinutes: 30 } } })
    const { ledger } = f.master.deviceFarm
    const ago = (minutes: number): string =>
      new Date(f!.now() - minutes * MINUTE).toISOString()
    ledger.apply(
      event('device.created', 'arn:ended000', {}, { startedAt: ago(5) }),
    )
    ledger.apply(
      event('device.created', 'arn:running0', {}, { startedAt: ago(5) }),
    )
    ledger.apply(
      event('device.created', 'arn:lost0000', {}, { startedAt: ago(41) }),
    )
    ledger.apply(
      event('device.created', 'arn:young000', {}, { startedAt: ago(39) }),
    )
    assert.equal(
      ledger.reconcile([
        {
          ref: 'arn:ended000',
          status: 'COMPLETED',
          deviceMinutes: { metered: 4, total: 5 },
        },
        { ref: 'arn:running0', status: 'RUNNING' },
        { ref: 'arn:someone-else', status: 'COMPLETED' },
      ]),
      2,
    )
    assert.equal(row(f, 'arn:ended000').metered_minutes, 4)
    assert.equal(row(f, 'arn:running0').released_at, null)
    assert.equal(row(f, 'arn:young000').released_at, null)
    const lost = row(f, 'arn:lost0000')
    assert.deepEqual(
      [
        lost.released_at - lost.started_at,
        lost.metered_minutes,
        lost.estimated,
      ],
      [30 * MINUTE, 30, 1],
    )
    assert.equal(
      row(f, 'arn:someone-else'),
      undefined,
      'no row for a session never seen',
    )
    // An ended session listed without minutes: its own time, estimated.
    assert.equal(
      ledger.reconcile([{ ref: 'arn:running0', status: 'COMPLETED' }]),
      1,
    )
    assert.equal(row(f, 'arn:running0').estimated, 1)
    // One listed long after it ended, without minutes: bounded by its
    // session length, not billed up to this pass.
    ledger.apply(
      event('device.created', 'arn:old00000', {}, { startedAt: ago(100) }),
    )
    assert.equal(
      ledger.reconcile([{ ref: 'arn:old00000', status: 'COMPLETED' }]),
      1,
    )
    const old = row(f, 'arn:old00000')
    assert.deepEqual(
      [old.released_at - old.started_at, old.metered_minutes, old.estimated],
      [30 * MINUTE, 30, 1],
    )
  })

  it('U1.11 a metered release after reconcile closed the row as estimated replaces its minutes; an estimated one does not', async () => {
    f = await deviceFarmMaster({ noEngine: true })
    await change(f, { account: 'df', limits: { df: { sessionMinutes: 30 } } })
    const { ledger } = f.master.deviceFarm
    const ago = (minutes: number): string =>
      new Date(f!.now() - minutes * MINUTE).toISOString()
    for (const ref of ['arn:metered0', 'arn:estimate'])
      ledger.apply(event('device.created', ref, {}, { startedAt: ago(45) }))
    assert.equal(ledger.reconcile([]), 2)
    for (const ref of ['arn:metered0', 'arn:estimate'])
      assert.deepEqual(pick(row(f, ref), ['metered_minutes', 'estimated']), {
        metered_minutes: 30,
        estimated: 1,
      })
    const closedAt = row(f, 'arn:metered0').released_at
    ledger.apply(
      event('device.released', 'arn:metered0', {
        deviceMinutes: { metered: 12, total: 13 },
      }),
    )
    assert.deepEqual(
      pick(row(f, 'arn:metered0'), [
        'metered_minutes',
        'total_minutes',
        'estimated',
        'released_at',
      ]),
      {
        metered_minutes: 12,
        total_minutes: 13,
        estimated: 0,
        released_at: closedAt,
      },
    )
    // Metered once: a later release changes nothing.
    ledger.apply(
      event('device.released', 'arn:metered0', {
        deviceMinutes: { metered: 20, total: 20 },
      }),
    )
    assert.equal(row(f, 'arn:metered0').metered_minutes, 12)
    // An estimated release does not replace reconcile's estimate.
    ledger.apply(
      event('device.released', 'arn:estimate', {
        deviceMinutes: { metered: 7, total: 7, estimated: true },
      }),
    )
    ledger.apply(event('device.released', 'arn:estimate'))
    assert.deepEqual(
      pick(row(f, 'arn:estimate'), ['metered_minutes', 'estimated']),
      { metered_minutes: 30, estimated: 1 },
    )
  })

  it('U1.12 a spend row whose session has no holder is owned by deviceFarm', async () => {
    f = await deviceFarmMaster({ noEngine: true })
    await change(f, { account: 'df' })
    const { ledger } = f.master.deviceFarm
    ledger.apply(event('device.created', 'arn:nobody00', {}, {}))
    ledger.apply(
      event('device.created', 'arn:somebody', {}, { holder: 'key:k1' }),
    )
    const list = deviceFarmSpend(f.master.database.db, f.now).rows(
      monthStart(f.now()),
      monthEnd(f.now()),
    )
    assert.deepEqual(list.map((entry) => entry.owner).sort(), [
      'deviceFarm',
      'key:k1',
    ])
  })

  it('U8 asks for an account’s session length once a read, and only for rows that have none of their own', async () => {
    f = await deviceFarmMaster({ noEngine: true })
    await change(f, { account: 'df' })
    const { ledger } = f.master.deviceFarm
    const add = (from: number, to: number): void => {
      for (let n = from; n < to; n++)
        ledger.apply(event('device.created', `arn:s${1000 + n}`, {}, {}))
    }
    const db = f.master.database.db
    const asked: string[] = []
    const spend = deviceFarmSpend(db, f.now, (account) => {
      asked.push(account)
      return 30
    })
    const range = [monthStart(f.now()), monthEnd(f.now())] as const
    const count = (): number[] =>
      [
        (): number => spend.rows(...range).length,
        (): number => spend.month(...range).sessions,
        (): number => spend.byAccount(...range).df!.sessions,
      ].flatMap((read) => {
        asked.length = 0
        return [read(), asked.length]
      })
    add(0, 3)
    assert.deepEqual(count(), [3, 0, 3, 0, 3, 0])
    // Rows from before migration 46 have no length of their own.
    db.exec('UPDATE device_farm_sessions SET session_minutes=NULL')
    assert.deepEqual(count(), [3, 1, 3, 1, 3, 1])
    add(3, 60)
    db.exec('UPDATE device_farm_sessions SET session_minutes=NULL')
    assert.deepEqual(count(), [60, 1, 60, 1, 60, 1])
  })

  it('U1 read for an earlier moment, a session released since counts its minutes until then', async () => {
    f = await deviceFarmMaster({ noEngine: true })
    const db = f.master.database.db
    const started = Date.UTC(2026, 10, 10, 23)
    const minutes = (now: number, metered = 120): number => {
      db.exec('DELETE FROM device_farm_sessions')
      db.prepare(
        "INSERT INTO device_farm_sessions(ref,account,device,model,platform,started_at,released_at,metered_minutes,total_minutes,price_per_minute) VALUES('arn:cut','df','df-b','Pixel','ANDROID',?,?,?,?,0.17)",
      ).run(started, started + 120 * MINUTE, metered, metered)
      return deviceFarmSpend(db, () => now).month(monthStart(started), now)
        .minutes
    }
    // Day 10 ends an hour into it.
    assert.equal(minutes(Date.UTC(2026, 10, 11)), 60)
    assert.equal(minutes(started + 120 * MINUTE), 120)
    assert.equal(minutes(Date.UTC(2026, 10, 20)), 120)
    // Metered for less than it was open: never more than that.
    assert.equal(minutes(Date.UTC(2026, 10, 11), 45), 45)
  })

  it('an open row counts at most its account’s session length, and with Device Farm off the hourly reconcile closes a stale one at it', async () => {
    f = await deviceFarmMaster({ noEngine: true })
    // Far enough into the month for a row 200 minutes old, and far enough
    // from its end for the month to be the same a day later.
    const left = monthEnd(f.now()) - f.now()
    if (left <= 25 * 60 * MINUTE) f.advance(left)
    if (f.now() - monthStart(f.now()) < 300 * MINUTE) f.advance(300 * MINUTE)
    await change(f, { account: 'df', limits: { df: { sessionMinutes: 30 } } })
    const { ledger } = f.master.deviceFarm
    ledger.apply(
      event(
        'device.created',
        'arn:stale000',
        {},
        { startedAt: new Date(f.now() - 200 * MINUTE).toISOString() },
      ),
    )
    const range = [monthStart(f.now()), monthEnd(f.now())] as const
    const db = f.master.database.db
    // The row keeps the 30 it began with, whatever the caller's length.
    assert.equal(row(f, 'arn:stale000').session_minutes, 30)
    assert.equal(deviceFarmSpend(db, f.now).month(...range).minutes, 30)
    assert.equal(f.master.deviceFarm.month().minutes, 30)
    // The month names the account phones are launched in.
    assert.equal(f.master.deviceFarm.month().account, 'df')
    f.advance(24 * 60 * MINUTE)
    assert.equal(f.master.deviceFarm.month().minutes, 30, 'it stops growing')
    // Off: no listing, yet the stale row is closed at its session length.
    await change(f, { account: null })
    await f.master.deviceFarm.reconcile()
    const stale = row(f, 'arn:stale000')
    assert.deepEqual(
      [
        stale.released_at - stale.started_at,
        stale.metered_minutes,
        stale.estimated,
      ],
      [30 * MINUTE, 30, 1],
    )
    await change(f, { account: null })
    assert(!('account' in f.master.deviceFarm.month()), 'none while it is off')
  })

  it('U5.1 a session is priced and closed under the session length it began with, not its account’s raised one', async () => {
    f = await deviceFarmMaster({ noEngine: true })
    if (f.now() - monthStart(f.now()) < 300 * MINUTE) f.advance(300 * MINUTE)
    await change(f, { account: 'df', limits: { df: { sessionMinutes: 60 } } })
    const { ledger } = f.master.deviceFarm
    for (const ref of ['arn:sixty000', 'arn:sixty001'])
      ledger.apply(
        event(
          'device.created',
          ref,
          {},
          { startedAt: new Date(f.now() - 100 * MINUTE).toISOString() },
        ),
      )
    assert.equal(row(f, 'arn:sixty000').session_minutes, 60)
    await change(f, { account: 'df', limits: { df: { sessionMinutes: 150 } } })
    const range = [monthStart(f.now()), monthEnd(f.now())] as const
    const db = f.master.database.db
    // On the base the account's 150 applied: 100 minutes so far.
    assert.equal(f.master.deviceFarm.month().minutes, 120)
    assert.deepEqual(
      deviceFarmSpend(db, f.now, () => 150)
        .rows(...range)
        .map((entry) => entry.minutes),
      [60, 60],
    )
    // Not listed and older than 60 + 10 minutes: closed at its own 60;
    // listed as ended without minutes: bounded by its own 60 too.
    assert.equal(
      ledger.reconcile([{ ref: 'arn:sixty001', status: 'COMPLETED' }]),
      2,
    )
    const closed = row(f, 'arn:sixty000')
    assert.deepEqual(
      [
        closed.released_at - closed.started_at,
        closed.metered_minutes,
        closed.estimated,
      ],
      [60 * MINUTE, 60, 1],
    )
    assert.equal(row(f, 'arn:sixty001').metered_minutes, 60)
  })

  it('U5.5 a release seen past a session’s own length (an orphan the engine released after a restart) closes at that length', async () => {
    f = await deviceFarmMaster({ noEngine: true })
    if (f.now() - monthStart(f.now()) < 300 * MINUTE) f.advance(300 * MINUTE)
    await change(f, { account: 'df', limits: { df: { sessionMinutes: 5 } } })
    const { ledger } = f.master.deviceFarm
    const started = new Date(f.now() - 16 * MINUTE).toISOString()
    for (const ref of ['arn:orphan00', 'arn:orphan01', 'arn:orphan02'])
      ledger.apply(event('device.created', ref, {}, { startedAt: started }))
    // No minutes, as the engine's orphan release sends: its own 5, not 16.
    const at = { time: new Date(f.now()).toISOString() }
    ledger.apply(event('device.released', 'arn:orphan00', at))
    // Estimated minutes past the length are bounded by it too.
    ledger.apply(
      event('device.released', 'arn:orphan01', {
        ...at,
        deviceMinutes: { metered: 16, total: 16, estimated: true },
      }),
    )
    // Device Farm's metered minutes are its own: kept.
    ledger.apply(
      event('device.released', 'arn:orphan02', {
        ...at,
        deviceMinutes: { metered: 4, total: 5 },
      }),
    )
    const closed = (ref: string): unknown[] => {
      const entry = row(f!, ref)
      return [
        entry.released_at - entry.started_at,
        entry.metered_minutes,
        entry.total_minutes,
        entry.estimated,
      ]
    }
    assert.deepEqual(closed('arn:orphan00'), [5 * MINUTE, 5, 5, 1])
    assert.deepEqual(closed('arn:orphan01'), [5 * MINUTE, 5, 5, 1])
    assert.deepEqual(closed('arn:orphan02'), [5 * MINUTE, 4, 5, 0])
    assert.equal(f.master.deviceFarm.month().minutes, 14)
  })

  it('U5.2 a row from before migration 46, with no session length, is priced and closed under its account’s current one', async () => {
    f = await deviceFarmMaster({ noEngine: true })
    if (f.now() - monthStart(f.now()) < 300 * MINUTE) f.advance(300 * MINUTE)
    await change(f, { account: 'df', limits: { df: { sessionMinutes: 60 } } })
    const { ledger } = f.master.deviceFarm
    ledger.apply(
      event(
        'device.created',
        'arn:before00',
        {},
        { startedAt: new Date(f.now() - 95 * MINUTE).toISOString() },
      ),
    )
    const db = f.master.database.db
    db.prepare(
      "UPDATE device_farm_sessions SET session_minutes=NULL WHERE ref='arn:before00'",
    ).run()
    await change(f, { account: 'df', limits: { df: { sessionMinutes: 90 } } })
    assert.equal(f.master.deviceFarm.month().minutes, 90)
    // 95 minutes old: inside 90 + 10, so still open.
    assert.equal(ledger.reconcile([]), 0)
    f.advance(10 * MINUTE)
    assert.equal(ledger.reconcile([]), 1)
    const closed = row(f, 'arn:before00')
    assert.deepEqual(
      [closed.released_at - closed.started_at, closed.metered_minutes],
      [90 * MINUTE, 90],
    )
  })

  it('follows the engine’s own events: only ?scope=local, after=0 for each process, Last-Event-ID within one; replays change nothing; an orphan published before it connects is read; the sessions listing reconciles after a push', async () => {
    f = await deviceFarmMaster()
    const { master, home } = f
    await change(f, { account: 'df' })
    const startedAt = new Date(f.now() - 4 * MINUTE).toISOString()
    scriptEngineEvents(home, [
      { type: 'device.attached', device: 'master-1' },
      event(
        'device.created',
        'arn:1111aaaa',
        {},
        {
          model: 'Google Pixel 8',
          platform: 'ANDROID',
          holder: 'key:k',
          startedAt,
        },
      ),
      event(
        'device.released',
        'arn:1111aaaa',
        {},
        { releasePending: true, model: 'Google Pixel 8' },
      ),
      { drop: true },
      event(
        'device.released',
        'arn:1111aaaa',
        { message: 'retried', deviceMinutes: { metered: 4, total: 4 } },
        { model: 'Google Pixel 8' },
      ),
    ])
    await until(
      () => row(f!, 'arn:1111aaaa')?.released_at != null,
      10_000,
      'the retried release',
    )
    assert.equal(row(f, 'arn:1111aaaa').metered_minutes, 4)
    const events = (): Json[] =>
      fakeAdminRequests(home).filter((entry) =>
        entry.url.startsWith('/v1/events'),
      )
    await until(() => events().length >= 2)
    const pid = f.engine.status().pid!
    assert.deepEqual(
      events()
        .slice(0, 2)
        .map((entry) => [entry.url, entry.lastEventId, entry.pid]),
      [
        ['/v1/events?scope=local&after=0', undefined, pid],
        ['/v1/events?scope=local', '3', pid],
      ],
    )
    // A new engine process starts again at 1: read from after=0, the
    // replayed pair changes nothing, and an orphan added before the stream
    // connects is read.
    const before = rows(f)
    process.kill(pid, 'SIGKILL')
    scriptEngineEvents(home, [
      event(
        'device.released',
        'arn:2222orph',
        { message: 'orphaned' },
        { platform: 'ANDROID', startedAt },
      ),
    ])
    await until(() => row(f!, 'arn:2222orph') != null, 20_000, 'the orphan')
    const newPid = f.engine.status().pid!
    assert.notEqual(newPid, pid)
    assert.deepEqual(
      rows(f).filter((entry) => entry.ref !== 'arn:2222orph'),
      before,
    )
    assert(
      events().some(
        (entry) =>
          entry.pid === newPid &&
          entry.url === '/v1/events?scope=local&after=0',
      ),
    )
    for (const entry of events())
      assert.match(entry.url, /^\/v1\/events\?scope=local(&after=0)?$/)
    // The listing settles an open row after the push at READY.
    scriptEngineEvents(home, [
      event('device.created', 'arn:3333open', {}, { startedAt }),
    ])
    await until(() => row(f!, 'arn:3333open') != null)
    await until(() => puts(f!).length === 2, 10_000, 'the push at READY')
    scriptEngineSessions(home, [
      {
        name: 'df-x',
        ref: 'arn:3333open',
        status: 'COMPLETED',
        deviceMinutes: { metered: 2.5, total: 3 },
      },
    ])
    await master.deviceFarm.reconcile()
    assert.equal(row(f, 'arn:3333open').metered_minutes, 2.5)
    // The budget answer counts every row.
    const month = master.deviceFarm.month()
    assert.equal(month.sessions, 3)
    assert.deepEqual(Object.keys(month.byAccount), ['df'])
    assert.equal(month.byAccount.df!.monthlyBudget, null)
  })
})

describe('Device Farm: the budget and each account’s cap', function () {
  this.timeout(60_000)
  let f: DeviceFarmMaster | undefined
  afterEach(async () => {
    await f?.close()
    f = undefined
  })

  /** A closed session of `minutes` on an account at a price, this month. */
  const session = (
    ref: string,
    account: string,
    minutes: number,
    price = 1,
  ): void => {
    f!.master.database.db
      .prepare(
        "INSERT INTO device_farm_sessions(ref,account,device,model,platform,started_at,released_at,metered_minutes,total_minutes,price_per_minute) VALUES(?,?,'df-1','Pixel','ANDROID',?,?,?,?,?)",
      )
      .run(
        ref,
        account,
        f!.now() - 2 * MINUTE,
        f!.now() - MINUTE,
        minutes,
        minutes,
        price,
      )
  }
  const budget = async (dollars: number): Promise<void> => {
    await f!.master.settings.set(admin, 'cloud', {
      ...(f!.master.settings.value('cloud') ?? {}),
      monthlyBudget: dollars,
    })
  }
  /** The budget the engine got last: the budget route's body, or a push's. */
  const lastBudget = (): Json => {
    const push = fakeCloudPushes(f!.home).at(-1)!
    return push.path === '/v1/cloud/devicefarm/budget'
      ? push.body
      : push.body?.budget
  }

  it('prices its budget share and its spend rows at one instant: the month at now equals the rows up to now, however the clock moves between', async () => {
    f = await deviceFarmMaster({ noEngine: true })
    if (f.now() - monthStart(f.now()) < 60 * MINUTE) f.advance(60 * MINUTE)
    session('arn:closed01', 'df', 4, 0.5)
    // A session still running, for its minutes so far.
    f.master.database.db
      .prepare(
        "INSERT INTO device_farm_sessions(ref,account,device,model,platform,started_at,price_per_minute) VALUES('arn:running1','df','df-2','Pixel','ANDROID',?,1)",
      )
      .run(f.now() - 10 * MINUTE)
    const now = f.now()
    f.advance(5 * MINUTE)
    const rows = await f.master.deviceFarm
      .spendSource()
      .rows(monthStart(now), now)
    const share = f.master.deviceFarm.month(now)
    const total = rows.reduce((sum, row) => sum + row.dollars, 0)
    assert(
      Math.abs(total - share.dollars) < 1e-9,
      `${total} vs ${share.dollars}`,
    )
    // $2 closed and about $10 running: the rig's clock also moves while the
    // session is written, so not to the penny.
    assert(Math.abs(share.dollars - (2 + 10)) < 0.01, String(share.dollars))
    assert.equal(share.running, 1)
  })

  it('an account’s own cap closes its gate alone; another account’s spend does not count; switching pushes the new account’s gate; the instance budget’s sentence wins; the cap never moves the pools', async () => {
    f = await deviceFarmMaster()
    const { master } = f
    await change(f, {
      account: 'df',
      limits: { df: { monthlyBudget: 1 } },
    })
    await until(() => puts(f!).length === 1)
    assert.deepEqual(puts(f)[0].body.budget, { open: true })
    // df2's spend does not count toward df's cap.
    session('arn:df2-1', 'df2', 5)
    await master.pools.tick()
    await new Promise((resolve) => setTimeout(resolve, 100))
    assert.equal(fakeCloudPushes(f.home).length, 1)
    // df at 80% of its cap: its own notice.
    session('arn:df-1', 'df', 0.8)
    assert(
      master
        .notices()
        .includes(
          'Device Farm account df has used 80% of its monthly cap of $1',
        ),
      master.notices().join('\n'),
    )
    session('arn:df-2', 'df', 0.3)
    await master.pools.tick()
    await until(() => fakeCloudPushes(f!.home).length === 2)
    assert.deepEqual(lastBudget(), {
      open: false,
      reason: 'Device Farm account df has spent its monthly cap of $1',
    })
    assert(
      master
        .notices()
        .includes('Device Farm account df has spent its monthly cap of $1'),
    )
    // The cap is no pools' budget.
    assert.equal(master.pools.budgetReason(), undefined)
    // The cap lifted and set again: each answer shows the gate it pushed.
    const lifted = await change(f, { limits: { df: { monthlyBudget: null } } })
    assert.deepEqual(lastBudget(), { open: true })
    assert.deepEqual(lifted.engine.budget, { open: true })
    const capped = await change(f, { limits: { df: { monthlyBudget: 1 } } })
    assert.deepEqual(capped.engine.budget, {
      open: false,
      reason: 'Device Farm account df has spent its monthly cap of $1',
    })
    // df2 has no cap: switching pushes an open gate with its credentials.
    await change(f, { account: 'df2' })
    await until(() => puts(f!).length === 2)
    assert.deepEqual(puts(f)[1].body.budget, { open: true })
    assert.equal(puts(f)[1].body.account, 'df2')
    // Back on df with the instance budget spent too: its sentence wins.
    await budget(2)
    await change(f, { account: 'df' })
    await master.pools.tick()
    await until(
      () => lastBudget()?.reason === budgetSpent(2, f!.now()),
      5000,
      'the instance sentence',
    )
    assert.equal(lastBudget().open, false)
    assert.equal(
      master.deviceFarm.budgetFor('df').reason,
      budgetSpent(2, f!.now()),
    )
    // The budget card's share, by account.
    const month = master.deviceFarm.month()
    assert.deepEqual(
      Object.fromEntries(
        Object.entries(month.byAccount).map(([id, m]) => [
          id,
          [m.sessions, m.monthlyBudget],
        ]),
      ),
      { df: [2, 1], df2: [1, null] },
    )
    assert.equal(Math.round(month.dollars * 100), 610)
  })
})
