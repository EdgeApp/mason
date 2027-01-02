import assert from 'node:assert/strict'
import { createHash, createHmac } from 'node:crypto'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { once } from 'node:events'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import express from 'express'
import { after, before, describe, it } from 'mocha'
import { Agent } from 'undici'
import { fixture } from '../auth/providers.test.js'
import { asConfig } from '../config.js'
import { pinnedFetch } from '../node/pinnedFetch.js'
import type { RunningNode } from '../node/serve.js'
import { digest, Store } from '../store.js'
import { cluster, type Cluster } from '../test/cluster.js'
import { FakeApple } from '../test/fakeApple.js'
import { FakeMac, fakeXcode } from '../test/fakeMac.js'
import { importHost } from './import.js'
import { clientPasswordHash } from '../auth/passwordKdf.js'
import {
  clientParameters,
  DEFAULT_PASSWORD_COSTS,
} from '../auth/passwordProtocol.js'
import { named, xcodeRoutes } from './web.js'
import { HostRuntime, newerPart } from './runtime.js'
import { DatabaseSync } from 'node:sqlite'
import { LinkError, type Link } from '../link/link.js'
import { localOperator } from '../master/roles.js'
import { WebSocket } from 'ws'
import { Outbox } from './outbox.js'
import { HostCache } from './cache.js'
import { hostMasonfileCommits } from './reads.js'
import { proofLog } from '../test/proofLog.js'
import { assertShell } from '../test/webShell.js'
import type { NodeInfo } from '../shared/api/index.js'
import { migrateMaster } from '../master/schema.js'
import { entities, type Change } from '../master/changes.js'
import { seedLegacySecrets } from '../test/secrets.js'

// API responses are read field by field in assertions.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any

const root = (): string =>
  mkdtempSync(path.join(realpathSync(process.env.MASON_TEST_ROOT!), 'host-'))
const admin = { role: 'admin' as const, label: 'paul' }
const insecure = new Agent({ connect: { rejectUnauthorized: false } })
const ORIGIN = 'https://builds.example.test'
const KEY = 'a'.repeat(32) + '.apk'
const EXPIRING = 'b'.repeat(32) + '.apk'
const ZCASH = 'c'.repeat(32) + '.apk'

/** Values of the master the host must never hold. */
const secrets = (c: Cluster): string[] => {
  const db = c.master.master!.database.db
  const values: string[] = []
  for (const row of db
    .prepare(
      'SELECT webhook_secret FROM projects WHERE webhook_secret IS NOT NULL',
    )
    .all())
    values.push(String(row.webhook_secret))
  for (const row of db
    .prepare('SELECT kind,contents FROM project_secrets')
    .all())
    values.push(
      row.kind === 'file'
        ? Buffer.from(String(row.contents), 'base64').toString()
        : String(row.contents),
    )
  for (const row of db
    .prepare('SELECT password FROM accounts WHERE password IS NOT NULL')
    .all())
    values.push(String(row.password))
  for (const row of db.prepare('SELECT channel_key FROM channels').all())
    values.push(String(row.channel_key))
  for (const row of db.prepare('SELECT public_key FROM nodes').all())
    values.push(String(row.public_key))
  return values
}

/** Seeds the master with the distribution rows an import brings. */
function seed(c: Cluster): void {
  const db = c.master.master!.database.db
  const now = Date.now()
  const build = (
    id: number,
    app: number,
    channel: number,
    key: string,
    expires: number,
  ): string =>
    `(${id},${app},${channel},'android','develop','${'1'.repeat(40)}','1.0.${id}','${id}','app.edge','apk','${String(id).repeat(22).slice(0, 64)}',${`apk ${key}`.length},'${key}',${now - 1000},${expires},'ready','notes','upload','{}')`
  db.exec(`
    INSERT INTO apps(id,slug,name,position,enabled) VALUES(1,'edge','Edge Wallet',0,1),(2,'zcash','Zcash',1,1);
    INSERT INTO channels(id,app_id,platform,channel_key,formats,enabled) VALUES
      (1,1,'android','channel-key-edge-android','["apk"]',1),(2,2,'android','channel-key-zcash-android','["apk"]',1);
    INSERT INTO builds(id,app_id,channel_id,platform,branch,commit_hash,version,build_number,bundle_id,format,digest,size,file_key,published_at,expires_at,state,changelog,source,custom_fields) VALUES
      ${build(100, 1, 1, KEY, now + 30 * 86_400_000)},${build(101, 2, 2, ZCASH, now + 30 * 86_400_000)},${build(102, 1, 1, EXPIRING, now + 60_000)};
    INSERT INTO accounts(id,name,email,role,permission_version,created_at) VALUES
      (10,'Tess Tester','tess@example.com','tester',1,${now}),
      (11,'Dev','dev@example.com','developer',1,${now}),
      (12,'Gone','gone@example.com','tester',1,${now});
    UPDATE accounts SET disabled=1 WHERE id=12;
    INSERT INTO account_emails(account_id,email,position) VALUES
      (10,'tess@example.com',0),(10,'tess.second@example.com',1),(11,'dev@example.com',0),(12,'gone@example.com',0);
    INSERT INTO groups(id,name,created_at) VALUES(1,'Edge testers',${now});
    INSERT INTO group_apps(group_id,app_id) VALUES(1,1);
    INSERT INTO group_members(group_id,account_id) VALUES(1,10);
  `)
}

/** A browser against the host's HTTPS listener that keeps cookies and checks their attributes. */
class Browser {
  readonly cookies = new Map<string, string>()
  readonly attributes: string[] = []
  constructor(readonly base: () => string) {}
  async get(url: string, init: RequestInit = {}): Promise<Response> {
    const parsed = new URL(url, ORIGIN)
    const response = await fetch(
      this.base() + parsed.pathname + parsed.search,
      {
        ...init,
        redirect: 'manual',
        // @ts-expect-error undici's dispatcher option
        dispatcher: insecure,
        headers: {
          cookie: [...this.cookies]
            .map(([name, value]) => `${name}=${value}`)
            .join('; '),
          ...(init.headers as Record<string, string>),
        },
      },
    )
    for (const value of response.headers.getSetCookie()) {
      this.attributes.push(value)
      const pair = value.split(';')[0]!
      const index = pair.indexOf('=')
      if (pair.slice(index + 1) === '')
        this.cookies.delete(pair.slice(0, index))
      else this.cookies.set(pair.slice(0, index), pair.slice(index + 1))
    }
    return response
  }
  async post(url: string, body: Record<string, string>): Promise<Response> {
    return await this.get(url, {
      method: 'POST',
      headers: {
        origin: ORIGIN,
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams(body),
    })
  }
}

/** A page as a browser reads it: its status, text and headers. */
async function shellOf(
  b: Browser,
  route: string,
): Promise<{ status: number; text: string; headers: Headers }> {
  const reply = await b.get(route)
  return {
    status: reply.status,
    text: await reply.text(),
    headers: reply.headers,
  }
}

describe('Host Xcode mirror', () => {
  it('U9.14 serves a granted Xcode from a data directory under a dot folder, and no Mason install files', async () => {
    const dir = path.join(root(), '.mason', 'storage', 'xcode')
    mkdirSync(dir, { recursive: true })
    writeFileSync(path.join(dir, 'Xcode-26.6.xip'), 'xip')
    let granted = true
    const app = express()
    app.use(
      xcodeRoutes({
        xcodeFile: (version) => path.join(dir, `Xcode-${version}.xip`),
        granted: () => granted,
      }),
    )
    const server = app.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    try {
      assert.equal(
        await (await fetch(`${base}/xcode/Xcode-26.6.xip?grant=g`)).text(),
        'xip',
      )
      granted = false
      assert.equal(
        (await fetch(`${base}/xcode/Xcode-26.6.xip?grant=g`)).status,
        403,
      )
      // Nodes install Mason from its public GitHub release, never the host.
      assert.equal((await fetch(`${base}/install.sh`)).status, 404)
      assert.equal(
        (await fetch(`${base}/releases/current/SHA256SUMS`)).status,
        404,
      )
    } finally {
      server.close()
    }
  })
})

describe('Host staged uploads', () => {
  it('U12.17 a host’s uploads staged before variants become its default variants', async () => {
    const dir = mkdtempSync(
      path.join(realpathSync(process.env.MASON_TEST_ROOT!), 'staged-'),
    )
    const first = new HostRuntime({ dir, link: (): undefined => undefined })
    await first.stop()
    const old = new DatabaseSync(path.join(dir, 'host-cache.sqlite'))
    old.exec(`DROP TABLE host_staged;
    CREATE TABLE host_staged(reservation TEXT PRIMARY KEY, digest TEXT NOT NULL, staged_at INTEGER NOT NULL) STRICT;
    INSERT INTO host_staged VALUES('${'a'.repeat(32)}','d',1);`)
    old.close()
    const again = new HostRuntime({ dir, link: (): undefined => undefined })
    try {
      assert.deepEqual(
        again.cache.db
          .prepare(
            'SELECT reservation,variant,digest,staged_at FROM host_staged',
          )
          .all()
          .map((row) => ({ ...row })),
        [
          {
            reservation: 'a'.repeat(32),
            variant: '',
            digest: 'd',
            staged_at: 1,
          },
        ],
      )
    } finally {
      await again.stop()
    }
  })
})

describe('Host outbox', () => {
  it('sets a refused message aside with its code, and a listener that throws stops nothing', async () => {
    const lines: string[] = []
    const outbox = new Outbox(new DatabaseSync(':memory:'), Date.now, (line) =>
      lines.push(line),
    )
    const heard: Array<[string, string, string]> = []
    outbox.onSetAside(() => {
      throw new Error('cannot undo')
    })
    outbox.onSetAside((kind, payload, code) =>
      heard.push([kind, payload, code]),
    )
    const link = {
      closed: false,
      request: async (): Promise<never> =>
        await Promise.reject(new LinkError('Unknown reservation', 'refused')),
    } as unknown as Link
    const id = outbox.enqueue('artifact', { action: 'staged' })
    for (let attempt = 0; attempt < 3; attempt++) await outbox.flush(link)
    assert.deepEqual(
      outbox.refused().map((entry) => entry.id),
      [id],
    )
    assert.deepEqual(heard, [
      ['artifact', JSON.stringify({ action: 'staged' }), 'refused'],
    ])
    assert(
      lines.some((line) =>
        line.startsWith(
          `Undoing the artifact message ${id} failed: cannot undo`,
        ),
      ),
      lines.join('\n'),
    )
  })
})

describe('Host outbox failures', () => {
  it('keeps retrying a message the master fails on, and sets aside one it refuses', async () => {
    const lines: string[] = []
    const outbox = new Outbox(new DatabaseSync(':memory:'), Date.now, (line) =>
      lines.push(line),
    )
    let answer = new LinkError('database is locked', 'failed')
    const link = {
      closed: false,
      request: async (): Promise<never> => await Promise.reject(answer),
    } as unknown as Link
    const id = outbox.enqueue('artifact', { action: 'staged' })
    for (let attempt = 0; attempt < 5; attempt++) await outbox.flush(link)
    assert.deepEqual(outbox.refused(), [])
    assert.equal(
      lines.filter((line) =>
        line.startsWith(
          `Delivering the artifact message ${id} failed: database is locked; it stays queued`,
        ),
      ).length,
      5,
    )
    answer = new LinkError('Unknown reservation', 'refused')
    await outbox.flush(link)
    assert.deepEqual(
      outbox.refused().map((entry) => entry.id),
      [id],
    )
  })
})

describe('Host cache schema', () => {
  it('host schema 4 forgets the keys a schema 3 cache replicated, keeps its step log columns, schema 5 adds each step’s section and schema 6 each run’s requester', async () => {
    const dir = mkdtempSync(
      path.join(realpathSync(process.env.MASON_TEST_ROOT!), 'schema-'),
    )
    const first = new HostRuntime({ dir, link: (): undefined => undefined })
    await first.stop()
    const old = new DatabaseSync(path.join(dir, 'host-cache.sqlite'))
    old.exec(`INSERT INTO api_keys(id,hash,name,apps,created_at,role) VALUES('k1','h1','upload','"all"',1,'upload');
    INSERT INTO host_keys(id,hash,role,projects,branches,format) VALUES('k2','${'2'.repeat(64)}','developer','[]','[]','v1');
    UPDATE host_meta SET value='3' WHERE key='host_schema';
    UPDATE host_meta SET value='41' WHERE key='revision';`)
    old.close()
    const again = new HostRuntime({ dir, link: (): undefined => undefined })
    try {
      const db = again.cache.db
      assert.equal(
        (db.prepare('SELECT COUNT(*) n FROM api_keys').get() as { n: number })
          .n,
        0,
      )
      assert.equal(
        (
          db
            .prepare("SELECT value FROM host_meta WHERE key='host_schema'")
            .get() as { value: string }
        ).value,
        '13',
      )
      // Schema 13: the app ID each run was requested for.
      assert(
        (db.prepare('PRAGMA table_info(jobs)').all() as Array<{ name: string }>)
          .map((column) => column.name)
          .includes('app_id'),
      )
      // Schema 9: the key verifiers, kept on a replay, and a revision of 0,
      // so the next sync is a snapshot that brings every key.
      assert.equal(
        (
          db.prepare('SELECT COUNT(*) n FROM host_keys').get() as {
            n: number
          }
        ).n,
        1,
      )
      assert.equal(again.cache.revision(), 0)
      // Until a sync brings the keys, an unknown key means "waiting".
      assert.equal(again.cache.keysSynced(), false)
      // A master that does not send keys yet leaves the host waiting for them.
      again.cache.apply({ kind: 'snapshot', revision: 3, entities: {} })
      again.cache.apply({ kind: 'changes', revision: 4, changes: [] })
      assert.equal(again.cache.keysSynced(), false)
      // An upgraded master's key change, even one naming no key, brings them.
      again.cache.apply({
        kind: 'changes',
        revision: 5,
        changes: [
          { revision: 5, entity: 'key', key: '*', operation: 'delete' },
        ],
      })
      assert.equal(again.cache.keysSynced(), true)
      // Schema 6: who requested each run, as the master names them; 7: the build number it reserved; 8: open admission.
      assert(
        db
          .prepare('PRAGMA table_info(accounts)')
          .all()
          .some((column) => column.name === 'open_admission'),
        'open_admission',
      )
      for (const name of ['requested_by', 'build_number'])
        assert(
          db
            .prepare('PRAGMA table_info(jobs)')
            .all()
            .some((column) => column.name === name),
          name,
        )
      assert.deepEqual(
        db
          .prepare('PRAGMA table_info(job_steps)')
          .all()
          .map((column) => column.name)
          .filter((name) =>
            ['log_start', 'log_end', 'parent'].includes(String(name)),
          ),
        ['log_start', 'log_end', 'parent'],
      )
    } finally {
      await again.stop()
    }
  })
})

describe('Host cache run numbers', () => {
  it('reads the numbers of the runs it holds, in one query, and none for an unknown run', async () => {
    const dir = mkdtempSync(
      path.join(realpathSync(process.env.MASON_TEST_ROOT!), 'runs-'),
    )
    const runtime = new HostRuntime({ dir, link: (): undefined => undefined })
    try {
      const cache = runtime.cache
      const insert = cache.db.prepare(
        "INSERT INTO jobs(id,project_id,workflow,number,branch,trigger,status,created,params,actor) VALUES(?,1,'build',?,'master','manual','succeeded',1,'{}','paul')",
      )
      insert.run('job-a', 512)
      insert.run('job-b', 7)
      assert.deepEqual(cache.runNumbers([]), new Map())
      assert.deepEqual(
        cache.runNumbers(['job-a', 'job-b', 'job-gone']),
        new Map([
          ['job-a', 512],
          ['job-b', 7],
        ]),
      )
    } finally {
      await runtime.stop()
    }
  })
})

describe('Host cache, sign-in and offline serving', function () {
  this.timeout(120_000)
  let c: Cluster
  let env: Awaited<ReturnType<typeof fixture>>
  let host: RunningNode
  let apple: FakeApple
  let mac: FakeMac
  const runtime = (): NonNullable<RunningNode['host']> =>
    c.hosts.get('host')!.host!
  const browser = (): Browser =>
    new Browser(() => c.hosts.get('host')!.web!.url)

  before(async () => {
    env = await fixture(ORIGIN)
    apple = new FakeApple('builds@example.com', 'Apple-Password-9')
    await apple.start()
    const dir = root()
    mac = new FakeMac(path.join(dir, 'mac'))
    writeFileSync(path.join(dir, 'mac-helper.sock'), '')
    c = await cluster(path.join(dir, 'cluster'), {
      workers: [
        {
          name: 'mac',
          type: 'mac-xcode',
          workerOptions: {
            applications: mac.applications,
            systemRun: mac.run,
            helper: mac.helper,
            helperSocket: path.join(dir, 'mac-helper.sock'),
          },
        },
      ],
      masterOptions: { appleEndpoints: apple.endpoints },
    })
    seed(c)
    const master = c.master.master!
    master.saveProject(admin, 'edge', {
      name: 'Edge',
      repository: 'https://github.com/EdgeApp/edge-react-gui',
      webhookSecret: 'webhook-secret-value',
      rules: [
        { pattern: 'develop', mode: 'automatic' },
        { pattern: 'feature/*', mode: 'request' },
      ],
    })
    seedLegacySecrets(master.database.db, 'edge', {
      env: [{ name: 'API_TOKEN', value: 'env-secret-value', secret: true }],
    })
    master.database.db.exec(
      "INSERT INTO project_apps(app_id,project_id) SELECT 1,id FROM projects WHERE slug='edge'",
    )
    master.database.change('project', 'edge')
    await master.settings.set(admin, 'host', { origin: ORIGIN })
    await master.settings.set(admin, 'signIn', {
      methods: env.configs
        .filter((config) => config.id !== 'plain')
        .map((config) => ({ ...config, enabled: true })),
    })
    host = await c.startHost('host', {
      hostOptions: { transport: env.transport },
      testEndpoints: true,
    })
    for (const key of [KEY, EXPIRING, ZCASH]) {
      mkdirSync(path.join(host.dir, 'storage', 'files'), { recursive: true })
      writeFileSync(path.join(host.dir, 'storage', 'files', key), `apk ${key}`)
    }
  })
  after(async () => {
    await c?.close()
    await env?.close()
    await apple?.close()
  })

  /** Signs in through a fixture provider with the claims given; answers the callback's response. */
  const signIn = async (
    b: Browser,
    provider: string,
    claims: { email?: string; email_verified?: boolean },
  ): Promise<Response> => {
    env.setClaims(claims)
    const start = await b.get(`/auth/start/${provider}?return=/`)
    assert.equal(start.status, 303, await start.text())
    const callback = await env.authorize(start.headers.get('location')!)
    lastCallback = `GET ${callback.pathname}?code=<code>&state=<state>`
    return await b.get(callback.pathname + callback.search)
  }
  /** The last provider callback signIn opened, for the proof log. */
  let lastCallback = ''
  const session = (b: Browser): string | undefined =>
    b.cookies.get('__Host-mason-session')

  it('U10.1/U10.2 replicated writes are in the change log without secrets; changes from a revision, a snapshot after compaction', () => {
    const changes = c.master.master!.changes
    const snapshot = changes.since(0)
    assert.equal(snapshot.kind, 'snapshot')
    const text = JSON.stringify(snapshot)
    for (const secret of secrets(c))
      assert(
        !text.includes(secret),
        `a projection carries ${secret.slice(0, 10)}…`,
      )
    if (snapshot.kind !== 'snapshot') return
    const ids = snapshot.entities.account!.map((entry) => entry.row.id)
    for (const id of [10, 11, 12]) assert(ids.includes(id))
    assert.deepEqual(
      snapshot.entities.setting!.map((entry) => entry.row.area).sort(),
      ['host', 'signIn'],
    )
    const revision = changes.revision()
    c.master.master!.projects.save(admin, 'edge', { name: 'Edge App' })
    const next = changes.since(revision)
    assert.equal(next.kind, 'changes')
    if (next.kind !== 'changes') return
    assert.deepEqual(
      next.changes.map((change) => [
        change.entity,
        change.key,
        change.operation,
      ]),
      [['project', 'edge', 'put']],
    )
    assert.equal(next.changes[0]!.value!.row.name, 'Edge App')
    const db = c.master.master!.database.db
    const latest = changes.revision()
    db.prepare('UPDATE change_log SET at=0 WHERE revision<?').run(latest)
    assert(changes.compact() > 0)
    assert.equal(changes.since(1).kind, 'snapshot')
    assert.equal(changes.since(latest).kind, 'changes')
    // The host cache file holds none of them either.
    const cache = readFileSync(path.join(host.dir, 'host-cache.sqlite'))
    for (const secret of secrets(c)) assert(!cache.includes(secret))
  })

  it('U10.3 applies changes atomically and records the revision; a change reaches the host within a second', async () => {
    const started = Date.now()
    c.master.master!.projects.save(admin, 'edge', { name: 'Edge' })
    const revision = c.master.master!.changes.revision()
    await c.until(
      () => host.status().sync?.revision === revision,
      1000,
      'the change on the host',
    )
    assert(Date.now() - started < 1000)
    assert(host.status().sync!.syncedAt! >= started)
    // A key reaches the host as its digest, for the builds API; the token
    // never leaves the master.
    const key = c.master.master!.keys.create(admin, {
      role: 'developer',
      name: 'ci',
    })
    const keyRow = (): Json =>
      runtime()
        .cache.db.prepare('SELECT * FROM host_keys WHERE id=?')
        .get(key.id)
    await c.until(() => keyRow(), 1000, 'the key on the host')
    assert.equal(
      keyRow().hash,
      createHash('sha256').update(key.token).digest('hex'),
    )
    assert.equal(
      runtime().cache.db.prepare('SELECT COUNT(*) n FROM api_keys').get()!.n,
      0,
    )
    for (const file of ['host-cache.sqlite', 'host-cache.sqlite-wal'])
      if (existsSync(path.join(host.dir, file)))
        assert(
          !readFileSync(path.join(host.dir, file)).includes(key.token),
          `${file} holds the token`,
        )
    c.master.master!.keys.revoke(admin, key.id)
    await c.until(() => keyRow() == null, 1000, 'the revocation on the host')
    assert.equal(
      (
        runtime()
          .cache.db.prepare("SELECT name FROM projects WHERE slug='edge'")
          .get() as Json
      ).name,
      'Edge',
    )
    // A failing change rolls back whole: the revision does not move.
    const before = runtime().cache.revision()
    assert.throws(() =>
      runtime().cache.apply({
        kind: 'changes',
        revision: before + 5,
        changes: [
          {
            revision: before + 4,
            entity: 'project',
            key: 'x',
            operation: 'put',
            value: {
              row: {
                slug: 'x',
                name: 'X',
                position: 0,
                enabled: 1,
                default_branch: 'master',
              },
            },
          },
        ],
      }),
    )
    assert.equal(runtime().cache.revision(), before)
  })

  it('U10.8/U10.9 signs in only a verified email matching one of an enabled account’s emails', async () => {
    const tess = browser()
    const accepted = await signIn(tess, 'first', { email: 'tess@example.com' })
    assert.equal(accepted.status, 303)
    assert(session(tess) != null)
    const cookie = tess.attributes.find((value) =>
      value.startsWith('__Host-mason-session='),
    )!
    assert.match(cookie, /Secure/)
    assert.match(cookie, /HttpOnly/)
    // Case-insensitive and exact: the same account through the other provider's address.
    const second = browser()
    assert.equal(
      (await signIn(second, 'second', { email: 'TESS.SECOND@example.com' }))
        .status,
      303,
    )
    assert.equal(runtime().accounts.session(session(second))!.account.id, 10)
    assert.equal(runtime().accounts.session(session(tess))!.account.id, 10)
    // Any of a person's confirmed emails, through any provider.
    for (const [provider, email] of [
      ['first', 'tess.second@example.com'],
      ['second', 'tess.second@example.com'],
      ['second', 'dev@example.com'],
    ] as const) {
      const signedIn = browser()
      const reply = await signIn(signedIn, provider, { email })
      assert.equal(reply.status, 303, `${provider} ${email}`)
      const account = runtime().accounts.session(session(signedIn))!.account
      // Tess's second address is the proof; Dev's is one more case.
      if (account.id === 10)
        proofLog(
          `${lastCallback}    # on the host, ${provider} verified ${email}, Tess Tester's second email`,
          `HTTP ${reply.status}\nLocation: ${reply.headers.get('location')}\nSet-Cookie: ${(reply.headers.get('set-cookie') ?? '(none)').replace(/(__Host-[\w-]+)=([^;]+)/g, '$1=<redacted>')}\n(the host's session belongs to account ${account.id}, ${account.name})`,
        )
    }
    for (const [provider, claims, reason] of [
      [
        'first',
        { email: 'tess@example.com', email_verified: false },
        /verified email/,
      ],
      ['first', { email: 'nobody@example.com' }, /No Mason account/],
      ['first', { email: 'tess@example.com.evil' }, /No Mason account/],
      ['first', { email: 'gone@example.com' }, /No Mason account/],
    ] as const) {
      const refused = await signIn(browser(), provider, claims)
      assert.equal(refused.status, 400, `${provider} ${claims.email}`)
      assert.match(await refused.text(), reason)
    }
    // A person's email signs them in through every enabled provider that confirms it.
    const master = c.master.master!
    const eve = await master.people.create(admin, {
      name: 'Eve',
      emails: ['eve@example.com'],
    })
    await c.until(
      () =>
        runtime()
          .cache.db.prepare('SELECT 1 FROM accounts WHERE id=?')
          .get(eve.id) != null,
      2000,
      'Eve on the host',
    )
    for (const provider of ['first', 'second'] as const) {
      const eveBrowser = browser()
      assert.equal(
        (await signIn(eveBrowser, provider, { email: 'EVE@example.com' }))
          .status,
        303,
      )
      assert.equal(
        runtime().accounts.session(session(eveBrowser))!.account.id,
        eve.id,
      )
    }
    // A provider disabled on the master is not offered.
    await master.settings.set(admin, 'signIn', {
      methods: env.configs
        .filter((config) => config.id !== 'plain')
        .map((config) => ({
          ...config,
          clientSecret: { keep: true },
          enabled: config.id === 'first',
        })),
    })
    await c.until(
      () => runtime().cache.signInMethods().length === 1,
      2000,
      'the disabled method on the host',
    )
    // The web app's sign-in offers what the host's description lists.
    const login = await browser().get('/auth/login?return=/&signed_out=1')
    assertShell({
      status: login.status,
      headers: login.headers,
      text: await login.text(),
    })
    const node = (await (
      await browser().get('/api/v2/node')
    ).json()) as NodeInfo
    assert.deepEqual(
      node.signIn.providers.map((provider) => provider.id),
      ['first'],
    )
    // The sign-in protocol's refusals are the web app's to show.
    const refused = await browser().get('/auth/start/second?return=/')
    assert.deepEqual(
      assertShell(
        {
          status: refused.status,
          headers: refused.headers,
          text: await refused.text(),
        },
        400,
      ),
      {
        state: 'invalid',
        message:
          'The request is invalid or has expired. Return to sign in and try again.',
      },
    )
    // The host never holds the disabled method's client secret.
    const stored = JSON.stringify(runtime().cache.setting('signIn'))
    assert(!stored.includes('"second"'))
    await master.settings.set(admin, 'signIn', {
      methods: env.configs
        .filter((config) => config.id !== 'plain')
        .map((config) => ({
          ...config,
          clientSecret: { keep: true },
          enabled: true,
        })),
    })
    await c.until(
      () => runtime().cache.signInMethods().length === 2,
      2000,
      'both methods again',
    )
  })

  it('admits a verified sign-in through a flagged method as a tester who can install every app', async () => {
    const master = c.master.master!
    const methods = env.configs
      .filter((config) => config.id !== 'plain')
      .map((config) => ({
        ...config,
        clientSecret: { keep: true },
        enabled: true,
        admitTesters: config.id === 'first',
      }))
    await master.settings.set(admin, 'signIn', { methods })
    await c.until(
      () => runtime().cache.admitsTesters('first'),
      2000,
      'admission on the host',
    )
    assert.equal(runtime().cache.admitsTesters('second'), false)
    const unverified = await signIn(browser(), 'first', {
      email: 'plain@example.com',
      email_verified: false,
    })
    assert.equal(unverified.status, 400)
    assert.match(await unverified.text(), /verified email/)
    const fresh = browser()
    assert.equal(
      (await signIn(fresh, 'first', { email: 'New.Person@example.com' }))
        .status,
      303,
    )
    assertShell(await shellOf(fresh, '/'))
    const listed = (await (
      await fresh.get('/api/v2/catalog/apps')
    ).json()) as Json
    assert.deepEqual(
      (listed.apps as Json[]).map((app) => app.name),
      ['Edge Wallet', 'Zcash'],
    )
    const row = master.database.db
      .prepare(
        'SELECT a.role, a.open_admission, a.name FROM accounts a JOIN account_emails x ON x.account_id=a.id WHERE x.email=?',
      )
      .get('new.person@example.com') as {
      role: string
      open_admission: number
      name: string
    }
    assert.equal(row.role, 'tester')
    assert.equal(row.open_admission, 1)
    assert.equal(row.name, 'Alex Lee')
    const again = browser()
    assert.equal(
      (await signIn(again, 'first', { email: 'new.person@example.com' }))
        .status,
      303,
    )
    assert.equal(
      (
        master.database.db
          .prepare('SELECT COUNT(*) n FROM account_emails WHERE email=?')
          .get('new.person@example.com') as { n: number }
      ).n,
      1,
    )
    const refused = await signIn(browser(), 'second', {
      email: 'other.person@example.com',
    })
    assert.equal(refused.status, 400)
    assert.match(await refused.text(), /No Mason account/)
    const gone = await signIn(browser(), 'first', { email: 'gone@example.com' })
    assert.equal(gone.status, 400)
    assert.match(await gone.text(), /disabled/)
    await master.settings.set(admin, 'signIn', {
      methods: env.configs
        .filter((config) => config.id !== 'plain')
        .map((config) => ({
          ...config,
          clientSecret: { keep: true },
          enabled: true,
        })),
    })
    await c.until(
      () => runtime().cache.admitsTesters('first') === false,
      2000,
      'admission off again',
    )
  })

  it('U10.4/U10.7 serves the catalog and installs of the tester’s apps from the cache with the master link down', async () => {
    const tess = browser()
    await signIn(tess, 'first', { email: 'tess@example.com' })
    /** A JSON answer the web app reads, with its status. */
    const readJson = async (
      b: Browser,
      route: string,
    ): Promise<{ status: number; json: Json }> => {
      const reply = await b.get(route)
      return { status: reply.status, json: await reply.json() }
    }
    /** Install, as the web app asks for it: the session's proof in its header. */
    const install = async (
      id: number,
    ): Promise<{ status: number; json: Json }> => {
      const reply = await tess.get(`/api/v2/catalog/builds/${id}/install`, {
        method: 'POST',
        headers: {
          origin: ORIGIN,
          'x-mason-csrf': runtime().accounts.session(session(tess))!.session
            .csrf,
        },
      })
      return { status: reply.status, json: await reply.json() }
    }
    const names = (json: Json): string[] =>
      (json.apps as Json[]).map((app) => app.name)
    const banners = async (): Promise<string[]> =>
      ((await readJson(tess, '/api/v2/status')).json.banners as Json[]).map(
        (banner) => banner.kind,
      )
    const develop =
      '/apps/1/branches/' +
      Buffer.from('develop').toString('base64url') +
      '?platform=android'
    assertShell(await shellOf(tess, '/'))
    assert.deepEqual(
      names((await readJson(tess, '/api/v2/catalog/apps')).json),
      ['Edge Wallet'],
      'testers see only their groups’ apps',
    )
    assert(!(await banners()).includes('offline'))
    await c.drop('host', 3000, async () => {
      await c.until(() => !runtime().online(), 2000, 'the host offline')
      // The shell and its JSON come from the cache; the web app shows the
      // offline banner from the status.
      assertShell(await shellOf(tess, '/'))
      assert((await banners()).includes('offline'))
      assert.deepEqual(
        names((await readJson(tess, '/api/v2/catalog/apps')).json),
        ['Edge Wallet'],
      )
      assertShell(await shellOf(tess, develop))
      const branch = await readJson(tess, `/api/v2/catalog${develop}`)
      assert.equal(branch.status, 200)
      assert(
        (branch.json.builds as Json[]).some(
          (build) => build.version === '1.0.100',
        ),
      )
      assertShell(await shellOf(tess, '/apps/2'), 404)
      assert.equal((await readJson(tess, '/api/v2/catalog/apps/2')).status, 404)
      // A tester has no project pages on the host; Install apps holds her apps.
      assert.equal((await tess.get('/projects/edge')).status, 404)
      const installed = await install(100)
      assert.equal(installed.status, 200, JSON.stringify(installed.json))
      assert.equal(installed.json.kind, 'download')
      const artifact = await tess.get(installed.json.url)
      assert.equal(artifact.status, 200, `artifact ${installed.json.url}`)
      assert.equal(await artifact.text(), `apk ${KEY}`)
      assert.equal((await install(101)).status, 404, 'another group’s build')
      // An expired build stops at once, even offline.
      runtime().advanceClock(120_000)
      const later = await readJson(tess, `/api/v2/catalog${develop}`)
      assert(
        !(later.json.builds as Json[]).some(
          (build) => build.version === '1.0.102',
        ),
      )
      assert.equal((await install(102)).status, 404)
      // Sign-in keeps working from the cache.
      const again = browser()
      assert.equal(
        (await signIn(again, 'first', { email: 'tess@example.com' })).status,
        303,
      )
      assertShell(await shellOf(again, '/'))
    })
    await c.until(() => runtime().online(), 10000, 'the host back online')
    runtime().resetClock()
    const developer = browser()
    await signIn(developer, 'first', { email: 'dev@example.com' })
    assertShell(await shellOf(developer, '/'))
    assert.deepEqual(
      (
        (await (await developer.get('/api/v2/catalog/apps')).json()) as Json
      ).apps.map((app: Json) => app.name),
      ['Edge Wallet', 'Zcash'],
      'developers see every app',
    )
    // A project's pages are the web app's; its Overview reads the host's
    // copy, read-only and with no Secrets tab.
    const shell = async (route: string): Promise<void> => {
      const page = await developer.get(route)
      assert.equal(page.status, 200, route)
      assert.equal(page.headers.get('cache-control'), 'no-store', route)
      assert.match(await page.text(), /<div id="root"><\/div>/, route)
    }
    await shell('/projects/edge')
    const overview = (await (
      await developer.get('/api/v2/projects/edge/overview')
    ).json()) as { slug: string; canSeed: boolean; secrets: boolean }
    assert.deepEqual(
      [overview.slug, overview.canSeed, overview.secrets],
      ['edge', false, false],
    )
    // Runs and builds lists each run, which opens its page on the host.
    const master = c.master.master!.database
    master.db
      .prepare(
        "INSERT INTO jobs(id,project_id,workflow,number,branch,trigger,status,created,request) VALUES('m4-run',?,'build',4242,'develop','request','succeeded',?,'{}')",
      )
      .run(c.master.master!.projects.get('edge').id, master.now())
    master.change('job', 'm4-run')
    await c.until(
      () =>
        runtime()
          .cache.db.prepare("SELECT 1 FROM jobs WHERE id='m4-run'")
          .get(),
      10000,
      'the run on the host',
    )
    await shell('/projects/edge/runs')
    const runs = (await (
      await developer.get('/api/v2/projects/edge/runs')
    ).json()) as { runs: Array<{ id: string }> }
    assert(runs.runs.some((run) => run.id === 'm4-run'))
    // The run page is the web app's, read from the host's copy: its trail
    // starts from Mason Host (src/web/pages/run).
    const runPage = await developer.get('/runs/m4-run')
    assert.equal(runPage.status, 200)
    assert.match(await runPage.text(), /<div id="root"><\/div>/)
    const read = (await (
      await developer.get(
        '/api/v2/runs/m4-run?include=graph,steps,history,details',
      )
    ).json()) as { number: number; project: { slug: string }; branch: string }
    assert.deepEqual(
      [read.number, read.project.slug, read.branch],
      [4242, 'edge', 'develop'],
    )
    await shell('/projects/edge/masonfile')
    assert.equal(
      (await developer.get('/api/v2/projects/edge/masonfile/commits')).status,
      200,
    )
    master.db.prepare("DELETE FROM jobs WHERE id='m4-run'").run()
    master.change('job', 'm4-run', 'delete')
  })

  it('U10.21 Masonfile copies larger than one link message reach the host after a catch-up', async () => {
    const master = c.master.master!.database
    const project = c.master.master!.projects.get('edge').id
    // Three copies of 400 KiB: one sync carrying their texts would pass the link's 1 MiB cap.
    const shas = ['a', 'b', 'c'].map((letter) => letter.repeat(40))
    const text = (sha: string): string => `// ${sha}\n${'x'.repeat(400 * 1024)}`
    await c.drop('host', 1000, async () => {
      for (const sha of shas) {
        master.db
          .prepare(
            "INSERT INTO masonfiles(key,project_id,commit_sha,file,text,created_at) VALUES(?,?,?,'Masonfile.ts',?,?)",
          )
          .run(`${project}:${sha}`, project, sha, text(sha), master.now())
        master.change('masonfile', `${project}:${sha}`)
      }
    })
    await c.until(
      () =>
        (
          runtime()
            .cache.db.prepare(
              'SELECT count(*) AS n FROM masonfiles WHERE project_id=? AND text IS NOT NULL',
            )
            .get(project) as { n: number }
        ).n === shas.length,
      20000,
      'the Masonfile texts on the host',
    )
    for (const sha of shas)
      assert.equal(
        (
          runtime()
            .cache.db.prepare('SELECT text FROM masonfiles WHERE key=?')
            .get(`${project}:${sha}`) as { text: string }
        ).text,
        text(sha),
      )
    for (const sha of shas) {
      master.db
        .prepare('DELETE FROM masonfiles WHERE key=?')
        .run(`${project}:${sha}`)
      master.change('masonfile', `${project}:${sha}`, 'delete')
    }
  })

  it('U10.10 a permission-version change ends that account’s host sessions', async () => {
    const tess = browser()
    await signIn(tess, 'first', { email: 'tess@example.com' })
    assert.equal((await tess.get('/')).status, 200)
    const db = c.master.master!.database.db
    db.prepare(
      'UPDATE accounts SET permission_version=permission_version+1 WHERE id=10',
    ).run()
    c.master.master!.database.change('account', 10)
    await c.until(
      () =>
        runtime()
          .cache.db.prepare('SELECT 1 FROM sessions WHERE account_id=10')
          .get() == null,
      2000,
      'the sessions ended',
    )
    const after = await tess.get('/')
    assert.equal(after.status, 303)
    assert.match(after.headers.get('location')!, /^\/auth\/login/)
    assert.equal(
      (await signIn(tess, 'first', { email: 'tess@example.com' })).status,
      303,
    )
  })

  it('U10.5 shows a maintenance page after the offline grace window and recovers on reconnect', async () => {
    const b = browser()
    await signIn(b, 'first', { email: 'tess@example.com' })
    await c.drop('host', 2000, async () => {
      await c.until(() => !runtime().online(), 2000, 'offline')
      assert.equal((await b.get('/')).status, 200)
      runtime().advanceClock(73 * 3_600_000)
      // The web app's shell, which reads why from /api/v2/node.
      const maintenance = await b.get('/')
      assert.equal(maintenance.status, 503)
      assert.match(await maintenance.text(), /<div id="root"><\/div>/)
      const node = (await (await b.get('/api/v2/node')).json()) as Json
      assert.equal(node.state, 'maintenance')
      // Install apps' JSON has nothing to serve either.
      const apps = await b.get('/api/v2/catalog/apps')
      assert.equal(apps.status, 503)
      assert.match(((await apps.json()) as Json).error, /for too long/)
      assert.equal((await b.get('/health')).status, 200)
    })
    await c.until(() => runtime().online(), 10000, 'online')
    // Grace counts from the last sync, which the reconnect renewed.
    const back = await b.get('/')
    assert.notEqual(back.status, 503)
    runtime().resetClock()
  })

  it('U10.6 delivers the outbox in order, once, with receipts; only device, prepare and artifact messages exist', async () => {
    const r = runtime()
    const master = c.master.master!
    let id = ''
    await c.drop('host', 1500, async () => {
      await c.until(() => !r.online(), 2000, 'offline')
      id = r.outbox.enqueue('device', {
        udid: '00008110-000A',
        product: 'iPhone15,2',
        model: 'D73AP',
        osVersion: '26.1',
        accountId: 10,
        name: 'Tess’s iPhone',
      })
      r.outbox.enqueue('prepare', { accountId: 10, deviceId: 1, buildId: 100 })
      assert.equal(r.outbox.pending().length, 2)
    })
    await c.until(
      () => r.outbox.pending().length === 0,
      10000,
      'the outbox delivered',
    )
    const receipts = master.database.db
      .prepare('SELECT id,kind FROM host_receipts ORDER BY received_at')
      .all() as Json[]
    assert.deepEqual(
      receipts.map((row) => row.kind),
      ['device', 'prepare'],
    )
    assert.equal(receipts[0].id, id)
    const device = master.database.db
      .prepare(
        "SELECT d.id,a.name FROM devices d JOIN account_devices a ON a.device_id=d.id WHERE d.udid='00008110-000A'",
      )
      .get() as Json
    assert.equal(device.name, 'Tess’s iPhone')
    // The prepare request became a job pinned to build 100's branch and commit;
    // it is removed so later cases start with no waiting job.
    const pinned = await c.until(
      () =>
        master.database.db
          .prepare(
            'SELECT r.status,j.id,j.requested_commit,b.commit_hash FROM device_build_requests r JOIN jobs j ON j.id=r.message JOIN builds b ON b.id=r.build_id WHERE r.build_id=100',
          )
          .get() as Json,
      10_000,
      'the pinned job',
    )
    assert.equal(pinned.status, 'queued')
    assert.equal(pinned.requested_commit, pinned.commit_hash)
    master.database.db.prepare('DELETE FROM jobs WHERE id=?').run(pinned.id)
    // The device reaches the host's cache through the change log.
    await c.until(
      () =>
        r.cache.db
          .prepare("SELECT 1 FROM devices WHERE udid='00008110-000A'")
          .get() != null,
      2000,
      'the device on the host',
    )
    // Redelivery is harmless.
    const link = master.registry.link(c.fingerprint('host'))!
    void link
    const again = master.hosts.deliver(
      { id, kind: 'device', payload: {} },
      c.fingerprint('host'),
    )
    assert.deepEqual(again, { receipt: id, duplicate: true })
    assert.throws(
      () => r.outbox.enqueue('config' as never, {}),
      /not an outbox message/,
    )
    assert.throws(
      () =>
        master.hosts.deliver(
          { id: 'abcdefghij', kind: 'settings', payload: {} },
          'x',
        ),
      /not an outbox message/,
    )
    assert.throws(
      () => master.hosts.deliver({ id: 'x', kind: 'device', payload: {} }, 'x'),
      /idempotency ID/,
    )
    assert.throws(
      () =>
        master.hosts.deliver(
          { id: 'abcdefghik', kind: 'device', payload: { udid: 'u' } },
          'x',
        ),
      /required/,
    )
    // A message the master refuses is set aside after three refusals and no
    // longer holds back the messages behind it.
    const refused = r.outbox.enqueue('prepare', { accountId: 10 })
    r.outbox.enqueue('device', {
      udid: '00008110-000B',
      product: 'iPhone15,2',
      model: 'D73AP',
      osVersion: '26.1',
      accountId: 10,
      name: 'Second iPhone',
    })
    const hostLink = r.options.link()
    for (let attempt = 0; attempt < 3; attempt++) {
      assert.equal(r.outbox.pending().length, 2)
      await r.outbox.flush(hostLink)
    }
    await r.outbox.flush(hostLink)
    assert.deepEqual(r.outbox.pending(), [])
    assert.deepEqual(r.outbox.refused(), [
      {
        id: refused,
        kind: 'prepare',
        refused: 'prepare needs accountId, deviceId and buildId',
      },
    ])
    assert(
      master.database.db
        .prepare("SELECT 1 FROM devices WHERE udid='00008110-000B'")
        .get(),
    )
  })

  const deliver = async (
    event: string,
    body: object,
    secret = 'webhook-secret-value',
    project = 'edge',
  ): Promise<Response> => {
    const raw = Buffer.from(JSON.stringify(body))
    return await fetch(
      `${c.hosts.get('host')!.web!.url}/api/webhooks/github/${project}`,
      {
        method: 'POST',
        // @ts-expect-error undici's dispatcher option
        dispatcher: insecure,
        headers: {
          'content-type': 'application/json',
          'x-github-event': event,
          'x-hub-signature-256': `sha256=${createHmac('sha256', secret).update(raw).digest('hex')}`,
        },
        body: raw,
      },
    )
  }
  const push = (branch: string, commit: string): object => ({
    ref: `refs/heads/${branch}`,
    after: commit,
    repository: { full_name: 'EdgeApp/edge-react-gui' },
  })

  it('U10.17 signs a master account in on the host with its username and password, checked by the master', async () => {
    const master = c.master.master!
    const p = clientParameters('b1'.repeat(16), DEFAULT_PASSWORD_COSTS)
    const hugo = await master.people.create(admin, {
      name: 'Hugo',
      emails: ['hugo@example.com'],
      username: 'hugo',
      role: 'developer',
      password: {
        clientHash: await clientPasswordHash('Hugo-Horse-9', p),
        clientParameters: p,
      },
    })
    await c.until(
      () =>
        runtime()
          .cache.db.prepare('SELECT 1 FROM accounts WHERE id=?')
          .get(hugo.id) != null,
      2000,
      'Hugo on the host',
    )
    const hugoBrowser = browser()
    // The web app's sign-in, which names its own hashed password worker;
    // the old pages' worker is gone.
    const login = await hugoBrowser.get('/auth/login?return=/apps')
    assertShell({
      status: login.status,
      headers: login.headers,
      text: await login.text(),
    })
    assert.equal(
      (await hugoBrowser.get('/assets/password-worker.js')).status,
      404,
    )
    const json = async (route: string, value: unknown): Promise<Response> =>
      await hugoBrowser.get(route, {
        method: 'POST',
        headers: { origin: ORIGIN, 'content-type': 'application/json' },
        body: JSON.stringify(value),
      })
    const given = (await (
      await json('/auth/password/parameters', { username: 'Hugo' })
    ).json()) as Parameters<typeof clientPasswordHash>[1]
    const wrong = await json('/auth/password', {
      username: 'hugo',
      clientHash: await clientPasswordHash('not-it', given),
    })
    assert.equal(wrong.status, 401)
    assert.match(((await wrong.json()) as { error: string }).error, /wrong/)
    assert.equal(session(hugoBrowser), undefined)
    const right = await json('/auth/password', {
      username: 'hugo',
      clientHash: await clientPasswordHash('Hugo-Horse-9', given),
    })
    assert.equal(right.status, 200)
    const signedIn = runtime().accounts.session(session(hugoBrowser))!
    assert.equal(signedIn.account.id, hugo.id)
    assert.equal(signedIn.account.is_admin, 0)
    // Without the master no password can be checked.
    const link = runtime().options.link
    runtime().options.link = (): undefined => undefined
    try {
      assert.equal(
        (await json('/auth/password/parameters', { username: 'hugo' })).status,
        503,
      )
    } finally {
      runtime().options.link = link
    }
  })

  it('U10.12 relays a signed push to the master, which verifies it, answers, then decides it under the branch rules', async () => {
    const jobs = (): Json[] =>
      c.master
        .master!.database.db.prepare(
          "SELECT branch,commit_sha,requested_commit,status FROM jobs WHERE trigger='push'",
        )
        .all() as Json[]
    assert.equal((await deliver('ping', { zen: 'hi' })).status, 202)
    // The master answers before it decides the push, which may wait on a fetch.
    const pushes = c.master.master!.pushes
    const schedule = pushes.schedule.bind(pushes)
    let release: () => void = () => undefined
    pushes.schedule = async (...args): ReturnType<typeof schedule> => {
      await new Promise<void>((resolve) => (release = resolve))
      return await schedule(...args)
    }
    let scheduled: Response
    try {
      scheduled = await deliver('push', push('develop', 'e'.repeat(40)))
      assert.equal(jobs().length, 0)
    } finally {
      pushes.schedule = schedule
      release()
    }
    assert.equal(scheduled.status, 202)
    assert.equal(((await scheduled.json()) as Json).status, 'accepted')
    await c.until(() => jobs().length === 1, 10000, 'the push decided')
    assert.deepEqual(
      jobs().map((row) => row.requested_commit),
      ['e'.repeat(40)],
    )
    assert.equal(
      (
        (await (
          await deliver('push', push('feature/x', 'f'.repeat(40)))
        ).json()) as Json
      ).status,
      'ignored',
    )
    assert.equal(
      (await deliver('push', push('develop', '1'.repeat(40)), 'wrong secret'))
        .status,
      401,
    )
    assert.equal(
      (
        await deliver('push', {
          ...push('develop', '2'.repeat(40)),
          repository: { full_name: 'Other/repo' },
        })
      ).status,
      422,
    )
    assert.equal(
      (await deliver('push', push('develop', '3'.repeat(40)), 'x', 'nope'))
        .status,
      404,
    )
    const unsigned = await fetch(
      `${c.hosts.get('host')!.web!.url}/api/webhooks/github/edge`,
      {
        method: 'POST',
        // @ts-expect-error undici's dispatcher option
        dispatcher: insecure,
        body: '{}',
      },
    )
    assert.equal(unsigned.status, 401)
    const big = await fetch(
      `${c.hosts.get('host')!.web!.url}/api/webhooks/github/edge`,
      {
        method: 'POST',
        // @ts-expect-error undici's dispatcher option
        dispatcher: insecure,
        headers: {
          'x-hub-signature-256': `sha256=${'0'.repeat(64)}`,
          'x-github-event': 'push',
        },
        body: Buffer.alloc(1024 * 1024 + 1, 'x'),
      },
    )
    assert.equal(big.status, 413)
    assert.equal(jobs().length, 1)
    // The secret stays on the master: not in the project API, the change log or the host.
    const shown = await c.api('GET', '/api/v2/projects/edge')
    assert.deepEqual(shown.json.webhookSecret, { set: true })
    assert(
      !readFileSync(path.join(host.dir, 'host-cache.sqlite')).includes(
        'webhook-secret-value',
      ),
    )
  })

  it('starts nothing for a pull request or a fork, whose branches are never built', async () => {
    // Not their status: a run from an earlier test goes on meanwhile.
    const jobs = (): Json[] =>
      c.master
        .master!.database.db.prepare(
          'SELECT id,branch,requested_commit FROM jobs ORDER BY id',
        )
        .all() as Json[]
    const before = jobs()
    const fork = { full_name: 'Someone/edge-react-gui' }
    // A fork's own push names the fork, even on a branch of an automatic name.
    const pushed = await deliver('push', {
      ...push('develop', '4'.repeat(40)),
      repository: fork,
    })
    assert.equal(pushed.status, 422)
    // GitHub sends these for the project's repository, so they are signed.
    const pulls: Array<[string, object]> = [
      [
        'pull_request',
        {
          ...push('develop', '5'.repeat(40)),
          action: 'synchronize',
          number: 1,
          pull_request: {
            head: { ref: 'develop', sha: '5'.repeat(40), repo: fork },
          },
        },
      ],
      [
        'push',
        {
          ...push('develop', '6'.repeat(40)),
          ref: 'refs/pull/1/head',
        },
      ],
    ]
    for (const [event, body] of pulls) {
      const answer = await deliver(event, body)
      assert.equal(answer.status, 202)
      assert.equal(((await answer.json()) as Json).status, 'ignored')
    }
    assert.deepEqual(jobs(), before)
  })

  it('U10.13 keeps only the latest delivery per project and branch while the master is unreachable, then forwards it', async () => {
    const db = c.master.master!.database.db
    db.exec("UPDATE jobs SET status='cancelled' WHERE trigger='push'")
    await c.drop('host', 2000, async () => {
      await c.until(() => !runtime().online(), 2000, 'offline')
      for (const commit of ['4', '5', '6']) {
        const kept = await deliver('push', push('develop', commit.repeat(40)))
        assert.equal(kept.status, 202)
        assert.equal(((await kept.json()) as Json).status, 'queued')
      }
      await deliver('push', push('main', '7'.repeat(40)))
      assert.deepEqual(
        runtime()
          .webhooks.queued()
          .map((row) => row.branch)
          .sort(),
        ['develop', 'main'],
      )
    })
    await c.until(
      () => runtime().webhooks.queued().length === 0,
      10000,
      'the deliveries forwarded',
    )
    await c.until(
      () =>
        db
          .prepare(
            "SELECT 1 FROM jobs WHERE trigger='push' AND status<>'cancelled'",
          )
          .get(),
      10000,
      'the forwarded push decided',
    )
    const develop = db
      .prepare(
        "SELECT requested_commit FROM jobs WHERE trigger='push' AND status<>'cancelled'",
      )
      .all() as Json[]
    assert.deepEqual(
      develop.map((row) => row.requested_commit),
      ['6'.repeat(40)],
    )
    // Excessive deliveries are refused.
    let status = 0
    for (let i = 0; i < 70 && status !== 429; i++)
      status = (await deliver('ping', {})).status
    assert.equal(status, 429)
  })

  it('U10.11 mason host import moves sessions and identities, which stay valid, and refuses while the host runs', async () => {
    const dir = root()
    const storage = path.join(dir, 'storage')
    mkdirSync(storage, { mode: 0o700 })
    const legacy = new Store(
      asConfig({
        origin: ORIGIN,
        database: path.join(dir, 'distribution.sqlite'),
        storage,
      }),
    )
    const token = 't'.repeat(43)
    const now = Date.now()
    legacy.db.exec(`
      INSERT INTO accounts(id,name,email,is_tester,permission_version,created_at) VALUES(10,'Tess Tester','tess@example.com',1,0,${now});
      INSERT INTO identities(account_id,provider,issuer,subject,email,email_verified) VALUES(10,'first','https://identity.example.test/first','tess-subject','tess@example.com',1);
      INSERT INTO sessions(hash,account_id,permission_version,csrf,created_at,expires_at) VALUES('${digest(token)}',10,0,'${'c'.repeat(43)}',${now},${now + 86_400_000});
    `)
    mkdirSync(path.join(storage, 'files'), { recursive: true })
    writeFileSync(
      path.join(storage, 'files', 'e'.repeat(32) + '.apk'),
      'old build',
    )
    legacy.close()
    assert.throws(
      () =>
        importHost(host.dir, {
          distribution: path.join(dir, 'distribution.sqlite'),
        }),
      /Another Mason process .* is using this data directory/,
    )
    // The master's account carries the permission version the session was made with.
    const master = c.master.master!
    master.database.db
      .prepare('UPDATE accounts SET permission_version=0 WHERE id=10')
      .run()
    master.database.change('account', 10)
    const data = path.join(c.root, 'imported')
    const summary = importHost(data, {
      distribution: path.join(dir, 'distribution.sqlite'),
      storage,
    })
    assert.deepEqual(summary, { sessions: 1, identities: 1, files: 1 })
    // A deployment still at schema 7 (no build variants) imports too.
    const seven = path.join(dir, 'seven.sqlite')
    copyFileSync(path.join(dir, 'distribution.sqlite'), seven)
    const sevenDb = new DatabaseSync(seven)
    // Schema 7's builds table: no variant or run columns.
    sevenDb.exec(`PRAGMA foreign_keys=OFF;
      CREATE TABLE builds_v7 AS SELECT id,app_id,channel_id,platform,branch,commit_hash,version,build_number,bundle_id,format,digest,size,file_key,published_at,expires_at,state,deleted_at,changelog,source,custom_fields FROM builds;
      DROP TABLE builds;
      ALTER TABLE builds_v7 RENAME TO builds;
      PRAGMA user_version=7`)
    sevenDb.close()
    assert.deepEqual(
      importHost(path.join(c.root, 'imported-seven'), { distribution: seven }),
      { sessions: 1, identities: 1, files: 0 },
    )
    const imported = await c.startHost('imported', {
      hostOptions: { transport: env.transport },
    })
    const b = new Browser(() => imported.web!.url)
    b.cookies.set('__Host-mason-session', token)
    // The imported session still opens Install apps, which lists her apps.
    assertShell(await shellOf(b, '/'))
    const listed = (await (await b.get('/api/v2/catalog/apps')).json()) as Json
    assert.deepEqual(
      (listed.apps as Json[]).map((app) => app.name),
      ['Edge Wallet'],
    )
    assert(
      existsSync(path.join(data, 'storage', 'files', 'e'.repeat(32) + '.apk')),
    )
    assert.throws(
      () =>
        importHost(data, {
          distribution: path.join(dir, 'distribution.sqlite'),
        }),
      /Another Mason process .* is using this data directory/,
    )
    master.database.db
      .prepare('UPDATE accounts SET permission_version=1 WHERE id=10')
      .run()
    master.database.change('account', 10)
  })

  it('U10.14 keeps no Mason release: nodes install from GitHub, and the current release never reaches the host', async () => {
    const b = browser()
    const release = (version: string, platforms = ['linux-x64']): string => {
      const dir = path.join(root(), version)
      mkdirSync(dir)
      const files: Record<string, string> = {
        'install.sh': `#!/bin/bash\necho ${version}\n`,
        ...Object.fromEntries(
          platforms.map((platform) => [
            `mason-${version}-${platform}.tar.gz`,
            `tarball ${version}`,
          ]),
        ),
      }
      for (const [name, text] of Object.entries(files))
        writeFileSync(path.join(dir, name), text)
      writeFileSync(
        path.join(dir, 'SHA256SUMS'),
        Object.entries(files)
          .map(
            ([name, text]) =>
              `${createHash('sha256').update(text).digest('hex')}  ${name}`,
          )
          .join('\n') + '\n',
      )
      return dir
    }
    const master = c.master.master!
    await master.releases.add(release('0.2.0'))
    master.releases.setCurrent('0.2.0')
    // The host still syncs (a later change arrives) but serves no install files.
    const before = master.settings.value('cluster') as Record<string, unknown>
    await master.settings.set(admin, 'cluster', {
      ...before,
      offlineGraceHours: 71,
    })
    await c.until(
      () => runtime().cache.offlineGraceHours() === 71,
      5000,
      'the host synced',
    )
    await master.settings.set(admin, 'cluster', before)
    // Their addresses are no files: signed out, they send to sign in.
    for (const route of [
      '/install.sh',
      '/releases/current/mason-0.2.0-linux-x64.tar.gz',
    ]) {
      const reply = await b.get(route)
      assert.equal(reply.status, 303, route)
      assert.match(reply.headers.get('location')!, /^\/auth\/login\?return=/)
    }
    assert(!existsSync(path.join(host.dir, 'storage', 'releases')))
  })

  // Darwin only: the fixture worker reports this computer's OS, and must be a Mac.
  ;(process.platform === 'darwin' ? it : it.skip)(
    'U10.14 mirrors the first Xcode a node downloads on the host, and nodes install it from there once Apple’s session lapses',
    async () => {
      const master = c.master.master!
      await master.settings.set(admin, 'nodeTypes', {
        'mac-xcode': { software: { xcode: ['26.1'] } },
      })
      assert.equal(
        (
          await master.appleSignIn(
            admin,
            'builds@example.com',
            'Apple-Password-9',
          )
        ).state,
        'needsCode',
      )
      assert.equal(
        (await master.appleCode(admin, apple.code)).state,
        'signedIn',
      )
      await c.until(
        () => existsSync(path.join(mac.applications, 'Xcode-26.1.app')),
        20000,
        'Xcode from Apple',
      )
      await c.until(
        () => existsSync(runtime().xcodeFile('26.1')),
        10000,
        'the mirror on the host',
      )
      assert.equal(
        readFileSync(runtime().xcodeFile('26.1'), 'utf8'),
        'xcode:26.1:17B55',
      )
      assert.equal(apple.downloadCookies.length, 1)
      // Apple's session lapses; a new node gets the version from the host with the master's grant.
      apple.expire()
      await master.apple.check()
      assert.notEqual(master.apple.status().state, 'signedIn')
      const authorization = master.hosts.mirrorAuthorization('26.1')!
      assert(authorization.pin != null)
      assert.match(authorization.url, /\/xcode\/Xcode-26\.1\.xip\?grant=/)
      const direct = await pinnedFetch(authorization.url, {}, authorization.pin)
      assert.equal(await direct.text(), 'xcode:26.1:17B55')
      assert.equal(
        (
          await pinnedFetch(
            authorization.url.replace(/grant=.*/, 'grant=forged.sig'),
            {},
            authorization.pin,
          )
        ).status,
        403,
      )
      assert.equal(
        (
          await pinnedFetch(
            authorization.url.replace('26.1.xip', '26.2.xip'),
            {},
            authorization.pin,
          )
        ).status,
        403,
      )
      const spare = root()
      const second = new FakeMac(path.join(spare, 'mac2'))
      writeFileSync(path.join(spare, 'mac2-helper.sock'), '')
      fakeXcode(path.join(second.applications, 'Xcode.app'), '26.0.1', '17A400')
      await c.startWorker({
        name: 'mac2',
        type: 'mac-xcode',
        workerOptions: {
          applications: second.applications,
          systemRun: second.run,
          helper: second.helper,
          helperSocket: path.join(spare, 'mac2-helper.sock'),
        },
      })
      await c.until(
        () => existsSync(path.join(second.applications, 'Xcode-26.1.app')),
        20000,
        'Xcode from the mirror',
      )
      assert.equal(
        apple.downloadCookies.length,
        1,
        'the second node never went to Apple',
      )
      // An expired grant is refused.
      runtime().advanceClock(2 * 3_600_000)
      assert.equal(
        (await pinnedFetch(authorization.url, {}, authorization.pin)).status,
        403,
      )
      runtime().resetClock()
    },
  )

  it('U10.4 answers unavailable pages, missing files and the waiting host plainly', async () => {
    const anonymous = browser()
    const login = await anonymous.get('/projects/edge')
    assert.equal(login.status, 303)
    assert.match(login.headers.get('location')!, /^\/auth\/login\?return=/)
    const tess = browser()
    await signIn(tess, 'first', { email: 'tess@example.com' })
    const master = c.master.master!
    master.saveProject(admin, 'hidden', {
      name: 'Hidden',
      repository: 'https://github.com/EdgeApp/hidden',
    })
    master.database.db.exec(
      "INSERT INTO project_apps(app_id,project_id) SELECT 2,id FROM projects WHERE slug='hidden'",
    )
    master.database.change('project', 'hidden')
    await c.until(
      () =>
        runtime()
          .cache.db.prepare('SELECT 1 FROM project_apps WHERE app_id=2')
          .get() != null,
      2000,
      'the hidden project',
    )
    assert.equal((await tess.get('/projects/hidden')).status, 404)
    assert.equal((await tess.get('/projects/none')).status, 404)
    // Install apps is the web app's: the old catalog script is gone, and an
    // app or a branch she may not see is a 404 inside the shell.
    assert.equal((await tess.get('/assets/catalog.js')).status, 404)
    assertShell(await shellOf(tess, '/apps/2'), 404)
    assertShell(await shellOf(tess, '/apps/nope'), 404)
    assertShell(await shellOf(tess, '/apps/1/branches/not*a*key'), 404)
    // Devices answers 403 to someone who may not register; signed out, it
    // and the QR code ask for a sign-in, and a grant's part that is no file
    // is not found.
    const login2 = await anonymous.get('/devices')
    assert.equal(login2.status, 303)
    assert.match(
      login2.headers.get('location')!,
      /^\/auth\/login\?return=%2Fdevices$/,
    )
    assert.equal((await anonymous.get('/devices/qr')).status, 303)
    assert.equal(
      (await tess.get(`/install/${'A'.repeat(43)}/other`)).status,
      404,
    )
    assert.equal(
      (await tess.get(`/install/${'A'.repeat(43)}/artifact`)).status,
      404,
    )
    assert.equal((await tess.get('/nothing-here')).status, 404)
    assert.equal((await tess.get('/releases/current/..%2Fsecret')).status, 404)
    // A granted Xcode the host does not have.
    master.database.db
      .prepare(
        "INSERT INTO xcode_mirrors(version,sha256,size,at) VALUES('27.0',?,1,0)",
      )
      .run('0'.repeat(64))
    const grant = master.hosts.mirrorAuthorization('27.0')!
    assert.equal((await pinnedFetch(grant.url, {}, grant.pin)).status, 404)
    // Offline, plain answers pass through without the banner.
    await c.drop('host', 1000, async () => {
      await c.until(() => !runtime().online(), 2000, 'offline')
      assertShell(await shellOf(tess, '/nothing-here'), 404)
    })
    await c.until(() => runtime().online(), 10000, 'online')
    // A host started before it has a runtime only says it is waiting.
    const { hostApp } = await import('./web.js')
    const server = hostApp({ role: 'host', testEndpoints: true }).listen(
      0,
      '127.0.0.1',
    )
    await new Promise((resolve) => server.once('listening', resolve))
    const waiting = await fetch(
      `http://127.0.0.1:${(server.address() as { port: number }).port}/anything`,
    )
    // A page is the web app's shell, which reads why from /api/v2/node;
    // anything else says so plainly.
    assert.equal(waiting.status, 503)
    assert.match(await waiting.text(), /<div id="root"><\/div>/)
    const posted = await fetch(
      `http://127.0.0.1:${(server.address() as { port: number }).port}/anything`,
      { method: 'POST' },
    )
    assert.equal(posted.status, 503)
    assert.match(await posted.text(), /waiting for its master/)
    server.close()
  })

  it('carries the host’s SSH WebSocket to the master over ssh.forward, beside /live, and answers 503 while the master is away', async () => {
    const master = c.master.master!
    const made = master.keys.create(localOperator, {
      name: 'host-ssh',
      role: 'manager',
      permissions: ['testMachines.lease'],
    })
    const base = c.hosts.get('host')!.web!.url.replace(/^http/, 'ws')
    /** The upgrade's status, then how the socket closed. */
    const dial = async (
      pathname: string,
      authorization?: string,
    ): Promise<{
      status: number
      body?: string
      code?: number
      reason?: string
    }> => {
      const ws = new WebSocket(base + pathname, {
        rejectUnauthorized: false,
        headers: authorization == null ? {} : { authorization },
      })
      ws.on('error', () => undefined)
      return await new Promise((resolve) => {
        ws.once('unexpected-response', (_req, res) => {
          let body = ''
          res.on('data', (chunk: Buffer) => (body += chunk.toString()))
          res.on('end', () => {
            resolve({ status: res.statusCode ?? 0, body })
            ws.terminate()
          })
        })
        ws.once('open', () => {
          if (pathname === '/live') {
            ws.close()
            resolve({ status: 101 })
            return
          }
          ws.once('close', (code, reason) =>
            resolve({ status: 101, code, reason: reason.toString() }),
          )
        })
      })
    }
    const bearer = `Bearer ${made.token}`
    // The master answers through the host: the upgrade, then its refusal.
    assert.deepEqual(await dial('/api/v2/ssh/tm-aaaaaaaaaa', bearer), {
      status: 101,
      code: 1008,
      reason: '404 No test machine tm-aaaaaaaaaa',
    })
    assert.deepEqual(await dial('/api/v2/ssh/tm-aaaaaaaaaa'), {
      status: 401,
      body: 'SSH needs an API key: Authorization: Bearer <key>\n',
    })
    assert.equal((await dial('/live', bearer)).status, 101)
    assert.equal((await dial('/other', bearer)).status, 404)
    await c.drop('host', 1000, async () => {
      await c.until(() => !runtime().online(), 2000, 'offline')
      assert.deepEqual(await dial('/api/v2/ssh/tm-aaaaaaaaaa', bearer), {
        status: 503,
        body: 'The Mason master is unreachable; retry later\n',
      })
    })
    await c.until(() => runtime().online(), 10000, 'online')
    master.keys.revoke(localOperator, made.id)
  })

  it('U10.5 test endpoints move the host clock and open a session, only with --test-endpoints', async () => {
    const { controlRequest } = await import('../node/control.js')
    const before = runtime().now()
    const moved = (await controlRequest(host.dir, 'test.clock', {
      ms: 1000,
    })) as { now: number }
    assert(moved.now >= before + 1000)
    runtime().resetClock()
    const { token } = (await controlRequest(host.dir, 'test.session', {
      account: 10,
    })) as { token: string }
    const b = browser()
    b.cookies.set('__Host-mason-session', token)
    assert.equal((await b.get('/')).status, 200)
  })

  it('U10.15 validates the host and signIn areas, keeps client secrets write-only, and publishes them to the host', async () => {
    const settings = c.master.master!.settings
    await assert.rejects(
      settings.set(admin, 'host', { origin: 'http://builds.example.test' }),
      /HTTPS/,
    )
    await assert.rejects(
      settings.set(admin, 'host', {
        origin: 'https://builds.example.test/path',
      }),
      /origin/,
    )
    await assert.rejects(
      settings.set(admin, 'host', { origin: ORIGIN, workerOrigin: 'ftp://x' }),
      /HTTPS/,
    )
    await assert.rejects(
      settings.set(admin, 'cluster', { offlineGraceHours: 0 }),
    )
    const shown = settings.get(admin, 'signIn') as Json
    assert(
      shown.methods.every((method: Json) => method.clientSecret.set === true),
    )
    assert(!JSON.stringify(shown).includes('fixture-secret'))
    await assert.rejects(
      settings.set(admin, 'signIn', {
        methods: [
          { ...env.configs[0]!, id: 'newone', clientSecret: { keep: true } },
        ],
      }),
      /No stored client secret/,
    )
    await assert.rejects(
      settings.set(admin, 'signIn', {
        methods: [{ ...env.configs[0]!, issuer: 'http://insecure' }],
      }),
    )
    await assert.rejects(settings.set(admin, 'signIn', { methods: {} }), /list/)
    await assert.rejects(
      settings.set(admin, 'signIn', {
        methods: [env.configs[0], env.configs[0]],
      }),
      /twice/,
    )
    await assert.rejects(
      settings.set(admin, 'signIn', {
        methods: [{ ...env.configs[0]!, enabled: 'yes' }],
      }),
      /true or false/,
    )
    await assert.rejects(
      settings.set(admin, 'signIn', {
        methods: [{ ...env.configs[0]!, admitTesters: 'yes' }],
      }),
      /admitTesters is true or false/,
    )
    await settings.set(admin, 'host', {
      origin: ORIGIN,
      workerOrigin: 'https://workers.example.test',
    })
    await settings.set(admin, 'cluster', { offlineGraceHours: 24 })
    await c.until(
      () => runtime().cache.offlineGraceHours() === 24,
      2000,
      'the cluster setting on the host',
    )
    assert.equal(
      runtime().cache.host()!.workerOrigin,
      'https://workers.example.test',
    )
  })
})

describe('Plain emails on the host', () => {
  it('host schema 10 drops the address table for plain emails and a username, and resyncs', () => {
    const dir = mkdtempSync(
      path.join(realpathSync(process.env.MASON_TEST_ROOT!), 'host-v10-'),
    )
    try {
      new HostCache(dir).close()
      const file = path.join(dir, 'host-cache.sqlite')
      // Back to schema 9: the per-method address table, no emails.
      const old = new DatabaseSync(file)
      old.exec(`DROP TABLE account_emails;
        CREATE TABLE account_addresses(account_id INTEGER NOT NULL, method TEXT NOT NULL,
          email TEXT NOT NULL, PRIMARY KEY(account_id, method)) STRICT;
        UPDATE host_meta SET value='9' WHERE key='host_schema';
        INSERT INTO host_meta(key,value) VALUES('revision','41') ON CONFLICT(key) DO UPDATE SET value=excluded.value;`)
      old.close()
      const cache = new HostCache(dir)
      try {
        const tables = cache.db
          .prepare("SELECT name FROM sqlite_master WHERE type='table'")
          .all()
          .map((row) => row.name)
        assert.ok(tables.includes('account_emails'))
        assert.ok(!tables.includes('account_addresses'))
        assert.ok(
          cache.db
            .prepare('PRAGMA table_info(accounts)')
            .all()
            .some((column) => column.name === 'username'),
        )
        assert.ok(
          cache.db
            .prepare('PRAGMA table_info(accounts)')
            .all()
            .some((column) => column.name === 'has_password'),
        )
        assert.equal(cache.revision(), 0)
      } finally {
        cache.close()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('names a username both ways on the link, for a master on the previous release (review 3.harness-review.5)', () => {
    assert.deepEqual(named('tess'), { identifier: 'tess', username: 'tess' })
    assert.deepEqual(named('tess@example.test'), {
      identifier: 'tess@example.test',
    })
    assert.deepEqual(named(undefined), { identifier: undefined })
  })

  it('an on-demand sync applies only what is newer than the cache (review 3.harness-review.2)', () => {
    const change = (revision: number): Change => ({
      revision,
      entity: 'account',
      key: String(revision),
      operation: 'delete',
    })
    assert.equal(
      newerPart({ kind: 'changes', revision: 2, changes: [change(2)] }, 3),
      undefined,
    )
    assert.equal(
      newerPart({ kind: 'changes', revision: 3, changes: [change(3)] }, 3),
      undefined,
    )
    assert.deepEqual(
      newerPart(
        {
          kind: 'changes',
          revision: 5,
          changes: [change(3), change(4), change(5)],
        },
        3,
      ),
      { kind: 'changes', revision: 5, changes: [change(4), change(5)] },
    )
    const snapshot = { kind: 'snapshot' as const, revision: 2, entities: {} }
    assert.equal(newerPart(snapshot, 3), undefined)
    assert.equal(newerPart({ ...snapshot, revision: 3 }, 3)?.revision, 3)
  })

  it('host schema 11 adds the project details column and the Masonfile copies, and resyncs', () => {
    const dir = mkdtempSync(
      path.join(realpathSync(process.env.MASON_TEST_ROOT!), 'host-v11-'),
    )
    try {
      new HostCache(dir).close()
      const file = path.join(dir, 'host-cache.sqlite')
      const old = new DatabaseSync(file)
      old.exec(`DROP TABLE masonfiles;
        ALTER TABLE projects DROP COLUMN details;
        UPDATE host_meta SET value='10' WHERE key='host_schema';
        UPDATE host_meta SET value='12' WHERE key='revision';`)
      old.close()
      const cache = new HostCache(dir)
      try {
        assert.ok(
          cache.db
            .prepare('PRAGMA table_info(projects)')
            .all()
            .some((column) => column.name === 'details'),
        )
        assert.ok(
          cache.db
            .prepare("SELECT 1 FROM sqlite_master WHERE name='masonfiles'")
            .get(),
        )
        assert.equal(cache.revision(), 0)
      } finally {
        cache.close()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('host schema 13 adds each run’s app ID and resyncs, so runs synced before it get theirs', () => {
    const dir = mkdtempSync(
      path.join(realpathSync(process.env.MASON_TEST_ROOT!), 'host-v13-'),
    )
    try {
      new HostCache(dir).close()
      const file = path.join(dir, 'host-cache.sqlite')
      const old = new DatabaseSync(file)
      old.exec(`ALTER TABLE jobs DROP COLUMN app_id;
        UPDATE host_meta SET value='12' WHERE key='host_schema';
        UPDATE host_meta SET value='30' WHERE key='revision';`)
      old.close()
      const cache = new HostCache(dir)
      try {
        assert.ok(
          cache.db
            .prepare('PRAGMA table_info(jobs)')
            .all()
            .some((column) => column.name === 'app_id'),
        )
        assert.equal(cache.revision(), 0)
      } finally {
        cache.close()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('a provider subject stops mapping to an account once the email it came with is taken away', () => {
    const dir = mkdtempSync(
      path.join(realpathSync(process.env.MASON_TEST_ROOT!), 'host-ident-'),
    )
    const cache = new HostCache(dir)
    try {
      const account = (emails: string[]): Change => ({
        revision: 0,
        entity: 'account',
        key: '7',
        operation: 'put',
        value: {
          row: {
            id: 7,
            name: 'Ida',
            role: 'tester',
            permission_version: 1,
            created_at: 0,
          },
          children: {
            account_emails: emails.map((email, position) => ({
              account_id: 7,
              email,
              position,
              confirmed: 1,
            })),
          },
        },
      })
      cache.apply({
        kind: 'changes',
        revision: 1,
        changes: [account(['ida@example.test', 'ida@work.test'])],
      })
      const identity = cache.db.prepare(
        "INSERT INTO identities(account_id,provider,issuer,subject,email,email_verified) VALUES(7,?,'https://idp.example.test',?,?,1)",
      )
      identity.run('first', 'ida-1', 'Ida@Example.test')
      identity.run('second', 'ida-2', 'ida@work.test')
      cache.apply({
        kind: 'changes',
        revision: 2,
        changes: [account(['ida@example.test'])],
      })
      assert.deepEqual(
        cache.db
          .prepare('SELECT subject FROM identities WHERE account_id=7')
          .all()
          .map((row) => row.subject),
        ['ida-1'],
      )
    } finally {
      cache.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('the master sends every email, and for an older host the first confirmed one as its any-method address', () => {
    const db = new DatabaseSync(':memory:', {
      enableForeignKeyConstraints: true,
    })
    migrateMaster(db)
    const id = Number(
      db
        .prepare(
          "INSERT INTO accounts(name,username,role,created_at) VALUES('Ada','ada','tester',0)",
        )
        .run().lastInsertRowid,
    )
    const insert = db.prepare(
      'INSERT INTO account_emails(account_id,email,position,confirmed) VALUES(?,?,?,?)',
    )
    insert.run(id, 'claimed@example.test', 0, 0)
    insert.run(id, 'ada@example.test', 1, 1)
    insert.run(id, 'ada@work.test', 2, 1)
    const projected = entities(() => ({})).account!.project(db, String(id))!
    assert.equal(projected.row.username, 'ada')
    // Whether she has a password travels, never the password.
    assert.equal(projected.row.has_password, 0)
    assert.equal(projected.row.password, undefined)
    assert.deepEqual(
      projected.children!.account_emails!.map((row) => [
        row.email,
        row.confirmed,
      ]),
      [
        ['claimed@example.test', 0],
        ['ada@example.test', 1],
        ['ada@work.test', 1],
      ],
    )
    assert.deepEqual(
      projected.children!.account_addresses!.map((row) => ({ ...row })),
      [{ account_id: id, method: '*', email: 'ada@example.test' }],
    )
    // Nobody confirmed: nothing for the older host.
    db.prepare('UPDATE account_emails SET confirmed=0').run()
    assert.deepEqual(
      entities(() => ({})).account!.project(db, String(id))!.children!
        .account_addresses,
      [],
    )
    db.close()
  })
})

describe('Masonfile commits on the host', () => {
  it('offers each commit once, with its newest run’s branch, newest first and 30 at most, as the master does', () => {
    const dir = mkdtempSync(
      path.join(realpathSync(process.env.MASON_TEST_ROOT!), 'host-commits-'),
    )
    const cache = new HostCache(dir)
    try {
      const job = cache.db.prepare(
        "INSERT INTO jobs(id,project_id,workflow,number,branch,commit_sha,trigger,status,created,params,actor) VALUES(?,7,'build',?,?,?,'request','succeeded',?,'{}','test')",
      )
      const masonfile = cache.db.prepare(
        "INSERT INTO masonfiles(key,project_id,commit_sha,file,text) VALUES(?,7,?,'Masonfile.ts','')",
      )
      const commits = (): string[][] =>
        hostMasonfileCommits({ cache } as unknown as HostRuntime, 7).map(
          (commit) => [commit.sha, commit.branch],
        )
      // One commit run on two branches, the newer run copied first; and a
      // commit the host has no Masonfile copy for.
      job.run('b-newer', 2, 'feature', 'shared', 2000)
      job.run('a-older', 1, 'master', 'shared', 1000)
      masonfile.run('7:shared', 'shared')
      job.run('c-bare', 3, 'master', 'bare', 3000)
      assert.deepEqual(commits(), [['shared', 'feature']])
      for (let i = 0; i < 31; i++) {
        job.run(`d-${i}`, 10 + i, 'develop', `c${i}`, 10_000 + i)
        masonfile.run(`7:c${i}`, `c${i}`)
      }
      assert.deepEqual(
        commits(),
        Array.from({ length: 30 }, (_, i) => [`c${30 - i}`, 'develop']),
      )
    } finally {
      cache.close()
    }
  })
})
