// The master and the host in a real browser: Chrome driven by Mason's
// web driver, as src/master/browser.test.ts is. Skipped unless
// MASON_WEB_E2E=1; it needs MASON_TEST_ROOT, MASON_ARTIFACTS,
// MASON_BROWSER_BIN, MASON_DAEMON and MASON_CLIENT_ROOT (the built
// npm/mason package or a Mason checkout holding it), and MASON_BIN when
// the daemon's binary is not the client's own. Run it compiled, from lib/:
// a real checkout needs lib/worker/gitProxy.js. Each scenario writes the
// screenshots and logs that prove it into MASON_ARTIFACTS.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  appendFileSync,
  copyFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { after, before, describe, it } from 'mocha'
import ssh2 from 'ssh2'
import { clientPasswordHash } from '../auth/passwordKdf.js'
import { fixture } from '../auth/providers.test.js'
import {
  clientParameters,
  DEFAULT_PASSWORD_COSTS,
} from '../auth/passwordProtocol.js'
import { pinnedFetch } from '../node/pinnedFetch.js'
import { startNode, type RunningNode } from '../node/serve.js'
import { branchKey } from '../shared/catalog.js'
import { cluster, type Cluster } from '../test/cluster.js'
import { FakeApple } from '../test/fakeApple.js'
import { FakeAppleWebSession } from '../test/fakeAppleWebSession.js'
import { FakeCloud } from '../test/fakeCloud.js'
import { FakeSpaces } from '../test/fakeSpaces.js'
import {
  fakeEngineBinary,
  fakeEngineRequests,
  sendFakeFrontEvent,
  setFakeAdminListing,
  setFakeBrowsers,
  setFakeCapturePermission,
  setFakeFrontLeases,
  setFakeFrontListing,
  type FakeFrontLease,
} from '../test/fakeEngine.js'
import {
  connectMason,
  type MasonDaemon as Daemon,
} from '../test/masonBrowser.js'
import type { FakeMonitor } from '../test/fakeMachine.js'
import { certAuth } from '../test/ssh2ProxyClient.js'
import { testerRig } from '../test/testerRig.js'
import {
  atRest,
  browser as openBrowser,
  collectFrames,
  fill,
  frameLog,
  frameTable,
  holds,
  joinRecordings,
  keepRecording,
  masterSignIn,
  movesSmoothly,
  n14MovesSmoothly,
  n14SampleScript,
  origin,
  paintedFrames,
  pause,
  press,
  sampleFrames,
  settled,
  startFrames,
  trust as trustNodes,
  value,
  type Browser,
  type N14Frame,
} from '../test/uiBrowser.test.js'
import type { NodeRecord } from './nodes.js'
import { monthStart } from './machines/spend.js'
import { sshKeyPair } from './relay/onward.js'
import { certKey } from './relay/sshCert.js'
import { BUDGET_PATH } from '../shared/routes.js'
import { localOperator } from './roles.js'
import { RunRefused } from './scheduler.js'

// Replies are read field by field.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any
const sha = (data: Buffer): string =>
  createHash('sha256').update(data).digest('hex')

export const ALPHA = 'com.example.alpha'
export const BETA = 'com.example.beta-with-a-longer-id'
/** The upload fixtures, compiled; the stages build packages numbered by their run. */
const FIXTURES = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../upload/fixtures.test.js',
)

/** The file whose arrival lets the stream stage finish. */
const STREAM_GATE = path.join(tmpdir(), `mason-e11-gate-${process.pid}`)

/**
 * Two apps, two workflows: build-alpha publishes alpha, build-beta beta;
 * beta shares alpha's sequence. A third, stream, logs 100,000 lines (2 MB)
 * and then a line every quarter second until STREAM_GATE exists. A fourth,
 * release, takes a channel and waits for an administrator's approval. A
 * fifth, build, picks its app ID from the branch, not `m.app`: beta on
 * develop, alpha on every other branch.
 */
export const masonfile = `
import type { Setup, Stage } from '@mason/types'
export function setup(m: Setup) {
  m.apiVersion(1)
  m.buildNumber('${ALPHA}', { format: 'YYMMDDCC', apps: ['${BETA}'] })
  m.workflow('build-alpha', { triggers: [{ request: true }] }, (w) => {
    w.stage('android', { on: 'master', publishes: ['${ALPHA}'], run: shipAlpha })
  })
  m.workflow('build-beta', { triggers: [{ request: true }] }, (w) => {
    w.stage('macos', { on: 'master', publishes: ['${BETA}'], run: shipBeta })
  })
  m.workflow('stream', { triggers: [{ request: true }] }, (w) => {
    w.stage('stream', { on: 'master', run: streamLog })
  })
  m.workflow('release', { triggers: [{ request: true }], params: { channel: { type: 'choice', choices: ['testers', 'store'], default: 'testers', description: 'Where the release goes.' } } }, (w) => {
    const approved = w.approval('approve', { roles: ['admin'], message: 'Ship the release?', params: { notes: { type: 'string', description: 'What changed.' } } })
    w.stage('ship', { needs: [approved], on: 'master', run: ship })
  })
  m.workflow('build', { triggers: [{ request: true }] }, (w) => {
    const app = m.branch === 'develop' ? '${BETA}' : '${ALPHA}'
    w.stage('build', { on: 'master', publishes: [app], run: app === '${BETA}' ? shipBeta : shipAlpha })
  })
}
export async function ship(ctx: Stage) {
  ctx.log.info('shipped to ' + ctx.run.params.channel)
}
export async function streamLog(ctx: Stage) {
  const { existsSync } = await import('node:fs')
  await ctx.sh("seq -f 'stream line %.0f' 1 100000")
  let n = 0
  while (!existsSync(${JSON.stringify(STREAM_GATE)})) {
    ctx.log.info('waiting ' + ++n)
    await new Promise((resolve) => setTimeout(resolve, 250))
  }
  ctx.log.info('stream done')
}
export async function shipAlpha(ctx: Stage) {
  const { writeFileSync } = await import('node:fs')
  const f = await import(${JSON.stringify(FIXTURES)})
  f.packageFields.bundleId = '${ALPHA}'
  f.packageFields.version = '1.0.' + ctx.run.number
  const n = Number(ctx.getBuildNumber('${ALPHA}'))
  writeFileSync('alpha.apk', f.zip([['AndroidManifest.xml', f.manifest(false, false, n)]]))
  return await ctx.publish({ app: '${ALPHA}', platform: 'android', path: 'alpha.apk', changelog: 'Alpha on ' + ctx.run.branch })
}
export async function shipBeta(ctx: Stage) {
  const { writeFileSync } = await import('node:fs')
  const f = await import(${JSON.stringify(FIXTURES)})
  const image = f.desktop('dmg')
  image[16] = ctx.run.number % 256
  writeFileSync('beta.dmg', image)
  return await ctx.publish({ app: '${BETA}', platform: 'macos', path: 'beta.dmg', version: '2.0.' + ctx.run.number, changelog: 'Beta on ' + ctx.run.branch })
}
`

export const PASSWORDS: Record<string, string> = {
  paul: 'Correct-Horse-9',
  tess: 'Tess-Horse-9-long',
  nora: 'Nora-Horse-9-long',
  dev: 'Dev-Horse-9-long',
  mona: 'Mona-Horse-9-long',
}

/** What N14 holds a catalog read on: open unless N14 shuts it. */
let catalogGate: Promise<void> = Promise.resolve()
let openCatalog: () => void = () => undefined
const shutCatalog = (): void => {
  catalogGate = new Promise((resolve) => {
    openCatalog = resolve
  })
}
/** The fake cloud whose catalog answers once N14's gate is open. */
class GatedCloud extends FakeCloud {
  override async catalog(): ReturnType<FakeCloud['catalog']> {
    await catalogGate
    return await super.catalog()
  }
}

describe('Mason in a real browser: people, accounts, navigation', function () {
  this.timeout(600_000)
  const enabled = process.env.MASON_WEB_E2E === '1'
  const {
    MASON_TEST_ROOT: parent,
    MASON_ARTIFACTS: artifacts,
    MASON_BROWSER_BIN: browserBin,
    MASON_DAEMON: daemonName,
    MASON_CLIENT_ROOT: clientRoot,
  } = process.env
  let c: Cluster
  let host: RunningNode
  let daemon: Daemon
  let wrapper: string
  let root: string
  /** The test OIDC and OAuth 2 providers (E12), at identity.example.test. */
  let identity: Awaited<ReturnType<typeof fixture>>
  const runs: Record<string, Json> = {}
  const people: Record<string, number> = {}
  /** Has Chrome trust the suite's master, host and identity fixture, and each given node. */
  const trust = (...nodes: RunningNode[]): void =>
    trustNodes(wrapper, [c.master, host, ...nodes], identity)
  /** A page of the suite's daemon, in the Chrome that `trust` wrote. */
  const browser = async (
    name: string,
    node: RunningNode,
    windowSize: string,
    options: { scale?: 1 | 2; kind?: 'push' | 'untrusted' } = {},
  ): Promise<Browser> =>
    await openBrowser({ daemon, wrapper }, name, node, windowSize, options)
  let developBuild: Promise<Json> | undefined
  /**
   * The fixture's `build` run on develop, requested with no app ID on first
   * need and kept as `runs['build@develop']`: it builds beta. Made after E2
   * and E8 in file order, so they read the history they always read.
   */
  const buildOnDevelop = async (): Promise<Json> =>
    await (developBuild ??= (async (): Promise<Json> => {
      const master = c.master.master!
      const created = await c.api('POST', '/api/v2/runs', {
        project: 'fixture',
        branch: 'develop',
        workflow: 'build',
      })
      assert.equal(created.status, 202, created.text)
      assert.equal(created.json.appId, undefined)
      const value = await c.until(
        () => {
          const run = master.run(created.json.id) as Json
          return ['succeeded', 'failed', 'cancelled', 'unstable'].includes(
            run.status,
          )
            ? run
            : undefined
        },
        120_000,
        'build on develop',
      )
      assert.equal(value.status, 'succeeded', master.scheduler.logs(value.id))
      const graph = JSON.parse(
        String(
          master.database.db
            .prepare(
              'SELECT g.graph FROM graphs g JOIN jobs j ON j.graph_key=g.key WHERE j.id=?',
            )
            .get(value.id)!.graph,
        ),
      ) as Json
      assert.deepEqual(
        graph.workflows
          .find((workflow: Json) => workflow.name === 'build')
          .stages.map((stage: Json) => [stage.name, stage.publishes]),
        [['build', [BETA]]],
      )
      runs['build@develop'] = value
      return value
    })())

  before(async function () {
    if (!enabled) return this.skip()
    assert(parent && artifacts && browserBin && daemonName && clientRoot)
    root = mkdtempSync(path.join(realpathSync(parent), 'ui-'))
    // Both nodes reach the providers through the fixture's transport, made
    // once their addresses are known: the providers call back to each.
    const providerFetch: typeof fetch = async (input, init) =>
      await identity.transport(input, init)
    c = await cluster(path.join(root, 'cluster'), {
      coWorker: true,
      masterOptions: {
        providerFetch,
        // N14's DigitalOcean accounts: a fake account check and a fake
        // cloud whose catalog N14 can hold.
        cloudAccounts: {
          fetch: (async (input: string | URL | Request) =>
            String(input) === 'https://do.example.test/v2/account'
              ? Response.json({
                  account: {
                    email: 'ops@example.com',
                    droplet_limit: 25,
                    status: 'active',
                  },
                })
              : new Response('{}', { status: 404 })) as typeof fetch,
          endpoints: { digitalocean: 'https://do.example.test/v2' },
        },
        cloud: {
          provider: () => new GatedCloud(path.join(root, 'fake-cloud')),
        },
      },
    })
    host = await c.startHost('host', {
      hostOptions: { transport: providerFetch },
    })
    identity = await fixture(origin(c.master), [origin(host)])
    const master = c.master.master!
    await master.settings.set(localOperator, 'host', {
      origin: origin(host),
      workerOrigin: host.web!.url,
    })
    const repo = c.repo('fixtures/fixture')
    repo.commit({ 'Masonfile.ts': masonfile }, 'master', 'Fixture Masonfile')
    repo.commit({ 'develop.txt': 'develop\n' }, 'develop', 'Develop work')
    // Newer branches, each a minute after the one before.
    let at = Number(repo.git('log', '-1', '--format=%ct')) * 1000
    for (const branch of ['feature/alpha', 'feature/beta', 'release']) {
      at += 60_000
      repo.commit(
        { [`${branch.replace('/', '-')}.txt`]: `${branch}\n` },
        branch,
        `Work on ${branch}`,
        new Date(at),
      )
    }
    master.saveProject(localOperator, 'fixture', {
      name: 'Fixture',
      repository: repo.url,
      rules: [
        { pattern: 'master', mode: 'request' },
        { pattern: 'develop', mode: 'request' },
        { pattern: 'feature/*', mode: 'request' },
        { pattern: 'release', mode: 'request' },
      ],
      apps: [
        { bundleId: ALPHA, name: 'Alpha', platforms: ['ios', 'android'] },
        { bundleId: BETA, name: 'Beta', platforms: ['macos'] },
      ],
    })
    // Real runs on the co-worker: each workflow on master, then on develop.
    for (const branch of ['master', 'develop'])
      for (const workflow of ['build-alpha', 'build-beta']) {
        const created = await c.api('POST', '/api/v2/runs', {
          project: 'fixture',
          branch,
          workflow,
        })
        assert.equal(created.status, 202, created.text)
        const value = await c.until(
          () => {
            const run = master.run(created.json.id) as Json
            return ['succeeded', 'failed', 'cancelled', 'unstable'].includes(
              run.status,
            )
              ? run
              : undefined
          },
          120_000,
          `${workflow} on ${branch}`,
        )
        assert.equal(value.status, 'succeeded', master.scheduler.logs(value.id))
        runs[`${workflow}@${branch}`] = value
      }
    const person = async (
      key: string,
      fields: Record<string, unknown>,
    ): Promise<void> => {
      const p = clientParameters(
        Buffer.from(key.padEnd(16, '-')).toString('hex').slice(0, 32),
        DEFAULT_PASSWORD_COSTS,
      )
      people[key] = (
        await master.people.create(localOperator, {
          ...fields,
          password: {
            clientHash: await clientPasswordHash(PASSWORDS[key]!, p),
            clientParameters: p,
          },
        })
      ).id
    }
    await person('tess', {
      name: 'Tess Tester',
      username: 'tess',
      role: 'tester',
      emails: ['tess@example.test', 'tess2@example.test'],
    })
    // No username: she signs in with her email.
    await person('nora', {
      name: 'Nora Tester',
      role: 'tester',
      emails: ['nora@example.test'],
    })
    await person('dev', {
      name: 'Dev Developer',
      username: 'dev',
      role: 'developer',
      emails: ['dev@example.test'],
    })
    people.paul = Number(
      master.database.db
        .prepare("SELECT id FROM accounts WHERE username='paul'")
        .get()!.id,
    )
    const appIds = master.database.db
      .prepare('SELECT id FROM apps WHERE slug IN (?,?) ORDER BY id')
      .all(ALPHA, BETA)
      .map((row) => Number(row.id))
    master.people.createGroup(localOperator, {
      name: 'Testers',
      apps: appIds,
      members: [people.tess!, people.nora!],
    })
    await c.until(
      () =>
        (
          host
            .host!.cache.db.prepare(
              "SELECT COUNT(*) AS n FROM builds WHERE state='ready'",
            )
            .get() as { n: number }
        ).n >= 4 &&
        host
          .host!.cache.db.prepare("SELECT 1 FROM groups WHERE name='Testers'")
          .get() != null &&
        host
          .host!.cache.db.prepare(
            "SELECT 1 FROM accounts WHERE name='Dev Developer'",
          )
          .get() != null,
      20_000,
      'the builds, people and group on the host',
    )
    wrapper = path.join(root, 'browser')
    trust()
    daemon = await connectMason({
      root: clientRoot,
      name: daemonName,
      bin: process.env.MASON_BIN,
    })
  })
  after(async () => {
    await c?.close()
    await identity?.close()
  })

  /** The host's sign-in form, checked by the master over the link. */
  const hostSignIn = async (
    b: Browser,
    identifier: string,
    password: string,
    destination: string,
  ): Promise<void> => {
    await b.open(`/auth/login?return=${encodeURIComponent(destination)}`)
    await b.visible('^Sign in$')
    await b.type('#sign-in-username', identifier)
    await b.type('#sign-in-password', password)
    await b.tap('form[name="sign-in"] button[type="submit"]')
  }
  /** A request to a node, written to a proof log as a `$` line and its answer. */
  const logged = async (
    file: string,
    node: RunningNode,
    method: string,
    route: string,
    body: unknown,
    show: (reply: { status: number; json: Json }) => string,
  ): Promise<{ status: number; json: Json; cookie: string | undefined }> => {
    const url = origin(node) + route
    const response = await pinnedFetch(
      url,
      {
        method,
        redirect: 'manual',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      },
      node.web!.certificate?.pin,
    )
    const json = await response.json().catch(() => undefined)
    const shown = JSON.stringify(body).replace(
      /"clientHash":"[0-9a-f]+"/,
      '"clientHash":"<64 hex>"',
    )
    appendFileSync(
      path.join(artifacts!, file),
      `$ curl -X ${method} ${url} -d '${shown}'\n${show({ status: response.status, json })}\n\n`,
    )
    return {
      status: response.status,
      json,
      cookie: response.headers.get('set-cookie') ?? undefined,
    }
  }

  it('E1 a password signs in by an email, a second email or a username, and a wrong one is refused', async () => {
    const log = 'sign-in-by-email.log'
    rmSync(path.join(artifacts!, log), { force: true })
    const parameters = async (identifier: string): Promise<Json> =>
      (
        await logged(
          log,
          c.master,
          'POST',
          '/api/v2/session/parameters',
          { identifier },
          (reply) =>
            `HTTP ${reply.status} ${JSON.stringify({ ...reply.json, salt: reply.json?.salt == null ? undefined : '<32 hex>' })}`,
        )
      ).json
    for (const [identifier, who] of [
      ['nora@example.test', 'nora'],
      ['TESS2@example.test', 'tess'],
      ['tess', 'tess'],
    ] as const) {
      const p = await parameters(identifier)
      const signedIn = await logged(
        log,
        c.master,
        'POST',
        '/api/v2/session',
        {
          identifier,
          clientHash: await clientPasswordHash(PASSWORDS[who]!, p),
        },
        (reply) =>
          `HTTP ${reply.status} ${JSON.stringify({ name: reply.json?.name, role: reply.json?.role })}`,
      )
      assert.equal(signedIn.status, 200, identifier)
    }
    const p = await parameters('nora@example.test')
    const wrong = await logged(
      log,
      c.master,
      'POST',
      '/api/v2/session',
      {
        identifier: 'nora@example.test',
        clientHash: await clientPasswordHash('Wrong-Horse-9-long', p),
      },
      (reply) => `HTTP ${reply.status} ${JSON.stringify(reply.json)}`,
    )
    assert.equal(wrong.status, 401)
    assert.equal(wrong.json.error, 'The username or password is wrong')
    c.master.master!.database.db.prepare('DELETE FROM sign_in_failures').run()
    // The same through the page: Nora has no username.
    const b = await browser('mason-e1-nora', c.master, '1280x860')
    try {
      await b.open('/sign-in')
      await b.visible('^Username or email$')
      await b.shot('sign-in-after.png')
      await masterSignIn(b, 'nora@example.test', PASSWORDS.nora!)
      await b.visible('Nora Tester|Alpha|Install apps|Your apps')
    } finally {
      await b.close()
    }
  })

  it('E4 an administrator edits a row in its edit block, saves it through the confirm, and cancels a removal', async () => {
    const b = await browser('mason-e4-paul', c.master, '1280x860')
    const row = (key: string): string => `tr[data-person="${people[key]}"]`
    const edit = 'form[name="person-edit"]'
    try {
      await masterSignIn(b, 'paul', PASSWORDS.paul!)
      await holds(b, "location.pathname !== '/sign-in'", 'signed in')
      await b.open('/people')
      await holds(
        b,
        `document.querySelector('${row('nora')}') != null`,
        'Nora’s row',
      )
      await b.visible('nora@example.test')
      await b.shot('people-after.png')
      // The row becomes its edit block: a new name, an added and a removed address, a new role.
      await b.tap(`${row('nora')} button[aria-label="Edit Nora Tester"]`)
      await holds(
        b,
        `document.activeElement === document.querySelector('${edit} input[name="name"]') && document.querySelector('${edit}').closest('.m-grow').getAnimations().length === 0`,
        'the edit block, grown in, with the focus in its first field',
      )
      await fill(b, `${edit} input[name="name"]`, 'Nora Renamed')
      await b.tap(`${edit} button[aria-label="Add an email address"]`)
      await holds(
        b,
        'document.querySelector(\'form[name="add-email"]\') != null',
        'the Add an email address sheet',
      )
      await fill(
        b,
        'form[name="add-email"] input[name="email"]',
        'nora2@example.test',
      )
      await b.script(
        'document.querySelector(\'form[name="add-email"]\').requestSubmit()',
      )
      await holds(
        b,
        `document.querySelector('${edit} li[data-email="nora2@example.test"]') != null`,
        'the added address',
      )
      await b.tap(`${edit} button[aria-label="Remove nora@example.test"]`)
      await fill(b, `${edit} select[name="role"]`, 'developer')
      await b.tap(`${edit} button[type="submit"]`)
      await b.visible('^Save changes to Nora Tester\\?$')
      await b.visible('Name: Nora Tester → Nora Renamed')
      await b.visible('Email added: nora2@example.test')
      await b.visible('Email removed: nora@example.test')
      await b.visible('Role: tester → developer')
      await b.shot('people-save-confirm.png')
      await press(b, 'Save', '[role=alertdialog]')
      await holds(
        b,
        `document.querySelector('${edit}') == null && document.querySelector('${row('nora')}')?.textContent.includes('Nora Renamed')`,
        'the saved row',
      )
      // Its confirm is still drawn while it fades out, with a Cancel of its own.
      await holds(
        b,
        "document.querySelector('[role=alertdialog]') == null",
        'the save’s confirm closed',
      )
      const saved = c.master.master!.people.get(localOperator, people.nora!)
      assert.equal(saved.name, 'Nora Renamed')
      assert.equal(saved.role, 'developer')
      assert.deepEqual(saved.emails, [
        { email: 'nora2@example.test', confirmed: true },
      ])
      // The save's confirm fades out first: a press finds the first alert in the page.
      await holds(
        b,
        "document.querySelector('[role=alertdialog]') == null",
        'the save’s confirm closed',
      )
      // Remove, then Cancel: Dev stays.
      await b.tap(`${row('dev')} button[aria-label="Remove Dev Developer"]`)
      await b.visible('^Remove Dev Developer\\?$')
      await press(b, 'Cancel', '[role=alertdialog]')
      await holds(
        b,
        "document.querySelector('[role=alertdialog]') == null",
        'the confirm closed',
      )
      assert.equal(
        c.master.master!.people.get(localOperator, people.dev!).disabled,
        false,
      )
    } finally {
      await b.close()
    }
  })

  it('E5 a tester changes her own name and adds an email from Your account on the host, stays signed in, and the master has it', async () => {
    const h = await browser('mason-e5-tess', host, '1280x860')
    const form = 'form[name="account"]'
    try {
      await hostSignIn(h, 'tess', PASSWORDS.tess!, '/account')
      await holds(
        h,
        `document.querySelector('${form}') != null`,
        'Your account',
      )
      await fill(h, `${form} input[name="name"]`, 'Tess Self')
      await h.tap(`${form} button[aria-label="Add an email address"]`)
      await holds(
        h,
        'document.querySelector(\'form[name="add-email"]\') != null',
        'the Add an email address sheet',
      )
      await fill(
        h,
        'form[name="add-email"] input[name="email"]',
        'tess.self@example.test',
      )
      await h.script(
        'document.querySelector(\'form[name="add-email"]\').requestSubmit()',
      )
      await holds(
        h,
        `document.querySelector('${form} li[data-email="tess.self@example.test"]') != null`,
        'the added address',
      )
      await h.tap(`${form} button[type="submit"]`)
      await h.visible('Email added: tess.self@example.test')
      await press(h, 'Save', '[role=alertdialog]')
      // The master takes the change; the host's copy follows over the change feed.
      await c.until(
        () =>
          host
            .host!.cache.db.prepare(
              "SELECT 1 FROM accounts a JOIN account_emails e ON e.account_id=a.id WHERE a.id=? AND a.name='Tess Self' AND e.email='tess.self@example.test'",
            )
            .get(people.tess!),
        10_000,
        'her change on the host',
      )
      // Still signed in: the page reads as hers, the new address unconfirmed.
      await h.open('/account')
      await holds(
        h,
        `document.querySelector('${form} input[name="name"]')?.value === 'Tess Self' && document.querySelector('${form} li[data-email="tess.self@example.test"]')?.textContent.includes('Unconfirmed')`,
        'her saved account',
      )
      await h.shot('account-page-host.png')
    } finally {
      await h.close()
    }
    const saved = c.master.master!.people.get(localOperator, people.tess!)
    assert.equal(saved.name, 'Tess Self')
    assert.deepEqual(saved.emails.at(-1), {
      email: 'tess.self@example.test',
      confirmed: false,
    })
    // On the master, the account menu opens Your account.
    const m = await browser('mason-e5-paul', c.master, '1280x860')
    try {
      await masterSignIn(m, 'paul', PASSWORDS.paul!)
      await holds(m, "location.pathname !== '/sign-in'", 'signed in')
      await m.open('/projects/fixture')
      await m.visible('App IDs')
      await m.tap('button[aria-label="Your account"]')
      await holds(
        m,
        "document.querySelector('[role=menu]') != null",
        'the account menu',
      )
      // The menu is sized to the screen, not to the 32 px button it hangs from.
      await holds(
        m,
        "(() => { const r = document.querySelector('[role=menu]').getBoundingClientRect(); return r.width >= 224 && r.right <= innerWidth && document.documentElement.scrollWidth <= innerWidth })()",
        'the account menu at its own width, on the screen',
      )
      await m.shot('account-menu-after.png')
      // So is the notifications panel, which hangs the same way.
      await m.tap('button[aria-haspopup="dialog"].m-iconbadge')
      await holds(
        m,
        "(() => { const p = document.querySelector('.m-anchor > .m-popover'); if (p == null) return false; const r = p.getBoundingClientRect(); return r.width >= 320 && r.right <= innerWidth && document.documentElement.scrollWidth <= innerWidth })()",
        'the notifications panel at its own width, on the screen',
      )
      await m.shot('notifications-panel.png')
      await m.tap('button[aria-label="Your account"]')
      await holds(
        m,
        "document.querySelector('[role=menu]') != null",
        'the account menu again',
      )
      await press(m, 'Your account', '[role=menu]')
      await holds(
        m,
        "location.pathname === '/account' && document.querySelector('form[name=\"account\"]') != null",
        'Your account',
      )
      await m.shot('account-page.png')
      await m.open('/people')
      await m.visible('Tess Self')
    } finally {
      await m.close()
    }
  })

  it('N6 an administrator adds a person with an invitation, invites again, changes the role in the edit block and removes them after the confirm', async () => {
    const master = c.master.master!
    const log = 'people.log'
    writeFileSync(path.join(artifacts!, log), '')
    const note = (line: string): void =>
      appendFileSync(path.join(artifacts!, log), `${line}\n`)
    const added = ():
      | { id: number; role: string; disabled: number }
      | undefined =>
      master.database.db
        .prepare(
          "SELECT id, role, disabled FROM accounts WHERE name='Nia Newcomer'",
        )
        .get() as { id: number; role: string; disabled: number } | undefined
    const b = await browser('mason-n6', c.master, '1440x900')
    try {
      await masterSignIn(b, 'paul', PASSWORDS.paul!)
      await holds(b, "location.pathname !== '/sign-in'", 'signed in')
      await b.open('/people')
      await holds(
        b,
        `document.querySelector('tr[data-person="${people.paul}"]') != null`,
        'the People table',
      )
      // The keyboard, on People and on Settings: from the top, Tab walks the
      // skip link, the shell and the page in visual order, each stop with a
      // visible ring; Reduce Motion calms the large sheets and the alerts.
      const walks: string[] = []
      for (const page of ['/people', '/settings']) {
        if (page !== '/people') {
          await b.open(page)
          await holds(b, "document.querySelector('h1') != null", page)
        }
        await b.script('document.activeElement?.blur(); window.scrollTo(0, 0)')
        const stops: string[] = []
        for (let n = 0; n < 40; n++) {
          await b.command('pressKey', { key: 'Tab' })
          stops.push(
            await value(
              b,
              "(() => { const e = document.activeElement; const s = getComputedStyle(e); const ring = (s.outlineStyle !== 'none' && parseFloat(s.outlineWidth) >= 2) || s.boxShadow !== 'none'; return (ring ? 'ring ' : 'NO RING ') + e.tagName.toLowerCase() + ' ' + (e.getAttribute('aria-label') || e.textContent || e.getAttribute('placeholder') || '').replace(/[\\uE000-\\uF8FF]/g, '').replace(/\\s+/g, ' ').trim().slice(0, 60) })()",
            ),
          )
        }
        assert.match(stops[0]!, /^ring a Skip to content$/)
        assert.deepEqual(
          stops.filter(
            (stop) =>
              stop.startsWith('NO RING') && !stop.startsWith('NO RING body'),
          ),
          [],
          page,
        )
        walks.push(
          `$ Tab ×40 on ${origin(c.master)}${page} at 1440x900\n${stops.map((stop, n) => `${n + 1}. ${stop}`).join('\n')}`,
        )
      }
      const calm = await value(
        b,
        "[...document.styleSheets].flatMap((sheet) => [...sheet.cssRules]).filter((rule) => rule.media?.mediaText.includes('prefers-reduced-motion')).map((rule) => rule.cssText).filter((text) => text.includes('m-largesheet') && text.includes('m-alert')).length",
      )
      assert(Number(calm) > 0)
      writeFileSync(
        path.join(artifacts!, 'people-tab-order.log'),
        `${walks.join('\n\n')}\n$ reduced-motion rules covering the large sheets and the alerts: ${calm}\n`,
      )
      await b.open('/people')
      await holds(
        b,
        `document.querySelector('tr[data-person="${people.paul}"]') != null`,
        'the People table again',
      )
      // Add, with an invitation link.
      await press(b, 'Add a person')
      const add = 'form[name="person-add"]'
      await holds(
        b,
        `document.querySelector('${add}') != null`,
        'the Add a person sheet',
      )
      await fill(b, `${add} input[name="name"]`, 'Nia Newcomer')
      await fill(b, `${add} input[name="email-0"]`, 'nia@example.test')
      await b.tap(`${add} input[name="invite"]`)
      await b.shot('people-add-sheet.png')
      await press(b, 'Add', 'dialog[open]')
      await holds(
        b,
        "[...document.querySelectorAll('dialog[open] .m-copy code')].some((e) => e.textContent.includes('/auth/invite#'))",
        'the invitation link',
      )
      const person = added()
      assert(person != null)
      assert.equal(person.role, 'tester')
      note(
        `$ Add a person Nia Newcomer, nia@example.test, Make an invitation link\n  → account ${person.id}, tester, link shown once`,
      )
      await press(b, 'Done', 'dialog[open]')
      const row = `tr[data-person="${person.id}"]`
      await holds(b, `document.querySelector('${row}') != null`, 'her row')
      // Invite again from her row.
      await b.tap(`${row} button[aria-label="Invite Nia Newcomer again"]`)
      await holds(
        b,
        "document.querySelector('dialog[open]')?.textContent.includes('Make the link')",
        'the Invite sheet',
      )
      await press(b, 'Make the link', 'dialog[open]')
      await holds(
        b,
        "[...document.querySelectorAll('dialog[open] .m-copy code')].some((e) => e.textContent.includes('/auth/invite#'))",
        'the new link',
      )
      note(
        '$ Invite Nia Newcomer again → Make the link\n  → a new link, the earlier one replaced',
      )
      await press(b, 'Done', 'dialog[open]')
      // The role, in her row's edit block.
      await b.tap(`${row} button[aria-label="Edit Nia Newcomer"]`)
      const edit = 'form[name="person-edit"]'
      await holds(
        b,
        `document.activeElement === document.querySelector('${edit} input[name="name"]') && document.querySelector('${edit}').closest('.m-grow').getAnimations().length === 0`,
        'the edit block, grown in, with the focus in its first field',
      )
      await fill(b, `${edit} select[name="role"]`, 'developer')
      await b.shot('people-edit-block.png')
      await b.tap(`${edit} button[type="submit"]`)
      await b.visible('Role: tester → developer')
      await press(b, 'Save', '[role=alertdialog]')
      await holds(
        b,
        `document.querySelector('${edit}') == null`,
        'the saved row',
      )
      assert.equal(added()!.role, 'developer')
      note(
        '$ Edit Nia Newcomer: Role tester → developer → confirm "Save"\n  → role developer',
      )
      // Remove, after the confirm.
      await b.tap(`${row} button[aria-label="Remove Nia Newcomer"]`)
      await b.visible('^Remove Nia Newcomer\\?$')
      await b.visible('Every API key they created is revoked.')
      await b.shot('people-remove-confirm.png')
      await press(b, 'Remove', '[role=alertdialog]')
      await holds(b, `document.querySelector('${row}') == null`, 'her row gone')
      assert.equal(added()!.disabled, 1)
      note(
        '$ Remove Nia Newcomer → confirm "Remove"\n  → row gone, account disabled',
      )
    } finally {
      await b.close()
    }
  })

  it('E6 a developer reads the project’s Overview, Runs and builds and Masonfile on the host, the Masonfile also while the link is down', async () => {
    const h = await browser('mason-e6-dev', host, '1280x860')
    try {
      // Signing in returns to the page asked for.
      await hostSignIn(h, 'dev', PASSWORDS.dev!, '/projects/fixture')
      await h.visible('App IDs')
      await h.visible('Build numbers')
      // The host keeps no secrets, and sets no build numbers.
      await holds(
        h,
        "document.querySelectorAll('nav.m-tabs a').length === 3 && ![...document.querySelectorAll('nav.m-tabs a')].some((a) => a.textContent.includes('Secrets'))",
        'the tabs without Secrets',
      )
      await h.gone('Set where it stands')
      await h.shot('host-project-after.png')
      await h.open('/projects/fixture/runs?branch=develop')
      await h.visible('build-beta')
      await h.open('/projects/fixture/masonfile')
      await h.visible('m.workflow')
      await c.drop('host', 8000, async () => {
        await h.open('/projects/fixture/masonfile')
        await h.visible('m.workflow')
      })
    } finally {
      await h.close()
    }
  })

  it('E3 a tester keeps the navigation, with only Install apps, Devices and Test devices, on every page of both nodes, at phone width and on a desktop; a developer lands on Projects & apps on the master', async () => {
    const db = c.master.master!.database.db
    const alpha = Number(
      db.prepare('SELECT id FROM apps WHERE slug=?').get(ALPHA)!.id,
    )
    /**
     * Fails unless the navigation holds exactly these links, the current one
     * starred: the tab bar on a phone, the sidebar on a desktop.
     */
    const menu = async (
      b: Browser,
      phone: boolean,
      expected: string[],
    ): Promise<void> => {
      const links = phone
        ? '.m-tabbar__platter a'
        : '.m-sidebar nav[aria-label="Destinations"] a'
      await b.script(
        `const nav = [...document.querySelectorAll(${JSON.stringify(links)})].map((a) => a.getAttribute('href') + (a.getAttribute('aria-current') === 'page' ? '*' : '')).join(); if (nav !== ${JSON.stringify(expected.join())}) throw new Error('The navigation is ' + nav + ' on ' + location.pathname)`,
      )
    }
    /** Fails unless the page's heading is this. */
    const heading = async (b: Browser, text: string): Promise<void> => {
      await b.script(
        `const h1 = document.querySelector('main h1')?.textContent; if (h1 !== ${JSON.stringify(text)}) throw new Error('The heading is ' + h1 + ' on ' + location.pathname)`,
      )
    }
    /** Her pages on one node: `/`, an app, its branch's install page, Devices, Your account, then `/projects`. */
    const walk = async (
      b: Browser,
      node: 'host' | 'master',
      phone: boolean,
    ): Promise<void> => {
      // `/` opens Install apps, naming the platform in the address.
      await b.visible('Choose an app to browse recent builds')
      await heading(b, 'Install apps')
      await b.script(
        "if (location.pathname !== '/apps' || !/^\\?platform=\\w+$/.test(location.search)) throw new Error('Home is ' + location.pathname + location.search)",
      )
      await menu(b, phone, ['/apps*', '/devices', '/test-devices'])
      if (node === 'master' && !phone)
        await b.shot('master-home-tester-after.png')
      await b.open('/apps')
      await b.visible('Choose an app to browse recent builds')
      await menu(b, phone, ['/apps*', '/devices', '/test-devices'])
      if (node === 'host' && phone)
        await b.shot('host-tester-install-after.png')
      await b.tap(`a.m-list__row[href^="/apps/${alpha}?"]`)
      await b.visible('^Branches with builds for ')
      // The sticky platform switch: Android, remembered for later visits.
      await b.tap(
        'nav[aria-label="Build platform"] a[href*="platform=android"]',
      )
      await b.visible('^Branches with builds for Android.$')
      await b.script(
        "if (!document.cookie.split('; ').includes('mason-platform=android')) throw new Error('The platform was not remembered: ' + document.cookie)",
      )
      await menu(b, phone, ['/apps*', '/devices', '/test-devices'])
      await b.tap('a.m-list__row[href*="/branches/"]')
      await b.visible('^Android builds · newest first$')
      await settled(
        b,
        "if (![...document.querySelectorAll('main .m-catalog-build .m-btn')].some((b) => b.textContent.endsWith('Install'))) throw new Error('No Install on ' + location.pathname)",
      )
      await menu(b, phone, ['/apps*', '/devices', '/test-devices'])
      if (phone) await b.shot(`${node}-tester-branch-after.png`)
      if (node === 'host' && phone) {
        // The keyboard on the phone layout: from the top, Tab walks the skip
        // link, the top bar, the trail, the platform switch, the builds'
        // controls and the tab bar, each stop with a visible focus ring.
        const stops: string[] = []
        // A fresh load, so Tab starts at the top rather than at the last tap.
        await b.open(await value(b, 'location.pathname + location.search'))
        await settled(
          b,
          "if (document.querySelector('main .m-catalog-build .m-btn') == null) throw new Error('No builds yet')",
        )
        await b.script('document.activeElement?.blur(); window.scrollTo(0, 0)')
        // Until focus leaves the page for the browser's own controls.
        for (let n = 0; n < 20; n++) {
          await b.command('pressKey', { key: 'Tab' })
          const stop = await value(
            b,
            "(() => { const e = document.activeElement; const s = getComputedStyle(e); const ring = (s.outlineStyle !== 'none' && parseFloat(s.outlineWidth) >= 2) || s.boxShadow !== 'none'; return (ring ? 'ring ' : 'NO RING ') + e.tagName.toLowerCase() + ' ' + (e.getAttribute('aria-label') || e.textContent || '').replace(/[\\uE000-\\uF8FF]/g, '').replace(/\\s+/g, ' ').trim().slice(0, 60) })()",
          )
          if (/^NO RING body /.test(stop)) break
          stops.push(stop)
        }
        const calm = await value(
          b,
          "[...document.styleSheets].flatMap((sheet) => [...sheet.cssRules]).filter((rule) => rule.media?.mediaText.includes('prefers-reduced-motion')).map((rule) => rule.cssText).filter((text) => text.includes('m-spinner')).length",
        )
        writeFileSync(
          path.join(artifacts!, 'catalog-tab-order.log'),
          `$ Tab ×${stops.length} on ${origin(host)}/apps/${alpha}/branches/<master>?platform=android at 390x844\n${stops.map((stop, n) => `${n + 1}. ${stop}`).join('\n')}\n$ reduced-motion rules covering the spinners: ${calm}\n`,
        )
        assert.match(stops[0]!, /^ring a Skip to content$/)
        assert.deepEqual(
          stops.filter((stop) => stop.startsWith('NO RING')),
          [],
        )
        assert(
          stops.some((stop) => /^ring a Android$/.test(stop)),
          'the switch',
        )
        assert(
          stops.some((stop) =>
            /^ring button Install 1\.0\.\d+ build/.test(stop),
          ),
          'an Install row',
        )
        assert(Number(calm) > 0, 'reduced motion')
      }
      await b.tap(
        phone
          ? '.m-tabbar__platter a[href="/devices"]'
          : '.m-sidebar a[href="/devices"]',
      )
      await b.visible(
        'Android and desktop apps can be downloaded without iOS device registration|Device registration is being configured',
      )
      await heading(b, 'Devices')
      await menu(b, phone, ['/apps', '/devices*', '/test-devices'])
      if (node === 'host' && phone)
        await b.shot('host-tester-devices-after.png')
      // Install apps opens on the remembered platform.
      await b.open('/apps')
      await b.visible('Choose an app to browse recent builds')
      await b.script(
        "if (location.search !== '?platform=android') throw new Error('Install apps opened ' + location.search)",
      )
      // Your account on both nodes.
      await b.open('/account')
      await b.visible('^Your account$')
      await menu(b, phone, ['/apps', '/devices', '/test-devices'])
      // To her, projects do not exist.
      await b.open('/projects')
      await b.visible('There is no such page')
      await heading(b, 'Not found')
      await menu(b, phone, ['/apps', '/devices', '/test-devices'])
    }
    for (const size of ['390x844', '1280x860']) {
      const phone = size === '390x844'
      const h = await browser(`mason-e3-tess-host-${size}`, host, size)
      try {
        await hostSignIn(h, 'tess', PASSWORDS.tess!, '/')
        await walk(h, 'host', phone)
      } finally {
        await h.close()
      }
      const m = await browser(`mason-e3-tess-master-${size}`, c.master, size)
      try {
        await masterSignIn(m, 'tess', PASSWORDS.tess!)
        await walk(m, 'master', phone)
      } finally {
        await m.close()
      }
    }
    // A developer's home on the master is Projects & apps; Install apps is one tap away.
    const d = await browser('mason-e3-dev-master', c.master, '1280x860')
    try {
      await masterSignIn(d, 'dev', PASSWORDS.dev!)
      await d.visible('their latest builds and runs')
      // The web app's sidebar, at /: Projects & apps is current.
      await d.script(
        `const items = [...document.querySelectorAll('.m-sidebar nav[aria-label="Destinations"] a')].map((a) => a.getAttribute('href') + (a.getAttribute('aria-current') === 'page' ? '*' : '')).join(); if (items !== ${JSON.stringify(['/projects*', '/artifacts', '/apps', '/devices', '/test-devices'].join())}) throw new Error('The sidebar is ' + items + ' on ' + location.pathname); if (location.pathname !== '/') throw new Error('Home is ' + location.pathname)`,
      )
      await d.shot('master-home-developer-after.png')
      await d.tap('.m-sidebar a[href="/apps"]')
      await d.visible('Choose an app to browse recent builds')
      await heading(d, 'Install apps')
      await menu(d, false, [
        '/projects',
        '/artifacts',
        '/apps*',
        '/devices',
        '/test-devices',
      ])
    } finally {
      await d.close()
    }
  })

  it('E2 the run page’s breadcrumbs are pills from Mason Master down to the run, and each one opens its level', async () => {
    const latest = runs['build-beta@develop']
    const b = await browser('mason-e2-paul', c.master, '1280x860')
    /** Runs a check until it passes, or fails with its last error after 15 s: the page may still be leaving. */
    const settled = async (check: string): Promise<void> => {
      const deadline = Date.now() + 15_000
      for (;;) {
        try {
          await b.script(check)
          return
        } catch (error) {
          if (Date.now() > deadline) throw error
          await new Promise((resolve) => setTimeout(resolve, 250))
        }
      }
    }
    /** Fails unless the page is at this path and query. */
    const at = async (where: string): Promise<void> => {
      await settled(
        `if (location.pathname + location.search !== ${JSON.stringify(where)}) throw new Error('The page is ' + location.pathname + location.search)`,
      )
    }
    /** Fails unless the trail is these levels after the node's pill, the last one current and not a link, the others links. */
    const trail = async (expected: string[]): Promise<void> => {
      await settled(
        `const items = [...document.querySelectorAll('.m-crumbs li')]; const got = items.map((li) => li.textContent.replace(/[\\uE000-\\uF8FF]/g, '') + (li.querySelector('[aria-current="page"]') ? '*' : '')).join(' › '); if (got !== ${JSON.stringify(expected.join(' › '))}) throw new Error('The breadcrumbs are ' + got); if (items.slice(0, -1).some((li) => li.querySelector('a[href]') == null)) throw new Error('A level is not a link'); if (items.at(-1).querySelector('a') != null) throw new Error('The page itself is a link')`,
      )
    }
    /** Taps the trail's link to this address. */
    const crumb = async (href: string): Promise<void> => {
      await b.tap(`.m-crumbs a[href="${href}"]`)
    }
    try {
      await masterSignIn(b, 'paul', PASSWORDS.paul!)
      await b.visible('^Backups$|^Projects & apps$|^Install apps$')
      // Runs and builds, then develop, then its latest run.
      await b.open('/projects/fixture/runs')
      await b.visible('The latest runs on every branch.')
      await b.tap(
        'nav[aria-label="Branches"] a[href="/projects/fixture/runs?branch=develop"]',
      )
      await b.visible('The latest runs on develop.')
      await at('/projects/fixture/runs?branch=develop')
      await trail([
        'Mason Master',
        'Projects & apps',
        'Fixture',
        'Runs and builds',
        'develop*',
      ])
      await b.tap('table.m-runs tbody tr:first-child a')
      await b.visible('History of develop')
      await at(`/runs/${latest.id}`)
      const run = `Run ${latest.number}`
      await trail([
        'Mason Master',
        'Projects & apps',
        'Fixture',
        'Runs and builds',
        'develop',
        `${run}*`,
      ])
      await b.shot('breadcrumb-run-after.png')
      // From the right back to the first: each level opens its page.
      await crumb('/projects/fixture/runs?branch=develop')
      await b.visible('The latest runs on develop.')
      await at('/projects/fixture/runs?branch=develop')
      await trail([
        'Mason Master',
        'Projects & apps',
        'Fixture',
        'Runs and builds',
        'develop*',
      ])
      await b.open(`/runs/${latest.id}`)
      await b.visible('History of develop')
      await crumb('/projects/fixture/runs')
      await b.visible('The latest runs on every branch.')
      await at('/projects/fixture/runs')
      await trail([
        'Mason Master',
        'Projects & apps',
        'Fixture',
        'Runs and builds*',
      ])
      await crumb('/projects/fixture')
      await b.visible('App IDs')
      await at('/projects/fixture')
      await trail(['Mason Master', 'Projects & apps', 'Fixture*'])
      await crumb('/projects')
      await b.visible('their latest builds and runs')
      await at('/projects')
      await trail(['Mason Master', 'Projects & apps*'])
      // The node's pill opens the master's home, Projects & apps again.
      await b.tap('.m-crumbs a.m-node-pill[href="/"]')
      await b.visible('their latest builds and runs')
      await at('/')
      await trail(['Mason Master', 'Projects & apps*'])
    } finally {
      await b.close()
    }
  })

  it('E7 a tester installs Alpha’s Android build and reads her devices on the master, through the host', async () => {
    const master = c.master.master!
    const db = master.database.db
    const alpha = Number(
      db.prepare('SELECT id FROM apps WHERE slug=?').get(ALPHA)!.id,
    )
    // A device the master registered for her: the host has it from the change feed.
    const now = Date.now()
    const device = Number(
      db
        .prepare(
          "INSERT INTO devices(udid,product,model,os_version,status,created_at,updated_at) VALUES(?,'iPhone14,5','iPhone 13','26.0','registered',?,?)",
        )
        .run('E'.repeat(39) + '7', now, now).lastInsertRowid,
    )
    db.prepare(
      'INSERT INTO account_devices(account_id,device_id,name,created_at) VALUES(?,?,?,?)',
    ).run(people.tess!, device, 'iPhone of Tess', now)
    master.database.change('device', device)
    master.database.change('account', people.tess!)
    await c.until(
      () =>
        host
          .host!.cache.db.prepare(
            'SELECT 1 FROM account_devices WHERE device_id=?',
          )
          .get(device),
      10_000,
      'her device on the host',
    )
    const b = await browser('mason-e7-tess', c.master, '1280x860')
    try {
      await masterSignIn(b, 'tess', PASSWORDS.tess!)
      // A tester's home on the master is Install apps, read from the host.
      await b.visible('Choose an app to browse recent builds')
      await b.tap(`a.m-list__row[href^="/apps/${alpha}?"]`)
      await b.visible('^Branches with builds for ')
      await b.tap(
        'nav[aria-label="Build platform"] a[href*="platform=android"]',
      )
      await b.visible('^Branches with builds for Android.$')
      await b.visible('^master$')
      await b.shot('master-install-apps.png')
      await b.tap('a.m-list__row[href*="/branches/"]')
      await b.visible('^Android builds · newest first$')
      // The row names the run that published it, read from the host's cache.
      await holds(
        b,
        `document.querySelector('main .m-catalog-build button.m-btn')?.getAttribute('aria-label')?.includes(${JSON.stringify(`· Run ${runs['build-alpha@master'].number}`)})`,
        'the Install label naming its run',
      )
      // An Android build installs by downloading its package: Install asks
      // the host for a grant and the browser downloads it from the master.
      await b.tap('main .m-catalog-build button.m-btn')
      await b.visible('^Downloading ')
      await b.open('/devices')
      await b.visible('^Your devices$')
      await b.visible('^iPhone of Tess$')
      await b.visible('Registered with Apple')
      await b.shot('master-devices-tester.png')
    } finally {
      await b.close()
    }
    // The download, through the master, with her master session.
    const log = 'master-install-relay.log'
    rmSync(path.join(artifacts!, log), { force: true })
    const base = origin(c.master)
    const parameters = (await (
      await pinnedFetch(
        base + '/api/v2/session/parameters',
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ identifier: 'tess' }),
        },
        c.master.web!.certificate!.pin,
      )
    ).json()) as Json
    const signedIn = await pinnedFetch(
      base + '/api/v2/session',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          identifier: 'tess',
          clientHash: await clientPasswordHash(PASSWORDS.tess!, parameters),
        }),
      },
      c.master.web!.certificate!.pin,
    )
    const { csrf } = (await signedIn.json()) as { csrf: string }
    const session = /^([^;]+)/.exec(signedIn.headers.get('set-cookie')!)![1]!
    const build = db
      .prepare(
        "SELECT id,file_key,digest,size FROM builds WHERE app_id=? AND platform='android' AND branch='master' AND state='ready' ORDER BY id DESC LIMIT 1",
      )
      .get(alpha) as Json
    const stored = await host.host!.objects.get(build.file_key)
    const hash = createHash('sha256')
    for await (const chunk of stored!.stream) hash.update(chunk as Buffer)
    const hostSha = hash.digest('hex')
    type Reply = Awaited<ReturnType<typeof pinnedFetch>>
    const curl = async (
      shown: string,
      route: string,
      init: {
        method?: string
        headers?: Record<string, string>
        body?: string
      },
      describe: (reply: Reply, body: Buffer) => string,
    ): Promise<{ reply: Reply; body: Buffer }> => {
      const reply = await pinnedFetch(
        base + route,
        {
          redirect: 'manual',
          ...init,
          // Only Install needs her session; a grant's URLs carry none.
          headers: {
            ...(route.startsWith('/install/') ? {} : { cookie: session }),
            ...init.headers,
          },
        },
        c.master.web!.certificate!.pin,
      )
      const body = Buffer.from(await reply.arrayBuffer())
      appendFileSync(
        path.join(artifacts!, log),
        `$ curl ${shown} ${base}${route.replace(/\/install\/[^/]+\//, '/install/<token>/')}\n${describe(reply, body)}\n\n`,
      )
      return { reply, body }
    }
    const header = (reply: Reply, name: string): string =>
      `${name}: ${reply.headers.get(name) ?? '(none)'}`
    const install = await curl(
      "-sS -b '__Host-mason-master=<tess>' -H 'X-Mason-CSRF: <csrf>' -X POST",
      `/api/v2/catalog/builds/${build.id}/install`,
      {
        method: 'POST',
        headers: { origin: base, 'x-mason-csrf': csrf },
      },
      (reply, body) =>
        `HTTP ${reply.status}\n${body.toString().replace(/\/install\/[^/]+\//, '/install/<token>/')}`,
    )
    assert.equal(install.reply.status, 200)
    const answer = JSON.parse(install.body.toString()) as {
      kind: string
      url: string
    }
    assert.equal(answer.kind, 'download')
    const artifact = answer.url
    assert.match(artifact, /^\/install\/[^/]+\/artifact$/)
    const full = await curl(
      '-sS -o alpha.apk -w "%{http_code}"',
      artifact,
      {},
      (reply, body) =>
        [
          `HTTP ${reply.status}`,
          header(reply, 'content-type'),
          header(reply, 'content-length'),
          header(reply, 'accept-ranges'),
          `$ shasum -a 256 alpha.apk`,
          `${sha(body)}  alpha.apk`,
          `host's file ${build.file_key}: ${hostSha}`,
          sha(body) === hostSha ? 'match' : 'MISMATCH',
        ].join('\n'),
    )
    assert.equal(full.reply.status, 200)
    assert.equal(sha(full.body), hostSha)
    assert.equal(hostSha, build.digest)
    const head = await curl(
      '-sS -I',
      artifact,
      { method: 'HEAD' },
      (reply, body) =>
        [
          `HTTP ${reply.status}`,
          header(reply, 'content-length'),
          header(reply, 'etag'),
          `body: ${body.length} bytes`,
        ].join('\n'),
    )
    assert.equal(head.reply.status, 200)
    assert.equal(head.body.length, 0)
    const range = await curl(
      "-sS -i -H 'Range: bytes=0-99'",
      artifact,
      { headers: { range: 'bytes=0-99' } },
      (reply, body) =>
        [
          `HTTP ${reply.status}`,
          header(reply, 'content-range'),
          header(reply, 'content-length'),
          `body: ${body.length} bytes`,
        ].join('\n'),
    )
    assert.equal(range.reply.status, 206)
    assert.equal(
      range.reply.headers.get('content-range'),
      `bytes 0-99/${build.size}`,
    )
    const beyond = await curl(
      `-sS -i -H 'Range: bytes=${build.size}-'`,
      artifact,
      { headers: { range: `bytes=${build.size}-` } },
      (reply) =>
        [`HTTP ${reply.status}`, header(reply, 'content-range')].join('\n'),
    )
    assert.equal(beyond.reply.status, 416)
    assert.equal(
      beyond.reply.headers.get('content-range'),
      `bytes */${build.size}`,
    )
  })

  it('E8 an app ID’s page lists only its runs, and a number set on the master shows read-only on the host', async () => {
    const page = `/projects/fixture/apps/${BETA}`
    // Above every number alpha's shared sequence issued today: YYMMDD then 90.
    const last = `${new Date().toISOString().slice(2, 10).replaceAll('-', '')}90`
    const b = await browser('mason-e8-paul', c.master, '1280x860')
    try {
      await masterSignIn(b, 'paul', PASSWORDS.paul!)
      await b.visible('^Backups$|^Projects & apps$|^Install apps$')
      await b.open(page)
      await b.visible(`^${BETA.replaceAll('.', '\\.')}$`)
      await b.visible('^Runs and builds$')
      // Only build-beta's runs, one per branch it ran on.
      await holds(
        b,
        "document.querySelectorAll('table.m-runs tbody tr').length === 2",
        'build-beta’s two runs',
      )
      await b.script(
        `const rows = [...document.querySelectorAll('table.m-runs tbody tr')].map((row) => row.querySelector('.m-t-headline').textContent); if (rows.length !== 2 || rows.some((text) => !text.includes('build-beta'))) throw new Error('The runs are ' + rows.join(' | '))`,
      )
      await b.script(
        `const ids = [...document.querySelectorAll('table.m-runs tbody tr')].map((row) => row.dataset.runId).sort().join(); if (ids !== ${JSON.stringify([runs['build-beta@master'].id, runs['build-beta@develop'].id].sort().join())}) throw new Error('The runs are ' + ids)`,
      )
      await b.shot('app-id-runs.png')
      await b.tap(`nav.m-tabs a[href="${page}/build-numbers"]`)
      await holds(
        b,
        `document.querySelector('[data-shared]')?.textContent === 'Shared with${ALPHA}'`,
        'shared with alpha',
      )
      await b.tap('.m-card__header button[aria-haspopup="dialog"]')
      await holds(
        b,
        'document.querySelector(\'form[name="seed"]\') != null',
        'the sheet',
      )
      await b.type('form[name="seed"] input[name="last"]', last)
      await b.shot('app-id-build-numbers.png')
      await b.tap('.m-formsheet__foot .m-btn--primary')
      // The sheet closes and the facts read again with the new number.
      await holds(
        b,
        `document.querySelector('form[name="seed"]') == null && document.querySelector('dl.m-kv')?.textContent.includes(${JSON.stringify(last)})`,
        'the new number',
      )
    } finally {
      await b.close()
    }
    await c.until(
      () =>
        (
          host
            .host!.cache.db.prepare(
              "SELECT details FROM projects WHERE slug='fixture'",
            )
            .get() as { details: string }
        ).details.includes(`"${last}"`),
      10_000,
      'the new number on the host',
    )
    const h = await browser('mason-e8-dev', host, '1280x860')
    try {
      await hostSignIn(h, 'dev', PASSWORDS.dev!, `${page}/build-numbers`)
      await holds(
        h,
        `document.querySelector('[data-shared]')?.textContent === 'Shared with${ALPHA}' && document.querySelector('dl.m-kv')?.textContent.includes(${JSON.stringify(last)})`,
        'the number on the host',
      )
      await h.gone('Set where it stands')
    } finally {
      await h.close()
    }
  })

  it('E16 an app ID’s Runs and builds and Build numbers have Request run on that app ID, and on Runs and builds on its branch; Install apps has none', async () => {
    const page = `/projects/fixture/apps/${BETA}`
    /** The sheet's App ID and Branch as it opens from the header, then closed again. */
    const sheetStart = async (b: Browser): Promise<string> => {
      await openRequestSheet(b)
      const start = await value(
        b,
        `[document.querySelector(${JSON.stringify(APP_FIELD)}).value, document.querySelector(${JSON.stringify(BRANCH_FIELD)}).value].join(' ')`,
      )
      return start
    }
    const b = await browser('mason-e16-paul', c.master, '1280x860')
    try {
      await masterSignIn(b, 'paul', PASSWORDS.paul!)
      await holds(b, "location.pathname !== '/sign-in'", 'signed in')
      // 1. Runs and builds: Request run on beta and the default branch.
      await b.open(page)
      assert.equal(await sheetStart(b), `${BETA} master`)
      await closeRequestSheet(b)
      // 2. On a branch: the sheet starts on it.
      await b.open(`${page}?branch=develop`)
      assert.equal(await sheetStart(b), `${BETA} develop`)
      await b.shot('app-page-request-run-after.png')
      await closeRequestSheet(b)
      // 5. A run requested here keeps beta: its page names it, and its own
      // Request run starts on it.
      await b.open(page)
      await openRequestSheet(b)
      await fill(b, WORKFLOW_FIELD, 'build-beta')
      await b.tap('.m-formsheet__foot .m-btn--primary')
      await holds(
        b,
        `location.pathname.startsWith('/runs/') && document.querySelector('.m-run__meta [data-app-id]')?.dataset.appId === ${JSON.stringify(BETA)}`,
        'the new run’s page, naming beta',
      )
      const id = (await value(b, 'location.pathname')).split('/').pop()!
      await b.script(
        "const button = [...document.querySelectorAll('.m-page__actions button')].find((e) => e.textContent.includes('Request run')); button.focus(); button.click()",
      )
      await holds(
        b,
        `document.querySelector(${JSON.stringify(APP_FIELD)})?.value === ${JSON.stringify(BETA)}`,
        'the run page’s Request run on beta',
      )
      await closeRequestSheet(b)
      const run = await finished(id)
      assert.equal(run.appId, BETA)
      // 4. Install apps has no Request run.
      await b.open('/apps')
      await holds(
        b,
        "document.querySelector('h1')?.textContent === 'Install apps'",
        'Install apps',
      )
      assert.equal(
        await value(
          b,
          "[...document.querySelectorAll('button')].some((e) => e.textContent.includes('Request run'))",
        ),
        'false',
      )
    } finally {
      await b.close()
    }

    // 2. At 560×900, from the header's first paint until Request run is
    // enabled: it is there in every frame, and the tabs never move.
    const narrow = await browser('mason-e16-narrow', c.master, '560x900')
    try {
      await masterSignIn(narrow, 'paul', PASSWORDS.paul!)
      await holds(narrow, "location.pathname !== '/sign-in'", 'signed in')
      // From Projects & apps, which does not read the project, the app's
      // page is opened in place, so its first frame is sampled.
      await narrow.open('/projects')
      await holds(
        narrow,
        "document.querySelector('h1') != null",
        'Projects & apps',
      )
      const frames = await sampleFrames(
        narrow,
        `const h = document.querySelector('h1')
         const button = document.querySelector(${JSON.stringify(HEADER_REQUEST)})
         const tab = document.querySelector(${JSON.stringify(`nav.m-tabs a[href="${page}"]`)})
         const line = document.querySelector('.m-page span.m-row.m-arrive')
         return {
           page: h?.textContent === ${JSON.stringify(BETA)},
           request: button != null,
           disabled: button == null ? null : button.disabled,
           tabTop: tab == null ? -1 : Math.round(tab.getBoundingClientRect().top * 10) / 10,
           nameOpacity: line == null ? null : Math.round(Number(getComputedStyle(line).opacity) * 100) / 100,
         }`,
        2500,
        // The project's read is held 600 ms, as a slow master would (the API
        // client reads every body through Response.text), so the frames show
        // Request run disabled before it lands.
        `const text = Response.prototype.text; Response.prototype.text = async function () { if (this.url.endsWith('/overview')) await new Promise((resolve) => setTimeout(resolve, 600)); return await text.call(this) }; history.pushState(null, '', ${JSON.stringify(page)}); dispatchEvent(new PopStateEvent('popstate'))`,
      )
      const header = frames.filter((frame) => frame.page === true)
      const untilEnabled = header.slice(
        0,
        header.findIndex((frame) => frame.disabled === false) + 1,
      )
      // The heading's name line, drawn hidden at its height until the app
      // ID is read, fades in (.m-arrive) rather than appearing in one frame.
      const named = frames.findIndex((frame) => frame.nameOpacity != null)
      const nameGap =
        named > 0 ? Number(frames[named]!.t) - Number(frames[named - 1]!.t) : 0
      writeFileSync(
        path.join(artifacts!, 'app-page-request-run-narrow.log'),
        [
          frameTable(
            `E16 step 2: ${page} opened in place from /projects at 560x900, its project read held 600 ms by the page script; each frame from the header's first paint until Request run is enabled`,
            untilEnabled,
          ),
          `Request run in every frame: ${untilEnabled.every((frame) => frame.request === true)}; disabled in ${untilEnabled.filter((frame) => frame.disabled === true).length}, enabled in the last: ${untilEnabled.at(-1)?.disabled === false}`,
          `Runs and builds tab's top: ${[...new Set(untilEnabled.map((frame) => frame.tabTop))].join(', ')}`,
          `Name line: first drawn at ${named < 0 ? 'never' : `${String(frames[named]!.t)} ms, opacity ${String(frames[named]!.nameOpacity)}, ${nameGap} ms after the frame before`}; opacity in the last frame ${String(frames.at(-1)?.nameOpacity)}`,
          '',
        ].join('\n'),
      )
      // The first sample is taken on Projects & apps, before the page opens.
      assert(named > 0, 'the name line is drawn after the first sample')
      // At frame rate (≤34 ms between samples) its first frame is mid-fade.
      if (nameGap <= 34)
        assert(
          Number(frames[named]!.nameOpacity) < 1,
          'the name line fades in, not in one frame',
        )
      assert.equal(frames.at(-1)!.nameOpacity, 1, 'the name line settles')
      assert(untilEnabled.length >= 2, 'Request run was enabled')
      assert.equal(untilEnabled[0]!.disabled, true, 'disabled at first paint')
      assert(
        untilEnabled.every((frame) => frame.request === true),
        'Request run in every frame',
      )
      assert.equal(
        new Set(untilEnabled.map((frame) => frame.tabTop)).size,
        1,
        'the tabs never move',
      )
    } finally {
      await narrow.close()
    }

    // 3. Build numbers, at 1440×900: Request run on beta and master.
    const wide = await browser('mason-e16-wide', c.master, '1440x900', {
      scale: 2,
    })
    try {
      await masterSignIn(wide, 'paul', PASSWORDS.paul!)
      await holds(wide, "location.pathname !== '/sign-in'", 'signed in')
      await wide.open(`${page}/build-numbers`)
      await holds(
        wide,
        `document.querySelector(${JSON.stringify(`${HEADER_REQUEST}:not([disabled])`)}) != null && document.querySelector('[data-shared]') != null`,
        'Build numbers with Request run',
      )
      await wide.shot('app-id-build-numbers-after.png')
      assert.equal(await sheetStart(wide), `${BETA} master`)
      await closeRequestSheet(wide)
    } finally {
      await wide.close()
    }

    // 4. A tester has no Request run.
    const t = await browser('mason-e16-tess', c.master, '1280x860')
    try {
      await masterSignIn(t, 'tess', PASSWORDS.tess!)
      await holds(t, "location.pathname !== '/sign-in'", 'signed in')
      await t.open(page)
      await holds(t, "document.querySelector('h1') != null", 'the page')
      await new Promise((resolve) => setTimeout(resolve, 1000))
      assert.equal(
        await value(
          t,
          "[...document.querySelectorAll('button')].some((e) => e.textContent.includes('Request run'))",
        ),
        'false',
      )
    } finally {
      await t.close()
    }
  })

  it('E10 the App IDs table starts every row’s platform chips at one left edge under its header, a chip’s gap apart, and each row links to its app ID page', async () => {
    const log = 'app-ids-card-alignment.log'
    rmSync(path.join(artifacts!, log), { force: true })
    // Each App IDs row: its link, the left edge of its Platforms cell and of
    // each chip, and the gaps between adjacent chips, in CSS pixels.
    const measure = `return JSON.stringify({ head: document.querySelector('table.m-appids thead th:nth-child(2)').getBoundingClientRect().left, rows: [...document.querySelectorAll('table.m-appids tbody tr')].map((row) => { const link = row.querySelector('a.m-appids__link'); const chips = [...row.querySelectorAll('.m-appids__platforms .m-chip')].map((chip) => chip.getBoundingClientRect()); return { id: link.textContent, href: link.getAttribute('href'), cell: row.querySelector('td:nth-child(2)').getBoundingClientRect().left, lefts: chips.map((box) => box.left), gaps: chips.slice(1).map((box, i) => box.left - chips[i].right) } }) })`
    const b = await browser('mason-e10-paul', c.master, '1280x860')
    try {
      await masterSignIn(b, 'paul', PASSWORDS.paul!)
      await b.visible('^Backups$|^Projects & apps$|^Install apps$')
      await b.open('/projects/fixture')
      await b.visible('App IDs')
      await b.visible(`^${BETA.replaceAll('.', '\\.')}$`)
      // Mason's evalBrowserScript answers with the script's return value as a string.
      const reply = (await b.script(measure)) as { data?: unknown }
      assert.equal(typeof reply.data, 'string', JSON.stringify(reply))
      const measured = JSON.parse(reply.data as string) as {
        head: number
        rows: Array<{
          id: string
          href: string
          cell: number
          lefts: number[]
          gaps: number[]
        }>
      }
      writeFileSync(
        path.join(artifacts!, log),
        [
          `$ device.command('evalBrowserScript', { script }) on ${origin(c.master)}/projects/fixture at 1280x860, where script is:`,
          measure,
          '',
          `Platforms column header left: ${measured.head}px`,
          ...measured.rows.map(
            (row) =>
              `${row.id} → ${row.href}\n  Platforms cell left: ${row.cell}px\n  chip lefts: ${row.lefts.map((left) => `${left}px`).join(', ')}\n  gaps between adjacent chips: ${row.gaps.length === 0 ? '(one chip)' : row.gaps.map((gap) => `${gap}px`).join(', ')}`,
          ),
          '',
          `first chips' left edges: ${[...new Set(measured.rows.map((row) => row.lefts[0]))].join(', ')}px (${new Set(measured.rows.map((row) => row.lefts[0])).size === 1 ? 'one edge' : 'NOT ALIGNED'}); largest gap: ${Math.max(...measured.rows.flatMap((row) => row.gaps))}px`,
          '',
        ].join('\n'),
      )
      assert.deepEqual(
        measured.rows.map((row) => [row.id, row.href, row.lefts.length]),
        [
          [ALPHA, `/projects/fixture/apps/${ALPHA}`, 2],
          [BETA, `/projects/fixture/apps/${BETA}`, 1],
        ],
      )
      // One left edge for the Platforms column, header included, whatever the app ID's length.
      const first = measured.rows[0]!.lefts[0]!
      for (const row of measured.rows) {
        assert.equal(row.cell, measured.head, row.id)
        assert.equal(row.lefts[0], first, row.id)
        assert(row.lefts[0]! > row.cell, row.id)
        for (const gap of row.gaps) assert(gap >= 0 && gap <= 12, `${gap}px`)
      }
      await b.shot('app-ids-card-after.png')
      // The keyboard: from the top, Tab walks the skip link, the shell and
      // the Overview in visual order, each stop with a visible focus ring;
      // Reduce Motion calms the sheets and the editor.
      const stops: string[] = []
      await b.script('document.activeElement?.blur(); window.scrollTo(0, 0)')
      for (let n = 0; n < 40; n++) {
        await b.command('pressKey', { key: 'Tab' })
        stops.push(
          await value(
            b,
            "(() => { const e = document.activeElement; const s = getComputedStyle(e); const ring = (s.outlineStyle !== 'none' && parseFloat(s.outlineWidth) >= 2) || s.boxShadow !== 'none'; return (ring ? 'ring ' : 'NO RING ') + e.tagName.toLowerCase() + ' ' + (e.getAttribute('aria-label') || e.textContent || '').replace(/[\\uE000-\\uF8FF]/g, '').replace(/\\s+/g, ' ').trim().slice(0, 60) })()",
          ),
        )
      }
      const calm = await value(
        b,
        "[...document.styleSheets].flatMap((sheet) => [...sheet.cssRules]).filter((rule) => rule.media?.mediaText.includes('prefers-reduced-motion')).map((rule) => rule.cssText).filter((text) => text.includes('m-formsheet') && text.includes('m-editor')).length",
      )
      writeFileSync(
        path.join(artifacts!, 'project-tab-order.log'),
        `$ Tab ×40 on ${origin(c.master)}/projects/fixture at 1280x860\n${stops.map((stop, n) => `${n + 1}. ${stop}`).join('\n')}\n$ reduced-motion rules covering the sheets and the editor: ${calm}\n`,
      )
      assert.match(stops[0]!, /^ring a Skip to content$/)
      assert.deepEqual(
        stops.filter(
          (stop) =>
            stop.startsWith('NO RING') && !stop.startsWith('NO RING body'),
        ),
        [],
        stops.join('\n'),
      )
      assert(
        stops.some((stop) => stop.includes(`a ${ALPHA}`)),
        stops.join('\n'),
      )
      assert(Number(calm) >= 1, calm)
      // The app ID opens its page.
      await b.tap(
        `table.m-appids a.m-appids__link[href="/projects/fixture/apps/${ALPHA}"]`,
      )
      await b.visible('^Shared with|^Runs and builds$')
      await b.script(
        `if (location.pathname !== ${JSON.stringify(`/projects/fixture/apps/${ALPHA}`)}) throw new Error('The row opened ' + location.pathname)`,
      )
    } finally {
      await b.close()
    }
  })

  it('E9 on Projects & apps the card’s title opens the project, alpha’s app ID its page, and a build chip its run', async () => {
    const alphaPage = `/projects/fixture/apps/${ALPHA}`
    const b = await browser('mason-e9-paul', c.master, '1280x860')
    /** Fails unless the page is at this path. */
    const at = async (where: string): Promise<void> => {
      await b.script(
        `if (location.pathname !== ${JSON.stringify(where)}) throw new Error('The page is ' + location.pathname)`,
      )
    }
    /**
     * Clicks with the mouse at the middle of the element `css` names,
     * after checking the link hit there is `href`: the click lands on what
     * a person's would.
     */
    const click = async (css: string, href: string): Promise<void> => {
      const reply = (await b.script(
        `const target = document.querySelector(${JSON.stringify(css)}); target.scrollIntoView({ block: 'center' }); const box = target.getBoundingClientRect(); const x = Math.round(box.left + box.width / 2); const y = Math.round(box.top + box.height / 2); const hit = document.elementFromPoint(x, y)?.closest('a')?.getAttribute('href'); if (hit !== ${JSON.stringify(href)}) throw new Error('At ' + x + ',' + y + ' the link is ' + hit); return JSON.stringify({ x, y })`,
      )) as { data?: unknown }
      const point = JSON.parse(String(reply.data)) as { x: number; y: number }
      await b.command('tapOnPoint', point)
    }
    const back = async (): Promise<void> => {
      await b.script('history.back()')
      await b.visible('their latest builds and runs')
      await at('/projects')
      // Loaded, and grown to its height: until then its lower rows are clipped.
      await holds(
        b,
        "document.querySelector('#project-fixture') != null && document.getAnimations().every((a) => a.playState !== 'running' || a.timeline !== document.timeline || a.effect.getComputedTiming().endTime === Infinity)",
        'the page at rest',
      )
    }
    try {
      await masterSignIn(b, 'paul', PASSWORDS.paul!)
      await b.visible('^Backups$|^Projects & apps$|^Install apps$')
      await b.open('/projects')
      await b.visible('their latest builds and runs')
      await b.visible(`^${BETA.replaceAll('.', '\\.')}$`)
      // The keyboard: from the top, Tab walks the skip link, the shell and
      // the page in visual order, each stop with a visible focus ring.
      const stops: string[] = []
      await b.script('document.activeElement?.blur(); window.scrollTo(0, 0)')
      for (let n = 0; n < 40; n++) {
        await b.command('pressKey', { key: 'Tab' })
        const reply = (await b.script(
          "const e = document.activeElement; const s = getComputedStyle(e); const ring = s.outlineStyle !== 'none' && parseFloat(s.outlineWidth) >= 2 || s.boxShadow !== 'none'; return (ring ? 'ring ' : 'NO RING ') + e.tagName.toLowerCase() + ' ' + (e.getAttribute('aria-label') || e.textContent || e.getAttribute('placeholder') || '').replace(/[\\uE000-\\uF8FF]/g, '').replace(/\\s+/g, ' ').trim().slice(0, 60)",
        )) as { data?: unknown }
        stops.push(String(reply.data))
      }
      writeFileSync(
        path.join(artifacts!, 'dashboard-tab-order.log'),
        `$ Tab ×40 on ${origin(c.master)}/projects at 1280x860\n${stops.map((stop, n) => `${n + 1}. ${stop}`).join('\n')}\n`,
      )
      assert.match(stops[0]!, /^ring a Skip to content$/)
      assert.deepEqual(
        // Past the last stop focus leaves the page (the body), then wraps.
        stops.filter(
          (stop) =>
            stop.startsWith('NO RING') && !stop.startsWith('NO RING body'),
        ),
        [],
      )
      const place = (pattern: RegExp): number =>
        stops.findIndex((stop) => pattern.test(stop))
      assert(place(/All \d/) > 0, stops.join('\n'))
      assert(place(/All \d/) < place(/Filter app IDs/), stops.join('\n'))
      assert(
        place(/Filter app IDs/) < place(/Fixture\s*Default branch/),
        stops.join('\n'),
      )
      // Alpha's row: a chip per branch it built, newest first, each opening its run.
      const alphaRow = `#project-fixture .m-approw:has(a[href="${alphaPage}"])`
      await b.script(
        `const row = document.querySelector(${JSON.stringify(alphaRow)}); const chips = [...row.querySelectorAll('a.m-runchip:not(.m-runchip--more)')].map((chip) => chip.getAttribute('href') + ' ' + chip.querySelector('.m-runchip__branch').textContent).join(); if (chips !== ${JSON.stringify(
          [
            `/runs/${runs['build-alpha@develop'].id} develop`,
            `/runs/${runs['build-alpha@master'].id} master`,
          ].join(),
        )}) throw new Error('The chips are ' + chips)`,
      )
      await b.shot('projects-card-after.png')
      // The card's title: the project (the node's own page, a full load).
      await click('#project-fixture header h2', '/projects/fixture')
      await b.visible('App IDs')
      await at('/projects/fixture')
      await back()
      // Alpha's app ID: its page.
      await click(`${alphaRow} a.m-approw__id`, alphaPage)
      await b.visible('^Runs and builds$')
      await at(alphaPage)
      await back()
      // A build chip in alpha's row: its run.
      const run = runs['build-alpha@master']
      await click(
        `${alphaRow} a.m-runchip[href="/runs/${run.id}"]`,
        `/runs/${run.id}`,
      )
      await b.visible('History of master')
      await at(`/runs/${run.id}`)
    } finally {
      await b.close()
    }
  })

  it('E11 a developer on the host scrolls a 100,000-line log drawn a window at a time, follows it live over the link, goes to its end with the round button, and reads it again once the run is finished', async () => {
    const master = c.master.master!
    rmSync(STREAM_GATE, { force: true })
    const created = await c.api('POST', '/api/v2/runs', {
      project: 'fixture',
      branch: 'develop',
      workflow: 'stream',
    })
    assert.equal(created.status, 202, created.text)
    const id = String(created.json.id)
    await c.until(
      () => {
        const file = master.scheduler.logFile(id, 'stream')
        return (
          existsSync(file) && readFileSync(file, 'utf8').includes('waiting 3')
        )
      },
      120_000,
      'the stream stage logging',
    )
    await c.until(
      () =>
        host.host!.cache.db.prepare('SELECT 1 FROM jobs WHERE id=?').get(id),
      10_000,
      'the run on the host',
    )
    const h = await browser('mason-e11-dev', host, '1280x860')
    // The web app's log viewer: a scrolling body, its round button to the
    // end, and the lines in view, each numbered.
    const pre = "document.querySelector('.m-log__body')"
    const button = "document.querySelector('.m-log__end')"
    const rows = "[...document.querySelectorAll('.m-log__line')]"
    /** The highest line number drawn. */
    const last = `Math.max(0, ...${rows}.map((l) => Number(l.dataset.line)))`
    /** A drawn line's text. */
    const lineText = "(l) => l.querySelector('.m-log__t').textContent"
    /** Whether a line with this text is drawn. */
    const drawn = (text: string): string =>
      `${rows}.map(${lineText}).includes(${JSON.stringify(text)})`
    /** No more than a window of lines is in the page. */
    const windowed = `(${rows}.length > 0 && ${rows}.length < 1500)`
    const atEnd = `(${pre}.scrollHeight - ${pre}.scrollTop - ${pre}.clientHeight < 2)`
    const scrollTo = async (fraction: number): Promise<void> => {
      await h.script(
        `${pre}.scrollTop = (${pre}.scrollHeight - ${pre}.clientHeight) * ${fraction}; ${pre}.dispatchEvent(new Event('scroll'))`,
      )
    }
    /** Waits until the page's condition holds, or fails saying what did not. */
    const holds = async (condition: string, what: string): Promise<void> => {
      const deadline = Date.now() + 20_000
      for (;;) {
        try {
          await h.script(
            `if (!(${condition})) throw new Error(${JSON.stringify(what)} + ': ' + ${rows}.length + ' rows, last ' + ${last})`,
          )
          return
        } catch (error) {
          if (Date.now() > deadline) throw error
          await new Promise((resolve) => setTimeout(resolve, 300))
        }
      }
    }
    /** Waits for lines numbered past those drawn now. */
    const more = async (what: string, also = 'true'): Promise<void> => {
      await h.script(`window.__last = ${last}`)
      await holds(`${last} > window.__last + 2 && ${also}`, what)
    }
    try {
      await hostSignIn(h, 'dev', PASSWORDS.dev!, `/runs/${id}?stage=stream`)
      // The running stage opens at its end, its new lines live from the
      // master over the host's link, with only a window of lines drawn and
      // no button while it follows.
      await holds(
        `${rows}.map(${lineText}).some((t) => /^waiting \\d+$/.test(t)) && ${windowed}`,
        'the live log',
      )
      await more('new lines', `${atEnd} && ${button}.hidden && ${windowed}`)
      // Scrolled to its top, the lines there are asked for over the link.
      await scrollTo(0)
      await holds(`${drawn('stream line 1')} && ${windowed}`, 'the top')
      await holds(`!${button}.hidden`, 'the button shown')
      await h.script(
        "document.querySelector('.m-log').scrollIntoView({ block: 'end' })",
      )
      await h.shot('host-live-log-button.png')
      // Halfway down: the middle of the log, still a window.
      await scrollTo(0.5)
      await holds(
        `${rows}.map(${lineText}).some((t) => /^stream line [4-5]\\d{4}$/.test(t)) && ${windowed}`,
        'the middle',
      )
      // The button goes to the end and follows again, then hides.
      await h.tap('.m-log__end')
      await more('lines while following', `${atEnd} && ${button}.hidden`)
      // Wrapped lines are measured, and the log still scrolls to its top.
      await h.tap('.m-log [data-wrap]')
      await scrollTo(0)
      await holds(drawn('stream line 1'), 'the top, wrapped')
      await h.tap('.m-log [data-wrap]')
      // The run ends: its log is asked for a window at a time, through the host.
      writeFileSync(STREAM_GATE, '')
      await c.until(
        () =>
          (
            host
              .host!.cache.db.prepare('SELECT status FROM jobs WHERE id=?')
              .get(id) as { status: string } | undefined
          )?.status === 'succeeded',
        60_000,
        'the run finished on the host',
      )
      await h.open(`/runs/${id}?stage=stream`)
      // A finished log opens at its start, with the button to its end.
      await holds(`${drawn('stream line 1')} && ${windowed}`, 'the start')
      await holds(`${pre}.scrollTop === 0 && !${button}.hidden`, 'the button')
      await h.script(
        "document.querySelector('.m-log').scrollIntoView({ block: 'end' })",
      )
      await h.shot('host-finished-log.png')
      await h.tap('.m-log__end')
      await holds(
        `${atEnd} && ${button}.hidden && ${drawn('stream done')} && ${windowed}`,
        'the end of the log',
      )
      // So is the whole run's, its stages one after another.
      await h.open(`/runs/${id}`)
      await holds(windowed, 'the whole run log')
      await h.tap('.m-log__end')
      await holds(drawn('stream done'), 'the whole run log’s end')
    } finally {
      await h.close()
      rmSync(STREAM_GATE, { force: true })
    }
    // The master's own page draws a window too, from its first chunk.
    const m = await browser('mason-e11-master', c.master, '1280x860')
    /** Waits until the master's page holds, or fails saying what did not. */
    const shows = async (condition: string, what: string): Promise<void> => {
      const deadline = Date.now() + 20_000
      for (;;) {
        try {
          await m.script(
            `if (!(${condition})) throw new Error(${JSON.stringify(what)})`,
          )
          return
        } catch (error) {
          if (Date.now() > deadline) throw error
          await new Promise((resolve) => setTimeout(resolve, 300))
        }
      }
    }
    try {
      await masterSignIn(m, 'paul', PASSWORDS.paul!)
      await shows("location.pathname !== '/sign-in'", 'signed in')
      await m.open(`/runs/${id}?stage=stream`)
      await shows(`${drawn('stream line 1')} && ${windowed}`, 'the start')
      await m.script(
        `${pre}.scrollTop = ${pre}.scrollHeight; ${pre}.dispatchEvent(new Event('scroll'))`,
      )
      await shows(`${drawn('stream done')} && ${windowed}`, 'the end')
    } finally {
      await m.close()
    }
  })

  it('N2 Appearance moves Dark → Light → Match system from the account menu, applies before the first paint, and persists across reloads', async () => {
    const log = 'appearance.log'
    const b = await browser('mason-n2', c.master, '1440x900')
    const note = (line: string): void =>
      appendFileSync(path.join(artifacts!, log), `${line}\n`)
    writeFileSync(path.join(artifacts!, log), '')
    /** The theme on <html>, what storage holds, the page's canvas colour. */
    const theme = async (): Promise<string> =>
      String(
        await value(
          b,
          "[document.documentElement.dataset.theme, localStorage.getItem('mason-appearance'), getComputedStyle(document.body).backgroundColor].join(' | ')",
        ),
      )
    /** theme-boot.js ran, parser-blocking in <head>, before the first paint. */
    const beforePaint = async (): Promise<void> => {
      const order = String(
        await value(
          b,
          "[...document.head.children].filter((e) => e.matches('script[src], link[rel=stylesheet]')).map((e) => (e.src || e.href).replace(location.origin, '') + (e.async || e.defer || e.type === 'module' ? ' (deferred)' : '')).join(', ')",
        ),
      )
      note(`head order: ${order}`)
      assert.match(
        order,
        /^\/assets\/web\/theme-boot\.js, \/assets\/web\/app-[^,]+\.css, \/assets\/web\/app-[^ ]+\.js \(deferred\)$/,
      )
      const timing = (await value(
        b,
        "JSON.stringify((() => { const boot = performance.getEntriesByType('resource').find((e) => e.name.endsWith('/theme-boot.js')); const paint = performance.getEntriesByType('paint')[0]; return { boot: boot && boot.responseEnd, paint: paint && paint.startTime } })())",
      ).then((text) => JSON.parse(text))) as { boot?: number; paint?: number }
      note(
        `theme-boot.js loaded at ${timing.boot?.toFixed(1)} ms, first paint at ${timing.paint?.toFixed(1)} ms`,
      )
      assert(timing.boot != null && timing.paint != null)
      assert(timing.boot < timing.paint, JSON.stringify(timing))
    }
    try {
      await masterSignIn(b, 'paul', PASSWORDS.paul!)
      await holds(b, "location.pathname !== '/sign-in'", 'signed in')
      await b.open('/_web/projects')
      await holds(
        b,
        "document.querySelector('h1')?.textContent === 'Projects & apps'",
        'the shell',
      )
      const dark = await theme()
      note(`$ open /_web/projects\n  ${dark}`)
      assert.match(dark, /^dark \| {2}\| /)
      await b.tap('button[aria-label="Your account"]')
      await holds(
        b,
        "document.querySelector('[role=menu]') != null",
        'the account menu',
      )
      await b.command('tapOn', { text: 'Light' })
      await holds(
        b,
        "document.documentElement.dataset.theme === 'light'",
        'the light theme',
      )
      const light = await theme()
      note(`$ account menu → Appearance → Light\n  ${light}`)
      assert.match(light, /^light \| light \| /)
      assert.notEqual(light.split(' | ')[2], dark.split(' | ')[2])
      await b.open('/_web/projects')
      await holds(
        b,
        "document.querySelector('h1')?.textContent === 'Projects & apps'",
        'the reload',
      )
      const reloaded = await theme()
      note(`$ reload\n  ${reloaded}`)
      assert.equal(reloaded, light)
      await beforePaint()
      await b.shot('appearance-light.png')
      await b.tap('button[aria-label="Your account"]')
      await holds(
        b,
        "document.querySelector('[role=menu]') != null",
        'the account menu',
      )
      await b.command('tapOn', { text: 'Match system' })
      await holds(
        b,
        "localStorage.getItem('mason-appearance') === 'system'",
        'Match system',
      )
      const system = String(
        await value(
          b,
          "matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark'",
        ),
      )
      await b.open('/_web/projects')
      await holds(
        b,
        "document.querySelector('h1')?.textContent === 'Projects & apps'",
        'the reload',
      )
      const matched = await theme()
      note(
        `$ account menu → Appearance → Match system; reload (the system is ${system})\n  ${matched}`,
      )
      assert.match(matched, new RegExp(`^${system} \\| system \\| `))
    } finally {
      await b.close()
    }
  })

  it('N3 ⌘K finds a run by its number and by its commit, and Enter opens it', async () => {
    const master = c.master.master!
    const run = runs['build-beta@develop']
    const sha = String(
      (
        master.database.db
          .prepare('SELECT commit_sha FROM jobs WHERE id=?')
          .get(run.id) as { commit_sha: string }
      ).commit_sha,
    )
    const log = 'palette.log'
    writeFileSync(path.join(artifacts!, log), '')
    const note = (line: string): void =>
      appendFileSync(path.join(artifacts!, log), `${line}\n`)
    const b = await browser('mason-n3', c.master, '1440x900')
    /** The palette's options, as the viewer reads them. */
    const options = async (): Promise<string> =>
      String(
        await value(
          b,
          "[...document.querySelectorAll('[role=option]')].map((o) => (o.getAttribute('aria-selected') === 'true' ? '> ' : '  ') + o.querySelector('.m-list__main').innerText.replace(/\\n/g, ' · ')).join('\\n')",
        ),
      )
    try {
      await masterSignIn(b, 'paul', PASSWORDS.paul!)
      await holds(b, "location.pathname !== '/sign-in'", 'signed in')
      await b.open('/_web/projects')
      await holds(
        b,
        "document.querySelector('h1')?.textContent === 'Projects & apps'",
        'the shell',
      )
      // By its number: ⌘K, the number, Enter.
      await b.command('pressKey', { key: 'Meta+k' })
      await holds(
        b,
        "document.activeElement?.getAttribute('role') === 'combobox'",
        'the palette',
      )
      await b.command('inputText', { text: `#${run.number}` })
      await holds(
        b,
        `[...document.querySelectorAll('[role=option]')].some((o) => o.textContent.includes('Run ${run.number}'))`,
        'the run by number',
      )
      note(`$ ⌘K, type #${run.number}\n${await options()}`)
      const byNumber = String(
        await value(
          b,
          "document.getElementById(document.activeElement.getAttribute('aria-activedescendant')).textContent",
        ),
      )
      assert.match(byNumber, new RegExp(`Run ${run.number}\\b`))
      await b.command('pressKey', { key: 'Enter' })
      await holds(
        b,
        `location.pathname === '/_web/runs/${run.id}' && document.activeElement?.tagName === 'H1'`,
        'the run page',
      )
      note(
        `$ Enter\n  → ${String(await value(b, 'location.pathname'))}, focus on the h1 "${String(await value(b, 'document.activeElement.textContent'))}"`,
      )
      // By its commit: ⌘K, the SHA's first 8, Enter.
      await b.command('pressKey', { key: 'Meta+k' })
      await holds(
        b,
        "document.activeElement?.getAttribute('role') === 'combobox'",
        'the palette',
      )
      await b.command('inputText', { text: sha.slice(0, 8) })
      await holds(
        b,
        `[...document.querySelectorAll('[role=group][aria-label=Commits] [role=option]')].length > 0`,
        'the commit',
      )
      note(`$ ⌘K, type ${sha.slice(0, 8)}\n${await options()}`)
      await b.shot('palette-run.png')
      await b.command('pressKey', { key: 'Enter' })
      await holds(
        b,
        "location.pathname.startsWith('/_web/runs/') && document.querySelector('dialog') == null",
        'the run from its commit',
      )
      const opened = String(await value(b, 'location.pathname'))
      note(`$ Enter\n  → ${opened}`)
      const commitOf = (
        master.database.db
          .prepare('SELECT commit_sha FROM jobs WHERE id=?')
          .get(decodeURIComponent(opened.replace('/_web/runs/', ''))) as {
          commit_sha: string
        }
      ).commit_sha
      assert.equal(commitOf, sha)
    } finally {
      await b.close()
    }
  })

  it('N4 an administrator requests a run from the run page’s sheet, follows it live to its approval, approves it, and cancels another after the confirm; a refusal shows its whole error with focus, and the approval’s box grows in and collapses', async () => {
    const master = c.master.master!
    const log = 'run-actions.log'
    writeFileSync(path.join(artifacts!, log), '')
    const note = (line: string): void =>
      appendFileSync(path.join(artifacts!, log), `${line}\n`)
    const b = await browser('mason-n4', c.master, '1440x900')
    /** What went wrong with a refusal or a motion, told together at the end, or with the error that ends the case: each is looked at whatever the one before did. */
    const wrong: string[] = []
    const check = (looks: () => void): void => {
      try {
        looks()
      } catch (error) {
        wrong.push((error as Error).message)
      }
    }
    const others: Browser[] = []
    /** Another browser, closed at the end. */
    const another = async (
      name: string,
      node: RunningNode,
      size: string,
    ): Promise<Browser> => {
      const opened = await browser(name, node, size)
      others.push(opened)
      return opened
    }
    const scheduler = master.scheduler as unknown as Record<string, unknown>
    /** The master refuses the next request or approval, in the scheduler's own words. */
    const refuseNext = (
      method: 'request' | 'approve',
      sentence: string,
    ): void => {
      scheduler[method] = (): never => {
        delete scheduler[method]
        throw new RunRefused(sentence)
      }
    }
    /** Focuses a control as the keyboard would leave it, without scrolling, and presses Enter. */
    const enter = async (on: Browser, css: string): Promise<void> => {
      await on.script(
        `document.querySelector(${JSON.stringify(css)}).focus({ preventScroll: true })`,
      )
      await on.command('pressKey', { key: 'Enter' })
    }
    /** Waits until a refusal shows and has stopped growing and scrolling. */
    const refusalSettled = async (
      on: Browser,
      scope: string,
      sentence: string,
    ): Promise<void> => {
      // It has begun to grow and to scroll by then.
      await new Promise((resolve) => setTimeout(resolve, 800))
      await holds(
        on,
        `(() => { const e = document.querySelector(${JSON.stringify(`${scope} .m-field__error[role="alert"]`)}); if (e == null || !e.textContent.includes(${JSON.stringify(sentence)})) return false; const r = e.getBoundingClientRect(); const at = [r.top, r.height, e.closest('.m-grow').getBoundingClientRect().height].join(); const was = window.masonAt; window.masonAt = at; return at === was })()`,
        `"${sentence}" settled`,
      )
    }
    /**
     * Checks a refusal: its error has focus, and its box, with 4 px round it
     * for the ring, lies inside what clips it and between `top` and
     * `bottom`, page expressions of the edges of what can be seen.
     */
    const refusalSeen = async (
      on: Browser,
      what: string,
      sentence: string,
      top: string,
      bottom: string,
      ring: boolean,
    ): Promise<void> => {
      const seen = JSON.parse(
        await value(
          on,
          `(() => { const e = document.activeElement; const r = e.getBoundingClientRect(); const c = (e.closest('.m-grow__clip') ?? e).getBoundingClientRect(); const px = (n) => Math.round(n * 10) / 10; return JSON.stringify({ focused: e.matches('.m-field__error') ? e.querySelector('span:last-child').textContent : e.tagName + ' ' + e.className, ring: e.matches(':focus-visible'), top: px(r.top), bottom: px(r.bottom), clipTop: px(c.top), clipBottom: px(c.bottom), seenTop: px(${top}), seenBottom: px(${bottom}) }) })()`,
        ),
      ) as Json
      note(`  ${what}: ${JSON.stringify(seen)}`)
      check(() => assert.equal(seen.focused, sentence, `${what}: the focus`))
      if (ring)
        check(() => assert(seen.ring, `${what}: the error shows no focus ring`))
      for (const [edge, limits] of [
        ['top', [seen.clipTop, seen.seenTop]],
        ['bottom', [-seen.clipBottom, -seen.seenBottom]],
      ] as const)
        check(() => {
          const at = edge === 'top' ? seen.top - 4 : -(seen.bottom + 4)
          assert(
            at >= Math.max(...limits) - 0.5,
            `${what}: the error's ${edge} is cut off: ${JSON.stringify(seen)}`,
          )
        })
    }
    /** Reads a distance, a page expression, in every frame until `watched`. */
    const watch = async (on: Browser, distance: string): Promise<void> => {
      await on.script(
        `const t0 = performance.now(); const state = { list: [], done: false }; window.masonWatch = state; const read = () => { state.list.push({ t: Math.round(performance.now() - t0), distance: Math.round((${distance}) * 10) / 10 }); if (!state.done) requestAnimationFrame(read) }; read()`,
      )
    }
    /** The frames of a motion, from a few before its first change to a few after its last, kept in the frame table. */
    const watched = async (on: Browser, title: string): Promise<number[]> => {
      // The motion is over well within this.
      await new Promise((resolve) => setTimeout(resolve, 800))
      const all = JSON.parse(
        await value(
          on,
          '(window.masonWatch.done = true, JSON.stringify(window.masonWatch.list))',
        ),
      ) as Array<{ t: number; distance: number }>
      const changes = all.flatMap((frame, n) =>
        n > 0 && frame.distance !== all[n - 1]!.distance ? [n] : [],
      )
      const frames = all.slice(
        Math.max(0, (changes[0] ?? 0) - 3),
        (changes.at(-1) ?? 0) + 4,
      )
      appendFileSync(path.join(artifacts!, table), frameTable(title, frames))
      return frames.map((frame) => frame.distance)
    }
    /** Checks that a distance grew smoothly, then shrank as smoothly to what it was. */
    const cameAndWent = (
      what: string,
      came: number[],
      went: number[],
    ): void => {
      check(() => movesSmoothly(came, `${what} coming`))
      check(() => assert(came.at(-1)! > came[0]!, `${what} takes no room`))
      check(() => movesSmoothly(went, `${what} going`))
      check(() =>
        assert(
          Math.abs(went.at(-1)! - came[0]!) < 1,
          `${what} leaves a gap: ${came[0]} → ${went.at(-1)}`,
        ),
      )
    }
    const table = 'approval-box-frames.log'
    writeFileSync(path.join(artifacts!, table), '')
    const BOX = '[data-approval="approve"]'
    const PIPELINE =
      'document.querySelector(\'section[aria-label="Pipeline"]\').getBoundingClientRect().top'
    const PAGE_DISTANCE = `${PIPELINE} + scrollY`
    const PANEL_DISTANCE =
      "document.querySelector('.m-stagepanel__steps').getBoundingClientRect().top - document.querySelector('.m-stagepanel .m-kv').getBoundingClientRect().bottom"
    const BUTTONS_DISTANCE = `${PIPELINE} - document.querySelector('${BOX} .m-btngroup').getBoundingClientRect().bottom`
    const status = (): Promise<string> =>
      value(b, "document.querySelector('[data-run-status]')?.dataset.runStatus")
    try {
      await masterSignIn(b, 'paul', PASSWORDS.paul!)
      await holds(b, "location.pathname !== '/sign-in'", 'signed in')
      const from = runs['build-alpha@master']
      await b.open(`/runs/${from.id}`)
      await holds(
        b,
        "document.querySelector('[data-run-status]') != null",
        'the run page',
      )
      // The keyboard: from the top, Tab walks the skip link, the shell and
      // the run page in visual order, each stop with a visible focus ring
      // (a graph bubble's ring is its disc's stroke).
      const stops: string[] = []
      await b.script('document.activeElement?.blur(); window.scrollTo(0, 0)')
      for (let n = 0; n < 45; n++) {
        await b.command('pressKey', { key: 'Tab' })
        stops.push(
          await value(
            b,
            "(() => { const e = document.activeElement; const s = getComputedStyle(e); const disc = e.classList?.contains('m-gbubble') ? getComputedStyle(e.querySelector('.m-gbubble__disc')).strokeWidth : ''; const ring = (s.outlineStyle !== 'none' && parseFloat(s.outlineWidth) >= 2) || s.boxShadow !== 'none' || disc === '3px'; return (ring ? 'ring ' : 'NO RING ') + e.tagName.toLowerCase() + ' ' + (e.getAttribute('aria-label') || e.textContent || e.getAttribute('placeholder') || '').replace(/[\\uE000-\\uF8FF]/g, '').replace(/\\s+/g, ' ').trim().slice(0, 60) })()",
          ),
        )
      }
      // Reduce Motion stops the running ring and the graph's fades.
      const calm = await value(
        b,
        "[...document.styleSheets].flatMap((sheet) => [...sheet.cssRules]).filter((rule) => rule.media?.mediaText.includes('prefers-reduced-motion')).map((rule) => rule.cssText).filter((text) => text.includes('m-gbubble__ring') || text.includes('m-dot--live')).length",
      )
      writeFileSync(
        path.join(artifacts!, 'run-tab-order.log'),
        `$ Tab ×45 on ${origin(c.master)}/runs/${from.id} at 1440x900\n${stops.map((stop, n) => `${n + 1}. ${stop}`).join('\n')}\n$ reduced-motion rules covering the graph ring and live dot: ${calm}\n`,
      )
      assert.match(stops[0]!, /^ring a Skip to content$/)
      assert.deepEqual(
        stops.filter(
          (stop) =>
            stop.startsWith('NO RING') && !stop.startsWith('NO RING body'),
        ),
        [],
        stops.join('\n'),
      )
      assert(Number(calm) >= 2, calm)
      // The sheet: master, the release workflow, its typed parameter.
      await b.tap('.m-page__actions button[aria-haspopup="dialog"]')
      await holds(
        b,
        'document.querySelector(\'form[name="request-run"]\') != null',
        'the sheet',
      )
      // A run made with no app ID requests again with the Masonfile deciding.
      assert.equal(
        await value(
          b,
          'document.querySelector(\'form[name="request-run"] select[name="app"]\').selectedOptions[0].textContent',
        ),
        'Masonfile decides',
      )
      await b.script(
        "const s = document.querySelector('form[name=\"request-run\"] select[name=\"workflow\"]'); if (![...s.options].some((o) => o.value === 'release')) throw new Error('The workflows are ' + [...s.options].map((o) => o.value)); Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(s, 'release'); s.dispatchEvent(new Event('change', { bubbles: true }))",
      )
      await holds(
        b,
        "document.body.textContent.includes('Parameters of release')",
        'the release’s parameters',
      )
      await b.shot('request-run-sheet.png')
      // A refused request, in a short narrow window whose sheet scrolls: the
      // error takes focus and shows whole, with its ring after a key press.
      const NO_RULE = 'No branch rule of fixture allows master'
      const REQUEST = '.m-formsheet__foot .m-btn--primary'
      const small = await another('mason-n4-small', c.master, '390x500')
      await masterSignIn(small, 'paul', PASSWORDS.paul!)
      await holds(small, "location.pathname !== '/sign-in'", 'signed in')
      await small.open(`/runs/${from.id}`)
      await openRequestSheet(small)
      await fill(small, WORKFLOW_FIELD, 'release')
      await holds(
        small,
        "document.body.textContent.includes('Parameters of release')",
        'the release’s parameters',
      )
      await holds(
        small,
        "(() => { const body = document.querySelector('.m-formsheet__body'); return body.scrollHeight > body.clientHeight })()",
        'a sheet that scrolls',
      )
      refuseNext('request', NO_RULE)
      await recorded(
        small,
        'request-refused-motion.webm',
        async () => {
          await enter(small, REQUEST)
          await refusalSettled(small, SHEET, NO_RULE)
        },
        'request-refused.png',
      )
      note('$ Request run at 390x500, refused')
      const sheetSeen = [
        "document.querySelector('.m-formsheet__head').getBoundingClientRect().bottom",
        "document.querySelector('.m-formsheet__foot').getBoundingClientRect().top",
      ] as const
      await refusalSeen(small, 'Request, Enter', NO_RULE, ...sheetSeen, true)
      // The same words again, pressed with the pointer.
      refuseNext('request', NO_RULE)
      await small.tap(REQUEST)
      await c.until(
        () => !Object.hasOwn(scheduler, 'request'),
        10_000,
        'the second refusal',
      )
      await refusalSettled(small, SHEET, NO_RULE)
      await refusalSeen(small, 'Request, tapped', NO_RULE, ...sheetSeen, false)
      // The approval waits until every page that shows it come is open.
      const passStage = scheduler.passStage as (
        job: Json,
        stage: Json,
        ...rest: unknown[]
      ) => unknown
      scheduler.passStage = (
        job: Json,
        stage: Json,
        ...rest: unknown[]
      ): unknown =>
        job.workflow === 'release' && stage.name === 'approve'
          ? undefined
          : passStage.call(master.scheduler, job, stage, ...rest)
      // Marks the page: a reload would lose it, so what follows is live.
      await b.script('window.__n4 = true')
      await b.tap('.m-formsheet__foot .m-btn--primary')
      await holds(
        b,
        `location.pathname.startsWith('/runs/') && location.pathname !== '/runs/${from.id}' && window.__n4 === true`,
        'the new run, in the same page',
      )
      const id = decodeURIComponent(
        String(await value(b, 'location.pathname')).replace('/runs/', ''),
      )
      const job = master.run(id) as Json
      assert.equal(job.workflow, 'release')
      assert.equal(job.appId, undefined, 'no app ID was sent')
      note(
        `$ Request run: master, release, channel testers\n  → /runs/${id} (Run ${job.number})`,
      )
      const SHOWN =
        'document.querySelector(\'.m-gbubble[data-stage="approve"]\') != null'
      await holds(b, `${SHOWN} && window.__n4 === true`, 'the stages, live')
      // The same run with the approval chosen: the stage panel draws its box.
      const panel = await another('mason-n4-panel', c.master, '1440x900')
      await masterSignIn(panel, 'paul', PASSWORDS.paul!)
      await holds(panel, "location.pathname !== '/sign-in'", 'signed in')
      await panel.open(`/runs/${id}?stage=approve`)
      await holds(
        panel,
        `${SHOWN} && document.querySelector('.m-stagepanel__steps') != null && document.querySelector('${BOX}') == null`,
        'the approval’s panel',
      )
      const boxShown = async (on: Browser): Promise<void> =>
        await holds(
          on,
          `document.querySelector('${BOX}') != null`,
          'the approval’s box',
        )
      let pageCame: number[] = []
      let panelCame: number[] = []
      await watch(panel, PANEL_DISTANCE)
      await recorded(b, 'approval-box-in.webm', async () => {
        await watch(b, PAGE_DISTANCE)
        delete scheduler.passStage
        master.scheduler.poke()
        await Promise.all([b, panel].map(boxShown))
        pageCame = await watched(b, 'The run page: the approval’s box comes')
        panelCame = await watched(
          panel,
          'The stage panel: the approval’s box comes',
        )
      })
      // Followed live to its approval: the status, the bubble, the box.
      await holds(
        b,
        "['running', 'awaiting_approval'].includes(document.querySelector('[data-run-status]')?.dataset.runStatus) && document.querySelector('.m-gbubble[data-stage=\"approve\"]')?.dataset.status === 'awaiting_approval' && document.querySelector('[data-approval=\"approve\"]') != null && window.__n4 === true",
        'the approval, live',
      )
      note(
        `  live: status ${await status()}, approve awaiting_approval, no reload`,
      )
      // A refused approval, in the short narrow window: the page scrolls to
      // show the error above the buttons.
      const NOT_WAITING = 'No approval is waiting there'
      await small.open(`/runs/${id}`)
      await boxShown(small)
      await small.type(`${BOX} input`, 'First release')
      const APPROVE = `${BOX} .m-btn--primary`
      await small.script(
        `const button = document.querySelector('${APPROVE}'); button.focus({ preventScroll: true }); window.scrollBy({ top: button.getBoundingClientRect().bottom + 8 - document.querySelector('.m-tabbar').getBoundingClientRect().top, behavior: 'instant' })`,
      )
      const scrolled = Number(await value(small, 'scrollY'))
      refuseNext('approve', NOT_WAITING)
      await recorded(
        small,
        'approval-refused-motion.webm',
        async () => {
          await enter(small, APPROVE)
          await refusalSettled(small, BOX, NOT_WAITING)
        },
        'approval-refused.png',
      )
      note('$ Approve at 390x500, refused')
      const scrolledTo = Number(await value(small, 'scrollY'))
      note(`  scrollY ${scrolled} → ${scrolledTo}`)
      check(() =>
        assert.notEqual(
          scrolledTo,
          scrolled,
          'Approve: the page did not scroll',
        ),
      )
      await refusalSeen(
        small,
        'Approve, Enter',
        NOT_WAITING,
        "document.querySelector('.m-topbar').getBoundingClientRect().bottom",
        "document.querySelector('.m-tabbar').getBoundingClientRect().top",
        true,
      )
      // The host, its link to the master down and back: the box says so
      // under its buttons, with no reload.
      const OFFLINE = `document.querySelector('${BOX}')?.textContent.includes('The master is unreachable') === true`
      const h = await another('mason-n4-host', host, '1440x900')
      await hostSignIn(h, 'paul', PASSWORDS.paul!, `/runs/${id}`)
      await boxShown(h)
      await h.script('window.__n4 = true')
      let lineCame: number[] = []
      await watch(h, BUTTONS_DISTANCE)
      await c.drop('host', 0, async () => {
        await holds(h, OFFLINE, 'the line for a master out of reach')
        lineCame = await watched(h, 'The offline line comes')
        await watch(h, BUTTONS_DISTANCE)
      })
      await holds(h, `!(${OFFLINE})`, 'the line gone')
      const lineWent = await watched(h, 'The offline line goes')
      assert.equal(await value(h, 'window.__n4'), 'true', 'no reload')
      cameAndWent('The offline line', lineCame, lineWent)
      await b.type('[data-approval="approve"] input', 'First release')
      await b.shot('run-approve.png')
      let pageWent: number[] = []
      let panelWent: number[] = []
      const boxGone = async (on: Browser): Promise<void> =>
        await holds(
          on,
          `document.querySelector('${BOX}') == null`,
          'the approval’s box gone',
        )
      await watch(panel, PANEL_DISTANCE)
      await recorded(b, 'approval-box-out.webm', async () => {
        await watch(b, PAGE_DISTANCE)
        await b.tap('[data-approval="approve"] .m-btn--primary')
        await Promise.all([b, panel].map(boxGone))
        pageWent = await watched(b, 'The run page: the approval’s box goes')
        panelWent = await watched(
          panel,
          'The stage panel: the approval’s box goes',
        )
      })
      cameAndWent('The run page’s box', pageCame, pageWent)
      cameAndWent('The stage panel’s box', panelCame, panelWent)
      await holds(
        b,
        "document.querySelector('[data-run-status]')?.dataset.runStatus === 'succeeded' && document.querySelector('[data-approval]') == null && window.__n4 === true",
        'the run finished after the approval, live',
      )
      const approved = master.database.db
        .prepare("SELECT status FROM job_stages WHERE job_id=? AND name='ship'")
        .get(id) as { status: string }
      assert.equal(approved.status, 'succeeded')
      note(
        `$ Approve (notes "First release")\n  live: status ${await status()}, ship ${approved.status}`,
      )
      // Another run, running: Cancel run asks first.
      rmSync(STREAM_GATE, { force: true })
      const other = await c.api('POST', '/api/v2/runs', {
        project: 'fixture',
        branch: 'develop',
        workflow: 'stream',
      })
      assert.equal(other.status, 202, other.text)
      await b.open(`/runs/${other.json.id}`)
      await holds(
        b,
        "document.querySelector('[data-run-status]')?.dataset.runStatus === 'running'",
        'the other run running',
      )
      await b.script('window.__n4 = true')
      await b.tap('.m-page__actions .m-btn--danger')
      await holds(
        b,
        "document.querySelector('[role=alertdialog]') != null",
        'the confirm',
      )
      await b.shot('run-cancel-confirm.png')
      await b.tap('[role=alertdialog] .m-btn--danger-filled')
      await holds(
        b,
        "document.querySelector('[data-run-status]')?.dataset.runStatus === 'cancelled' && window.__n4 === true",
        'the cancel, live',
      )
      assert.equal(
        (master.run(String(other.json.id)) as Json).status,
        'cancelled',
      )
      note(
        `$ Cancel run → confirm "Cancel run"\n  live: status ${await status()}`,
      )
    } catch (error) {
      if (error instanceof Error && wrong.length > 0)
        error.message += `\nWrong before that:\n${wrong.join('\n')}`
      throw error
    } finally {
      for (const method of ['request', 'approve', 'passStage'])
        delete scheduler[method]
      for (const other of others) await other.close()
      await b.close()
    }
    assert.deepEqual(wrong, [])
  })

  it('E19 the fixture’s build workflow builds BETA on develop', async () => {
    const log = 'fixture-build-develop.log'
    writeFileSync(path.join(artifacts!, log), '')
    const note = (line: string): void =>
      appendFileSync(path.join(artifacts!, log), `${line}\n`)
    const run = await buildOnDevelop()
    note(
      `build #${run.number} on develop: ${run.status}, appId ${run.appId ?? '(none: the Masonfile decides)'}`,
    )
    assert.equal(run.appId, undefined)
    // Beta's develop branch on Install apps lists the run's build.
    const beta = Number(
      c.master
        .master!.database.db.prepare('SELECT id FROM apps WHERE slug=?')
        .get(BETA)!.id,
    )
    // Install apps reads with a person's session: Paul's, on the master.
    const base = origin(c.master)
    const pin = c.master.web!.certificate!.pin
    const parameters = (await (
      await pinnedFetch(
        base + '/api/v2/session/parameters',
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ identifier: 'paul' }),
        },
        pin,
      )
    ).json()) as Json
    const signedIn = await pinnedFetch(
      base + '/api/v2/session',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          identifier: 'paul',
          clientHash: await clientPasswordHash(PASSWORDS.paul!, parameters),
        }),
      },
      pin,
    )
    assert.equal(signedIn.status, 200)
    const session = /^([^;]+)/.exec(signedIn.headers.get('set-cookie')!)![1]!
    const route = `/api/v2/catalog/apps/${beta}/branches/${encodeURIComponent(branchKey('develop'))}?platform=macos`
    const reply = await pinnedFetch(
      base + route,
      { headers: { cookie: session } },
      pin,
    )
    const text = await reply.text()
    note(
      `$ curl -sS -b '__Host-mason-master=<paul>' ${base}${route}\nHTTP ${reply.status}\n${text}`,
    )
    assert.equal(reply.status, 200, text)
    assert(
      ((JSON.parse(text) as Json).builds as Json[]).some(
        (build) => build.run === run.id,
      ),
      `no build of ${run.id} on Beta's develop: ${text}`,
    )
  })

  /** The Request run sheet's form and its fields. */
  const SHEET = 'form[name="request-run"]'
  const BRANCH_FIELD = `${SHEET} input[name="branch"]`
  const APP_FIELD = `${SHEET} select[name="app"]`
  const WORKFLOW_FIELD = `${SHEET} select[name="workflow"]`
  /** The branch names the open list shows, in order. */
  const LISTED =
    "[...document.querySelectorAll('.m-combo__list [role=option] .m-t-mono')].map((e) => e.textContent).join()"
  /** The open list's groups, in order, each with its branches. */
  const GROUPED =
    "[...document.querySelectorAll('.m-combo__list .m-palette__group')].map((g) => g.getAttribute('aria-label') + ': ' + [...g.querySelectorAll('[role=option] .m-t-mono')].map((e) => e.textContent).join(' ')).join(' | ')"
  /** The header's Request run. */
  const HEADER_REQUEST = '.m-page__actions button[aria-haspopup="dialog"]'

  /**
   * Records the browser's screen while `during` runs (the driver's CDP
   * screencast, an MP4) and keeps it in the artifacts as a WebM, and its
   * last frame as the PNG `last`: the window as it was scrolled then, where
   * a screenshot is of the whole page.
   */
  const recorded = async (
    b: Browser,
    file: string,
    during: () => Promise<void>,
    last?: string,
  ): Promise<void> => {
    const stem = file.replace(/\.webm$/, '')
    await b.command('startRecording', { path: `${stem}.mp4` })
    let saved: string | undefined
    try {
      await during()
    } finally {
      const stopped = (await b.command('stopRecording')) as {
        data?: { path?: string }
      }
      saved = stopped?.data?.path
    }
    const output = path.join(realpathSync(parent!), 'mason-output')
    const name = path.basename(saved ?? `${stem}.mp4`)
    const found = readdirSync(output, { recursive: true })
      .map(String)
      .filter((entry) => path.basename(entry) === name)
      .map((entry) => path.join(output, entry))
    assert(found.length > 0, `no recording ${name} under ${output}`)
    execFileSync('ffmpeg', [
      '-y',
      '-loglevel',
      'error',
      '-i',
      found[0]!,
      '-c:v',
      'libvpx-vp9',
      '-b:v',
      '0',
      '-crf',
      '36',
      '-an',
      path.join(artifacts!, file),
    ])
    if (last != null)
      execFileSync('ffmpeg', [
        '-y',
        '-loglevel',
        'error',
        '-sseof',
        '-1',
        '-i',
        found[0]!,
        '-update',
        '1',
        path.join(artifacts!, last),
      ])
  }

  /** Opens the header's Request run and waits for the modal sheet. */
  const openRequestSheet = async (b: Browser): Promise<void> => {
    await holds(
      b,
      `document.querySelector(${JSON.stringify(`${HEADER_REQUEST}:not([disabled])`)}) != null && document.querySelector('dialog .m-formsheet') == null`,
      'Request run in the header, the sheet closed',
    )
    await b.tap(HEADER_REQUEST)
    await holds(
      b,
      `document.querySelector(${JSON.stringify(SHEET)}) != null && document.querySelector('dialog:modal .m-formsheet') != null`,
      'the sheet',
    )
  }
  /** Sets the branch as typing would, then closes the list the typing opened. */
  const setBranch = async (b: Browser, text: string): Promise<void> => {
    await b.tap(BRANCH_FIELD)
    await fill(b, BRANCH_FIELD, text)
    await b.command('pressKey', { key: 'Escape' })
    await holds(
      b,
      "document.querySelector('.m-combo__list') == null",
      'the list closed',
    )
  }
  /** Presses Cancel, and Discard when the sheet asks, until it has gone. */
  const closeRequestSheet = async (b: Browser): Promise<void> => {
    await press(b, 'Cancel', '.m-formsheet__foot')
    await new Promise((resolve) => setTimeout(resolve, 400))
    if (
      (await value(b, "document.querySelector('.m-alert') != null")) === 'true'
    )
      await press(b, 'Discard', '.m-alert')
    await holds(
      b,
      "document.querySelector('dialog .m-formsheet') == null",
      'the sheet gone',
    )
  }
  /** A run's end, through the master. */
  const finished = async (id: string): Promise<Json> =>
    await c.until(
      () => {
        const run = c.master.master!.run(id) as Json
        return ['succeeded', 'failed', 'cancelled', 'unstable'].includes(
          run.status,
        )
          ? run
          : undefined
      },
      120_000,
      `run ${id}`,
    )
  let alphaOnFeature: Json | undefined
  /** `build` for alpha on feature/alpha: N12's run, or one requested through the API. */
  const buildAlphaOnFeature = async (): Promise<Json> => {
    if (alphaOnFeature != null) return alphaOnFeature
    const created = await c.api('POST', '/api/v2/runs', {
      project: 'fixture',
      branch: 'feature/alpha',
      workflow: 'build',
      appId: ALPHA,
    })
    assert.equal(created.status, 202, created.text)
    const run = await finished(String(created.json.id))
    assert.equal(
      run.status,
      'succeeded',
      c.master.master!.scheduler.logs(run.id),
    )
    alphaOnFeature = run
    runs['build@feature/alpha'] = run
    return run
  }

  /** Each frame of the list: shown, leaving, its look, its place and the input's. */
  const LIST_FRAME = `
    const list = document.querySelector('.m-combo__list')
    const input = document.querySelector(${JSON.stringify(BRANCH_FIELD)})
    const s = list && getComputedStyle(list)
    return {
      list: list != null,
      leaving: list ? list.hasAttribute('data-leaving') : null,
      // Under load a sample can miss the whole of a short fade; its running animation proves it.
      fading: list ? list.getAnimations().some((a) => a.playState === 'running' && a.animationName?.endsWith('-out')) : false,
      opacity: s ? Number(Number(s.opacity).toFixed(3)) : -1,
      transform: s ? s.transform : '',
      top: list ? Math.round(list.getBoundingClientRect().top * 10) / 10 : -1,
      inputBottom: Math.round(input.getBoundingClientRect().bottom * 10) / 10,
      toggle: getComputedStyle(document.querySelector('.m-combo__toggle .m-icon')).transform,
      value: input.value,
    }`
  /** Each frame of a leaving overlay, `window.masonDialog`: its state, its surface's and its scrim's looks, and where focus is. */
  const exitFrame = (surface: string, focus: string): string => `
    const d = window.masonDialog
    const s = d.querySelector(${JSON.stringify(surface)})
    const scrim = d.querySelector('.m-scrim')
    if (d.masonEnds == null) {
      // Each animationend inside the <dialog>: whose, and its opacity then.
      d.masonEnds = []
      d.addEventListener('animationend', (e) => {
        if (!e.animationName.endsWith('-out')) return
        const what = e.target.matches(${JSON.stringify(surface)}) ? 'surface' : e.target.matches('.m-scrim') ? 'scrim' : e.target.className
        d.masonEnds.push(what + '@' + Number(Number(getComputedStyle(e.target).opacity).toFixed(3)) + '/' + e.animationName)
      }, true)
    }
    const box = scrim && scrim.getBoundingClientRect()
    return {
      present: d.isConnected,
      popover: d.isConnected && d.matches(':popover-open'),
      modal: d.isConnected && d.matches(':modal'),
      inert: d.hasAttribute('inert'),
      surface: s && d.isConnected ? Number(Number(getComputedStyle(s).opacity).toFixed(3)) : -1,
      scrim: scrim && d.isConnected ? Number(Number(getComputedStyle(scrim).opacity).toFixed(3)) : -1,
      transform: s && d.isConnected ? getComputedStyle(s).transform : '',
      viewport: box != null && d.isConnected && Math.round(box.width) === document.documentElement.clientWidth && Math.round(box.height) === document.documentElement.clientHeight,
      focus: document.activeElement === ${focus},
      drawn: d.isConnected && d.checkVisibility(),
      ended: d.masonEnds.join(' '),
      surfaceAnim: s && d.isConnected ? s.getAnimations().map((a) => a.animationName + ':' + Math.round(a.effect.getComputedTiming().duration)).join(' ') : '',
      scrimAnim: scrim && d.isConnected ? scrim.getAnimations().map((a) => a.animationName + ':' + Math.round(a.effect.getComputedTiming().duration)).join(' ') : '',
    }`
  /** The frames of an overlay's exit, from the first after the press until it was removed. */
  const checkExit = (frames: Json[], what: string): Json[] => {
    // After hidePopover() and before React unmounts it, the closed <dialog> is
    // still present but not drawn.
    const leaving = frames.slice(1).filter((frame) => frame.drawn === true)
    assert(leaving.length >= 2, `${what}: ${leaving.length} frames of exit`)
    assert.equal(frames.at(-1)!.present, false, `${what} was removed`)
    for (const frame of leaving) {
      assert.equal(frame.popover, true, `${what} is a popover at ${frame.t} ms`)
      assert.equal(frame.modal, false, `${what} is not modal at ${frame.t} ms`)
      assert.equal(frame.inert, true, `${what} is inert at ${frame.t} ms`)
    }
    // Frames come ~100 ms apart on a loaded machine, so the last drawn one
    // may be mid-fade; the animationends say where each one finished, and
    // they fired before the first frame the <dialog> was no longer drawn.
    const gone = frames.find((frame, n) => n > 0 && frame.drawn !== true)!
    const ended = String(gone.ended).split(' ')
    for (const part of ['surface', 'scrim'] as const) {
      const end = ended.find((e) => e.startsWith(`${part}@`))
      const last = parseFloat(end?.slice(part.length + 1) ?? '')
      assert(
        end != null && last <= 0.05,
        `${what}’s ${part} finished at or below 0.05 before it was removed: ${gone.ended}`,
      )
      const values = [1, ...leaving.map((frame) => frame[part] as number), last]
      if (values.some((v) => v > 0.05 && v < 0.95))
        movesSmoothly(values, `${what}’s ${part} opacity`)
      else
        // No frame fell inside a short exit: it ran as an animation, not a snap.
        assert(
          leaving.some((frame) =>
            String(frame[`${part}Anim`])
              .split(' ')
              .some(
                (anim) =>
                  /^m-(pop|fade|sink)-out:/.test(anim) &&
                  Number(anim.split(':')[1]) >= 100,
              ),
          ),
          `${what}’s ${part} ran an exit animation: ${leaving.map((frame) => frame[`${part}Anim`]).join(' | ')}`,
        )
    }
    return leaving
  }

  it('N12 Request run chooses an app ID, then a branch from a combobox; the app ID reaches the Masonfile and a branch that does not build it fails at setup; the sheet and its Alert leave as they came, and a narrow sheet’s drag springs back', async () => {
    const master = c.master.master!
    const log = 'request-run-n12.log'
    writeFileSync(path.join(artifacts!, log), '')
    const note = (line: string): void =>
      appendFileSync(path.join(artifacts!, log), `${line}\n`)
    const b = await browser('mason-n12', c.master, '1440x900', { scale: 2 })
    try {
      await masterSignIn(b, 'paul', PASSWORDS.paul!)
      await holds(b, "location.pathname !== '/sign-in'", 'signed in')
      await b.open('/projects/fixture')
      // 1. App ID first, on the project's first app ID, above Branch.
      await openRequestSheet(b)
      const appField = `document.querySelector(${JSON.stringify(APP_FIELD)})`
      assert.equal(await value(b, `${appField}.value`), ALPHA)
      assert.equal(
        await value(
          b,
          `[...${appField}.options].map((o) => o.textContent).join('|')`,
        ),
        `Alpha — ${ALPHA}|Beta — ${BETA}|Masonfile decides`,
      )
      assert.equal(
        await value(
          b,
          `${appField}.getBoundingClientRect().bottom <= document.querySelector(${JSON.stringify(BRANCH_FIELD)}).getBoundingClientRect().top`,
        ),
        'true',
      )
      await fill(b, WORKFLOW_FIELD, 'build')
      await b.shot('request-run-sheet-after.png')
      note(
        `$ Request run on /projects/fixture: App ID ${ALPHA} (Alpha, the first), above Branch; Workflow build`,
      )

      const workflowBox = `(() => { const r = document.querySelector(${JSON.stringify(WORKFLOW_FIELD)}).closest('.m-field').getBoundingClientRect(); return [r.left, r.top, r.width, r.height].map(Math.round).join() })()`
      const comboSteps = async (checking: boolean): Promise<void> => {
        const smooth = checking ? movesSmoothly : (): void => undefined
        const check = (ok: boolean, message: string): void => {
          if (checking) assert(ok, message)
        }
        const log = (line: string): void => {
          if (checking) note(line)
        }
        // 7. The list opening from ▾, sampled: it pops in under the input and ▾ turns.
        await setBranch(b, '')
        const opening = await sampleFrames(
          b,
          LIST_FRAME,
          700,
          "document.querySelector('.m-combo__toggle').click()",
        )
        log(frameTable('N12 step 7: the list opening from ▾', opening))
        const shown = opening.filter((frame) => frame.list === true)
        check(shown.length > 3, 'the list was drawn')
        check(shown[0]!.opacity < 0.9, `it enters at ${shown[0]!.opacity}`)
        assert.equal(shown.at(-1)!.opacity, 1)
        // It pops in over --m-dur-fast (150 ms): drawn first below full opacity.
        check(
          shown.some((frame) => frame.opacity < 0.9) &&
            shown.some((frame) => frame.opacity === 1),
          'the list fades in',
        )
        check(
          Math.abs(shown.at(-1)!.top - (shown.at(-1)!.inputBottom + 4)) <= 1,
          'the list sits under the input',
        )
        assert.notEqual(shown.at(-1)!.toggle, 'none', '▾ turned')
        // ↓/↑ move the active option.
        await b.command('pressKey', { key: 'down' })
        await b.command('pressKey', { key: 'down' })
        await b.command('pressKey', { key: 'up' })
        await holds(
          b,
          "document.querySelector('.m-combo__list [role=option]')?.getAttribute('aria-selected') === 'true' && document.querySelector('input[name=branch]').getAttribute('aria-activedescendant') === document.querySelector('.m-combo__list [role=option]').id",
          '↓ ↓ ↑ back on the first option',
        )
        log(`$ ▾ lists ${await value(b, GROUPED)}`)
        await b.command('pressKey', { key: 'Escape' })
        await holds(
          b,
          "document.querySelector('.m-combo__list') == null",
          'closed',
        )
        // 2. Typing filters the list, which overlays the sheet without moving it.
        const before = await value(b, workflowBox)
        await b.command('inputText', { text: 'fea' })
        await holds(
          b,
          `${LISTED} === 'feature/beta,feature/alpha'`,
          'the feature branches, newest first',
        )
        const after = await value(b, workflowBox)
        log(
          `$ type "fea": ${await value(b, LISTED)}; Workflow's box ${before} before, ${after} with the list open`,
        )
        assert.equal(after, before)
        // 3. ↓ ↓ Enter picks feature/alpha; the list leaves, sampled.
        await startFrames(b, LIST_FRAME, 1500)
        await b.command('pressKey', { key: 'down' })
        await b.command('pressKey', { key: 'down' })
        await b.command('pressKey', { key: 'Enter' })
        const picking = await collectFrames(b)
        log(
          frameTable(
            'N12 step 3: ↓ ↓ Enter, the list leaving on the pick',
            picking,
          ),
        )
        await holds(
          b,
          `document.querySelector(${JSON.stringify(BRANCH_FIELD)}).value === 'feature/alpha' && document.querySelector('.m-combo__list') == null && document.querySelector('dialog:modal .m-formsheet') != null`,
          'feature/alpha picked, the list gone, the sheet open',
        )
        const leavingOnPick = picking.filter((frame) => frame.leaving === true)
        check(
          leavingOnPick.length >= 1,
          `the list left over ${leavingOnPick.length} frames`,
        )
        check(
          leavingOnPick.some(
            (frame) =>
              frame.opacity > 0.05 &&
              (frame.opacity < 0.99 || frame.fading === true),
          ),
          'the list faded out',
        )
        // Typed text kept on Esc; the list leaves, the sheet stays.
        await fill(b, BRANCH_FIELD, '')
        await b.command('inputText', { text: 'newthing' })
        await holds(
          b,
          "document.body.textContent.includes('Nothing matches.')",
          'Nothing matches.',
        )
        await startFrames(b, LIST_FRAME, 1000)
        await b.command('pressKey', { key: 'Escape' })
        const escaping = await collectFrames(b)
        log(frameTable('N12 step 3: Esc, the list leaving', escaping))
        await holds(
          b,
          `document.querySelector(${JSON.stringify(BRANCH_FIELD)}).value === 'newthing' && document.querySelector('.m-combo__list') == null && document.querySelector('dialog:modal .m-formsheet') != null`,
          'newthing kept, the list gone, the sheet open',
        )
        check(
          escaping.some(
            (frame) =>
              frame.leaving === true &&
              frame.opacity > 0.05 &&
              (frame.fading === true || frame.opacity < 0.99),
          ),
          'the list faded out on Esc',
        )
        // 8. The Parameters fieldset grows in for release and out for build.
        const PARAMS_FRAME = `
          const grow = document.querySelector(${JSON.stringify(`${SHEET} > .m-grow`)})
          return { height: Math.round(grow.getBoundingClientRect().height * 10) / 10, open: grow.hasAttribute('data-open') }`
        const setWorkflow = (name: string): string =>
          `const s = document.querySelector(${JSON.stringify(WORKFLOW_FIELD)}); Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(s, ${JSON.stringify(name)}); s.dispatchEvent(new Event('change', { bubbles: true }))`
        const growing = await sampleFrames(
          b,
          PARAMS_FRAME,
          800,
          setWorkflow('release'),
        )
        log(
          frameTable(
            'N12 step 8: build → release, the Parameters fieldset growing in',
            growing,
          ),
        )
        smooth(
          growing.map((frame) => frame.height as number),
          'the Parameters fieldset growing in',
        )
        const shrinking = await sampleFrames(
          b,
          PARAMS_FRAME,
          800,
          setWorkflow('build'),
        )
        log(
          frameTable(
            'N12 step 8: release → build, the Parameters fieldset shrinking out',
            shrinking,
          ),
        )
        smooth(
          shrinking.map((frame) => frame.height as number),
          'the Parameters fieldset shrinking out',
        )
      }
      // Sampled without a recording (a screencast slows the page's frames), then recorded.
      await comboSteps(true)
      await recorded(
        b,
        'branch-combobox-open.webm',
        async () => await comboSteps(false),
      )

      // 9. "Enter a branch." grows in under Branch, and out as a branch is typed.
      const errorSteps = async (checking: boolean): Promise<void> => {
        const smooth = checking ? movesSmoothly : (): void => undefined
        const log = (line: string): void => {
          if (checking) note(line)
        }
        await setBranch(b, '')
        const ERROR_FRAME = `
          const field = document.querySelector(${JSON.stringify(BRANCH_FIELD)}).closest('.m-field')
          const grow = field.querySelector(':scope > .m-grow:last-child')
          return {
            error: Math.round(grow.getBoundingClientRect().height * 10) / 10,
            workflowTop: Math.round(document.querySelector(${JSON.stringify(WORKFLOW_FIELD)}).getBoundingClientRect().top * 10) / 10,
          }`
        const growing = await sampleFrames(
          b,
          ERROR_FRAME,
          800,
          "document.querySelector('.m-formsheet__foot .m-btn--primary').click()",
        )
        log(
          frameTable(
            'N12 step 9: Request with no branch, "Enter a branch." growing in',
            growing,
          ),
        )
        await holds(
          b,
          "document.body.textContent.includes('Enter a branch.')",
          'Enter a branch.',
        )
        smooth(
          growing.map((frame) => frame.workflowTop as number),
          'Workflow moving down',
        )
        const shrinking = await sampleFrames(
          b,
          ERROR_FRAME,
          800,
          `const e = document.querySelector(${JSON.stringify(BRANCH_FIELD)}); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(e, 'f'); e.dispatchEvent(new Event('input', { bubbles: true }))`,
        )
        log(
          frameTable(
            'N12 step 9: a branch typed, "Enter a branch." shrinking out',
            shrinking,
          ),
        )
        smooth(
          shrinking.map((frame) => frame.workflowTop as number),
          'Workflow moving back up',
        )
        await b.command('pressKey', { key: 'Escape' })
      }
      // Sampled without a recording (a screencast slows the page's frames), then recorded.
      await errorSteps(true)
      await recorded(
        b,
        'request-run-error-grow.webm',
        async () => await errorSteps(false),
      )

      // 4. alpha, feature/alpha, build: the run succeeds and names its app ID.
      await setBranch(b, 'feature/alpha')
      await fill(b, APP_FIELD, ALPHA)
      await fill(b, WORKFLOW_FIELD, 'build')
      await b.script('window.__n12 = true')
      await b.tap('.m-formsheet__foot .m-btn--primary')
      await holds(
        b,
        "location.pathname.startsWith('/runs/') && window.__n12 === true",
        'the new run, in the same page',
      )
      const alphaId = decodeURIComponent(
        String(await value(b, 'location.pathname')).replace('/runs/', ''),
      )
      const alpha = await finished(alphaId)
      assert.equal(alpha.status, 'succeeded', master.scheduler.logs(alphaId))
      assert.equal(alpha.appId, ALPHA)
      await holds(
        b,
        `document.querySelector('.m-run__meta [data-app-id="${ALPHA}"]') != null`,
        'the run page naming its app ID',
      )
      alphaOnFeature = alpha
      runs['build@feature/alpha'] = alpha
      note(
        `$ Request run: ${ALPHA}, feature/alpha, build → /runs/${alphaId} (Run ${alpha.number}) ${alpha.status}; its page names ${ALPHA}`,
      )

      // 5. beta, feature/alpha, build: its own setup, which fails the check.
      await b.open('/projects/fixture')
      await openRequestSheet(b)
      await fill(b, APP_FIELD, BETA)
      await fill(b, WORKFLOW_FIELD, 'build')
      await setBranch(b, 'feature/alpha')
      await b.script('window.__n12 = true')
      await b.tap('.m-formsheet__foot .m-btn--primary')
      await holds(
        b,
        "location.pathname.startsWith('/runs/') && window.__n12 === true",
        'the beta run',
      )
      const betaId = decodeURIComponent(
        String(await value(b, 'location.pathname')).replace('/runs/', ''),
      )
      const beta = await finished(betaId)
      const reason = `build on feature/alpha does not build ${BETA}`
      assert.equal(beta.status, 'failed')
      const setupLog = master.scheduler.logs(betaId)
      assert(
        String(setupLog).includes(reason) ||
          String(beta.reason).includes(reason),
        `${beta.reason}\n${setupLog}`,
      )
      const keys = master.database.db
        .prepare('SELECT id, graph_key FROM jobs WHERE id IN (?,?)')
        .all(alphaId, betaId) as Array<{ id: string; graph_key: string | null }>
      const keyOf = (id: string): string | null =>
        keys.find((row) => row.id === id)?.graph_key ?? null
      assert.notEqual(keyOf(alphaId), null)
      assert.equal(keyOf(betaId), null, 'the failed run keeps no graph')
      await holds(
        b,
        `document.body.textContent.includes(${JSON.stringify(reason)})`,
        'the reason on the run page',
      )
      note(
        `$ Request run: ${BETA}, feature/alpha, build → /runs/${betaId} (Run ${beta.number}) ${beta.status}: ${reason}; graph keys: ${alphaId} ${keyOf(alphaId)}, ${betaId} ${keyOf(betaId)} (its own setup)`,
      )

      // 6. The same through the API, logged.
      const apiLog = path.join(artifacts!, 'app-run-request.log')
      const body = {
        project: 'fixture',
        branch: 'feature/alpha',
        workflow: 'build',
        appId: BETA,
      }
      const created = await c.api('POST', '/api/v2/runs', body)
      assert.equal(created.status, 202, created.text)
      assert.equal(created.json.appId, BETA)
      const viaApi = await finished(String(created.json.id))
      writeFileSync(
        apiLog,
        [
          `$ curl -X POST ${origin(c.master)}/api/v2/runs -H 'authorization: Bearer <admin key>' -H 'content-type: application/json' -d '${JSON.stringify(body)}'`,
          `HTTP ${created.status}`,
          JSON.stringify(created.json, null, 2),
          `$ curl ${origin(c.master)}/api/v2/runs/${created.json.id}  # once it ended`,
          JSON.stringify(
            {
              id: viaApi.id,
              number: viaApi.number,
              status: viaApi.status,
              appId: viaApi.appId,
              reason: viaApi.reason,
            },
            null,
            2,
          ),
          `# the setup's log:`,
          String(master.scheduler.logs(String(created.json.id)))
            .split('\n')
            .filter((line) => line.includes('does not build'))
            .join('\n'),
          `# the sheet's runs: ${ALPHA} on feature/alpha → ${alphaId} ${alpha.status}; ${BETA} on feature/alpha → ${betaId} ${beta.status}: ${reason}`,
          '',
        ].join('\n'),
      )
      assert.equal(viaApi.status, 'failed')

      // 10. Opened unchanged and cancelled: the sheet leaves as it came.
      await b.open('/projects/fixture')
      await holds(
        b,
        `document.querySelector(${JSON.stringify(`${HEADER_REQUEST}:not([disabled])`)}) != null`,
        'Request run',
      )
      const entering = await sampleFrames(
        b,
        `const d = document.querySelector('dialog .m-formsheet')?.closest('dialog')
         return d == null ? { present: false } : {
           present: true,
           modal: d.matches(':modal'),
           surface: Number(Number(getComputedStyle(d.querySelector('.m-formsheet')).opacity).toFixed(3)),
           scrim: Number(Number(getComputedStyle(d.querySelector('.m-scrim')).opacity).toFixed(3)),
         }`,
        700,
        // Focused first, as a pointer's click focuses it: the opener focus returns to.
        `const opener = document.querySelector(${JSON.stringify(HEADER_REQUEST)}); opener.focus(); opener.click()`,
      )
      const opened = entering.filter((frame) => frame.present === true)
      assert(
        opened.length >= 3 && opened[0]!.scrim < 0.6,
        `the scrim fades in from ${opened[0]?.scrim}`,
      )
      movesSmoothly(
        opened.map((frame) => frame.scrim as number),
        'the scrim fading in',
      )
      await holds(
        b,
        `document.querySelector(${JSON.stringify(SHEET)}) != null`,
        'the sheet',
      )
      await b.script(
        "window.masonDialog = document.querySelector('dialog .m-formsheet').closest('dialog')",
      )
      const exit = await sampleFrames(
        b,
        exitFrame(
          '.m-formsheet',
          `document.querySelector(${JSON.stringify(HEADER_REQUEST)})`,
        ),
        1200,
        "[...document.querySelectorAll('.m-formsheet__foot button')].find((e) => e.textContent.includes('Cancel')).click()",
      )
      note(frameTable('N12 step 10: the sheet leaving', exit))
      const leaving = checkExit(exit, 'the Request run sheet')
      assert(
        leaving.every((frame) => frame.focus === true),
        'focus back on Request run from the first frame',
      )
      assert(
        leaving.every((frame) => frame.viewport === true),
        'the scrim covers the viewport',
      )
      assert(
        leaving.some((frame) => /matrix\(0\.9/.test(String(frame.transform))),
        'the surface scales down',
      )
      writeFileSync(
        path.join(artifacts!, 'request-run-sheet-exit.log'),
        [
          frameTable(
            'N12 step 10: Request run opened from the header of /projects/fixture at 1440x900 (the scrim and surface entering)',
            entering,
          ),
          frameTable(
            'N12 step 10: Cancel on the unchanged sheet, until its <dialog> is removed',
            exit,
          ),
          `${leaving.length} frames of exit; surface ${leaving.map((f) => f.surface).join(' ')}; scrim ${leaving.map((f) => f.scrim).join(' ')}`,
          `every leaving frame: :popover-open ${leaving.every((f) => f.popover)}, not :modal ${leaving.every((f) => !f.modal)}, inert ${leaving.every((f) => f.inert)}, focus on Request run ${leaving.every((f) => f.focus)}, scrim box = viewport ${leaving.every((f) => f.viewport)}`,
          `last frame before removal: surface ${leaving.at(-1)!.surface}, scrim ${leaving.at(-1)!.scrim}`,
          `animationend before removal (opacity then): ${exit.at(-1)!.ended}`,
          '',
        ].join('\n'),
      )

      // 11. A changed sheet: Cancel asks, and Keep editing's Alert leaves over the modal sheet.
      await openRequestSheet(b)
      await setBranch(b, 'feature/beta')
      // Focused first, as a pointer's click focuses it: the Alert's opener.
      await b.script(
        "const cancel = [...document.querySelectorAll('.m-formsheet__foot button')].find((e) => e.textContent.includes('Cancel')); cancel.focus(); cancel.click()",
      )
      await holds(
        b,
        "document.querySelector('dialog:modal .m-alert') != null",
        'Discard your changes?',
      )
      await new Promise((resolve) => setTimeout(resolve, 400))
      await b.script(
        "window.masonDialog = document.querySelector('.m-alert').closest('dialog')",
      )
      const keep = await sampleFrames(
        b,
        exitFrame(
          '.m-alert',
          "[...document.querySelectorAll('.m-formsheet__foot button')].find((e) => e.textContent.includes('Cancel'))",
        ).replace(
          'return {',
          "const sheet = document.querySelector('.m-formsheet'); return { sheet: Number(Number(getComputedStyle(sheet).opacity).toFixed(3)), sheetModal: sheet.closest('dialog').matches(':modal'),",
        ),
        900,
        "[...document.querySelectorAll('.m-alert button')].find((e) => e.textContent.includes('Keep editing')).click()",
      )
      note(frameTable('N12 step 11: the Alert leaving', keep))
      const alertLeaving = checkExit(keep, 'the Alert')
      assert(
        keep.every((frame) => frame.sheet === 1 && frame.sheetModal === true),
        'the sheet stays, modal, at opacity 1',
      )
      assert.equal(keep.at(-1)!.focus, true, 'focus back on the sheet’s Cancel')
      writeFileSync(
        path.join(artifacts!, 'discard-alert-exit.log'),
        [
          frameTable(
            'N12 step 11: Keep editing on "Discard your changes?", until the Alert’s <dialog> is removed',
            keep,
          ),
          `${alertLeaving.length} frames of exit; alert ${alertLeaving.map((f) => f.surface).join(' ')}; its scrim ${alertLeaving.map((f) => f.scrim).join(' ')}`,
          `every leaving frame: the Alert :popover-open ${alertLeaving.every((f) => f.popover)}, not :modal ${alertLeaving.every((f) => !f.modal)}; the sheet :modal ${keep.every((f) => f.sheetModal)} at opacity 1 ${keep.every((f) => f.sheet === 1)}`,
          `last frame before removal: alert ${alertLeaving.at(-1)!.surface}, scrim ${alertLeaving.at(-1)!.scrim}; focus on the sheet's Cancel at the end ${keep.at(-1)!.focus}`,
          `animationend before removal (opacity then): ${keep.at(-1)!.ended}`,
          '',
        ].join('\n'),
      )
      await closeRequestSheet(b)
    } finally {
      await b.close()
    }

    // 12. A narrow bottom sheet: drags spring back, leave from their offset, and spring back under the Alert.
    const narrow = await browser('mason-n12-narrow', c.master, '390x844')
    const dragLog: string[] = []
    try {
      await masterSignIn(narrow, 'paul', PASSWORDS.paul!)
      await holds(narrow, "location.pathname !== '/sign-in'", 'signed in')
      await narrow.open('/projects/fixture')
      await openRequestSheet(narrow)
      const DRAG_FRAME = `
        const d = window.masonDialog
        const s = d.querySelector('.m-formsheet')
        const foot = d.querySelector('.m-formsheet__foot')
        return {
          present: d.isConnected,
          modal: d.isConnected && d.matches(':modal'),
          popover: d.isConnected && d.matches(':popover-open'),
          y: d.isConnected ? Math.round(new DOMMatrix(getComputedStyle(s).transform).m42 * 10) / 10 : -1,
          height: Math.round(s.getBoundingClientRect().height),
          scrim: d.isConnected ? Number(Number(getComputedStyle(d.querySelector('.m-scrim')).opacity).toFixed(3)) : -1,
          alert: document.querySelector('.m-alert') != null,
          footInView: foot != null && foot.getBoundingClientRect().bottom <= innerHeight,
          drawn: d.isConnected && d.checkVisibility(),
          ended: (d.masonEnds ?? []).join(' '),
        }`
      /** Drags the sheet's head down `distance` px, 10 px a frame, and samples from the release. */
      const drag = async (distance: number, ms: number): Promise<Json[]> => {
        await narrow.script(`
          const head = document.querySelector('.m-formsheet__head')
          window.masonDialog = head.closest('dialog')
          const dialog = window.masonDialog
          if (dialog.masonEnds == null) {
            dialog.masonEnds = []
            dialog.addEventListener('animationend', (e) => {
        if (!e.animationName.endsWith('-out')) return
              const what = e.target.matches('.m-formsheet') ? 'surface' : e.target.matches('.m-scrim') ? 'scrim' : e.target.className
              dialog.masonEnds.push(what + '@' + Number(Number(getComputedStyle(e.target).opacity).toFixed(3)) + '/' + e.animationName)
            }, true)
          }
          // A drag starts once the sheet has risen in: its entrance's transform would override the drag's.
          await Promise.all(document.querySelector('.m-formsheet').getAnimations().map((a) => a.finished))
          const r = head.getBoundingClientRect()
          const x = r.left + r.width / 2
          const y = r.top + r.height / 2
          const fire = (type, dy) => head.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y + dy, pointerId: 7, pointerType: 'touch', isPrimary: true }))
          const state = { list: [], done: false }
          window.masonSample = state
          fire('pointerdown', 0)
          let dy = 0
          const sample = () => {
            const t0 = performance.now()
            const read = () => {
              let frame
              try { frame = (() => { ${DRAG_FRAME} })() } catch (error) { frame = { error: String(error) } }
              frame.t = Math.round(performance.now() - t0)
              state.list.push(frame)
              if (performance.now() - t0 < ${ms}) requestAnimationFrame(read)
              else state.done = true
            }
            fire('pointerup', dy)
            read()
          }
          const move = () => {
            dy = Math.min(dy + 10, ${distance})
            fire('pointermove', dy)
            if (dy < ${distance}) requestAnimationFrame(move)
            else requestAnimationFrame(() => requestAnimationFrame(sample))
          }
          requestAnimationFrame(move)
        `)
        return await collectFrames(narrow)
      }
      // Short of DRAG_TO_CLOSE: it springs back, still modal.
      const short = await drag(40, 700)
      dragLog.push(
        frameTable(
          'N12 step 12: a 40 px drag released (short of DRAG_TO_CLOSE, 80 px)',
          short,
        ),
      )
      assert(Math.abs(short[0]!.y - 40) <= 4, `starts near 40: ${short[0]!.y}`)
      assert.equal(short.at(-1)!.y, 0)
      movesSmoothly(
        short.map((frame) => frame.y as number),
        'the short drag springing back',
      )
      assert(
        short.every((frame) => frame.modal === true),
        'still modal',
      )
      // Past it on the unchanged sheet: it leaves from where it was dragged.
      const past = await drag(120, 900)
      dragLog.push(
        frameTable(
          'N12 step 12: a 120 px drag released on the unchanged sheet',
          past,
        ),
      )
      // The closed <dialog> between hidePopover() and its unmount is not drawn.
      const sinking = past.filter((frame) => frame.drawn === true)
      assert(
        Math.abs(sinking[0]!.y - 120) <= 6,
        `starts near 120: ${sinking[0]!.y}`,
      )
      assert(
        sinking.every((frame) => frame.y > 0),
        'never back at 0',
      )
      movesSmoothly(
        sinking.map((frame) => frame.y as number),
        'the sheet sinking',
      )
      movesSmoothly(
        sinking.map((frame) => frame.scrim as number),
        'the scrim fading',
      )
      // Frames are sparse on a loaded machine: the scrim's animationend says
      // where it finished, before the first frame it was no longer drawn.
      const sunk = String(
        past.find((frame) => frame.drawn !== true)?.ended,
      ).match(/scrim@([\d.]+)/)
      assert(
        sunk != null && Number(sunk[1]) <= 0.05,
        `the scrim finished at ${sunk?.[1]}, before the sheet was removed`,
      )
      assert(
        sinking.at(-1)!.y > sinking[0]!.y + 100,
        `it sank: ${sinking.map((frame) => frame.y).join(' ')}`,
      )
      // Its last drawn frame may be mid-way; m-sink-out ends at translateY(100%).
      assert(
        String(past.at(-1)!.ended).includes('/m-sink-out'),
        `the surface finished m-sink-out: ${past.at(-1)!.ended}`,
      )
      assert.equal(past.at(-1)!.present, false, 'the sheet was removed')
      // Past it on a changed sheet: the Alert, and the sheet springs back under it.
      await openRequestSheet(narrow)
      await narrow.tap(BRANCH_FIELD)
      await narrow.command('inputText', { text: 'x' })
      // Esc must close the list, not a sheet whose tap came before it rose in.
      await holds(
        narrow,
        `document.querySelector(${JSON.stringify(BRANCH_FIELD)}).value.endsWith('x') && document.querySelector('.m-combo__list') != null`,
        'x typed, the list open',
      )
      await narrow.command('pressKey', { key: 'Escape' })
      await holds(
        narrow,
        "document.querySelector('.m-combo__list') == null",
        'the list closed',
      )
      const dirty = await drag(120, 900)
      dragLog.push(
        frameTable(
          'N12 step 12: a 120 px drag released on a changed sheet',
          dirty,
        ),
      )
      assert(
        dirty.some((frame) => frame.alert === true),
        'Discard your changes? opened',
      )
      assert(
        Math.abs(dirty[0]!.y - 120) <= 6,
        `starts near 120: ${dirty[0]!.y}`,
      )
      assert.equal(dirty.at(-1)!.y, 0)
      movesSmoothly(
        dirty.map((frame) => frame.y as number),
        'the changed sheet springing back',
      )
      assert(
        dirty.every((frame) => frame.modal === true),
        'the sheet stays modal',
      )
      await narrow.script(
        "window.masonAlert = document.querySelector('.m-alert').closest('dialog')",
      )
      const kept = await sampleFrames(
        narrow,
        DRAG_FRAME.replace(
          'return {',
          'return { alertPresent: window.masonAlert.isConnected,',
        ),
        900,
        "[...document.querySelectorAll('.m-alert button')].find((e) => e.textContent.includes('Keep editing')).click()",
      )
      dragLog.push(
        frameTable(
          'N12 step 12: Keep editing, until the Alert’s <dialog> is removed',
          kept,
        ),
      )
      assert(
        kept.every((frame) => frame.y === 0),
        'the sheet stays at 0',
      )
      assert.equal(kept.at(-1)!.alertPresent, false, 'the Alert was removed')
      assert.equal(kept.at(-1)!.footInView, true, 'the footer is on screen')
      const returnedRules = await value(
        narrow,
        "[...document.styleSheets].flatMap((sheet) => [...sheet.cssRules]).filter((rule) => rule.media?.mediaText.includes('prefers-reduced-motion')).flatMap((rule) => [...rule.cssRules]).filter((rule) => rule.selectorText?.includes('[data-returned]')).length",
      )
      dragLog.push(
        `$ reduced-motion rules covering [data-returned]: ${returnedRules}`,
      )
      assert(Number(returnedRules) >= 1, returnedRules)
      await closeRequestSheet(narrow)
    } finally {
      writeFileSync(
        path.join(artifacts!, 'narrow-sheet-drag.log'),
        `# 390x844, Request run from /projects/fixture's header; drags dispatched as PointerEvents on .m-formsheet__head, 10 px a frame\n${dragLog.join('\n')}\n`,
      )
      await narrow.close()
    }
  })

  it('N13 the branch list follows the setup’s map: built first, the others, then the unchecked; a branch the app ID is not built from warns', async () => {
    const master = c.master.master!
    // 1. The same history with --grep 'N13 ' alone and in the whole file.
    await buildOnDevelop()
    await buildAlphaOnFeature()
    const b = await browser('mason-n13', c.master, '1440x900')
    try {
      await masterSignIn(b, 'paul', PASSWORDS.paul!)
      await holds(b, "location.pathname !== '/sign-in'", 'signed in')
      await b.open('/projects/fixture')
      await openRequestSheet(b)
      await fill(b, WORKFLOW_FIELD, 'build')
      const showAll = async (): Promise<string> => {
        await b.script("document.querySelector('.m-combo__toggle').click()")
        await holds(
          b,
          "document.querySelector('.m-combo__list [role=option]') != null",
          'the list',
        )
        return await value(b, GROUPED)
      }
      // 2. beta: only develop, under Built.
      await fill(b, APP_FIELD, BETA)
      await holds(
        b,
        "document.querySelector('.m-combo__list') == null",
        'closed',
      )
      let grouped = await showAll()
      assert.equal(grouped, `Built ${BETA}: develop`)
      await b.shot('branch-combobox-beta.png')
      await b.command('pressKey', { key: 'Escape' })
      // 3. alpha: feature/alpha then master built; release then feature/beta; no develop.
      await fill(b, APP_FIELD, ALPHA)
      await holds(b, `${LISTED} === ''`, 'the list closed')
      // master warned under beta; that warning closes before Workflow is measured.
      await holds(
        b,
        "document.querySelector('.m-field__warning') == null && ![...document.querySelectorAll('.m-grow')].some((e) => e.getAnimations().some((a) => a.playState === 'running')) && !document.querySelector('.m-formsheet').getAnimations().some((a) => a.playState === 'running')",
        'beta’s warning closed',
      )
      const workflowTop = `Math.round(document.querySelector(${JSON.stringify(WORKFLOW_FIELD)}).getBoundingClientRect().top)`
      const top = await value(b, workflowTop)
      grouped = await showAll()
      assert.equal(
        grouped,
        `Built ${ALPHA}: feature/alpha master | Other branches: release feature/beta`,
      )
      assert.equal(
        await value(b, workflowTop),
        top,
        'the list leaves Workflow in place',
      )
      await b.shot('branch-combobox-alpha.png')
      await b.command('pressKey', { key: 'Escape' })
      // 4. feature/gamma, pushed: listed once a background refresh sees it, unchecked, last.
      const repo = c.repo('fixtures/fixture')
      repo.commit(
        { 'feature-gamma.txt': 'feature/gamma\n' },
        'feature/gamma',
        'Work on feature/gamma',
      )
      const route = (app: string): string =>
        `/api/v2/projects/fixture/branches?app=${encodeURIComponent(app)}&workflow=build`
      const deadline = Date.now() + 75_000
      let gamma: Json | undefined
      for (;;) {
        const read = await c.api('GET', route(ALPHA))
        gamma = (read.json?.branches as Json[] | undefined)?.find(
          (branch) => branch.name === 'feature/gamma',
        )
        if (gamma != null || Date.now() > deadline) break
        await new Promise((resolve) => setTimeout(resolve, 2000))
      }
      assert.equal(gamma?.group, 'unchecked')
      await closeRequestSheet(b)
      await openRequestSheet(b)
      await fill(b, WORKFLOW_FIELD, 'build')
      grouped = await showAll()
      assert.equal(
        grouped,
        `Built ${ALPHA}: feature/alpha master | Other branches: release feature/beta | Not checked yet: feature/gamma`,
      )
      await b.command('pressKey', { key: 'Escape' })
      // 5. develop with alpha: the warning grows in, Workflow moves down, the list follows the input.
      await recorded(b, 'branch-warning-grow.webm', async () => {
        await setBranch(b, '')
        const frames = await sampleFrames(
          b,
          `${LIST_FRAME.replace('return {', `const warning = document.querySelector('.m-field__warning')?.closest('.m-grow'); return { warning: warning ? Math.round(warning.getBoundingClientRect().height * 10) / 10 : 0, workflowTop: Math.round(document.querySelector(${JSON.stringify(WORKFLOW_FIELD)}).getBoundingClientRect().top * 10) / 10, nothing: document.body.textContent.includes('Nothing matches.'),`)}`,
          900,
          `const e = document.querySelector(${JSON.stringify(BRANCH_FIELD)}); e.focus(); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(e, 'develop'); e.dispatchEvent(new Event('input', { bubbles: true }))`,
        )
        writeFileSync(
          path.join(artifacts!, 'branch-warning-frames.log'),
          frameTable(
            'N13 step 5: develop typed with alpha, the warning growing in',
            frames,
          ),
        )
        await holds(
          b,
          `document.body.textContent.includes('develop does not build ${ALPHA}')`,
          'the warning',
        )
        movesSmoothly(
          frames.map((frame) => frame.workflowTop as number),
          'Workflow moving down',
        )
        const open = frames.filter(
          (frame) => frame.list === true && frame.leaving === false,
        )
        assert(
          open.length > 3 && open.every((frame) => frame.nothing === true),
          'the list stays open: Nothing matches.',
        )
        // A frame is sampled before the ResizeObserver places the list for it,
        // so its list sits where the frame before painted it, or already here.
        for (const frame of open) {
          const before = frames[frames.indexOf(frame) - 1]!
          assert(
            [frame, before].some(
              (input) => Math.abs(frame.top - (input.inputBottom + 4)) <= 1,
            ),
            `the list follows the input at ${frame.t} ms: ${frame.top} vs ${before.inputBottom} then ${frame.inputBottom}`,
          )
        }
        await b.command('pressKey', { key: 'Escape' })
      })
      await closeRequestSheet(b)
      // 6. The route, logged.
      const lines: string[] = []
      for (const app of [BETA, ALPHA]) {
        const read = await c.api('GET', route(app))
        lines.push(
          `$ curl ${origin(c.master)}${route(app)} -H 'authorization: Bearer <admin key>'`,
          `HTTP ${read.status}`,
          JSON.stringify(read.json, null, 2),
          '',
        )
      }
      writeFileSync(
        path.join(artifacts!, 'branches-by-app.log'),
        lines.join('\n'),
      )
      void master
    } finally {
      await b.close()
    }
  })

  it('N5 an administrator adds a secret value and a secret file, edits the file in the editor and deletes the value after the confirm; the host has no Secrets tab', async () => {
    const master = c.master.master!
    const log = 'secrets.log'
    writeFileSync(path.join(artifacts!, log), '')
    const note = (line: string): void =>
      appendFileSync(path.join(artifacts!, log), `${line}\n`)
    // Secrets are kept only once backups are: a bare repository here.
    const bare = path.join(root, 'backup.git')
    execFileSync('git', ['init', '-q', '--bare', bare])
    await master.settings.set(localOperator, 'backup', {
      repository: bare,
      branch: 'backups',
    })
    const stored = (name: string): { contents: string } | undefined =>
      master.database.db
        .prepare(
          "SELECT s.contents FROM project_secrets s JOIN projects p ON p.id=s.project_id WHERE p.slug='fixture' AND s.name=?",
        )
        .get(name) as { contents: string } | undefined
    const b = await browser('mason-n5', c.master, '1440x900')
    try {
      await masterSignIn(b, 'paul', PASSWORDS.paul!)
      await holds(b, "location.pathname !== '/sign-in'", 'signed in')
      await b.open('/projects/fixture/secrets')
      await holds(
        b,
        "document.querySelector('.m-secrets__add') != null && !document.querySelector('.m-secrets__add button').disabled",
        'the Secrets tab with backups configured',
      )
      // A value.
      await b.tap('.m-secrets__add button:nth-of-type(1)')
      await holds(
        b,
        'document.querySelector(\'form[name="secret-value"]\') != null',
        'the Add value sheet',
      )
      await fill(b, 'form[name="secret-value"] input[name="name"]', 'N5_TOKEN')
      await fill(
        b,
        'form[name="secret-value"] input[name="configs"]',
        'release',
      )
      await fill(
        b,
        'form[name="secret-value"] input[name="value"]',
        'n5-s3cret',
      )
      await b.tap('.m-formsheet__foot .m-btn--primary')
      await holds(
        b,
        'document.querySelector(\'tr[data-secret="N5_TOKEN"]\') != null && document.querySelector(\'form[name="secret-value"]\') == null',
        'the value in the table',
      )
      assert.equal(stored('N5_TOKEN')?.contents, 'n5-s3cret')
      note('$ Add value N5_TOKEN (release)\n  → row N5_TOKEN, stored')
      // A file, its text pasted.
      await b.tap('.m-secrets__add button:nth-of-type(2)')
      await holds(
        b,
        'document.querySelector(\'form[name="secret-file"]\') != null',
        'the Add file sheet',
      )
      await fill(
        b,
        'form[name="secret-file"] textarea[name="text"]',
        '{\n  "channel": "testers"\n}\n',
      )
      await fill(b, 'form[name="secret-file"] input[name="name"]', 'n5.json')
      await b.tap('.m-formsheet__foot .m-btn--primary')
      await holds(
        b,
        'document.querySelector(\'tr[data-secret="n5.json"]\') != null && document.querySelector(\'form[name="secret-file"]\') == null',
        'the file in the table',
      )
      note('$ Add file n5.json (pasted text)\n  → row n5.json · 27 B · text')
      // The file in the editor.
      await b.tap('button[aria-label="Edit n5.json"]')
      await holds(
        b,
        "document.querySelector('.m-editor textarea')?.value.includes('testers')",
        'the editor with the file',
      )
      await fill(b, '.m-editor textarea', '{\n  "channel": "store"\n}\n')
      await b.shot('secrets-file-editor.png')
      await b.tap('.m-editor .m-btn--primary')
      await holds(
        b,
        "document.querySelector('.m-editor') == null",
        'the editor closed after Save',
      )
      assert.equal(
        Buffer.from(stored('n5.json')!.contents, 'base64').toString('utf8'),
        '{\n  "channel": "store"\n}\n',
      )
      note('$ Edit n5.json in the editor → Save\n  → stored "channel": "store"')
      // Delete the value, after the confirm.
      await b.tap('button[aria-label="Delete N5_TOKEN"]')
      await holds(
        b,
        "document.querySelector('[role=alertdialog]')?.textContent.includes('Delete N5_TOKEN?')",
        'the delete confirm',
      )
      await b.shot('secrets-delete-confirm.png')
      await b.tap('[role=alertdialog] .m-btn--danger-filled')
      await holds(
        b,
        "document.querySelector('tr[data-secret=\"N5_TOKEN\"]') == null && document.querySelector('[role=alertdialog]') == null",
        'the value gone',
      )
      assert.equal(stored('N5_TOKEN'), undefined)
      // The audit holds each change.
      await holds(
        b,
        "['Added', 'Edited', 'Deleted'].every((word) => [...document.querySelectorAll('section[aria-labelledby=audit-title] td')].some((td) => td.textContent === word))",
        'the audit',
      )
      note(
        '$ Delete N5_TOKEN → confirm "Delete"\n  → row gone, audit: Added, Added, Edited, Deleted',
      )
    } finally {
      await b.close()
    }
    const h = await browser('mason-n5-dev', host, '1280x860')
    try {
      await hostSignIn(h, 'dev', PASSWORDS.dev!, '/projects/fixture')
      await holds(
        h,
        "document.querySelectorAll('nav.m-tabs a').length === 3 && ![...document.querySelectorAll('nav.m-tabs a')].some((a) => a.textContent.includes('Secrets'))",
        'the host’s tabs without Secrets',
      )
      note(
        '$ the host, /projects/fixture as dev\n  → tabs Overview, Runs and builds, Masonfile (no Secrets)',
      )
    } finally {
      await h.close()
    }
  })

  it('N7 a developer browses the host while its master is unreachable: the banner and footer say so, cached pages read, and what needs the master is named', async () => {
    const run = runs['build-alpha@master']
    const h = await browser('mason-n7-dev', host, '1280x860')
    try {
      await hostSignIn(h, 'dev', PASSWORDS.dev!, '/projects')
      await h.visible('their latest builds and runs')
      await holds(
        h,
        "!document.body.textContent.includes('The master is unreachable')",
        'no banner while the link is up',
      )
      await c.drop('host', 1000, async () => {
        // The page already open learns it without a reload: the host stops
        // /live, so the shell reads its status again.
        await holds(
          h,
          "document.querySelector('.m-sidebar__foot')?.textContent.includes('Master unreachable') && document.body.textContent.includes('The master is unreachable')",
          'the open page’s banner and footer',
        )
        await h.shot('host-offline-open-page.png')
        // Projects & apps from the host's copy, under the read-only banner.
        await h.open('/projects')
        await h.visible('The master is unreachable')
        await h.visible('Runs, approvals and account changes need the master')
        await holds(
          h,
          "document.querySelector('.m-banner [role=status], .m-banner[role=status]')?.textContent.includes('Read-only')",
          'the banner’s Read-only chip',
        )
        await holds(
          h,
          "document.querySelector('.m-sidebar__foot')?.textContent.includes('Master unreachable')",
          'the footer',
        )
        await holds(
          h,
          `document.querySelector('#project-fixture a[href="/projects/fixture/apps/${ALPHA}"]') != null`,
          'the cached project card',
        )
        // The host has no Add project, and its queue reads from its copy.
        await holds(
          h,
          "![...document.querySelectorAll('a')].some((a) => a.textContent.includes('Add project')) && document.querySelector('[aria-label=Queue]') != null",
          'the read-only page',
        )
        await h.shot('host-offline-banner.png')
        // Artifacts and a run's detail read from the copy too.
        await h.open('/artifacts')
        await h.visible('The master is unreachable')
        await h.visible(`fixture Run ${run.number}`)
        await h.open(`/artifacts?run=${run.id}`)
        await h.visible('Published builds')
        // The host serves the build itself: Install stays.
        await holds(
          h,
          "[...document.querySelectorAll('a[href^=\"/apps/\"]')].some((a) => a.textContent.endsWith('Install'))",
          'Install on the cached build',
        )
        await h.visible('The master is unreachable')
      })
      // Once the link is back, the banner goes.
      await h.open('/projects')
      await h.visible('their latest builds and runs')
      await holds(
        h,
        "!document.body.textContent.includes('The master is unreachable')",
        'the banner gone',
      )
    } finally {
      await h.close()
    }
  })

  it('N8 test devices: a manager shares a device on the Nodes tab and it appears on Devices within 5 s; a tester sees no Nodes tab; the host shows Devices only', async () => {
    const binary = path.resolve(
      process.env.MASON_ENGINE_BIN ?? 'dist/engine/bin/mason-engine',
    )
    if (!existsSync(binary))
      throw new Error(`mason-engine not found: ${binary}`)
    const n8 = await cluster(path.join(root, 'n8'), {
      engine: {
        binary,
        env: {
          ...process.env,
          MASON_ENGINE_DISCOVERY: 'mock',
          MAESTRO_D_MOCK_DEVICES: 'n8-1,n8-2',
          MAESTRO_D_CODE_SIGN_CLONE_ROOT: path.join(root, 'n8', 'clones'),
        },
      },
    })
    const log = 'test-devices-n8.log'
    const note = (line: string): void =>
      appendFileSync(path.join(artifacts!, log), `${line}\n`)
    const pages: Browser[] = []
    try {
      const n8Host = await n8.startHost('n8-host')
      const master = n8.master.master!
      await master.settings.set(localOperator, 'host', {
        origin: origin(n8Host),
        workerOrigin: n8Host.web!.url,
      })
      const p = clientParameters(
        Buffer.from('n8-tess'.padEnd(16, '-')).toString('hex').slice(0, 32),
        DEFAULT_PASSWORD_COSTS,
      )
      await master.people.create(localOperator, {
        name: 'Tess Tester',
        username: 'tess',
        role: 'tester',
        emails: ['tess@example.test'],
        password: {
          clientHash: await clientPasswordHash(PASSWORDS.tess!, p),
          clientParameters: p,
        },
      })
      await n8.until(
        () =>
          n8Host
            .host!.cache.db.prepare(
              "SELECT 1 FROM accounts WHERE name='Tess Tester'",
            )
            .get() != null,
        20_000,
        'Tess on the host',
      )
      trust(n8.master, n8Host)
      // The tester's Devices tab is open, live, before anything is shared.
      const tester = await browser('mason-n8-tess', n8.master, '1280x860')
      pages.push(tester)
      await masterSignIn(tester, 'tess', PASSWORDS.tess!)
      await tester.visible('Install apps')
      await tester.open('/test-devices')
      await holds(
        tester,
        "document.querySelector('.m-card[aria-label=Devices]') != null",
        'Devices',
      )
      await holds(
        tester,
        'document.querySelector(\'nav[aria-label="Test devices"]\') == null && document.querySelector(\'[data-device^="n8-1@"]\') == null',
        'Devices only, without n8-1',
      )
      note('tester: Devices only; n8-1 not listed before sharing')
      // A tester asking for Nodes gets Devices.
      await tester.open('/test-devices?tab=nodes')
      await holds(
        tester,
        "document.querySelector('.m-card[aria-label=Devices]') != null",
        'Devices',
      )
      await holds(
        tester,
        "!document.body.textContent.includes('Found on')",
        'no Nodes tab for a tester',
      )
      // The manager shares n8-1 on the master's own engine.
      const manager = await browser('mason-n8-paul', n8.master, '1440x900')
      pages.push(manager)
      await masterSignIn(manager, 'paul', PASSWORDS.paul!)
      await manager.visible('Projects & apps')
      await manager.open('/test-devices?tab=nodes')
      await manager.visible('master')
      await holds(
        manager,
        "document.querySelector('button.m-list__row') != null",
        'the master’s Edit',
      )
      await manager.tap('button.m-list__row')
      await manager.visible('Found on')
      await holds(
        manager,
        'document.querySelector(\'button[aria-label^="Share n8-1"]\') != null && document.querySelector(\'button[aria-label^="Share n8-2"]\') != null',
        'n8-1 and n8-2 found',
      )
      // The row's own Share, in the left column's list: it selects n8-1 too.
      // A tap lands where its target was drawn: wait for the dialog to stop moving.
      await holds(
        manager,
        "document.querySelector('dialog[open]').getAnimations({ subtree: true }).every((a) => a.playState !== 'running' || a.effect.getComputedTiming().endTime === Infinity)",
        'the editor settled',
      )
      await manager.tap(
        'dialog [role="listbox"] button[aria-label^="Share n8-1"]',
      )
      await holds(
        manager,
        'document.querySelector(\'dialog [role="option"][aria-selected="true"]\')?.textContent.includes("n8-1") && document.querySelector(\'dialog section[aria-label="Device"] fieldset\') != null',
        'n8-1 selected, its fields on the right',
      )
      await press(manager, 'Save', 'dialog[open]')
      const saved = Date.now()
      await holds(
        tester,
        'document.querySelector(\'[data-device^="n8-1@"]\') != null',
        'n8-1 on the tester’s open Devices tab',
      )
      const took = Date.now() - saved
      note(
        `n8-1 appeared on the tester's open Devices tab ${took} ms after Save`,
      )
      assert(took <= 5000, `n8-1 appeared after ${took} ms`)
      await holds(
        manager,
        "document.querySelector('dialog[open]')?.textContent.includes('Applied')",
        'the editor says Applied',
      )
      // Mock devices only, no physical iPhone: the node reads no capture
      // permission, so neither its row nor its sheet has a capture pill.
      await holds(
        manager,
        "!document.body.textContent.includes('Screen capture') && document.querySelector('section[aria-label=\"iPhone screen capture\"]') == null",
        'no capture pill without a physical iPhone',
      )
      await manager.shot('test-devices-n8-nodes.png')
      // n8-2 is never shared.
      await new Promise((resolve) => setTimeout(resolve, 2000))
      await holds(
        tester,
        'document.querySelector(\'[data-device^="n8-2@"]\') == null',
        'n8-2 never listed',
      )
      await tester.shot('test-devices-n8-tester.png')
      note('n8-2 never listed')
      // The host: Devices only, the same shared device, for a tester.
      const onHost = await browser('mason-n8-host', n8Host, '1280x860')
      pages.push(onHost)
      await hostSignIn(onHost, 'tess', PASSWORDS.tess!, '/test-devices')
      await holds(
        onHost,
        "location.pathname === '/test-devices' && document.querySelector('nav[aria-label=\"Test devices\"]') == null && (document.querySelector('table[aria-label=\"Shared devices\"]') != null || document.body.textContent.includes('No shared devices')) && document.querySelector('[data-device^=\"n8-2@\"]') == null",
        'the host’s Devices tab, without Nodes',
      )
      await onHost.shot('test-devices-n8-host.png')
      // The harness's nodes run no mesh: the host's engine lists only its own.
      note('host: Devices only, its own engine’s listing, n8-2 not')
    } finally {
      for (const page of pages) await page.close()
      await n8.close()
    }
  })

  it('N11 a node’s editor lists Browsers, its screen and adb path, iPhone screen capture, then its devices; nothing is chosen until a click; a hovered row differs from the chosen one; the chosen device heads the right column', async () => {
    const n11 = await cluster(path.join(root, 'n11'), {
      engine: { binary: fakeEngineBinary(path.join(root, 'n11-bin')) },
    })
    const log = 'node-editor-n11.log'
    writeFileSync(path.join(artifacts!, log), '')
    const note = (line: string): void =>
      appendFileSync(path.join(artifacts!, log), `${line}\n`)
    const pages: Browser[] = []
    const home = path.join(n11.root, 'master-daemon')
    // The master's own engine lists two Androids and a physical iPhone, and
    // reads this Mac's capture permission, all from the fake engine: no
    // device or permission prompt of the Mac running the test is touched.
    setFakeAdminListing(home, {
      devices: [
        {
          id: '3A181FDJH004WG@${name}',
          name: 'Pixel 8',
          platform: 'android',
          kind: 'device',
          model: 'Pixel 8',
          osVersion: '15',
        },
        {
          id: 'R5CW10ABCDE@${name}',
          name: 'Galaxy S23',
          platform: 'android',
          kind: 'device',
          model: 'SM-S911U',
          osVersion: '16',
        },
        {
          id: '00008120-0014352A0182601E@${name}',
          name: 'iPhone 15',
          platform: 'ios',
          kind: 'device',
          model: 'iPhone15,4',
          osVersion: '27.2.1',
        },
      ],
    })
    setFakeCapturePermission(home, {
      state: 'authorized',
      app: 'MaestroDCapture',
      screenSharing: 'ready',
      checkedAt: new Date().toISOString(),
      exitCode: 0,
    })
    setFakeBrowsers(home, {
      probe: {
        state: 'ok',
        source: 'chrome',
        browser: 'Chrome/131.0.6778.86',
        gpu: true,
        videoDecode: true,
        hevc: true,
        checkedAt: new Date().toISOString(),
      },
      supported: ['generic', 'gpu', 'videoDecode', 'hevc'],
      counts: { generic: 0, gpu: 0, videoDecode: 0, hevc: 0 },
      offered: 0,
    })
    try {
      // The editor reads the node once as it opens: wait until the master
      // has the node's next discovery, with the fake listing and capture.
      const own = n11.master.identity.fingerprint
      await n11.until(
        () => {
          const view = n11.master.master!.nodeDevices.view(own)
          return (
            (view.discovered.length === 3 && view.capture != null) || undefined
          )
        },
        30_000,
        'the three devices and the capture permission on the master',
      )
      trust(n11.master)
      const manager = await browser('mason-n11-paul', n11.master, '1440x900')
      pages.push(manager)
      await masterSignIn(manager, 'paul', PASSWORDS.paul!)
      await manager.visible('Projects & apps')
      await manager.open('/test-devices?tab=nodes')
      await holds(
        manager,
        "document.querySelector('button.m-list__row') != null",
        'the master’s Edit',
      )
      await manager.tap('button.m-list__row')
      const OPTIONS =
        '[...document.querySelectorAll(\'dialog [role="option"]\')]'
      await holds(
        manager,
        `${OPTIONS}.length === 3 && document.querySelector('dialog section[aria-label="iPhone screen capture"]') != null && document.querySelector('dialog section[aria-label="Browsers"]')?.textContent.includes('Total:') && document.querySelector('dialog .m-resize[data-resizing]') == null`,
        'the editor with its three devices and the capture permission',
      )
      // The sheet has finished entering.
      await new Promise((resolve) => setTimeout(resolve, 600))
      const row = (name: string): string =>
        `${OPTIONS}.find((o) => o.querySelector('strong')?.textContent === ${JSON.stringify(name)})`
      const rowCss = async (name: string): Promise<string> =>
        `dialog [role="option"][id=${JSON.stringify(await value(manager, `${row(name)}.id`))}]`
      const DETAIL =
        'document.querySelector(\'dialog section[aria-label="Device"]\')'

      // 1. The left column, top to bottom.
      const order = JSON.parse(
        await value(
          manager,
          `JSON.stringify([...document.querySelector('dialog .m-testdevices__editor > .m-stack').children].map((s) => s.querySelector('h3')?.textContent))`,
        ),
      ) as string[]
      note(`left column: ${order.join(' | ')}`)
      assert.equal(order.length, 4, order.join(' | '))
      assert.equal(order[0], 'Browsers')
      assert.equal(order[1], 'This node’s screen')
      assert.match(order[2]!, /^iPhone screen capture/)
      assert.match(order[3]!, /^Found on /)
      const screenOrder = await value(
        manager,
        `(() => { const s = document.querySelector('dialog section[aria-label="This node’s screen"]'); const box = s.querySelector('input[type=checkbox]'); const adb = s.querySelector('input:not([type=checkbox])'); return box != null && adb != null && box.getBoundingClientRect().top < adb.getBoundingClientRect().top })()`,
      )
      assert.equal(screenOrder, 'true', 'the adb path under the screen box')
      note('the adb path sits under the screen checkbox; the devices are last')

      // 2. Nothing chosen: the right column holds the empty state only.
      const empty = await value(
        manager,
        `(() => { const d = ${DETAIL}; return JSON.stringify({ empty: d.querySelector('.m-empty')?.textContent.replace(/[\\uE000-\\uF8FF]/g, '').trim(), fields: d.querySelectorAll('fieldset, input, select, textarea').length, headings: d.querySelectorAll('h1, h2, h3, h4').length, selected: document.querySelectorAll('dialog [role="option"][aria-selected="true"]').length }) })()`,
      )
      note(`right column before a click: ${empty}`)
      assert.deepEqual(JSON.parse(empty), {
        empty: 'Choose a device on the left to see and edit it.',
        fields: 0,
        headings: 0,
        selected: 0,
      })

      // 3. Hover differs from the selection.
      await manager.tap(await rowCss('Pixel 8'))
      await manager.command('hoverOn', { css: await rowCss('Galaxy S23') })
      await new Promise((resolve) => setTimeout(resolve, 400))
      const colors = JSON.parse(
        await value(
          manager,
          `(() => { const probe = (v) => { const e = document.createElement('div'); e.style.background = 'var(' + v + ')'; document.querySelector('dialog').append(e); const c = getComputedStyle(e).backgroundColor; e.remove(); return c }; const hovered = ${row('Galaxy S23')}; const chosen = ${row('Pixel 8')}; const idle = ${row('iPhone 15')}; return JSON.stringify({ hover: probe('--m-surface-hover'), selected: probe('--m-surface-selected'), hovered: getComputedStyle(hovered).backgroundColor, hoveredMatches: hovered.matches(':hover'), chosen: getComputedStyle(chosen).backgroundColor, chosenShadow: getComputedStyle(chosen).boxShadow, idle: getComputedStyle(idle).backgroundColor }) })()`,
        ),
      ) as Record<string, string | boolean>
      note(`row colours: ${JSON.stringify(colors)}`)
      assert.equal(colors.hoveredMatches, true, 'the pointer is on Galaxy S23')
      assert.equal(colors.hovered, colors.hover)
      assert.equal(colors.chosen, colors.selected)
      assert.notEqual(colors.hovered, colors.chosen)
      assert.notEqual(colors.idle, colors.hovered)
      assert.match(String(colors.chosenShadow), /inset/, 'the accent bar')

      // 4. The Android, alone on the right under its head.
      await manager.tap(await rowCss('Galaxy S23'))
      await holds(
        manager,
        `${DETAIL}.querySelector('.m-testdevices__head strong')?.textContent === 'Galaxy S23' && document.querySelector('dialog .m-resize[data-resizing]') == null`,
        'Galaxy S23 on the right',
      )
      await manager.command('hoverOn', { css: 'dialog header h2, dialog h2' })
      await new Promise((resolve) => setTimeout(resolve, 400))
      const head = JSON.parse(
        await value(
          manager,
          `(() => { const d = ${DETAIL}; const h = d.querySelector('.m-testdevices__head'); return JSON.stringify({ parts: [...h.children].map((p) => p.textContent), weight: Number(getComputedStyle(h.querySelector('strong')).fontWeight), heads: d.querySelectorAll('.m-testdevices__head').length }) })()`,
        ),
      ) as { parts: string[]; weight: number; heads: number }
      note(`Android head: ${head.parts.join(' / ')} (weight ${head.weight})`)
      assert.deepEqual(head.parts.slice(0, 2), ['Galaxy S23', 'SM-S911U · 16'])
      assert.match(head.parts[2]!, /^R5CW10ABCDE/)
      assert.ok(head.weight >= 600, `bold name ${head.weight}`)
      assert.equal(head.heads, 1, 'only the chosen device')
      await manager.shot('node-editor-android-head.png')

      // 5. ↓ then Enter chooses the next row; a row's Share chooses its device.
      // Galaxy S23 is chosen: the row after it (or, last, before it).
      const names = JSON.parse(
        await value(
          manager,
          `JSON.stringify(${OPTIONS}.map((o) => o.querySelector('strong').textContent))`,
        ),
      ) as string[]
      const at = names.indexOf('Galaxy S23')
      const last = at === names.length - 1
      const target = names[last ? at - 1 : at + 1]!
      await manager.script(
        'document.querySelector(\'dialog [role="listbox"]\').focus()',
      )
      await manager.command('pressKey', { key: last ? 'up' : 'down' })
      await manager.command('pressKey', { key: 'Enter' })
      await holds(
        manager,
        `${row(target)}.getAttribute('aria-selected') === 'true' && ${DETAIL}.querySelector('.m-testdevices__head strong')?.textContent === ${JSON.stringify(target)}`,
        `${last ? '↑' : '↓'} and Enter chose ${target}`,
      )
      note(
        `rows: ${names.join(', ')}; from Galaxy S23, ${last ? '↑' : '↓'} then Enter chose ${target}`,
      )
      await manager.tap(
        'dialog [role="listbox"] button[aria-label="Share Galaxy S23"]',
      )
      await holds(
        manager,
        `${row('Galaxy S23')}.getAttribute('aria-selected') === 'true' && ${DETAIL}.querySelector('fieldset legend')?.textContent.includes('Galaxy S23')`,
        'Share chose Galaxy S23 and shows its fields',
      )
      note('Share on Galaxy S23’s row: Galaxy S23 chosen, its fields shown')
      await new Promise((resolve) => setTimeout(resolve, 600))

      // 6. Frames through a selection change, Traffic shaping's field
      // growing in, and Unshare's swap to the sentence and Share.
      const SAMPLE = `
        const t0 = performance.now()
        const state = { list: [], done: false }
        window.masonSelect = state
        const next = () => requestAnimationFrame(() => setTimeout(read, 0))
        const read = () => {
          const d = document.querySelector('dialog section[aria-label="Device"]')
          const panel = d?.querySelector('.m-testdevices__panel')
          const resize = d?.querySelector(':scope > .m-resize')
          const grow = d?.querySelector('fieldset > .m-grow')
          const r = (e) => e ? Math.round(e.getBoundingClientRect().height * 10) / 10 : -1
          state.list.push({
            t: Math.round(performance.now() - t0),
            device: panel?.dataset.device?.split('@')[0] ?? '',
            shared: panel?.querySelector('fieldset') != null,
            opacity: panel ? Math.round(Number(getComputedStyle(panel).opacity) * 100) / 100 : -1,
            // Under load a frame can fall either side of the whole fade: a running
            // opacity animation on the panel proves it as well as an in-between value.
            fadingIn: panel ? panel.getAnimations().some((a) => a.playState === 'running' && (a.transitionProperty === 'opacity' || a.effect?.getKeyframes().some((k) => 'opacity' in k))) : false,
            height: r(resize),
            grow: r(grow),
          })
          if (performance.now() - t0 > 2500) state.done = true
          else next()
        }
        next()
      `
      type SelectFrame = {
        t: number
        device: string
        shared: boolean
        opacity: number
        fadingIn: boolean
        height: number
        grow: number
      }
      const sampled = async (
        act: () => Promise<void>,
      ): Promise<SelectFrame[]> => {
        await manager.script(SAMPLE)
        await act()
        await holds(manager, 'window.masonSelect.done', 'the frames')
        return JSON.parse(
          await value(manager, 'JSON.stringify(window.masonSelect.list)'),
        ) as SelectFrame[]
      }
      const moving = (
        frames: SelectFrame[],
        key: keyof SelectFrame,
      ): number => {
        const end = frames.at(-1)![key] as number
        const start = frames[0]![key] as number
        return frames.filter((f) => {
          const v = f[key] as number
          return (
            Math.abs(v - end) > 0.5 &&
            Math.abs(v - start) > 0.5 &&
            (v - start) * (end - start) > 0
          )
        }).length
      }
      // At 60 Hz a move shows two frames in between. Under load one sample can
      // span most of it, so one is enough when the samples through the move
      // (from the last frame at its start to the first at its end) came
      // further apart than two 60 Hz frames; a jump leaves none at any rate.
      const needed = (
        frames: SelectFrame[],
        key: keyof SelectFrame,
      ): number => {
        const at = (n: number): number => frames[n]![key] as number
        const end = at(frames.length - 1)
        let last = frames.findIndex((_, n) => Math.abs(at(n) - end) <= 0.5)
        let first = last
        while (first > 0 && Math.abs(at(first) - at(0)) > 0.5) first--
        if (last <= first) last = first + 1
        const gaps = frames
          .slice(first + 1, last + 1)
          .map((f, n) => f.t - frames[first + n]!.t)
          .sort((a, b) => a - b)
        return gaps[Math.floor(gaps.length / 2)]! <= 34 ? 2 : 1
      }
      const fading = (frames: SelectFrame[]): number =>
        frames.filter((f) => (f.opacity > 0 || f.fadingIn) && f.opacity < 0.99)
          .length
      const lines: string[] = [
        '# N11 step 6: frames read after each paint',
        '# t(ms) device shared panel-opacity(* while its fade runs) device-column-height traffic-shaping-reveal-height',
      ]
      const record = (title: string, frames: SelectFrame[]): void => {
        lines.push(`## ${title}`)
        for (const f of frames)
          lines.push(
            `${f.t} ${f.device || '-'} ${f.shared} ${f.opacity}${f.fadingIn ? '*' : ''} ${f.height} ${f.grow}`,
          )
      }
      await manager.command('startRecording', 'n11-select')
      // Hover, then a selection: Galaxy S23's fields to Pixel 8's sentence.
      await manager.command('hoverOn', { css: await rowCss('Pixel 8') })
      await new Promise((resolve) => setTimeout(resolve, 400))
      const pixelCss = await rowCss('Pixel 8')
      const choose = await sampled(async () => {
        await manager.script(
          `document.querySelector(${JSON.stringify(pixelCss)}).click()`,
        )
      })
      record('choosing Pixel 8 (unshared) after Galaxy S23 (shared)', choose)
      // Galaxy S23 again, then Traffic shaping: the conditioner's field.
      await manager.tap(await rowCss('Galaxy S23'))
      await holds(
        manager,
        `${DETAIL}.querySelector('select') != null && document.querySelector('dialog .m-resize[data-resizing]') == null`,
        'Galaxy S23’s fields',
      )
      await new Promise((resolve) => setTimeout(resolve, 400))
      const SHAPING = `[...document.querySelectorAll('dialog section[aria-label="Device"] select')].find((s) => document.querySelector('label[for="' + s.id + '"]')?.textContent.startsWith('Traffic shaping'))`
      const shaping = await sampled(async () => {
        await manager.script(
          `const e = ${SHAPING}; Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(e, 'conditioner'); e.dispatchEvent(new Event('change', { bubbles: true }))`,
        )
      })
      record('Traffic shaping set to a UDM conditioner', shaping)
      // Unshare: the panel swaps to the sentence and Share.
      const unshare = await sampled(async () => {
        await manager.script(
          `document.querySelector('dialog section[aria-label="Device"] button[aria-label="Unshare Galaxy S23"]').click()`,
        )
      })
      record('Unshare Galaxy S23', unshare)
      await manager.command('stopRecording')
      webm('n11-select', 'node-editor-select.webm')
      writeFileSync(
        path.join(n11.root, 'n11-select.log'),
        `${lines.join('\n')}\n`,
      )
      const summary = (frames: SelectFrame[]): string =>
        `${fading(frames)} frames fading in, height ${frames[0]!.height} → ${frames.at(-1)!.height} over ${moving(frames, 'height')} frames between`
      note(`choosing Pixel 8: ${summary(choose)}`)
      note(
        `Traffic shaping: the conditioner field ${shaping[0]!.grow} → ${shaping.at(-1)!.grow} px over ${moving(shaping, 'grow')} frames between`,
      )
      note(`Unshare: ${summary(unshare)}`)
      assert.equal(choose.at(-1)!.device, '3A181FDJH004WG')
      assert.equal(choose.at(-1)!.shared, false)
      assert(fading(choose) >= 1, 'the chosen device’s panel fades in')
      assert(
        moving(choose, 'height') >= needed(choose, 'height'),
        `the column’s height over ${moving(choose, 'height')} frames`,
      )
      assert(
        moving(shaping, 'grow') >= needed(shaping, 'grow'),
        `the conditioner field grew over ${moving(shaping, 'grow')} frames`,
      )
      assert.equal(unshare.at(-1)!.shared, false)
      assert.equal(unshare.at(-1)!.device, 'R5CW10ABCDE')
      assert(fading(unshare) >= 1, 'Unshare’s panel fades in')
      assert(
        moving(unshare, 'height') >= needed(unshare, 'height'),
        `Unshare’s height over ${moving(unshare, 'height')} frames`,
      )

      // The after shot: Pixel 8 shared and chosen, the list in view.
      await manager.tap(
        'dialog [role="listbox"] button[aria-label="Share Pixel 8"]',
      )
      await holds(
        manager,
        `${DETAIL}.querySelector('fieldset legend')?.textContent.includes('Pixel 8') && document.querySelector('dialog .m-resize[data-resizing]') == null`,
        'Pixel 8 shared and chosen',
      )
      await manager.script(
        "document.querySelector('dialog section[aria-label=\"Found devices\"]').scrollIntoView({ block: 'end' })",
      )
      await manager.command('hoverOn', { css: 'dialog h2' })
      await new Promise((resolve) => setTimeout(resolve, 600))
      const inView = await value(
        manager,
        `(() => { const b = document.querySelector('dialog .m-sheet__body, dialog [class*="body"]') ?? document.querySelector('dialog'); const v = b.getBoundingClientRect(); const head = ${DETAIL}.querySelector('.m-testdevices__head').getBoundingClientRect(); const list = document.querySelector('dialog [role="listbox"]').getBoundingClientRect(); return head.top >= v.top - 1 && head.bottom <= v.bottom + 1 && list.bottom <= v.bottom + 1 })()`,
      )
      note(
        `after shot: the chosen device’s head and the list both in view: ${inView}`,
      )
      assert.equal(inView, 'true', 'the chosen device stays in view')
      await manager.shot('node-editor-after.png')
    } finally {
      for (const page of pages) await page.close()
      await n11.close()
    }
  })

  it('E12 a person signs in through a provider on the master (OpenID Connect) and on the host (OAuth 2), and the shell is theirs on both', async () => {
    const master = c.master.master!
    const settings = master.settings
    const earlier = {
      master: settings.value('master') ?? {},
      signIn: settings.value('signIn') ?? { methods: [] },
    }
    // Two methods from the test provider: the master calls back to its own
    // address, the host to its own.
    await settings.set(localOperator, 'master', { origin: origin(c.master) })
    await settings.set(localOperator, 'signIn', {
      methods: identity.configs
        .filter((config) => config.id === 'first' || config.id === 'plain')
        .map((config) => ({ ...config, enabled: true })),
    })
    // The provider asserts Alex's and Jordan's verified addresses.
    identity.setClaims({})
    await master.people.create(localOperator, {
      name: 'Alex Lee',
      role: 'developer',
      emails: ['alex@example.test'],
    })
    await master.people.create(localOperator, {
      name: 'Jordan Lee',
      role: 'tester',
      emails: ['jordan@example.test'],
    })
    await c.until(
      () =>
        host.host!.cache.signInMethods().length === 2 &&
        host
          .host!.cache.db.prepare(
            "SELECT 1 FROM accounts WHERE name='Jordan Lee'",
          )
          .get() != null,
      20_000,
      'the methods and Jordan on the host',
    )
    /** Fails unless the account menu names this person. */
    const theirs = async (b: Browser, name: string): Promise<void> => {
      await b.tap('button[aria-label="Your account"]')
      await holds(
        b,
        `document.querySelector('[role=menu]')?.textContent.includes(${JSON.stringify(name)})`,
        `the account menu naming ${name}`,
      )
      await b.command('pressKey', { key: 'Escape' })
    }
    /** Fails unless the sign-in page offers a button per method, each starting where given. */
    const offers = async (
      b: Browser,
      starts: Record<string, string>,
    ): Promise<void> => {
      const buttons =
        "JSON.stringify([...document.querySelectorAll('section[aria-label=\"Sign in\"] a')].map((a) => [a.textContent.replace(/[\\uE000-\\uF8FF]/g, '').trim(), a.getAttribute('href')]))"
      const expected = JSON.stringify(
        Object.entries(starts).map(([name, href]) => [
          `Sign in with ${name}`,
          href,
        ]),
      )
      await holds(
        b,
        `${buttons} === ${JSON.stringify(expected)}`,
        `the sign-in buttons ${expected}`,
      ).catch(async (error: unknown) => {
        throw new Error(
          `${String(error)}; the page has ${await value(b, buttons)}`,
        )
      })
    }
    try {
      const m = await browser('mason-e12-alex', c.master, '1280x860')
      try {
        await m.open('/sign-in')
        await offers(m, {
          first: `${origin(c.master)}/auth/start/first?return=%2F`,
          'Plain OAuth': `${origin(c.master)}/auth/start/plain?return=%2F`,
        })
        // The button starts at the master's address, goes to the provider and
        // comes back signed in, opening the master's home.
        await m.tap(`a[href="${origin(c.master)}/auth/start/first?return=%2F"]`)
        await m.visible('their latest builds and runs')
        await holds(m, "location.pathname === '/'", 'the master’s home')
        await theirs(m, 'Alex Lee')
        const session = await value(
          m,
          "await fetch('/api/v2/session').then((r) => r.json()).then((s) => s.name + ' ' + s.role)",
        )
        assert.equal(session, 'Alex Lee developer')
      } finally {
        await m.close()
      }
      assert.deepEqual(
        master.database.db
          .prepare(
            "SELECT target FROM audit WHERE action='session.provider' ORDER BY id",
          )
          .all()
          .map((row) => row.target),
        ['first'],
      )
      const h = await browser('mason-e12-jordan', host, '1280x860')
      try {
        await h.open('/auth/login?return=%2Fapps')
        await offers(h, {
          first: '/auth/start/first?return=%2Fapps',
          'Plain OAuth': '/auth/start/plain?return=%2Fapps',
        })
        await h.tap('a[href="/auth/start/plain?return=%2Fapps"]')
        // Back on the host, at the page asked for.
        await holds(
          h,
          "location.pathname === '/apps' && document.querySelector('button[aria-label=\"Your account\"]') != null",
          'Install apps on the host, signed in',
        )
        await h.visible('^Install apps$')
        await theirs(h, 'Jordan Lee')
        const session = await value(
          h,
          "await fetch('/api/v2/session').then((r) => r.json()).then((s) => s.name + ' ' + s.role)",
        )
        assert.equal(session, 'Jordan Lee tester')
      } finally {
        await h.close()
      }
    } finally {
      await settings.set(localOperator, 'signIn', earlier.signIn)
      await settings.set(localOperator, 'master', earlier.master)
    }
  })

  /** The newest recording `name` (.mp4) under the daemon's output, as `file` (.webm) in the artifacts. */
  const n14Webm = (name: string, file: string): void => {
    const found: Array<{ file: string; at: number }> = []
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name)
        if (entry.isDirectory()) walk(full)
        else if (entry.name === `${name}.mp4`)
          found.push({ file: full, at: statSync(full).mtimeMs })
      }
    }
    walk(path.join(realpathSync(parent!), 'mason-output'))
    const newest = found.sort((a, b) => b.at - a.at)[0]
    if (newest == null) throw new Error(`no recording ${name}.mp4`)
    execFileSync('ffmpeg', [
      '-y',
      '-loglevel',
      'error',
      '-i',
      newest.file,
      '-c:v',
      'libvpx-vp9',
      '-b:v',
      '0',
      '-crf',
      '36',
      '-an',
      path.join(artifacts!, file),
    ])
  }

  /**
   * Presses the button named `label` with the mouse, at its centre, once it is
   * at rest: a pointer reaches it down its whole height, so nothing lies over it.
   */
  const pressAt = async (b: Browser, label: string): Promise<void> => {
    const css = JSON.stringify(`button[aria-label=${JSON.stringify(label)}]`)
    await holds(b, `document.querySelector(${css}) != null`, label)
    const read = `(() => {
      const button = document.querySelector(${css})
      button.scrollIntoView({ block: 'center', behavior: 'instant' })
      const box = button.getBoundingClientRect()
      const x = box.left + box.width / 2
      const over = [0.1, 0.25, 0.5, 0.75, 0.9]
        .map((part) => [part, document.elementFromPoint(x, box.top + box.height * part)])
        .filter(([, hit]) => !button.contains(hit))
        .map(([part, hit]) => part * 100 + '% down is ' + (hit?.className || hit?.tagName))
      return JSON.stringify({ x: Math.round(x), y: Math.round(box.top + box.height / 2), over })
    })()`
    let at = ''
    for (let was = '-', tries = 0; at !== was && tries < 40; tries++) {
      was = at
      await new Promise((resolve) => setTimeout(resolve, 150))
      at = await value(b, read)
    }
    const { x, y, over } = JSON.parse(at) as {
      x: number
      y: number
      over: string[]
    }
    assert.deepEqual(over, [], `what a press on ${label} reaches`)
    await b.command('tapOnPoint', { x, y })
  }
  /** Opens a provider's Add a pool, whose sheet carries the button's own name. */
  const addPool = async (b: Browser, name: string): Promise<void> => {
    await pressAt(b, `Add a pool on ${name}`)
    await holds(
      b,
      `document.querySelector('.m-largesheet')?.textContent.includes('Add a pool on ${name}')`,
      `${name}'s pool sheet`,
    )
  }
  const sheetGone = async (b: Browser): Promise<void> => {
    await holds(
      b,
      "document.querySelector('.m-largesheet') == null",
      'the sheet closed',
    )
  }

  /** The Labels buttons that are on in a sheet, joined: "Builder, Setup". */
  const labelsOn = (sheet: string): string =>
    `[...document.querySelectorAll('${sheet} .m-toggles [aria-pressed="true"]')].map((e) => e.textContent).join(', ')`

  it('N14 new nodes and pools default their type and labels: Pair a node, the REST API, Add pool and the permanent node sheet', async () => {
    const master = c.master.master!
    const quiet = (): void => undefined
    const fresh: RunningNode[] = []
    const startFresh = async (name: string): Promise<RunningNode> => {
      const node = await startNode(
        {
          role: 'worker',
          data: path.join(root, name),
          port: 0,
          linkPort: 0,
          listen: '127.0.0.1',
          heartbeatMs: 0,
        },
        quiet,
      )
      fresh.push(node)
      return node
    }
    const accounts: string[] = []
    const b = await browser('mason-n14', c.master, '1440x900', { scale: 2 })
    try {
      // 1. A fresh worker, not paired.
      const worker = await startFresh('n14-worker')
      const address = `127.0.0.1:${worker.link!.port}`
      const key = worker.pairing!.key()!
      // 2. Pair a node opens on on-prem and builder, setup.
      await masterSignIn(b, 'paul', PASSWORDS.paul!)
      await b.visible('Projects')
      await b.open('/nodes')
      await b.visible('^Nodes$')
      await press(b, 'Pair a node')
      await b.visible('^Pair a node$')
      const sheet = '.m-formsheet'
      const pairKey = `${sheet} input[placeholder="mason1:…"]`
      await holds(
        b,
        `[...document.querySelectorAll('${sheet} input')].some((e) => e.value === 'on-prem') && ${labelsOn(sheet)} === 'Builder, Setup'`,
        'Type on-prem and Labels builder, setup',
      )
      await new Promise((resolve) => setTimeout(resolve, 600))
      await b.shot('pair-node-sheet-after.png')
      // The conditioner key collapses Node type and Labels; clearing it grows them back.
      const typeReveal = `[...document.querySelectorAll('${sheet} .m-grow')].find((e) => e.textContent.includes('Node type'))`
      const reads = {
        reveal: `(${typeReveal})?.getBoundingClientRect().height ?? 0`,
        pair: `[...document.querySelectorAll('.m-scrim button')].find((e) => /Pair (node|conditioner)/.test(e.textContent)).getBoundingClientRect().top`,
        sheet: `document.querySelector('${sheet}').getBoundingClientRect().top`,
      }
      // Sampled first, then filmed: recording slows the page's frames.
      await b.script(n14SampleScript(reads, 1200))
      await fill(b, pairKey, 'masonudm1:')
      await holds(b, 'window.masonN14.done === true', 'the collapse frames')
      const collapse = JSON.parse(
        await value(b, 'JSON.stringify(window.masonN14.list)'),
      ) as N14Frame[]
      await holds(
        b,
        `document.querySelector('${sheet}').textContent.includes('Install the conditioner') && !document.querySelector('${sheet}').textContent.includes('Node type')`,
        'the conditioner’s step, no Node type',
      )
      await b.script(n14SampleScript(reads, 1200))
      await fill(b, pairKey, '')
      await holds(b, 'window.masonN14.done === true', 'the grow frames')
      const grow = JSON.parse(
        await value(b, 'JSON.stringify(window.masonN14.list)'),
      ) as N14Frame[]
      await b.command('startRecording', 'n14-pair-swap')
      await new Promise((resolve) => setTimeout(resolve, 500))
      await fill(b, pairKey, 'masonudm1:')
      await new Promise((resolve) => setTimeout(resolve, 1200))
      await fill(b, pairKey, '')
      await new Promise((resolve) => setTimeout(resolve, 1200))
      await b.command('stopRecording')
      n14Webm('n14-pair-swap', 'pair-node-conditioner-swap.webm')
      const swapLog: string[] = []
      for (const [title, frames] of [
        ['Pair a node, a masonudm1: key typed', collapse],
        ['Pair a node, the key cleared', grow],
      ] as const) {
        // The raw frames first, so a failed check below still leaves them.
        appendFileSync(
          path.join(root, 'pair-node-swap-frames.log'),
          frameLog(title, frames, []).join('\n'),
        )
        const moved = Object.keys(reads).map((name) => {
          const m = n14MovesSmoothly(frames, name)
          return `${name}: ${m.from} → ${m.to} px, ${m.between} frames strictly between, largest step ${m.largest.toFixed(1)} px`
        })
        swapLog.push(...frameLog(title, frames, moved))
      }
      // The sampled frames beside the video, outside the proof directory.
      writeFileSync(
        path.join(root, 'pair-node-swap-frames.log'),
        swapLog.join('\n'),
      )
      await holds(
        b,
        `[...document.querySelectorAll('${sheet} input')].some((e) => e.value === 'on-prem') && ${labelsOn(sheet)} === 'Builder, Setup'`,
        'the two fields back with their values',
      )
      // 3. Paired with the fields left as shown: the body is {address, key}.
      // The page's request reaches the master in this process: what it
      // asked to assign beyond the address and key is recorded there.
      const registry = master.registry
      const assignPaired = registry.assignPaired.bind(registry)
      const asked: unknown[] = []
      registry.assignPaired = async (node, assignment): Promise<NodeRecord> => {
        asked.push(assignment)
        return await assignPaired(node, assignment)
      }
      try {
        await fill(
          b,
          `${sheet} input[placeholder="192.168.1.20:9310"]`,
          address,
        )
        await fill(b, pairKey, key)
        await press(b, 'Pair node', sheet)
        await c.until(
          () => (asked.length > 0 ? true : undefined),
          30_000,
          'the pairing request',
        )
      } finally {
        registry.assignPaired = assignPaired
      }
      assert.deepEqual(asked, [{}], 'the page sent only the address and key')
      await holds(
        b,
        `[...document.querySelectorAll('article')].some((e) => /worker · .*type on-prem · .*builder, setup/.test(e.textContent))`,
        'the node’s line on Nodes',
      )
      // 4. Over the REST API, with nothing but the address and key.
      const second = await startFresh('n14-worker-2')
      const body = {
        address: `127.0.0.1:${second.link!.port}`,
        key: second.pairing!.key(),
      }
      const paired = await c.api('POST', '/api/v2/nodes', body)
      assert.equal(paired.status, 201, paired.text)
      const own = master.registry
        .list()
        .find((node) => node.host === 'in-process')!
      writeFileSync(
        path.join(artifacts!, 'node-defaults.log'),
        [
          `$ curl -X POST ${origin(c.master)}/api/v2/nodes -H 'Authorization: Bearer <admin key>' -d '${JSON.stringify({ ...body, key: 'mason1:…' })}'`,
          `${paired.status} ${JSON.stringify({ name: paired.json.name, role: paired.json.role, type: paired.json.type, labels: paired.json.labels }, null, 2)}`,
          '',
          `# The fixture master's own worker, from cluster(…)'s coWorker (an existing master's --worker), no defaultWorker:`,
          JSON.stringify({
            host: own.host,
            type: own.type,
            labels: own.labels,
          }),
          '',
        ].join('\n'),
      )
      assert.equal(paired.json.type, 'on-prem')
      assert.deepEqual(paired.json.labels, ['builder', 'setup'])
      assert.deepEqual([own.type, own.labels], ['', ['setup']])
      // 5. Two DigitalOcean accounts on the fake API and fake cloud.
      for (const [id, name] of [
        ['do', 'DigitalOcean'],
        ['do-node', 'DO nodes'],
      ] as const) {
        await master.cloudAccounts.add(localOperator, {
          id,
          name,
          provider: 'digitalocean',
          key: 'dop_v1_' + 'e'.repeat(64),
        })
        accounts.push(id)
        await master.cloudAccounts.check(localOperator, id)
      }
      // 6. Add pool on do: the catalog's held answer lands while sampled.
      shutCatalog()
      await b.open('/cloud')
      await b.visible('^Cloud$')
      await addPool(b, 'DigitalOcean')
      await holds(
        b,
        "document.querySelector('.m-largesheet')?.textContent.includes('Reading the regions')",
        'the text fields while the catalog is held',
      )
      await new Promise((resolve) => setTimeout(resolve, 600))
      const machineResize = `[...document.querySelectorAll('.m-resize')].find((e) => e.querySelector(':scope > * > .m-formsection > legend')?.textContent === 'Machine')`
      const poolReads = {
        machine: `${machineResize}.getBoundingClientRect().height`,
        capacity: `[...document.querySelectorAll('.m-formsection')].find((e) => e.querySelector('legend')?.textContent === 'Capacity and retirement').getBoundingClientRect().top`,
      }
      await b.script(n14SampleScript(poolReads, 1500))
      await holds(b, 'window.masonN14.list.length >= 3', 'sampling under way')
      openCatalog()
      await holds(b, 'window.masonN14.done === true', 'the pool sheet’s frames')
      const poolFrames = JSON.parse(
        await value(b, 'JSON.stringify(window.masonN14.list)'),
      ) as N14Frame[]
      await holds(
        b,
        `document.querySelector('.m-largesheet select') != null && ${machineResize}.style.height === ''`,
        'Region a select, the Machine section at auto',
      )
      const machineLog: string[] = []
      machineLog.push(
        ...frameLog(
          'Add pool on do: the held catalog lands (Machine .m-resize height, Capacity and retirement top)',
          poolFrames,
          Object.keys(poolReads).map((name) => {
            const m = n14MovesSmoothly(poolFrames, name)
            return `${name}: ${m.from} → ${m.to} px, ${m.between} frames strictly between, largest step ${m.largest.toFixed(1)} px`
          }),
        ),
      )
      await holds(
        b,
        `[...document.querySelectorAll('.m-largesheet input')].some((e) => e.value === 'cloud') && ${labelsOn('.m-largesheet')} === 'Builder' && document.querySelector('.m-largesheet').textContent.includes('Builder takes builds. Tester serves test VMs. Setup runs setup stages.') && !document.querySelector('.m-largesheet').textContent.includes('Could not list')`,
        'Type cloud, Labels builder, the help naming both, no warning',
      )
      await new Promise((resolve) => setTimeout(resolve, 400))
      await b.shot('pool-sheet-after.png')
      await press(b, 'Cancel', '.m-largesheet')
      await sheetGone(b)
      // The permanent node sheet on do-node, its first read held.
      shutCatalog()
      await b.open('/nodes')
      await holds(
        b,
        "document.body.textContent.includes('Create a node on DO nodes')",
        'the Cloud nodes card',
      )
      await press(b, 'Create a node on DO nodes')
      await b.visible('^Create a node on DO nodes$')
      await holds(
        b,
        "document.querySelector('.m-formsheet')?.textContent.includes('Reading the regions')",
        'the permanent node sheet’s text fields',
      )
      await new Promise((resolve) => setTimeout(resolve, 600))
      const fieldsResize =
        "[...document.querySelectorAll('.m-formsheet .m-resize')].find((e) => e.textContent.includes('Region'))"
      const nodeReads = {
        fields: `${fieldsResize}.getBoundingClientRect().height`,
        below: `${fieldsResize}.nextElementSibling.getBoundingClientRect().top`,
      }
      await b.script(n14SampleScript(nodeReads, 1500))
      await holds(b, 'window.masonN14.list.length >= 3', 'sampling under way')
      openCatalog()
      await holds(b, 'window.masonN14.done === true', 'the node sheet’s frames')
      const nodeFrames = JSON.parse(
        await value(b, 'JSON.stringify(window.masonN14.list)'),
      ) as N14Frame[]
      machineLog.push(
        ...frameLog(
          'The permanent node sheet on do-node: the held catalog lands (MachineFields .m-resize height, the top of the row below it)',
          nodeFrames,
          Object.keys(nodeReads).map((name) => {
            const m = n14MovesSmoothly(nodeFrames, name)
            return `${name}: ${m.from} → ${m.to} px, ${m.between} frames strictly between, largest step ${m.largest.toFixed(1)} px`
          }),
        ),
      )
      writeFileSync(
        path.join(artifacts!, 'machine-fields-swap.log'),
        machineLog.join('\n'),
      )
      await press(b, 'Cancel', '.m-formsheet')
      await b.gone('^Create a node on DO nodes$')
      // Its settled screenshot on do, whose catalog is cached.
      await press(b, 'Create a node on DigitalOcean')
      await b.visible('^Create a node on DigitalOcean$')
      await holds(
        b,
        `document.querySelector('.m-formsheet select') != null && [...document.querySelectorAll('.m-formsheet input')].some((e) => e.value === 'cloud') && ${labelsOn('.m-formsheet')} === 'Builder'`,
        'the permanent node sheet on cloud and builder',
      )
      await new Promise((resolve) => setTimeout(resolve, 400))
      await b.shot('permanent-node-sheet-after.png')
      await press(b, 'Cancel', '.m-formsheet')
    } finally {
      // 7. The cluster as the later scenarios see it.
      openCatalog()
      await b.close()
      for (const node of fresh) {
        const fingerprint = node.identity.fingerprint
        await node.close()
        if (master.registry.get(fingerprint) != null)
          await c.api(
            'DELETE',
            `/api/v2/nodes/${encodeURIComponent(fingerprint)}`,
          )
      }
      for (const id of accounts)
        await master.cloudAccounts.remove(localOperator, id)
    }
  })

  it('N17 a pool labelled tester on Cloud: its line swaps to count build and test machines, and follows a machine made through the API', async () => {
    const rig = await testerRig(path.join(root, 'n17'))
    const { c: n17 } = rig
    const master = n17.master.master!
    const pages: Browser[] = []
    try {
      const p = clientParameters(
        Buffer.from('n17-paul-padding').toString('hex').slice(0, 32),
        DEFAULT_PASSWORD_COSTS,
      )
      await master.people.create(localOperator, {
        name: 'Ada Admin',
        username: 'ada',
        role: 'admin',
        emails: ['ada@example.test'],
        password: {
          clientHash: await clientPasswordHash(PASSWORDS.paul!, p),
          clientParameters: p,
        },
      })
      const droplets = (
        name: string,
        size: string,
        maxNodes: number,
      ): Json => ({
        name,
        type: 'linux',
        account: 'do',
        region: 'nyc3',
        size,
        image: 'ubuntu-24-04-x64',
        labels: ['builder'],
        maxNodes,
      })
      await master.settings.set(localOperator, 'cloud', {
        monthlyBudget: 200,
        pools: [
          droplets('linux-large', 's-16vcpu-32gb', 2),
          droplets('linux-cloud', 's-4vcpu-8gb', 3),
          {
            name: 'proxmox-tests',
            type: 'pve',
            account: rig.hostAccount,
            image: '9000',
            cpus: 4,
            memoryGb: 18,
            diskGb: 40,
            labels: ['tester'],
            maxNodes: 2,
          },
        ],
      })
      trust(n17.master)
      const wide = await browser('mason-n17', n17.master, '1440x900', {
        scale: 2,
      })
      pages.push(wide)
      await masterSignIn(wide, 'ada', PASSWORDS.paul!)
      await holds(wide, "location.pathname !== '/sign-in'", 'signed in')
      await wide.open('/cloud')
      const row = (name: string): string =>
        `document.querySelector('[data-pool="${name}"]')`
      // The capacity line; the one above it, in monospace, names the labels.
      const LINE = '.m-resize > .m-swap > .m-list__sub:not(.m-t-mono-sm)'
      const says = (name: string): string =>
        `(${row(name)}?.querySelector('${LINE}')?.textContent.replace(/\\s+/g, ' ').trim() ?? '')`
      const fits = 'document.documentElement.scrollWidth <= innerWidth'
      const WORK = '1 stage at a time'
      // The prices arrive with the master's first read of them.
      await holds(
        wide,
        `${says('linux-cloud')} === '0 of at most 3 machines · ${WORK} · $0.0714 an hour each'`,
        'the build pool’s line and price',
      )
      await holds(
        wide,
        `${says('proxmox-tests')} === '0 build and 0 test of at most 2 machines · Free'`,
        'the tester pool’s line',
      )
      // 1. The Labels help says what tester does; the label is added there.
      // The rows are in view first, so the recording below shows them.
      await wide.script(
        `${row('linux-cloud')}.scrollIntoView({ block: 'center' })`,
      )
      await wide.script(
        `${row('linux-cloud')}.querySelector('button[aria-label="Edit linux-cloud"]').click()`,
      )
      const help = 'Tester serves test VMs.'
      await holds(
        wide,
        `document.querySelector('.m-largesheet')?.textContent.includes('${help}') && document.querySelector('.m-largesheet .m-resize[data-resizing]') == null`,
        'the Labels help',
      )
      await wide.script(
        `document.querySelector('.m-largesheet .m-toggles').scrollIntoView({ block: 'center' })`,
      )
      await wide.shot('pool-sheet-labels-after.png')
      await press(wide, 'Tester', '.m-largesheet')
      const reads = {
        opacity: `100 * getComputedStyle(${row('linux-cloud')}.querySelector('${LINE}').parentElement).opacity`,
        counts: `${says('linux-cloud')}.includes(' build and ') ? 1 : 0`,
        below: `${row('proxmox-tests')}.getBoundingClientRect().top - ${row('linux-cloud')}.getBoundingClientRect().top`,
      }
      // Bringing the field into view may have moved the page behind the sheet.
      await wide.script(
        `${row('linux-cloud')}.scrollIntoView({ block: 'center' })`,
      )
      await wide.command('startRecording', 'n17-pool-count')
      await new Promise((resolve) => setTimeout(resolve, 700))
      // A busy machine draws too few frames to show a 150 ms fade part way.
      await wide.script(
        `${row('linux-cloud')}.style.setProperty('--m-dur-fast', '1s')`,
      )
      await wide.script(n14SampleScript(reads, 4000))
      await press(wide, 'Save', '.m-largesheet')
      await holds(
        wide,
        `${says('linux-cloud')} === '0 build and 0 test of at most 3 machines · ${WORK} · $0.0714 an hour each'`,
        'the line counting test machines',
      )
      await holds(wide, 'window.masonN14.done === true', 'the swap’s frames')
      const frames = JSON.parse(
        await value(wide, 'JSON.stringify(window.masonN14.list)'),
      ) as N14Frame[]
      const at = frames.findIndex((frame) => frame.counts === 1)
      writeFileSync(
        path.join(root, 'n17-pool-count-frames.log'),
        frameLog('The label saved: the line swaps', frames, []).join('\n'),
      )
      assert(
        frames.slice(at).filter((f) => f.opacity! > 0 && f.opacity! < 100)
          .length >= 1 && frames.at(-1)!.opacity === 100,
        'the new line fades in',
      )
      await wide.script(
        `${row('linux-cloud')}.style.removeProperty('--m-dur-fast')`,
      )
      // Labelled by someone else, a row in plain view swaps its line too, and back.
      const large = droplets('linux-large', 's-16vcpu-32gb', 2)
      for (const [labels, starts] of [
        [['builder', 'tester'], '0 build and 0 test of at most 2 machines'],
        [['builder'], '0 of at most 2 machines'],
      ] as const) {
        const saved = await n17.api('PUT', '/api/v2/cloud/pools/linux-large', {
          ...large,
          labels,
        })
        assert.equal(saved.status, 200, saved.text)
        await holds(
          wide,
          `${says('linux-large')}.startsWith('${starts}')`,
          `linux-large labelled ${labels.join(', ')}`,
        )
        await new Promise((resolve) => setTimeout(resolve, 600))
      }
      // 2. A test machine made through the API is counted without a reload.
      await wide.script('window.masonSamePage = true')
      const make = async (minCores: number): Promise<Json> => {
        const reply = await n17.api('POST', '/api/v2/test-machines', {
          platform: { os: 'ubuntu', version: '24.04' },
          minCores,
          region: 'nyc3',
          ttlMinutes: 30,
          purpose: 'n17',
        })
        assert.equal(reply.status, 201, reply.text)
        return reply.json
      }
      const started = Date.now()
      assert.equal((await make(1)).pool, 'linux-cloud')
      await holds(
        wide,
        `${says('linux-cloud')}.startsWith('0 build and 1 test of at most 3 machines')`,
        'the test machine counted',
      )
      const took = Date.now() - started
      assert(took < 7_000, `counted after ${took} ms`)
      await new Promise((resolve) => setTimeout(resolve, 600))
      assert.equal(
        await value(
          wide,
          `(() => { const r = ${row('linux-cloud')}.getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight ? 'in view' : 'top ' + r.top + ', bottom ' + r.bottom + ', scrolled ' + scrollY })()`,
        ),
        'in view',
        'the recorded row is in view',
      )
      await wide.command('stopRecording')
      keepRecording('n17-pool-count', 'pool-count-motion.mp4')
      // 3. A build and a second test machine fill it.
      const run = await n17.api('POST', '/api/v2/runs', {
        project: 'tests',
        branch: 'master',
      })
      assert.equal(run.status, 202, run.text)
      await holds(
        wide,
        `${says('linux-cloud')}.startsWith('1 build and 1 test')`,
        'the build machine counted',
      )
      assert.equal((await make(1)).pool, 'linux-cloud')
      await holds(
        wide,
        `${says('linux-cloud')}.startsWith('1 build and 2 test of at most 3 machines')`,
        'the second test machine counted',
      )
      await holds(wide, 'window.masonSamePage === true', 'never reloaded')
      await holds(
        wide,
        `${row('linux-cloud')}.querySelector('.m-status')?.textContent.includes('Ready')`,
        'the build machine ready',
      )
      assert.equal(await value(wide, fits), 'true', 'no sideways scroll')
      await wide.script(
        `${row('linux-cloud')}.scrollIntoView({ block: 'center' })`,
      )
      await wide.shot('n17-pools.png')
      // 4. On a phone's width the same line wraps, and nothing scrolls sideways.
      const narrow = await browser('mason-n17-narrow', n17.master, '390x844')
      pages.push(narrow)
      await masterSignIn(narrow, 'ada', PASSWORDS.paul!)
      await holds(narrow, "location.pathname !== '/sign-in'", 'signed in')
      await narrow.open('/cloud')
      await holds(
        narrow,
        `${says('linux-cloud')}.startsWith('1 build and 2 test of at most 3 machines')`,
        'the narrow line',
      )
      assert.equal(await value(narrow, fits), 'true', 'no sideways scroll')
    } finally {
      for (const page of pages) await page.close()
      await rig.close()
    }
  })

  /**
   * A rig's admin, ada, its three cloud accounts and four pools, and the
   * month so far: machines long gone, a Space, and phone sessions.
   */
  const cloudMonth = async (
    rig: Awaited<ReturnType<typeof testerRig>>,
  ): Promise<void> => {
    const master = rig.c.master.master!
    const p = clientParameters(
      Buffer.from('ada-paul-padding').toString('hex').slice(0, 32),
      DEFAULT_PASSWORD_COSTS,
    )
    await master.people.create(localOperator, {
      name: 'Ada Admin',
      username: 'ada',
      role: 'admin',
      emails: ['ada@example.test'],
      password: {
        clientHash: await clientPasswordHash(PASSWORDS.paul!, p),
        clientParameters: p,
      },
    })
    const droplet = 'dop_v1_' + 'a'.repeat(64)
    await master.settings.set(localOperator, 'cloudAccounts', {
      accounts: [
        {
          id: 'do',
          name: 'DigitalOcean',
          provider: 'digitalocean',
          key: droplet,
        },
        {
          id: 'mac',
          name: 'NoMac',
          provider: 'nomac',
          key: 'nmk_' + 'e'.repeat(40),
        },
        {
          id: 'df',
          name: 'Amazon',
          provider: 'aws',
          key: 'a'.repeat(40),
          accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
          region: 'us-west-2',
        },
      ],
    })
    const linux = {
      type: 'linux',
      account: 'do',
      region: 'nyc3',
      size: 's-4vcpu-8gb',
      image: 'ubuntu-24-04-x64',
      labels: ['builder', 'tester'],
      maxNodes: 3,
    }
    await master.settings.set(localOperator, 'cloud', {
      monthlyBudget: 200,
      pools: [
        { ...linux, name: 'linux-cloud' },
        {
          ...linux,
          name: 'web-browsers',
          size: 's-16vcpu-32gb',
          type: 'browsers',
          labels: undefined,
          maxNodes: 1,
          browsers: { generic: 2 },
        },
        {
          name: 'macos-cloud',
          type: 'mac',
          account: 'mac',
          labels: ['builder'],
          maxNodes: 2,
        },
        {
          name: 'proxmox-tests',
          type: 'pve',
          account: rig.hostAccount,
          image: '9000',
          cpus: 4,
          memoryGb: 18,
          diskGb: 40,
          labels: ['tester'],
          maxNodes: 2,
        },
      ],
    })
    // The month so far: machines long gone, a Space, and phone sessions.
    const { db } = master.database
    const now = master.database.now()
    const from = monthStart(now)
    const span = now - from
    const machine = db.prepare(
      "INSERT INTO cloud_machines(pool,size,state,account,browsers,created_at,destroyed_at) VALUES(?,?,'destroyed',?,?,?,?)",
    )
    for (const [pool, size, account, browsers, share] of [
      ['linux-cloud', 's-4vcpu-8gb', 'do', 0, 0.9],
      ['linux-large', 's-16vcpu-32gb', 'do', 0, 0.12],
      ['web-browsers', 's-16vcpu-32gb', 'do', 1, 0.05],
      ['macos-cloud', 'standard', 'mac', 0, 0.06],
    ] as const)
      machine.run(
        pool,
        size,
        account,
        browsers,
        from,
        from + Math.round(span * share),
      )
    const vm = db.prepare(
      `INSERT INTO test_machines(id,owner,purpose,labels,request,os,version,arch,provider,account,region,size,cores,memory_gb,disk_gb,price_hourly,capabilities,reach,host_key,machine_key,state,created_at,expires_at,destroyed_at)
       VALUES(?,?,'n18','{}','{}','ubuntu','24.04','x64','digitalocean','do','nyc3','s-4vcpu-8gb',4,8,160,0.07143,'{}','inbound','','','destroyed',?,?,?)`,
    )
    // Ten keys, so two are in the last line.
    for (let n = 0; n < 10; n++) {
      const key = await rig.c.api('POST', '/api/v2/keys', {
        name: `ci-${n + 1}`,
        role: 'developer',
      })
      assert.equal(key.status, 201, key.text)
      const until = from + Math.round((span * (10 - n)) / 60)
      vm.run(`tm-n18-${n}`, `key:${String(key.json.id)}`, from, until, until)
    }
    db.prepare(
      "INSERT INTO test_storage(name,account,region,endpoint,owner,owner_label,state,created_at,expires_at,deleted_at,bytes) VALUES('ci-artifacts','do','sfo3','https://sfo3.digitaloceanspaces.com','account:1','Ada','deleted',?,?,?,250000000000)",
    ).run(from, now, now)
    db.prepare(
      "INSERT INTO device_farm_sessions(ref,account,device,model,platform,started_at,released_at,metered_minutes,total_minutes,price_per_minute) VALUES('n18','df','arn:n18','Pixel 9','android',?,?,42,45,0.17)",
    ).run(from, Math.min(now, from + 45 * 60_000))
  }

  it('N18 the Cloud page: the budget bar, a card per account and VM host with its pools and spend by type, and a type’s details growing in', async () => {
    const rig = await testerRig(path.join(root, 'n18'))
    const { c: n18 } = rig
    const pages: Browser[] = []
    try {
      await cloudMonth(rig)
      trust(n18.master)
      const signedIn = async (
        name: string,
        size: string,
        scale: 1 | 2 = 1,
      ): Promise<Browser> => {
        const page = await browser(name, n18.master, size, { scale })
        pages.push(page)
        await masterSignIn(page, 'ada', PASSWORDS.paul!)
        await holds(page, "location.pathname !== '/sign-in'", 'signed in')
        await page.open('/cloud')
        return page
      }
      const budget = `document.querySelector('section[aria-label="Monthly budget"]')`
      const section = (name: string): string =>
        `document.querySelector('section[aria-label=${JSON.stringify(name)}]')`
      const share = (label: string): string =>
        `[...${section('DigitalOcean')}.querySelectorAll('.m-sharetoggle')].find((e) => e.textContent.includes(${JSON.stringify(label)}))`
      const fits = 'document.documentElement.scrollWidth <= innerWidth'
      const wide = await signedIn('mason-n18', '1440x900', 2)
      await holds(wide, `${budget} != null`, 'the budget card')
      await holds(
        wide,
        `${section('DigitalOcean')}?.querySelectorAll('.m-sharetoggle').length === 4 && ${section('DigitalOcean')}.textContent.includes('$0.0714 an hour')`,
        'DigitalOcean’s four types and its prices',
      )
      // 1. Each card ends with its amounts, and they add up to the total.
      const read = JSON.parse(
        await value(
          wide,
          `JSON.stringify({
            total: ${budget}.querySelector('strong.m-nodes__sum').textContent,
            sections: [...document.querySelectorAll('[data-provider]')].map((e) => ({
              name: e.getAttribute('aria-label'),
              pools: [...e.querySelectorAll('[data-pool]')].map((row) => row.dataset.pool),
              total: e.querySelector('.m-nodes__sums .m-nodes__sum')?.textContent ?? null,
              types: [...e.querySelectorAll('.m-sharetoggle')].map((t) => t.textContent.replace(/[\\uE000-\\uF8FF]/g, '').trim()),
              says: e.querySelector('.m-nodes__free')?.textContent ?? null,
            })),
          })`,
        ),
      ) as {
        total: string
        sections: Array<{
          name: string
          pools: string[]
          total: string | null
          types: string[]
          says: string | null
        }>
      }
      const amount = (text: string): number =>
        Number(/\$([\d,.]+)$/.exec(text)![1]!.replace(/,/g, ''))
      assert.deepEqual(
        read.sections.map(({ name, pools }) => [name, pools]),
        [
          ['DigitalOcean', ['linux-cloud', 'web-browsers']],
          ['NoMac', ['macos-cloud']],
          ['Amazon', []],
          ['pve', ['proxmox-tests']],
        ],
      )
      const near = (actual: number, expected: number, what: string): void =>
        assert(
          Math.abs(actual - expected) <= 0.05,
          `${what}: ${actual} is not ${expected}`,
        )
      for (const { name, total, types } of read.sections)
        if (total != null)
          near(
            types.reduce((sum, type) => sum + amount(type), 0),
            amount(total),
            name,
          )
      near(
        read.sections.reduce(
          (sum, { total }) => sum + (total == null ? 0 : amount(total)),
          0,
        ),
        amount(read.total),
        'the providers',
      )
      assert.deepEqual(
        read.sections.map(({ types }) =>
          types.map((type) => type.replace(/\s*\$[\d,.]+$/, '')),
        ),
        [
          ['Build pools', 'Browser pools', 'Test VMs', 'Test storage'],
          ['Build pools'],
          ['Device Farm'],
          [],
        ],
      )
      assert.equal(
        read.sections[3]!.says,
        'No cloud spend. Machines here run on your own hardware.',
      )
      const top = async (page: Browser): Promise<void> => {
        await page.script('scrollTo(0, 0)')
      }
      assert.equal(await value(wide, fits), 'true', 'no sideways scroll')
      await top(wide)
      await wide.shot('n18-cloud.png')
      // 2. A type's details grow in, another's cross-fade, and they collapse.
      const reads = {
        spend: `${section('DigitalOcean')}.querySelector('.m-nodes__spend').getBoundingClientRect().height`,
        next: `${section('NoMac')}.getBoundingClientRect().top - ${section('DigitalOcean')}.getBoundingClientRect().top`,
        opacity: `100 * getComputedStyle(${section('DigitalOcean')}.querySelector('.m-nodes__spend .m-swap:has(> .m-nodes__details)')).opacity`,
      }
      await wide.script(
        `${section('DigitalOcean')}.querySelector('.m-nodes__spend').scrollIntoView({ block: 'center' })`,
      )
      await wide.command('startRecording', 'n18-spend')
      await new Promise((resolve) => setTimeout(resolve, 700))
      const log: string[] = []
      const press1 = async (
        what: string,
        label: string,
        open: boolean,
      ): Promise<N14Frame[]> => {
        // A busy machine draws too few frames to show a move of 150 or 220 ms
        // part way.
        await wide.script(
          `for (const time of ['fast', 'base']) document.documentElement.style.setProperty('--m-dur-' + time, '1s')`,
        )
        await wide.script(n14SampleScript(reads, 6000))
        await holds(wide, 'window.masonN14.list.length >= 3', 'sampling')
        await wide.script(`${share(label)}.click()`)
        await holds(wide, 'window.masonN14.done === true', `${what}: frames`)
        const frames = JSON.parse(
          await value(wide, 'JSON.stringify(window.masonN14.list)'),
        ) as N14Frame[]
        const moves = ['spend', 'next'].map((key) => {
          const m = n14MovesSmoothly(frames, key)
          return `${key}: ${m.from} → ${m.to} px, ${m.between} frames strictly between, largest step ${m.largest.toFixed(1)} px`
        })
        log.push(...frameLog(what, frames, moves))
        assert.equal(
          await value(wide, `${share(label)}.getAttribute('aria-expanded')`),
          String(open),
        )
        await new Promise((resolve) => setTimeout(resolve, 500))
        return frames
      }
      const grown = await press1('Test VMs opens', 'Test VMs', true)
      assert(grown.at(-1)!.spend! > grown[0]!.spend!, 'the details grew in')
      assert.equal(
        await value(
          wide,
          `[...${section('DigitalOcean')}.querySelectorAll('.m-nodes__details li')].length + ' ' + ${section('DigitalOcean')}.querySelector('.m-nodes__details li:last-child').textContent.replace(/\\$.*/, '')`,
        ),
        '9 2 more',
      )
      const swapped = await press1('Build pools instead', 'Build pools', true)
      assert(
        swapped.some((frame) => frame.opacity! > 0 && frame.opacity! < 100) &&
          swapped.at(-1)!.opacity === 100,
        'the list cross-fades',
      )
      assert.equal(
        await value(
          wide,
          `[...${section('DigitalOcean')}.querySelectorAll('.m-nodes__details li')].map((e) => e.firstElementChild.textContent).sort().join()`,
        ),
        'linux-cloud,linux-large',
      )
      const shut = await press1('Build pools closes', 'Build pools', false)
      assert(shut.at(-1)!.spend! < shut[0]!.spend!, 'the details collapsed')
      writeFileSync(path.join(root, 'n18-spend-frames.log'), log.join('\n'))
      await wide.command('stopRecording')
      keepRecording('n18-spend', 'provider-spend-motion.mp4')
      // 3. Add a pool in a card opens that provider's sheet.
      await addPool(wide, 'NoMac')
      await press(wide, 'Cancel', '.m-largesheet')
      await sheetGone(wide)
      // 4. Both widths, both themes, and text at twice its size: nothing scrolls sideways.
      const narrow = await signedIn('mason-n18-narrow', '390x844', 2)
      for (const [page, name] of [
        [wide, 'wide'],
        [narrow, 'narrow'],
      ] as const) {
        await holds(
          page,
          `${section('DigitalOcean')}?.querySelectorAll('.m-sharetoggle').length === 4`,
          `the ${name} card`,
        )
        await page.script(`${share('Test VMs')}.click()`)
        await holds(
          page,
          `${section('DigitalOcean')}.querySelectorAll('.m-nodes__details li').length === 9`,
          `the ${name} details`,
        )
        for (const look of ['light', 'dark']) {
          await page.script(
            `document.documentElement.dataset.theme = '${look}'`,
          )
          assert.equal(
            await value(page, fits),
            'true',
            `${name}, ${look}: no sideways scroll`,
          )
          if (process.env.MASON_N18_SHOTS != null) {
            await top(page)
            await page.shot(`n18-${name}-${look}.png`)
            await page.script(
              `${section('DigitalOcean')}.querySelector('.m-nodes__spend').scrollIntoView({ block: 'start' })`,
            )
            await page.shot(`n18-${name}-${look}-spend.png`)
          }
        }
        await page.script("document.documentElement.style.fontSize = '200%'")
        await new Promise((resolve) => setTimeout(resolve, 500))
        assert.equal(
          await value(page, fits),
          'true',
          `${name} at 200%: no sideways scroll`,
        )
        if (process.env.MASON_N18_SHOTS != null)
          await page.shot(`n18-${name}-200.png`)
        await page.script("document.documentElement.style.fontSize = ''")
      }
      await narrow.script(`${share('Test VMs')}.click()`)
      await new Promise((resolve) => setTimeout(resolve, 600))
      await top(narrow)
      await narrow.shot('n18-cloud-narrow.png')
    } finally {
      for (const page of pages) await page.close()
      await rig.close()
    }
  })

  /** The card a title heads. */
  const titled = (title: string): string =>
    `[...document.querySelectorAll('.m-card')].find((e) => e.querySelector('h2')?.textContent === ${JSON.stringify(title)})`

  for (const [size, width] of [
    ['1440x900', 'wide'],
    ['390x844', 'narrow'],
  ] as const)
    it(`N22 Cloud and Nodes at ${size}: an account added, given a pool and removed on Cloud; a host paired, its Space moved to, forgotten, and the host gone on Nodes, every change easing`, async () => {
      const spaces = new FakeSpaces()
      await spaces.start()
      const rig = await testerRig(path.join(root, `n22-${width}`), {
        spaces: {
          endpoint: () => spaces.endpoint,
          fetch: spaces.fetch as typeof fetch,
          wait: async () => undefined,
          regions: ['sfo3'],
        },
      })
      const { c: n22 } = rig
      const pages: Browser[] = []
      // Recording slows the page's frames, so a run either measures or films.
      const film = process.env.MASON_N22_FILM != null
      let builds: RunningNode | undefined
      try {
        await cloudMonth(rig)
        builds = await startNode(
          {
            role: 'host',
            data: path.join(root, `n22-${width}`, 'builds'),
            port: 0,
            linkPort: 0,
            listen: '127.0.0.1',
            heartbeatMs: 0,
            hostOptions: { storageFetch: spaces.fetch as typeof fetch },
          },
          () => undefined,
        )
        trust(n22.master)
        const fits = 'document.documentElement.scrollWidth <= innerWidth'
        const settle = async (ms = 700): Promise<void> =>
          await new Promise((resolve) => setTimeout(resolve, ms))
        const card = (name: string): string =>
          `document.querySelector('section[aria-label=${JSON.stringify(name)}]')`
        const top = (selector: string): string =>
          `(${selector}).getBoundingClientRect().top + scrollY`
        /** Samples `reads` while `act` runs, checks each of `moves` is a move and not a jump, and logs the frames. */
        const log: string[] = []
        const eases = async (
          page: Browser,
          what: string,
          reads: Record<string, string>,
          moves: string[],
          act: () => Promise<void>,
        ): Promise<N14Frame[]> => {
          // What an earlier step moved has come to rest: the first frame is where this one starts.
          await atRest(page, reads, what)
          await page.script(n14SampleScript(reads, 3500))
          await holds(page, 'window.masonN14.list.length >= 3', 'sampling')
          await act()
          await holds(page, 'window.masonN14.done === true', `${what}: frames`)
          const frames = JSON.parse(
            await value(page, 'JSON.stringify(window.masonN14.list)'),
          ) as N14Frame[]
          log.push(...frameLog(what, frames, []))
          writeFileSync(
            path.join(root, `n22-frames-${width}.log`),
            log.join('\n'),
          )
          if (!film) for (const key of moves) n14MovesSmoothly(frames, key)
          return frames
        }
        /** Neither theme, nor text at twice its size, scrolls the page sideways. */
        const holdsItsWidth = async (
          page: Browser,
          name: string,
        ): Promise<void> => {
          if (film) return
          for (const look of ['light', 'dark']) {
            await page.script(
              `document.documentElement.dataset.theme = '${look}'`,
            )
            assert.equal(await value(page, fits), 'true', `${name}, ${look}`)
            await settle(300)
            await page.shot(`n22-${name}-${look}.png`)
          }
          await page.script("document.documentElement.style.fontSize = '200%'")
          await settle(500)
          assert.equal(await value(page, fits), 'true', `${name} at 200%`)
          await page.shot(`n22-${name}-200.png`)
          await page.script(
            "document.documentElement.style.fontSize = ''; document.documentElement.dataset.theme = 'light'",
          )
          await settle(300)
        }
        const page = await browser(`mason-n22-${width}`, n22.master, size, {
          scale: 2,
        })
        pages.push(page)
        await masterSignIn(page, 'ada', PASSWORDS.paul!)
        await holds(page, "location.pathname !== '/sign-in'", 'signed in')
        await page.open('/cloud')
        await holds(
          page,
          `${card('DigitalOcean')}?.querySelectorAll('.m-sharetoggle').length === 4 && ${card('pve')} != null && ${card('DigitalOcean')}.textContent.includes('an hour')`,
          'the Cloud page',
        )
        if (width === 'wide')
          assert.equal(
            await value(
              page,
              `[...document.querySelectorAll('a[href]')].map((e) => e.getAttribute('href')).filter((href) => ['/cloud', '/nodes', '/test-devices', '/logs'].includes(href)).slice(0, 4).join()`,
            ),
            '/cloud,/nodes,/test-devices,/logs',
            'the Cluster section’s order',
          )
        await settle(400)
        await page.script(
          "document.documentElement.dataset.theme = 'light'; scrollTo(0, 0)",
        )
        await page.shot(
          width === 'wide' ? 'cloud-after.png' : 'cloud-narrow.png',
        )
        await holdsItsWidth(page, `cloud-${width}`)
        // 1. An account is added: its card grows in with an empty Pools part.
        await press(page, 'Add account')
        await holds(
          page,
          "document.querySelector('.m-formsheet input') != null",
          'the account sheet',
        )
        await page.script(
          `[...document.querySelectorAll('.m-formsheet label')].forEach((label) => { const input = document.getElementById(label.htmlFor); if (/^Name/.test(label.textContent)) input.id = 'n22-name'; if (/^API key/.test(label.textContent)) input.id = 'n22-key' })`,
        )
        await fill(page, '#n22-name', 'Second')
        await fill(page, '#n22-key', 'dop_v1_' + 'b'.repeat(64))
        await page.script(
          `${card('Amazon')}.scrollIntoView({ block: '${film ? 'start' : 'center'}' })`,
        )
        await settle()
        if (film && width === 'wide')
          await page.command('startRecording', 'n22-cloud-motion')
        const below = {
          below: top(card('pve')),
          sideways: `${card('pve')}.getBoundingClientRect().left`,
        }
        await eases(
          page,
          `${width}: an account added`,
          below,
          ['below'],
          async () => {
            await press(page, 'Add account', '.m-formsheet')
            await holds(
              page,
              `${card('Second')}?.textContent.includes('No pools yet.')`,
              'its card with an empty Pools part',
            )
          },
        )
        await holds(
          page,
          "document.querySelector('.m-formsheet') == null",
          'the sheet closed',
        )
        // 2. A pool is added on it, and the API has it.
        await addPool(page, 'Second')
        await holds(
          page,
          "document.querySelector('.m-largesheet select') != null",
          'the catalog read',
        )
        await page.script(
          `[...document.querySelectorAll('.m-largesheet label')].forEach((label) => { if (/^Name/.test(label.textContent)) document.getElementById(label.htmlFor).id = 'n22-pool' })`,
        )
        await fill(page, '#n22-pool', 'second-linux')
        await eases(
          page,
          `${width}: a pool added`,
          below,
          ['below'],
          async () => {
            await press(page, 'Add pool', '.m-largesheet')
            await holds(
              page,
              `${card('Second')}.querySelector('[data-pool="second-linux"]') != null`,
              'the pool’s row',
            )
          },
        )
        await sheetGone(page)
        const listed = await n22.api('GET', '/api/v2/cloud/pools')
        assert(
          (listed.json as Array<{ name: string }>).some(
            (pool) => pool.name === 'second-linux',
          ),
        )
        // 3. A type of spend opens.
        await page.script(
          `[...${card('DigitalOcean')}.querySelectorAll('.m-sharetoggle')].find((e) => e.textContent.includes('Test VMs')).click()`,
        )
        await holds(
          page,
          `${card('DigitalOcean')}.querySelectorAll('.m-nodes__details li').length > 0`,
          'the details',
        )
        // 4. The pool goes, then the account: what is below follows without a jump.
        await page.script(
          `${card('Second')}.scrollIntoView({ block: '${film ? 'start' : 'center'}' })`,
        )
        const confirm = async (): Promise<void> => {
          await holds(
            page,
            "document.querySelector('[role=alertdialog] .m-btn--danger, [role=alertdialog] button:last-of-type') != null",
            'the question',
          )
          await settle(400)
          await page.script(
            "const buttons = [...document.querySelectorAll('[role=alertdialog] button')].filter((e) => /^Remove/.test(e.textContent.replace(/[\\uE000-\\uF8FF]/g, '').trim())); buttons.at(-1).click()",
          )
        }
        await pressAt(page, 'Remove second-linux')
        await eases(
          page,
          `${width}: the pool removed`,
          below,
          ['below'],
          confirm,
        )
        await holds(
          page,
          'document.querySelector(\'[data-pool="second-linux"]\') == null',
          'the row gone',
        )
        await pressAt(page, 'Remove Second')
        const gone = await eases(
          page,
          `${width}: the account removed`,
          below,
          ['below'],
          confirm,
        )
        assert.equal(
          new Set(gone.map((frame) => frame.sideways)).size,
          1,
          'nothing moves sideways',
        )
        await holds(page, `${card('Second')} == null`, 'the card gone')
        if (film && width === 'wide') {
          await page.command('stopRecording')
          keepRecording('n22-cloud-motion', 'cloud-motion.mp4')
        }
        // 5. A tester pool leads to the VMs tab.
        await page.script(
          "[...document.querySelectorAll('[data-pool=\"linux-cloud\"] a')].find((e) => e.textContent.includes('View its test VMs')).click()",
        )
        await holds(
          page,
          "location.pathname + location.search === '/test-devices?tab=vms'",
          'the VMs tab',
        )
        // 6. Nodes has no pool, and ends with Host and Host storage.
        await page.open('/nodes')
        const titles =
          "[...document.querySelectorAll('.m-card h2')].map((e) => e.textContent)"
        const host = titled('Host')
        const storage = titled('Host storage')
        await holds(
          page,
          `${host}?.textContent.includes('Install a host yourself') && ${storage}?.textContent.includes('Set up the host first.')`,
          'no host yet',
        )
        assert.equal(
          await value(page, `${titles}.slice(-2).join()`),
          'Host,Host storage',
        )
        assert.equal(
          await value(page, "document.querySelectorAll('[data-pool]').length"),
          '0',
        )
        await settle(400)
        await page.script("document.documentElement.dataset.theme = 'light'")
        await settle(300)
        if (width === 'wide') await page.shot('nodes-after.png')
        await holdsItsWidth(page, `nodes-${width}`)
        // 7. A host is paired by hand: both cards ease to what they now say.
        await press(page, 'Install a host yourself')
        await holds(
          page,
          'document.querySelector(\'.m-formsheet input[placeholder="mason1:…"]\') != null',
          'the pairing sheet',
        )
        await fill(
          page,
          '.m-formsheet input[placeholder="builds.example.com:9310"]',
          `127.0.0.1:${builds.link!.port}`,
        )
        await fill(
          page,
          '.m-formsheet input[placeholder="mason1:…"]',
          builds.pairing!.key()!,
        )
        // Both cards in view; the film shows no pairing key.
        await page.script('scrollTo(0, document.documentElement.scrollHeight)')
        if (film)
          await page.script(
            `document.querySelector('.m-formsheet input[placeholder="mason1:…"]').type = 'password'`,
          )
        await settle()
        if (film) await page.command('startRecording', `n22-host-${width}`)
        await settle(500)
        const heights = {
          host: `${host}.getBoundingClientRect().height`,
          storage: `${storage}.getBoundingClientRect().height`,
        }
        await eases(
          page,
          `${width}: a host paired`,
          heights,
          ['host', 'storage'],
          async () => {
            await press(page, 'Pair host', '.m-formsheet')
            await holds(
              page,
              `${host}.textContent.includes('Installed and paired by hand.') && ${storage}.querySelectorAll('tbody tr').length === 1`,
              'the host and its storage',
            )
          },
        )
        const record = n22.master
          .master!.registry.list()
          .find((node) => node.role === 'host')!
        // 8. A Space is added; new builds move to it and back; it is forgotten.
        const bucket = `mason-n22-${width}`
        spaces.buckets.set(bucket, new Map())
        const secret = 'n22-secret-' + 'c'.repeat(24)
        const keyId = spaces.addKey({ name: bucket, secret, grants: [bucket] })
        const row = `[...${storage}.querySelectorAll('tbody tr')].find((e) => e.textContent.includes('${bucket}'))`
        const columns = Object.fromEntries(
          [0, 1, 2, 3, 4].map((n) => [
            `column${n}`,
            `${storage}.querySelector('tbody tr').children[${n}].getBoundingClientRect().left`,
          ]),
        )
        const still = (frames: N14Frame[], what: string): void => {
          for (const key of Object.keys(columns))
            assert.equal(
              [...new Set(frames.map((frame) => frame[key]))].join(),
              String(frames[0]![key]),
              `${what}: ${key} stays`,
            )
        }
        await page.script('scrollTo(0, document.documentElement.scrollHeight)')
        await press(page, 'Add an existing Space')
        await holds(
          page,
          "document.querySelectorAll('.m-formsheet input').length >= 3",
          'the Space sheet',
        )
        await page.script(
          `[...document.querySelectorAll('.m-formsheet label')].forEach((label) => { const input = label.htmlFor === '' ? null : document.getElementById(label.htmlFor); if (input == null) return; if (/^Space URL/.test(label.textContent)) input.id = 'n22-url'; if (/^Access key/.test(label.textContent)) input.id = 'n22-access'; if (/^Secret/.test(label.textContent)) input.id = 'n22-secret' })`,
        )
        await fill(
          page,
          '#n22-url',
          `https://${bucket}.sfo3.digitaloceanspaces.com`,
        )
        await fill(page, '#n22-access', keyId)
        await fill(page, '#n22-secret', secret)
        await page.script(
          "const use = document.querySelector('.m-formsheet [role=switch], .m-formsheet input[type=checkbox]'); if ((use.getAttribute('aria-checked') ?? String(use.checked)) === 'true') use.click()",
        )
        still(
          await eases(
            page,
            `${width}: a Space added`,
            { ...heights, ...columns },
            ['storage'],
            async () => {
              await press(page, 'Check and add', '.m-formsheet')
              await holds(page, `${row} != null`, 'its row')
            },
          ),
          'added',
        )
        await page.script('scrollTo(0, document.documentElement.scrollHeight)')
        const use = async (name: string, location: string): Promise<void> => {
          still(
            await eases(
              page,
              `${width}: new builds go to ${name}`,
              columns,
              [],
              async () => {
                await page.script(
                  `${location}.querySelector('button[aria-label^="Use "]').click()`,
                )
                await holds(
                  page,
                  `${location}.textContent.includes('New builds go here')`,
                  `new builds go to ${name}`,
                )
              },
            ),
            name,
          )
        }
        await use('the Space', row)
        await settle(400)
        await page.shot(`n22-storage-${width}.png`)
        await holdsItsWidth(page, `host-${width}`)
        // A picture of the whole page leaves it at its top.
        await page.script('scrollTo(0, document.documentElement.scrollHeight)')
        await use('the disk', `${storage}.querySelector('tbody tr')`)
        await page.script(
          `${row}.querySelector('button[aria-label^="Forget "]').click()`,
        )
        await holds(
          page,
          "document.querySelector('[role=alertdialog] input') != null",
          'the question',
        )
        await settle(400)
        await fill(page, '[role=alertdialog] input', bucket)
        still(
          await eases(
            page,
            `${width}: the Space forgotten`,
            { ...heights, ...columns },
            ['storage'],
            async () => {
              await press(page, 'Forget the Space', '[role=alertdialog]')
              await holds(page, `${row} == null`, 'its row gone')
            },
          ),
          'forgotten',
        )
        // 9. The host goes, and both cards ease back.
        await page.script('scrollTo(0, document.documentElement.scrollHeight)')

        await page.script(
          `document.querySelector('button[aria-label="Edit ${record.name}"]').click()`,
        )
        await holds(
          page,
          "document.querySelector('.m-formsheet') != null",
          'the node’s sheet',
        )
        await press(page, 'Remove', '.m-formsheet')
        await holds(
          page,
          "document.querySelector('[role=alertdialog]') != null",
          'the question',
        )
        await settle(400)
        await eases(
          page,
          `${width}: the host removed`,
          heights,
          ['host', 'storage'],
          async () => {
            await press(page, 'Remove node', '[role=alertdialog]')
            await holds(
              page,
              `${host}.textContent.includes('Install a host yourself') && ${storage}.textContent.includes('Set up the host first.')`,
              'no host again',
            )
          },
        )
        await settle(500)
        if (film) {
          await page.command('stopRecording')
          keepRecording(`n22-host-${width}`, `nodes-host-motion-${width}.mp4`)
        }
        assert.equal(await value(page, fits), 'true', 'no sideways scroll')
      } finally {
        for (const page of pages) await page.close()
        await builds?.close()
        await rig.close()
        await spaces.close()
      }
    })

  for (const [size, width] of [
    ['1440x900', 'wide'],
    ['390x844', 'narrow'],
  ] as const)
    it(`N23 labels by button and by name at ${size}: a pool’s set by keyboard and by typing, refused with none, and a node’s own`, async () => {
      const rig = await testerRig(path.join(root, `n23-${width}`))
      const { c: n23 } = rig
      // Recording slows the page's frames, so a run either measures or films.
      const film = process.env.MASON_N23_FILM != null
      let page: Browser | undefined
      try {
        await cloudMonth(rig)
        const asked = await n23.api('PUT', '/api/v2/cloud/pools/linux-cloud', {
          account: 'do',
          name: 'linux-cloud',
          type: 'linux',
          region: 'nyc3',
          size: 's-4vcpu-8gb',
          image: 'ubuntu-24-04-x64',
          labels: ['builder'],
          maxNodes: 3,
        })
        assert.equal(asked.status, 200, asked.text)
        trust(n23.master)
        page = await browser(`mason-n23-${width}`, n23.master, size, {
          scale: 2,
        })
        const b = page
        const settle = async (ms = 600): Promise<void> =>
          await new Promise((resolve) => setTimeout(resolve, ms))
        const fits = 'document.documentElement.scrollWidth <= innerWidth'
        const sheet = '.m-largesheet'
        const other = `${sheet} input[id$="-labels-other"]`
        const row = `document.querySelector('[data-pool="linux-cloud"]')`
        const stored = async (): Promise<string> => {
          const pools = (await n23.api('GET', '/api/v2/cloud/pools'))
            .json as Array<{ name: string; labels: string[] }>
          return pools
            .find((pool) => pool.name === 'linux-cloud')!
            .labels.join(', ')
        }
        const edit = async (): Promise<void> => {
          await b.script(
            `${row}.querySelector('button[aria-label="Edit linux-cloud"]').click()`,
          )
          await holds(
            b,
            `document.querySelector('${sheet} .m-toggles') != null && document.querySelector('${sheet} select') != null && document.querySelector('${sheet} .m-resize[data-resizing]') == null`,
            'the pool’s sheet',
          )
          await b.script(
            `document.querySelector('${sheet} .m-toggles').scrollIntoView({ block: 'center' })`,
          )
          await settle()
        }
        const frames = async (
          what: string,
          reads: Record<string, string>,
          act: () => Promise<void>,
        ): Promise<N14Frame[]> => {
          await b.script(n14SampleScript(reads, 2000))
          await holds(b, 'window.masonN14.list.length >= 3', 'sampling')
          await act()
          await holds(b, 'window.masonN14.done === true', `${what}: frames`)
          const list = JSON.parse(
            await value(b, 'JSON.stringify(window.masonN14.list)'),
          ) as N14Frame[]
          appendFileSync(
            path.join(root, `n23-frames-${width}.log`),
            frameLog(what, list, []).join('\n'),
          )
          return list
        }
        await masterSignIn(b, 'ada', PASSWORDS.paul!)
        await holds(b, "location.pathname !== '/sign-in'", 'signed in')
        await b.open('/cloud')
        await holds(b, `${row} != null`, 'the pool')
        await b.script("document.documentElement.dataset.theme = 'light'")
        // 1. Builder is on; Tester is turned on by keyboard, Setup by its name.
        await edit()
        await holds(b, `${labelsOn(sheet)} === 'Builder'`, 'Builder on')
        if (film) await b.command('startRecording', `n23-${width}`)
        await settle()
        await b.script(
          `document.querySelector('${sheet} .m-toggles button').focus()`,
        )
        await b.command('pressKey', { key: 'Tab' })
        await b.command('pressKey', { key: 'Space' })
        await holds(b, `${labelsOn(sheet)} === 'Builder, Tester'`, 'Tester on')
        await settle()
        await fill(b, other, 'gpu, setup')
        await holds(
          b,
          `${labelsOn(sheet)} === 'Builder, Tester, Setup'`,
          'Setup turned on by its name',
        )
        await settle()
        if (width === 'wide') await b.shot('labels-after.png')
        for (const look of ['light', 'dark']) {
          if (film) break
          await b.script(`document.documentElement.dataset.theme = '${look}'`)
          await settle(300)
          await b.shot(`n23-${width}-${look}.png`)
          // A pressed button's edge stands out from the sheet.
          const contrast = Number(
            await value(
              b,
              `(() => {
                const light = (colour) => {
                  const [r, g, b] = colour.match(/[\\d.]+/g).map(Number).map((c) => { const v = c / 255; return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4 })
                  return 0.2126 * r + 0.7152 * g + 0.0722 * b
                }
                const sheet = light(getComputedStyle(document.querySelector('${sheet}')).backgroundColor)
                return Math.min(...[...document.querySelectorAll('${sheet} .m-toggles button')].map((e) => {
                  const edge = light(getComputedStyle(e).borderTopColor)
                  return (Math.max(edge, sheet) + 0.05) / (Math.min(edge, sheet) + 0.05)
                }))
              })()`,
            ),
          )
          assert(contrast >= 3, `${look}: the edge’s contrast is ${contrast}`)
        }
        await b.script("document.documentElement.dataset.theme = 'light'")
        if (!film) {
          await b.script("document.documentElement.style.fontSize = '200%'")
          await settle()
          assert.equal(
            await value(
              b,
              `${fits} && document.querySelector('${sheet} .m-toggles').scrollWidth <= document.querySelector('${sheet} .m-toggles').clientWidth`,
            ),
            'true',
            'no sideways scroll at 200%',
          )
          await b.script("document.documentElement.style.fontSize = ''")
        }
        // 2. Saved: the API has them in their order, and the row's line swaps.
        const line = `${row}.querySelector('.m-swap > .m-t-mono-sm')`
        const saved = await frames(
          'the labels saved',
          {
            opacity: `100 * getComputedStyle(${line}.parentElement).opacity`,
            tester: `${line}.textContent.includes('tester') ? 1 : 0`,
          },
          async () => {
            await press(b, 'Save', sheet)
            await holds(
              b,
              `${line}.textContent.includes('builder, tester, setup, gpu')`,
              'the row’s labels',
            )
          },
        )
        assert(
          film ||
            saved.some(
              (frame) =>
                frame.tester === 1 &&
                frame.opacity! > 0 &&
                frame.opacity! < 100,
            ),
          'the row’s line fades in',
        )
        await sheetGone(b)
        assert.equal(await stored(), 'builder, tester, setup, gpu')
        // 3. With none at all the error grows in, and nothing is saved.
        await edit()
        await fill(b, other, '')
        for (const name of ['Builder', 'Tester', 'Setup'])
          if (
            (await value(b, `${labelsOn(sheet)}.includes('${name}')`)) ===
            'true'
          )
            await press(b, name, sheet)
        await settle()
        const field = `document.querySelector('${sheet} .m-toggles').closest('.m-field').getBoundingClientRect().height`
        const says = `document.querySelector('${sheet}').textContent.includes('Choose or enter at least one.')`
        const refused = await frames(
          'saved with no label',
          { field },
          async () => {
            await press(b, 'Save', sheet)
            await holds(b, says, 'the error')
          },
        )
        if (!film) n14MovesSmoothly(refused, 'field')
        assert.equal(
          await value(b, 'document.activeElement.textContent'),
          'Builder',
          'the focus on the first button',
        )
        assert.equal(await stored(), 'builder, tester, setup, gpu')
        // 4. Builder on puts it right, and the error collapses.
        const righted = await frames('Builder on', { field }, async () => {
          await press(b, 'Builder', sheet)
          await holds(b, `!${says}`, 'the error gone')
        })
        if (!film) n14MovesSmoothly(righted, 'field')
        await settle()
        if (film) {
          await b.command('stopRecording')
          keepRecording(
            `n23-${width}`,
            width === 'wide' ? 'labels-motion.mp4' : 'n23-labels-narrow.mp4',
          )
        }
        await press(b, 'Save', sheet)
        await sheetGone(b)
        assert.equal(await stored(), 'builder')
        // 5. A node takes a label of its own.
        await b.open('/nodes')
        await holds(
          b,
          'document.querySelector(\'button[aria-label="Edit pve"]\') != null',
          'the node',
        )
        await b.script(
          'document.querySelector(\'button[aria-label="Edit pve"]\').click()',
        )
        const own = '.m-formsheet input[id$="-labels-other"]'
        await holds(
          b,
          `document.querySelector('${own}') != null`,
          'the node’s sheet',
        )
        assert.equal(
          await value(
            b,
            "[...document.querySelectorAll('.m-formsheet .m-toggles button')].map((e) => e.textContent).join()",
          ),
          'Builder,Setup',
        )
        await fill(b, own, 'signing')
        await press(b, 'Save', '.m-formsheet')
        await holds(
          b,
          "document.querySelector('.m-formsheet') == null",
          'the sheet closed',
        )
        const node = (
          (await n23.api('GET', '/api/v2/nodes')).json as Array<{
            name: string
            labels: string[]
          }>
        ).find((entry) => entry.name === 'pve')!
        assert(node.labels.includes('signing'), node.labels.join())
        assert.equal(await value(b, fits), 'true', 'no sideways scroll')
      } finally {
        await page?.close()
        await rig.close()
      }
    })

  /** Every film's frames, kept beside the suite's data for whoever looks into a failure. */
  const filmLog: string[] = []
  const sleep = async (ms: number): Promise<void> =>
    await new Promise((resolve) => setTimeout(resolve, ms))
  /** Every painted frame around `act`, until `shows` holds and the page has come to rest. */
  const film = async (
    b: Browser,
    what: string,
    reads: Record<string, string>,
    act: () => Promise<unknown>,
    shows: string,
  ): Promise<N14Frame[]> => {
    // A busy machine draws too few frames to show a move of 100 to 220 ms
    // part way.
    await b.script(
      `for (const time of ['instant', 'fast', 'base']) document.documentElement.style.setProperty('--m-dur-' + time, '1s')`,
    )
    await b.script(n14SampleScript(reads, 60_000))
    await holds(b, 'window.masonN14.list.length >= 3', `${what}: sampling`)
    await act()
    await holds(b, shows, what)
    await sleep(2500)
    await b.script('window.masonN14.stop = true')
    await holds(b, 'window.masonN14.done === true', `${what}: frames`)
    await b.script(
      `for (const time of ['instant', 'fast', 'base']) document.documentElement.style.removeProperty('--m-dur-' + time)`,
    )
    const frames = JSON.parse(
      await value(b, 'JSON.stringify(window.masonN14.list)'),
    ) as N14Frame[]
    filmLog.push(...frameLog(what, frames, []))
    writeFileSync(path.join(root, 'frames.log'), filmLog.join('\n'))
    return frames
  }
  /** Content that cross-fades in is seen part way, and ends whole. */
  const fades = (frames: N14Frame[], key: string, what: string): void => {
    assert(
      frames.some((frame) => frame[key]! > 0 && frame[key]! < 100),
      `${what}: seen mid cross-fade`,
    )
    assert.equal(frames.at(-1)![key], 100, `${what}: whole at the end`)
  }
  /** What moves goes from one value to the other and never past it. */
  const staysWithin = (frames: N14Frame[], key: string, what: string): void => {
    const { from: first, to } = n14MovesSmoothly(frames, key)
    const [low, high] = [Math.min(first, to), Math.max(first, to)]
    for (const frame of frames)
      assert(
        frame[key]! >= low - 0.5 && frame[key]! <= high + 0.5,
        `${what} passes its end: ${frame[key]} outside ${low} to ${high}`,
      )
  }

  it('N24 who spent it on the budget card, by key, label and project, and the budget’s warnings on an open page: the bell, its panel, the card and an open pool sheet', async () => {
    const rig = await testerRig(path.join(root, 'n24'))
    const { c: n24 } = rig
    const master = n24.master.master!
    const pages: Browser[] = []
    // The rest of what the master would tell of (its backups) is left out,
    // so the bell counts the budget's notice alone.
    const notices = master.notices.bind(master)
    let noticesFail = false
    master.notices = (): string[] => {
      if (noticesFail) throw new Error('The notices could not be read')
      return notices().filter((text) => /cloud (spend|budget)/i.test(text))
    }
    // The budget route's own read, held or failed while a step asks for it.
    const month = master.cloudSpend.month.bind(master.cloudSpend)
    let budgetGate: Promise<void> = Promise.resolve()
    let budgetFails = false
    master.cloudSpend.month = async (now): ReturnType<typeof month> => {
      await budgetGate
      if (budgetFails) throw new Error('The spend could not be read')
      return await month(now)
    }
    try {
      const p = clientParameters(
        Buffer.from('n24-paul-padding').toString('hex').slice(0, 32),
        DEFAULT_PASSWORD_COSTS,
      )
      await master.people.create(localOperator, {
        name: 'Ada Admin',
        username: 'ada',
        role: 'admin',
        emails: ['ada@example.test'],
        password: {
          clientHash: await clientPasswordHash(PASSWORDS.paul!, p),
          clientParameters: p,
        },
      })
      const repo = n24.repo('fixtures/web')
      repo.commit({ 'README.md': 'web\n' })
      master.saveProject(localOperator, 'web', {
        repository: repo.url,
        rules: [{ pattern: '*', mode: 'request' }],
      })
      await master.settings.set(localOperator, 'cloudAccounts', {
        accounts: [
          {
            id: 'do',
            name: 'DigitalOcean',
            provider: 'digitalocean',
            key: 'dop_v1_' + 'a'.repeat(64),
          },
        ],
      })
      /** The master's next pass, with the spend and budget as they are now. */
      const pass = async (): Promise<void> => {
        await master.pools.tick()
        await master.pools.tick()
      }
      const setBudget = async (monthlyBudget: number): Promise<void> => {
        await master.settings.set(localOperator, 'cloud', {
          monthlyBudget,
          pools: [
            {
              name: 'linux-cloud',
              type: 'linux',
              account: 'do',
              region: 'nyc3',
              size: 's-16vcpu-32gb',
              image: 'ubuntu-24-04-x64',
              labels: ['builder', 'tester'],
              maxNodes: 3,
            },
            {
              name: 'proxmox-tests',
              type: 'pve',
              account: rig.hostAccount,
              image: '9000',
              cpus: 4,
              memoryGb: 18,
              diskGb: 40,
              labels: ['tester'],
              maxNodes: 2,
            },
          ],
        })
        await pass()
      }
      // The month so far, the before shot's rows: ten keys' machines, a pool
      // machine that ran a stage of project web for half its life, a Space, a
      // phone session and a snapshot. All are gone, so the total stands still.
      const { db } = master.database
      const now = master.database.now()
      const from = monthStart(now)
      const at = (share: number): number =>
        from + Math.floor((now - from) * share)
      const callers = [
        ['nightly-sweep', ['sweep'], 'web', 6, 0.34],
        ['release-gate', ['sweep', 'gate'], null, 3, 0.21],
        ['ios-regressions', ['gate'], null, 2, 0.13],
        ['web-e2e', ['e2e'], 'web', 4, 0.1],
        ['android-soak', ['soak'], null, 2, 0.07],
        ['docs-previews', [], null, 1, 0.05],
        ['perf-bench', ['bench'], null, 1, 0.04],
        ['installer-checks', ['gate'], null, 2, 0.03],
        ['api-smoke', [], null, 1, 0.02],
        ['scratch', [], null, 1, 0.01],
      ] as const
      const keys = new Map<string, string>()
      for (const [name] of callers) {
        const made = await n24.api('POST', '/api/v2/keys', {
          name,
          role: 'developer',
        })
        assert.equal(made.status, 201, made.text)
        keys.set(name, `key:${String(made.json.id)}`)
      }
      db.prepare(
        "INSERT INTO cloud_machines(pool,size,state,account,browsers,fingerprint,created_at,destroyed_at) VALUES('linux-cloud','s-16vcpu-32gb','destroyed','do',0,'n24-worker',?,?)",
      ).run(from, at(0.4))
      db.prepare(
        "INSERT INTO jobs(id,project_id,workflow,number,branch,trigger,status,created,started,finished,request) VALUES('n24-job',(SELECT id FROM projects WHERE slug='web'),'build',1,'master','request','succeeded',?,?,?,'{}')",
      ).run(from, from, at(0.2))
      db.prepare(
        "INSERT INTO job_stages(job_id,name,position,kind,status,attempt,worker,assigned,started,finished) VALUES('n24-job','linux',0,'stage','succeeded',1,'n24-worker',?,?,?)",
      ).run(from, from, at(0.2))
      db.prepare(
        "INSERT INTO test_storage(name,account,region,endpoint,owner,owner_label,state,created_at,expires_at,deleted_at,bytes) VALUES('ci-artifacts','do','sfo3','https://sfo3.digitaloceanspaces.com',?,'web-e2e','deleted',?,?,?,900000000000)",
      ).run(keys.get('web-e2e')!, from, now, at(0.9))
      db.prepare(
        "INSERT INTO device_farm_sessions(ref,account,device,model,platform,started_at,released_at,metered_minutes,total_minutes,price_per_minute) VALUES('n24','do','arn:n24','Pixel 9','android',?,?,120,125,0.17)",
      ).run(from, Math.min(now, from + 125 * 60_000))
      db.prepare(
        "INSERT INTO test_snapshots(id,name,machine,creator,provider,account,provider_name,os,version,arch,size,region,size_gb,mode,state,created_at,completed_at,expires_at,deleted_at,deleted_via) VALUES('ts-n24','web-base','tm-n24-0-0',?,'digitalocean','do','n24','ubuntu','24.04','x64','s-4vcpu-8gb','nyc3',60,'stop','deleted',?,?,?,?,'request')",
      ).run(keys.get('nightly-sweep')!, from, from, now, at(0.9))
      const machine = db.prepare(
        `INSERT INTO test_machines(id,owner,project,purpose,labels,request,os,version,arch,provider,account,region,size,cores,memory_gb,disk_gb,price_hourly,capabilities,reach,host_key,machine_key,state,created_at,expires_at,destroyed_at)
         VALUES(?,?,?,'n24',?,'{}','ubuntu','24.04','x64','digitalocean','do','nyc3','s-4vcpu-8gb',4,8,160,?,'{}','inbound','','','destroyed',?,?,?)`,
      )
      // Together the machines cost $1, which `spend` then multiplies.
      callers.forEach(([name, labels, project, count, share], n) => {
        for (let k = 0; k < count; k++) {
          const until = at(0.9 * share + 0.05 * (k + 1))
          machine.run(
            `tm-n24-${n}-${k}`,
            keys.get(name)!,
            project,
            JSON.stringify(labels),
            share / count / ((until - from) / 3_600_000),
            from,
            until,
            until,
          )
        }
      })
      /** Makes the month's spend `total` dollars, each key's part of the machines' the same. */
      const spend = async (total: number): Promise<void> => {
        const cost = Number(
          db
            .prepare(
              'SELECT SUM(price_hourly*(destroyed_at-created_at)/3600000.0) AS dollars FROM test_machines',
            )
            .get()!.dollars,
        )
        const rest = (await master.cloudSpend.total()) - cost
        db.prepare('UPDATE test_machines SET price_hourly=price_hourly*?').run(
          (total - rest) / cost,
        )
        await pass()
      }

      trust(n24.master)
      const card = `document.querySelector('section[aria-label="Monthly budget"]')`
      /** What the card shows: its skeleton, then the budget. */
      const shown = `${card}.querySelector(':scope > .m-resize > .m-swap:not([data-ghost])')`
      const notice = `${shown}.querySelector(':scope > .m-card__body > .m-grow')`
      const block = `${shown}.querySelector('.m-nodes__callers')`
      const failed = `${card}.querySelector(':scope > .m-grow')`
      const height = (element: string): string =>
        `(${element}?.getBoundingClientRect().height ?? 0)`
      const opacity = (element: string): string =>
        `100 * getComputedStyle(${element}).opacity`
      /** The first provider's card, below the budget's. */
      const provider = `document.querySelector('section[data-provider]').getBoundingClientRect().top - ${card}.getBoundingClientRect().top`
      const list = `${block}.querySelector('.m-stale > .m-stack > .m-resize > .m-swap:not([data-ghost])')`
      const names = `[...${list}.querySelectorAll('.m-nodes__details li')].map((e) => e.firstElementChild.textContent).join('|')`
      const bell = "document.querySelector('button.m-iconbadge--live')"
      const badge = `${bell}.querySelector('.m-badge')`
      const bellSays = (count: number): string =>
        `${bell}.getAttribute('aria-label') === '${count === 0 ? 'Notifications, nothing needs you' : `Notifications, ${count} needs you`}'`
      const fits = 'document.documentElement.scrollWidth <= innerWidth'
      const closePanel = async (b: Browser): Promise<void> => {
        await b.script(
          `const close = document.querySelector('.m-formsheet__head button'); (close ?? ${bell}).click()`,
        )
        await holds(
          b,
          "document.querySelector('[role=dialog]') == null",
          'the panel closed',
        )
      }
      const cardInView = async (b: Browser): Promise<void> => {
        await b.script(
          `${card}.scrollIntoView({ block: 'start' }); scrollBy(0, -80)`,
        )
        await sleep(300)
      }

      for (const [view, size, scale] of [
        ['wide', '1440x900', 2],
        ['narrow', '390x844', 1],
      ] as const) {
        const recorded = view === 'wide'
        await setBudget(1000)
        await spend(400)
        const b = await browser(`mason-n24-${view}`, n24.master, size, {
          scale,
        })
        pages.push(b)
        const record = async (
          name: string,
          steps: () => Promise<void>,
        ): Promise<void> => {
          if (recorded) await b.command('startRecording', name)
          await sleep(600)
          await steps()
          await sleep(600)
          if (recorded) await b.command('stopRecording')
        }
        await masterSignIn(b, 'ada', PASSWORDS.paul!)
        await holds(b, "location.pathname !== '/sign-in'", 'signed in')

        // 1. The budget's answer is held and the notifications' first read fails.
        let openGate: () => void = () => undefined
        budgetGate = new Promise((resolve) => {
          openGate = resolve
        })
        noticesFail = true
        await b.open('/cloud')
        await b.script(
          `document.documentElement.dataset.theme = '${view === 'wide' ? 'light' : 'dark'}'; window.masonSamePage = true`,
        )
        await holds(
          b,
          `document.querySelectorAll('section[data-provider]').length === 2`,
          'the providers',
        )
        assert.equal(await value(b, height(block)), '0', 'no block yet')
        await cardInView(b)
        await record('n24-block', async () => {
          const frames = await film(
            b,
            `${view}: the budget lands, with who spent it`,
            {
              card: height(card),
              budget: `${block} == null ? 0 : ${opacity(shown)}`,
              provider,
            },
            async () => openGate(),
            `${names}.includes('nightly-sweep')`,
          )
          assert.equal(frames[0]!.budget, 0)
          fades(frames, 'budget', 'the budget')
          for (const key of ['card', 'provider']) n14MovesSmoothly(frames, key)
        })
        assert.equal(await value(b, height(notice)), '0', 'no notice at 40%')
        const byKey = (await value(b, names)).split('|')
        assert.equal(byKey.length, 9)
        assert.match(byKey[0]!, /nightly-sweep/)
        assert(byKey.some((name) => name.includes('release-gate')))
        assert.match(byKey[8]!, /^\d+ more$/)

        await record('n24-warnings-1', async () => {
          // 2. The panel opens on its error, which becomes the empty list.
          // Its re-read's body is held in the page a moment, so both are seen.
          await b.script(
            `const read = Response.prototype.text; Response.prototype.text = async function () { if (this.url.includes('/api/v2/notifications')) { Response.prototype.text = read; await new Promise((resolve) => setTimeout(resolve, 900)) } return await read.call(this) }`,
          )
          noticesFail = false
          const body =
            "document.querySelector(':is(.m-popover, .m-formsheet__body) > .m-resize > .m-swap:not([data-ghost])')"
          const frames = await film(
            b,
            `${view}: the panel’s error becomes nothing`,
            {
              empty: `${body}.textContent.includes('Nothing needs you.') ? ${opacity(body)} : -1`,
              error: `${body}.textContent.includes('Nothing needs you.') ? 0 : 1`,
            },
            async () => await b.script(`${bell}.click()`),
            `${body}?.textContent.includes('Nothing needs you.')`,
          )
          assert(
            frames.some((frame) => frame.error === 1),
            'the error was there',
          )
          fades(frames, 'empty', 'the empty list')
          await closePanel(b)

          // 3. 85%: the bell's badge comes in and the card's notice grows in.
          const passed = await film(
            b,
            `${view}: 80% is passed`,
            {
              badge: `${badge}.getBoundingClientRect().width`,
              badgeOpacity: opacity(badge),
              notice: height(notice),
              provider,
            },
            async () => await spend(850),
            `${bellSays(1)} && ${notice}.textContent.includes('$850.00 of the $1000 budget, past 80%')`,
          )
          staysWithin(passed, 'badge', 'the badge')
          fades(passed, 'badgeOpacity', 'the badge')
          n14MovesSmoothly(passed, 'notice')
          n14MovesSmoothly(passed, 'provider')
        })

        // 4. A tenfold budget takes both back; put back, an open sheet's
        // budget line becomes the notice.
        const raised = await film(
          b,
          `${view}: the budget is raised`,
          {
            badge: `${badge}.getBoundingClientRect().width`,
            notice: height(notice),
          },
          async () => await setBudget(10_000),
          `${bellSays(0)} && ${height(notice)} === 0`,
        )
        staysWithin(raised, 'badge', 'the badge')
        n14MovesSmoothly(raised, 'notice')
        await addPool(b, 'DigitalOcean')
        const form = "document.querySelector('.m-largesheet form')"
        await holds(
          b,
          `document.querySelector('.m-largesheet select') != null && ${form}.textContent.includes('Monthly budget across pools')`,
          'the sheet’s budget line',
        )
        await sleep(800)
        const line = `[...${form}.querySelectorAll('.m-resize > .m-swap:not([data-ghost])')].find((e) => /Monthly budget|past 80%/.test(e.textContent))`
        await record('n24-sheet', async () => {
          const frames = await film(
            b,
            `${view}: 80% is passed under the open sheet`,
            {
              line: opacity(line),
              form: `${form}.querySelector('fieldset').getBoundingClientRect().top`,
            },
            async () => await setBudget(1000),
            `${line}.textContent.includes('past 80%')`,
          )
          fades(frames, 'line', 'the sheet’s notice')
          n14MovesSmoothly(frames, 'form')
        })
        await press(b, 'Cancel', '.m-largesheet')
        await sheetGone(b)

        await cardInView(b)
        const rows = "document.querySelector('.m-notices')"
        const text = (scope: string): string =>
          `${scope}.querySelector('.m-resize > .m-swap:not([data-ghost])')`
        await record('n24-warnings-2', async () => {
          // 5. The open panel's one line and the card's notice become 95%'s.
          await b.script(`${bell}.click()`)
          await holds(
            b,
            `${rows}?.children.length === 1 && ${rows}.textContent.includes('past 80%')`,
            'the 80% line',
          )
          await sleep(600)
          const at95 = await film(
            b,
            `${view}: 95% is passed under the open panel`,
            {
              line: opacity(text(rows)),
              notice: opacity(text(notice)),
              rows: `${rows}.children.length`,
            },
            async () => await spend(960),
            `${rows}.textContent.includes('past 95%') && ${notice}.textContent.includes('past 95%')`,
          )
          fades(at95, 'line', 'the panel’s line')
          fades(at95, 'notice', 'the card’s notice')
          assert(at95.every((frame) => frame.rows === 1))
          assert.equal(await value(b, bellSays(1)), 'true', 'still one')
        })
        // Between recordings: the shot is of the whole page, and leaves it
        // at its top.
        if (recorded) await b.shot('notifications-95.png')
        await cardInView(b)
        await record('n24-warnings-3', async () => {
          // 6. 100%, while the budget's next read fails.
          budgetFails = true
          await b.script(`window.masonOld = ${rows}.children[0]`)
          const spent = await film(
            b,
            `${view}: 100% is passed, the budget unread`,
            {
              old: 'window.masonOld.isConnected ? window.masonOld.getBoundingClientRect().height : 0',
              fresh: height(
                `[...${rows}.children].find((e) => e !== window.masonOld)`,
              ),
              failed: height(failed),
            },
            async () => await spend(1005),
            `${rows}.children.length === 1 && ${rows}.textContent.includes('is spent') && ${failed}.textContent.includes('The budget could not be read')`,
          )
          for (const key of ['old', 'fresh', 'failed'])
            n14MovesSmoothly(spent, key)
          assert.equal(await value(b, bellSays(1)), 'true', 'one at the end')
          assert.equal(
            await value(b, `${notice}.textContent.includes('past 95%')`),
            'true',
            'the kept notice stays',
          )
          await closePanel(b)
          budgetFails = false
          const retried = await film(
            b,
            `${view}: Retry`,
            { failed: height(failed), notice: opacity(text(notice)) },
            async () =>
              await b.script(`${failed}.querySelector('button').click()`),
            `${height(failed)} === 0 && ${notice}.textContent.includes('is spent')`,
          )
          n14MovesSmoothly(retried, 'failed')
          fades(retried, 'notice', 'the spent notice')
        })

        // 7. Label, then Project: the thumb slides, the list cross-fades.
        await b.script(`${block}.scrollIntoView({ block: 'center' })`)
        await sleep(300)
        await record('n24-choices', async () => {
          for (const [choice, first] of [
            ['Label', 'sweep'],
            ['Project', 'web'],
          ] as const) {
            const frames = await film(
              b,
              `${view}: by ${choice}`,
              {
                thumb: `new DOMMatrix(getComputedStyle(${block}.querySelector('.m-seg'), '::before').transform).m41`,
                list: opacity(list),
                block: height(block),
                provider,
              },
              async () =>
                await b.script(
                  `[...${block}.querySelectorAll('.m-seg__opt')].find((e) => e.textContent === '${choice}').click()`,
                ),
              `${names}.split('|').includes('${first}')`,
            )
            staysWithin(frames, 'thumb', 'the thumb')
            fades(frames, 'list', `the list by ${choice}`)
            for (const key of ['block', 'provider'])
              n14MovesSmoothly(frames, key)
            assert.equal(
              await value(
                b,
                `${block}.textContent.includes('Something with several labels counts under each.')`,
              ),
              String(choice === 'Label'),
            )
          }
        })
        assert.equal(
          await value(b, 'window.masonSamePage'),
          'true',
          'never reloaded',
        )

        // 8. The before shot's month, both looks, and text at twice its size.
        await spend(850)
        await b.open('/cloud')
        await holds(
          b,
          `${card} != null && ${notice}?.textContent.includes('$850.00 of the $1000 budget, past 80%') && ${names}.includes('nightly-sweep')`,
          'the card at 85%',
        )
        for (const look of ['dark', 'light']) {
          await b.script(`document.documentElement.dataset.theme = '${look}'`)
          assert.equal(await value(b, fits), 'true', `${view}, ${look}`)
          const shows = path.join(root, `n24-${view}-${look}.png`)
          await cardInView(b)
          await b.shot(path.relative(artifacts!, shows))
        }
        await b.shot(
          view === 'wide' ? 'budget-card-after.png' : 'budget-card-narrow.png',
        )
        // Every option is whole in its track at the page's own text size.
        assert.equal(
          await value(
            b,
            `(() => { const e = ${block}.querySelector('.m-seg'); return e.scrollWidth <= e.clientWidth })()`,
          ),
          'true',
          `${view}: the slider fits`,
        )
        await b.script("document.documentElement.style.fontSize = '200%'")
        await sleep(600)
        assert.equal(await value(b, fits), 'true', `${view} at 200%`)
        await b.shot(
          path.relative(artifacts!, path.join(root, `n24-${view}-200.png`)),
        )
        await b.close()
      }
      joinRecordings(
        ['n24-warnings-1', 'n24-warnings-2', 'n24-warnings-3'],
        'warnings-motion.mp4',
      )
      keepRecording('n24-sheet', 'pool-sheet-motion.mp4')
      joinRecordings(['n24-block', 'n24-choices'], 'spend-by-motion.mp4')
    } finally {
      for (const page of pages) await page.close()
      await rig.close()
    }
  })

  it('N25 pop-ups on Your account: the page’s own motion, the card on and off, a failed save, the sign-out, the way back to the budget and an untrusted certificate', async () => {
    const n25 = await cluster(path.join(root, 'n25'))
    const master = n25.master.master!
    const pages: Browser[] = []
    const { db } = master.database
    const rows = (): number =>
      Number(
        db.prepare('SELECT COUNT(*) AS n FROM push_subscriptions').get()!.n,
      )
    try {
      const p = clientParameters(
        Buffer.from('n25-paul-padding').toString('hex').slice(0, 32),
        DEFAULT_PASSWORD_COSTS,
      )
      const { id } = await master.people.create(localOperator, {
        name: 'Ada Admin',
        username: 'ada',
        role: 'admin',
        emails: ['ada@example.test'],
        password: {
          clientHash: await clientPasswordHash(PASSWORDS.paul!, p),
          clientParameters: p,
        },
      })
      trust(n25.master)
      const card = (title: string): string =>
        `[...document.querySelectorAll('.m-account .m-card:not([data-ghost] *)')].find((e) => e.querySelector('h2')?.textContent === '${title}')`
      const top = (element: string): string =>
        `${element}.getBoundingClientRect().top - document.querySelector('.m-account').getBoundingClientRect().top`
      const opacity = (element: string): string =>
        `100 * getComputedStyle(${element}).opacity`
      const popUps = card('Pop-up notifications')
      const signIn = card('Sign-in')
      const profile = card('Profile')
      const group = `${popUps}.querySelector('.m-resize > .m-arrive:not([data-ghost])')`
      const popUpButton = `${group}.querySelector('button')`
      const said = `${signIn}.querySelector('.m-resize > .m-swap:not([data-ghost])')`
      const signOut = `[...${signIn}.querySelectorAll('.m-row:not([data-ghost]) button')].at(-1)`
      const form = `${profile}.querySelector('.m-swap:not([data-ghost]) form')`
      const actions = `${form}.querySelector('.m-form__actions')`
      const line = (email: string): string =>
        `${form}.querySelector('li[data-email="${email}"]')`
      const tags = (email: string): string =>
        `${line(email)}.querySelector('.m-resize > .m-row:not([data-ghost])')`
      const failure = `[...${popUps}.querySelectorAll('.m-card__body > .m-grow')][1]`
      const shows = (text: string): string =>
        `${group}?.textContent.includes(${JSON.stringify(text)})`
      const OFF = 'Your computer can show'
      const ON = 'On in this browser.'
      const fits = 'document.documentElement.scrollWidth <= innerWidth'
      const pressPopUps = async (b: Browser): Promise<void> => {
        await b.script(`${popUpButton}.click()`)
      }

      for (const [view, size, scale] of [
        ['wide', '1440x900', 2],
        ['narrow', '390x844', 1],
      ] as const) {
        const recorded = view === 'wide'
        const theme = view === 'wide' ? 'light' : 'dark'
        const look = async (b: Browser): Promise<void> => {
          await b.script(`document.documentElement.dataset.theme = '${theme}'`)
        }
        const b = await browser(`mason-n25-${view}`, n25.master, size, {
          scale,
          kind: 'push',
        })
        pages.push(b)
        await masterSignIn(b, 'ada', PASSWORDS.paul!)
        await holds(b, "location.pathname !== '/sign-in'", 'signed in')
        await b.command('grantPermissions', { permissions: ['notifications'] })
        await b.open('/account')
        await holds(b, shows(OFF), 'Off')
        // A new profile's first subscription takes the push service up to half
        // a minute, which the card's own wait is not for: one goes first.
        await b.script(
          `window.masonWarm = ''; (async () => { const { publicKey } = await (await fetch('/api/v2/push')).json(); const { pushManager } = await navigator.serviceWorker.getRegistration('/push/'); await (await pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: publicKey })).unsubscribe() })().then(() => { window.masonWarm = 'done' }, (error) => { window.masonWarm = String(error) })`,
        )
        const deadline = Date.now() + 150_000
        while ((await value(b, 'window.masonWarm')) === '') {
          assert(Date.now() < deadline, 'Chrome’s push service answers')
          await sleep(1000)
        }
        assert.equal(await value(b, 'window.masonWarm'), 'done')

        // 1. The page opens from another one, its account read held.
        await b.open('/projects')
        await holds(b, "document.querySelector('h1') != null", 'Projects')
        await look(b)
        await b.script(
          `const read = Response.prototype.text; const held = new Promise((resolve) => { window.masonRelease = resolve }); Response.prototype.text = async function () { if (this.url.endsWith('/api/v2/account')) await held; return await read.call(this) }; history.pushState({}, '', '/account'); dispatchEvent(new PopStateEvent('popstate', { state: {} }))`,
        )
        await holds(
          b,
          `${said}?.querySelector('.m-skel') != null && ${shows(OFF)}`,
          'the skeletons',
        )
        await sleep(600)
        if (recorded) await b.command('startRecording', 'n25-popups')
        await sleep(500)
        const opened = await film(
          b,
          `${view}: the account lands`,
          {
            said: `${said}.querySelector('.m-skel') == null ? ${opacity(said)} : 0`,
            form: `${form} == null ? 0 : ${opacity(`${form}.closest('.m-swap')`)}`,
            signOut: `${signOut}.getBoundingClientRect().left`,
          },
          async () => await b.script('window.masonRelease()'),
          `${form} != null && ${signIn}.textContent.includes('Change password')`,
        )
        fades(opened, 'said', 'Sign-in’s text')
        fades(opened, 'form', 'the profile’s form')
        assert(
          new Set(opened.map((frame) => frame.signOut)).size <= 2,
          'Sign out is at its old place, then at its new one, never between',
        )

        // 2. An address added, a saved one marked and unmarked, the new one
        // taken away, then added again and saved.
        const NEW = `${view}@example.test`
        const SAVED = 'ada@example.test'
        const add = async (): Promise<void> => {
          await b.script(
            `${form}.querySelector('button[aria-label="Add an email address"]').click()`,
          )
          await holds(
            b,
            "document.querySelector('.m-formsheet input[name=email]') != null",
            'the sheet',
          )
          await sleep(500)
          await fill(b, '.m-formsheet input[name=email]', NEW)
          await press(b, 'Add', '.m-formsheet')
        }
        const moving = {
          row: `${line(NEW)}?.getBoundingClientRect().height ?? 0`,
          save: top(actions),
        }
        const grown = await film(
          b,
          `${view}: an address is added`,
          moving,
          add,
          `${line(NEW)} != null`,
        )
        for (const key of ['row', 'save']) n14MovesSmoothly(grown, key)
        for (const [button, state] of [
          [`Remove ${SAVED}`, 'removed on Save'],
          [`Keep ${SAVED}`, ''],
        ] as const) {
          await b.script(`window.masonGroup = ${tags(SAVED)}`)
          const swapped = await film(
            b,
            `${view}: ${button}`,
            {
              tags: `${tags(SAVED)} === window.masonGroup ? 0 : ${opacity(tags(SAVED))}`,
            },
            async () =>
              await b.script(
                `${form}.querySelector('button[aria-label="${button}"]').click()`,
              ),
            `${tags(SAVED)} !== window.masonGroup && ${tags(SAVED)}.textContent.includes('${state}')`,
          )
          fades(swapped, 'tags', button)
        }
        const gone = await film(
          b,
          `${view}: the address is taken away`,
          moving,
          async () =>
            await b.script(
              `${form}.querySelector('button[aria-label="Remove ${NEW}"]').click()`,
            ),
          `${line(NEW)} == null`,
        )
        for (const key of ['row', 'save']) n14MovesSmoothly(gone, key)
        await add()
        await holds(b, `${line(NEW)} != null`, 'the address again')
        await sleep(600)
        await b.script(`${actions}.querySelector('button').click()`)
        await holds(
          b,
          "document.querySelector('.m-alert') != null",
          'the confirm',
        )
        await sleep(400)
        await b.script(
          `window.masonForm = ${form}; window.masonAlert = document.querySelector('.m-alert')`,
        )
        const saved = await film(
          b,
          `${view}: the account is saved`,
          {
            form: `${form} === window.masonForm ? 0 : ${opacity(`${form}.closest('.m-swap')`)}`,
            alert: `window.masonAlert.isConnected ? ${opacity("window.masonAlert.closest('.m-scrim')")} : 0`,
          },
          async () => await press(b, 'Save', '.m-alert'),
          `${form} !== window.masonForm && document.querySelector('.m-alert') == null`,
        )
        fades(saved, 'form', 'the saved form')
        assert(
          saved.some((frame) => frame.alert! > 0 && frame.alert! < 100),
          'the confirm fades out, though the form under it is replaced',
        )

        // 3. The first save fails, the next works.
        await b.script(`${popUps}.scrollIntoView({ block: 'center' })`)
        await sleep(400)
        const { push } = master
        const put = push.put.bind(push)
        push.put = (): void => {
          push.put = put
          throw new Error('The master is busy')
        }
        const card3 = {
          group: opacity(group),
          signIn: top(signIn),
          failure: `${failure}.getBoundingClientRect().height`,
        }
        const refused = await film(
          b,
          `${view}: the save fails`,
          card3,
          async () => await pressPopUps(b),
          `${failure}.textContent.includes('The master is busy')`,
        )
        n14MovesSmoothly(refused, 'failure')
        n14MovesSmoothly(refused, 'signIn')
        assert.equal(await value(b, shows(OFF)), 'true', 'still Off')
        assert.equal(rows(), 0)
        const on = await film(
          b,
          `${view}: On`,
          card3,
          async () => await pressPopUps(b),
          `${shows(ON)} && ${failure}.getBoundingClientRect().height === 0`,
        )
        n14MovesSmoothly(on, 'failure')
        n14MovesSmoothly(on, 'signIn')
        fades(on, 'group', 'On')
        assert.equal(rows(), 1)
        const off = await film(
          b,
          `${view}: Off again`,
          card3,
          async () => await pressPopUps(b),
          shows(OFF),
        )
        fades(off, 'group', 'Off')
        assert.equal(rows(), 0)
        await sleep(500)
        if (recorded) await b.command('stopRecording')

        // 4. On by keyboard, the focus going to Turn off.
        await b.script(`${popUpButton}.focus()`)
        await b.command('pressKey', { key: 'Enter' })
        await holds(b, shows(ON), 'On by keyboard')
        await holds(
          b,
          `document.activeElement === ${popUpButton} && document.activeElement.textContent === 'Turn off'`,
          'the focus on Turn off',
        )

        // 5. Still on after a reload, both looks, and text at twice its size.
        const renewed = db.prepare('SELECT id FROM push_subscriptions').get()!
          .id
        await b.open('/account')
        await holds(b, `${shows(ON)} && ${form} != null`, 'On after a reload')
        assert.equal(rows(), 1)
        assert.equal(
          db.prepare('SELECT id FROM push_subscriptions').get()!.id,
          renewed,
        )
        for (const shade of ['dark', 'light']) {
          await b.script(`document.documentElement.dataset.theme = '${shade}'`)
          assert.equal(await value(b, fits), 'true', `${view}, ${shade}`)
          await b.shot(
            path.relative(
              artifacts!,
              path.join(root, `n25-${view}-${shade}.png`),
            ),
          )
        }
        if (view === 'narrow')
          await b.script(
            `${popUps}.scrollIntoView({ block: 'start' }); scrollBy(0, -80)`,
          )
        else await b.script('document.activeElement?.blur(); scrollTo(0, 0)')
        await b.shot(
          view === 'wide' ? 'account-after.png' : 'account-popups-narrow.png',
        )
        await b.script("document.documentElement.style.fontSize = '200%'")
        await sleep(600)
        assert.equal(await value(b, fits), 'true', `${view} at 200%`)
        await b.script("document.documentElement.style.fontSize = ''")

        // 6. Signing out from the menu ends it, and signing in turns nothing on.
        await b.script(
          `document.querySelector('.m-topbar button[aria-label="Your account"]').click()`,
        )
        await sleep(400)
        await press(b, 'Sign out')
        await holds(b, "location.pathname === '/sign-in'", 'signed out')
        assert.equal(rows(), 0)
        assert.equal(
          await value(
            b,
            "(await (await navigator.serviceWorker.getRegistration('/push/')).pushManager.getSubscription()) === null",
          ),
          'true',
          'no subscription is left in the browser',
        )

        // 7. A pop-up's page, signed out: sign-in, and then that page.
        await b.open(BUDGET_PATH)
        await holds(b, "location.pathname === '/sign-in'", 'sign-in')
        await b.type('#sign-in-username', 'ada')
        await b.type('#sign-in-password', PASSWORDS.paul!)
        await b.tap('form[name="sign-in"] button[type="submit"]')
        await holds(
          b,
          `location.pathname === '${BUDGET_PATH}' && document.querySelector('section[aria-label="Monthly budget"]') != null`,
          'the budget’s page',
        )
        assert.equal(rows(), 0)
        await b.close()
        await master.people.update(localOperator, id, { emails: [SAVED] })
      }
      assert.equal(
        db.prepare('SELECT COUNT(*) AS n FROM push_deliveries').get()!.n,
        0,
        'no budget, so nothing was sent',
      )
      keepRecording('n25-popups', 'popups-motion.mp4')

      // 8. Without the certificate's pin, past the browser's warning.
      const u = await browser('mason-n25-untrusted', n25.master, '1440x900', {
        kind: 'untrusted',
      })
      pages.push(u)
      const past = async (): Promise<void> => {
        await u.script("document.getElementById('proceed-link')?.click()")
        await sleep(500)
      }
      await u.open('/sign-in').catch(() => undefined)
      await past()
      await holds(
        u,
        "document.querySelector('#sign-in-username') != null",
        'past the warning',
      )
      await u.type('#sign-in-username', 'ada')
      await u.type('#sign-in-password', PASSWORDS.paul!)
      await u.tap('form[name="sign-in"] button[type="submit"]')
      await holds(u, "location.pathname !== '/sign-in'", 'signed in')
      await u.open('/account')
      await holds(
        u,
        shows('Pop-ups need a certificate this browser trusts'),
        'the certificate’s text',
      )
      assert.equal(await value(u, `${popUpButton} == null`), 'true')
      await u.shot(path.relative(artifacts!, path.join(root, 'n25-cert.png')))
    } finally {
      for (const page of pages) await page.close()
      await n25.close()
    }
  })

  it('N19 the VMs tab: every VM and its cost for an admin, a manager’s own, a row growing in, turning to Removing and collapsing, and no tab for a tester', async () => {
    const rig = await testerRig(path.join(root, 'n19'))
    const { c: n19 } = rig
    const master = n19.master.master!
    const pages: Browser[] = []
    // A destroy waits here, so the page is read while the VM is going.
    let release: () => void = () => undefined
    const released = new Promise<void>((resolve) => {
      release = resolve
    })
    const { destroy } = rig.cloud
    rig.cloud.destroy = async (id: string): Promise<void> => {
      await released
      await destroy.call(rig.cloud, id)
    }
    try {
      const p = clientParameters(
        Buffer.from('n19-paul-padding').toString('hex').slice(0, 32),
        DEFAULT_PASSWORD_COSTS,
      )
      for (const [username, name, role] of [
        ['ada', 'Ada Admin', 'admin'],
        ['mona', 'Mona Manager', 'manager'],
        ['tess', 'Tess Tester', 'tester'],
      ] as const)
        await master.people.create(localOperator, {
          name,
          username,
          role,
          emails: [`${username}@example.test`],
          password: {
            clientHash: await clientPasswordHash(PASSWORDS.paul!, p),
            clientParameters: p,
          },
        })
      const { id: mona } = master.database.db
        .prepare("SELECT id FROM accounts WHERE username='mona'")
        .get() as { id: number }
      await master.settings.set(localOperator, 'cloud', {
        monthlyBudget: 200,
        pools: [
          {
            name: 'linux-cloud',
            type: 'linux',
            account: 'do',
            region: 'nyc3',
            size: 's-4vcpu-8gb',
            image: 'ubuntu-24-04-x64',
            labels: ['tester'],
            maxNodes: 10,
          },
          {
            name: 'proxmox-tests',
            type: 'pve',
            account: rig.hostAccount,
            image: '9000',
            cpus: 4,
            memoryGb: 18,
            diskGb: 40,
            labels: ['tester'],
            maxNodes: 1,
          },
        ],
      })
      const person = {
        role: 'manager',
        accountId: mona,
        label: `account:${mona}`,
      } as const
      const cli = master.keys.create(person, {
        name: 'mona CLI',
        role: 'manager',
      })
      const wanted = (purpose: string): Json => ({
        platform: { os: 'ubuntu', version: '24.04' },
        ttlMinutes: 180,
        purpose,
      })
      const make = async (purpose: string, key?: string): Promise<string> => {
        const reply = await n19.api(
          'POST',
          '/api/v2/test-machines',
          wanted(purpose),
          key,
        )
        assert.equal(reply.status, 201, reply.text)
        return String(reply.json.id)
      }
      // The first goes to the VM host, which is free; the rest to droplets.
      const made = [
        await make('Preview stack 1'),
        await make('Test run 408'),
        await make('Test run 409'),
        await make('Preview stack 2'),
        (await master.testMachines.create(person, wanted('Checkout tests'))).id,
        await make('Upgrade test', cli.token),
      ]
      for (const [n, id] of made.entries()) {
        await n19.until(
          () => master.testMachines.get(localOperator, id).state === 'ready',
          30_000,
        )
        master.database.db
          .prepare(
            'UPDATE test_machines SET created_at=created_at-?1, expires_at=expires_at-?1 WHERE id=?2',
          )
          .run((made.length - n) * 17 * 60_000, id)
      }
      trust(n19.master)
      const signedIn = async (
        name: string,
        who: string,
        size: string,
      ): Promise<Browser> => {
        const page = await browser(name, n19.master, size, { scale: 2 })
        pages.push(page)
        await masterSignIn(page, who, PASSWORDS.paul!)
        await holds(page, "location.pathname !== '/sign-in'", 'signed in')
        await page.open('/test-devices?tab=vms')
        return page
      }
      const rows = "document.querySelectorAll('[data-vm]').length"
      const sum = "document.querySelector('.m-testdevices__sum').textContent"
      const fits = 'document.documentElement.scrollWidth <= innerWidth'
      const row = (id: string): string =>
        `document.querySelector('[data-vm="${id}"]')`
      const purposes =
        "[...document.querySelectorAll('[data-vm] .m-testdevices__text > strong')].map((e) => e.textContent).join()"
      const settle = async (): Promise<void> =>
        await new Promise((resolve) => setTimeout(resolve, 700))
      // 1. An admin sees all six, newest first, with their count and sum.
      const wide = await signedIn('mason-n19', 'ada', '1440x900')
      await holds(wide, `${rows} === 6`, 'six VMs')
      assert.equal(
        await value(wide, purposes),
        'Upgrade test,Checkout tests,Preview stack 2,Test run 409,Test run 408,Preview stack 1',
      )
      assert.equal(await value(wide, sum), '6 running · $0.36 an hour')
      assert.equal(
        await value(
          wide,
          `${row(made[0]!)}.children[1].textContent + ' ' + ${row(made[1]!)}.children[1].textContent`,
        ),
        'VM hostlocal-pve DigitalOceannyc3',
      )
      assert.equal(await value(wide, fits), 'true', 'no sideways scroll')
      await settle()
      await wide.shot('test-devices-tabs-after.png')
      // 2. One made through the API grows in; destroyed, it says so, then collapses.
      const log: string[] = []
      const sampled = async (
        what: string,
        id: () => string,
        act: () => Promise<void>,
        done: () => string,
      ): Promise<void> => {
        await wide.script(
          n14SampleScript(
            {
              list: "document.querySelector('.m-testdevices__vms').getBoundingClientRect().height",
              last: `${row(made[0]!)}.getBoundingClientRect().top`,
            },
            8_000,
          ),
        )
        await act()
        const from = Date.now()
        await holds(wide, done(), `${what}: ${id()}`)
        assert(Date.now() - from < 6_500, `${what} within 6 s`)
        await holds(wide, 'window.masonN14.done === true', `${what}: frames`)
        const frames = JSON.parse(
          await value(wide, 'JSON.stringify(window.masonN14.list)'),
        ) as N14Frame[]
        const moves = ['list', 'last'].map((key) => {
          const m = n14MovesSmoothly(frames, key)
          return `${key}: ${m.from} → ${m.to} px, ${m.between} frames strictly between, largest step ${m.largest.toFixed(1)} px`
        })
        log.push(...frameLog(what, frames, moves))
      }
      await wide.command('startRecording', 'n19-vms')
      await settle()
      let added = ''
      await sampled(
        'A VM made through the API grows in',
        () => added,
        async () => {
          added = await make('Test run 410')
        },
        () => `${row(added)}?.dataset.open === ''`,
      )
      await holds(
        wide,
        `${sum} === '7 running · $0.43 an hour'`,
        'the count and the sum',
      )
      await n19.until(
        () => master.testMachines.get(localOperator, added).state === 'ready',
        30_000,
      )
      await holds(wide, `${row(added)}.textContent.includes('Ready')`, 'Ready')
      const height = await value(wide, `${row(added)}.offsetHeight`)
      const gone = await n19.api('DELETE', `/api/v2/test-machines/${added}`)
      assert.equal(gone.status, 202, gone.text)
      await holds(
        wide,
        `${row(added)}.textContent.includes('Removing')`,
        'Removing',
      )
      await holds(
        wide,
        `${row(added)}.lastElementChild.textContent === '—'`,
        'no time left while it is removed',
      )
      await settle()
      assert.equal(await value(wide, `${row(added)}.offsetHeight`), height)
      await sampled(
        'Destroyed, its row collapses',
        () => added,
        async () => {
          release()
          await Promise.resolve()
        },
        () => `${row(added)} == null`,
      )
      await holds(
        wide,
        `${sum} === '6 running · $0.36 an hour'`,
        'the sum again',
      )
      await settle()
      await wide.command('stopRecording')
      keepRecording('n19-vms', 'vms-motion.mp4')
      writeFileSync(path.join(root, 'n19-vms-frames.log'), log.join('\n'))
      // 3. A manager sees the two they made, one with their own key.
      const manager = await signedIn('mason-n19-mona', 'mona', '1440x900')
      await holds(manager, `${rows} === 2`, 'their two')
      assert.equal(
        await value(manager, purposes),
        'Upgrade test,Checkout tests',
      )
      assert.equal(await value(manager, sum), '2 running · $0.14 an hour')
      await manager.visible(
        'Your active Tester VMs from the cloud pools. Each is a temporary VM, which is removed when idle or when its time ends.',
      )
      await settle()
      await manager.shot('vms-manager.png')
      // 4. A tester has no VMs tab, and its address shows Devices.
      const tester = await signedIn('mason-n19-tess', 'tess', '1440x900')
      await holds(
        tester,
        "document.querySelector('.m-card[aria-label=Devices]') != null",
        'Devices',
      )
      assert.equal(
        await value(
          tester,
          "document.querySelector('nav[aria-label=\"Test devices\"]') == null && document.querySelector('.m-testdevices__sum') == null",
        ),
        'true',
      )
      // 5. The smallest window with the table shows every column and id whole.
      const small = await signedIn('mason-n19-small', 'ada', '1280x900')
      await holds(small, `${rows} === 6`, 'six rows')
      assert.equal(
        await value(
          small,
          "(() => { const wrap = document.querySelector('.m-table-wrap'); return wrap.scrollWidth <= wrap.clientWidth && [...wrap.querySelectorAll('.m-grow__clip')].every((e) => e.scrollWidth <= e.clientWidth) })()",
        ),
        'true',
        'the table fits its card',
      )
      await settle()
      await small.shot('vms-small.png')
      // 6. Cards on a phone; both themes, and text at twice its size.
      const narrow = await signedIn('mason-n19-narrow', 'ada', '390x844')
      await holds(narrow, `${rows} === 6`, 'six cards')
      assert.equal(
        await value(narrow, "document.querySelector('table') == null"),
        'true',
      )
      for (const [page, name] of [
        [wide, 'wide'],
        [narrow, 'narrow'],
      ] as const) {
        for (const look of ['light', 'dark']) {
          await page.script(
            `document.documentElement.dataset.theme = '${look}'`,
          )
          assert.equal(await value(page, fits), 'true', `${name}, ${look}`)
          if (process.env.MASON_N19_SHOTS != null) {
            await settle()
            await page.shot(`n19-${name}-${look}.png`)
          }
        }
        await page.script("document.documentElement.style.fontSize = '200%'")
        await settle()
        assert.equal(await value(page, fits), 'true', `${name} at 200%`)
        assert.equal(
          await value(
            page,
            "[...document.querySelectorAll('[data-vm] .m-status')].every((e) => e.getBoundingClientRect().right <= e.closest('.m-grow__clip').getBoundingClientRect().right + 0.5)",
          ),
          'true',
          `${name} at 200%: each state shows whole`,
        )
        if (process.env.MASON_N19_SHOTS != null)
          await page.shot(`n19-${name}-200.png`)
        await page.script("document.documentElement.style.fontSize = ''")
      }
    } finally {
      release()
      for (const page of pages) await page.close()
      await rig.close()
    }
  })

  it('N20 the VMs tab says how busy each VM is: a figure fades to its next, and an idle line collapses once its VM is used, and the load averages take a second line where they need one', async () => {
    // The master's clock starts behind, so the VMs have readings and an idle
    // time once it has caught up with the browser's.
    const MINUTE = 60_000
    let behind = 24 * MINUTE
    const now = (): number => Date.now() - behind
    const rig = await testerRig(path.join(root, 'n20'), {
      now,
      testMachines: { monitorMs: 3_600_000, reaperMs: 3_600_000 },
    })
    const { c: n20 } = rig
    const master = n20.master.master!
    const pages: Browser[] = []
    let used: InstanceType<typeof ssh2.Client> | undefined
    try {
      const p = clientParameters(
        Buffer.from('n20-paul-padding').toString('hex').slice(0, 32),
        DEFAULT_PASSWORD_COSTS,
      )
      await master.people.create(localOperator, {
        name: 'Ada Admin',
        username: 'ada',
        role: 'admin',
        emails: ['ada@example.test'],
        password: {
          clientHash: await clientPasswordHash(PASSWORDS.paul!, p),
          clientParameters: p,
        },
      })
      await master.settings.set(localOperator, 'cloud', {
        monthlyBudget: 200,
        pools: [
          {
            name: 'linux-cloud',
            type: 'linux',
            account: 'do',
            region: 'nyc3',
            size: 's-4vcpu-8gb',
            image: 'ubuntu-24-04-x64',
            labels: ['tester'],
            maxNodes: 10,
          },
        ],
      })
      const make = async (purpose: string): Promise<string> => {
        const reply = await n20.api('POST', '/api/v2/test-machines', {
          platform: { os: 'ubuntu', version: '24.04' },
          ttlMinutes: 180,
          purpose,
        })
        assert.equal(reply.status, 201, reply.text)
        const id = String(reply.json.id)
        await n20.until(
          () => master.testMachines.get(localOperator, id).state === 'ready',
          30_000,
        )
        return id
      }
      const started = now()
      const monitorOf = (id: string): FakeMonitor => {
        const { monitor } = rig.cloud.guests.get(id)!
        monitor.uptime = (): number => 60 + (now() - started) / 1000
        return monitor
      }
      const mac = await make('Checkout on macOS')
      master.database.db
        .prepare("UPDATE test_machines SET os='macos' WHERE id=?")
        .run(mac)
      behind -= MINUTE
      const busy = await make('Test run 408')
      behind -= MINUTE
      const idle = await make('Preview stack 1')
      const [busyMonitor, idleMonitor] = [monitorOf(busy), monitorOf(idle)]
      const GB = 2 ** 30
      for (const [monitor, used, disk] of [
        [busyMonitor, 5.4, 98e9],
        [idleMonitor, 1.1, 21e9],
      ] as const)
        Object.assign(monitor.reading, {
          cores: 4,
          memoryTotalBytes: 7.8 * GB,
          memoryUsedBytes: used * GB,
          diskTotalBytes: 160e9,
          diskUsedBytes: disk,
        })
      let last = started
      /** Two minutes on: what each VM did since the last collection, and the next. */
      const pass = async (
        busyShare: number,
        load = [busyShare * 4, 1.2, 0.9],
      ): Promise<void> => {
        behind -= 2 * MINUTE
        const seconds = (now() - last) / 1000
        last += seconds * 1000
        const { reading } = busyMonitor
        reading.busySeconds += busyShare * 4 * seconds
        reading.receivedBytes += (26 * 1000 * seconds) / 8
        reading.sentBytes += (1700 * 1000 * seconds) / 8
        reading.cpuPeakPercent = Math.min(100, busyShare * 130)
        reading.load = load
        idleMonitor.reading.busySeconds += 0.002 * 4 * seconds
        idleMonitor.reading.sentBytes += (0.4 * 1000 * seconds) / 8
        idleMonitor.reading.receivedBytes += (0.6 * 1000 * seconds) / 8
        await master.monitors.tick()
      }
      while (behind > 2 * MINUTE) await pass(0.38)
      const fresh = await make('Test run 409')

      trust(n20.master)
      let count = 4
      const signedIn = async (
        name: string,
        size: string,
        scale: 1 | 2 = 2,
      ): Promise<Browser> => {
        const page = await browser(name, n20.master, size, { scale })
        pages.push(page)
        await masterSignIn(page, 'ada', PASSWORDS.paul!)
        await holds(page, "location.pathname !== '/sign-in'", 'signed in')
        await page.open('/test-devices?tab=vms')
        await page.script("document.documentElement.dataset.theme = 'light'")
        await holds(
          page,
          `document.querySelectorAll('[data-vm]').length === ${count}`,
          `${count} VMs`,
        )
        return page
      }
      const fits = 'document.documentElement.scrollWidth <= innerWidth'
      const row = (id: string): string =>
        `document.querySelector('[data-vm="${id}"]')`
      /** A row's CPU, Memory, Network and Ends in, as they read. */
      const figures = async (page: Browser, id: string): Promise<string[]> =>
        JSON.parse(
          await value(
            page,
            `JSON.stringify([...${row(id)}.children].slice(5).map((e) => [...e.querySelector('.m-testdevices__text').children].map((line) => line.textContent).filter(Boolean).join(' / ')))`,
          ),
        ) as string[]
      const settle = async (): Promise<void> =>
        await new Promise((resolve) => setTimeout(resolve, 700))

      // 1. Each VM's figures, and how long the idle one has been.
      const wide = await signedIn('mason-n20', '1440x900')
      await wide.visible(
        'Currently active Tester VMs from the cloud pools. Each is a temporary VM, which is removed when idle or when its time ends.',
      )
      assert.deepEqual((await figures(wide, busy)).slice(0, 3), [
        '38% / 1.5 1.2 0.9',
        '69% / Disk 61%',
        '↓ 26 kbps / ↑ 1.7 Mbps',
      ])
      const quiet = await figures(wide, idle)
      assert.deepEqual(quiet.slice(0, 3), [
        '0.2% / 0.0 0.0 0.0',
        '14% / Disk 13%',
        '↓ 0.6 kbps / ↑ 0.4 kbps',
      ])
      assert.match(quiet[3]!, /^\d h( \d+ m)? \/ Idle \d+ m of 30$/)
      for (const id of [fresh, mac])
        assert.deepEqual((await figures(wide, id)).slice(0, 3), ['—', '—', '—'])
      await settle()
      await wide.shot('vms-tab-after.png')

      // 2. A new reading fades in, with no reload.
      const log: string[] = []
      const sampled = async (
        what: string,
        reads: Record<string, string>,
        act: () => Promise<void>,
        done: string,
        page = wide,
      ): Promise<N14Frame[]> => {
        await page.script(n14SampleScript(reads, 8_000))
        await holds(page, 'window.masonN14.list.length >= 3', 'sampling')
        await act()
        const from = Date.now()
        await holds(page, done, what)
        assert(Date.now() - from < 6_500, `${what} within 6 s`)
        await holds(page, 'window.masonN14.done === true', `${what}: frames`)
        return JSON.parse(
          await value(page, 'JSON.stringify(window.masonN14.list)'),
        ) as N14Frame[]
      }
      const cpu = `${row(busy)}.children[5].querySelector('.m-arrive:not([data-ghost])')`
      await wide.script('window.masonN20 = true')
      const faded = await sampled(
        'The CPU figure',
        {
          opacity: `100 * getComputedStyle(${cpu}).opacity`,
          next: `${cpu}.textContent === '91%' ? 1 : 0`,
        },
        async () => await pass(0.91),
        `${cpu}.textContent === '91%'`,
      )
      assert(
        faded.some((f) => f.next === 1 && f.opacity! > 0 && f.opacity! < 100),
        `the new figure fades in: ${faded.map((f) => `${f.next}/${f.opacity}@${f.t}`).join(' ')}`,
      )
      log.push(...frameLog('The CPU figure fades to its next', faded, []))

      // 3. An SSH session on the idle VM: its line collapses. The table's row
      // keeps its two lines; on a phone the cards below move up.
      const narrow = await signedIn('mason-n20-narrow', '390x844')
      const still = `!${row(idle)}.textContent.includes('Idle')`
      const pair = sshKeyPair()
      const trade = await n20.api(
        'POST',
        `/api/v2/test-machines/${idle}/ssh-certificate`,
        { publicKey: pair.public },
      )
      const moved = await sampled(
        'The idle line gone',
        {
          line: `${row(idle)}.children[8].querySelector('.m-testdevices__text > .m-grow').getBoundingClientRect().height`,
          below: `${row(busy)}.getBoundingClientRect().top`,
        },
        async () => {
          await narrow.script(
            n14SampleScript(
              {
                card: `${row(idle)}.getBoundingClientRect().height`,
                below: `${row(busy)}.getBoundingClientRect().top`,
              },
              8_000,
            ),
          )
          const client = new ssh2.Client()
          used = client
          await new Promise<void>((resolve, reject) => {
            client.once('ready', resolve)
            client.once('error', reject)
            client.connect({
              sock: master.relay.connect(idle),
              username: idle,
              authHandler: certAuth(
                idle,
                certKey(pair.private, trade.json.certificate as string),
              ),
              hostVerifier: () => true,
            })
          })
        },
        still,
      )
      await holds(narrow, still, 'the card’s idle line gone')
      await holds(narrow, 'window.masonN14.done === true', 'the card’s frames')
      const cards = JSON.parse(
        await value(narrow, 'JSON.stringify(window.masonN14.list)'),
      ) as N14Frame[]
      assert.equal(
        new Set(moved.map((frame) => frame.below)).size,
        1,
        'no row of the table moves',
      )
      const moves = (
        [
          [moved, 'line'],
          [cards, 'card'],
          [cards, 'below'],
        ] as const
      ).map(([frames, key]) => {
        const m = n14MovesSmoothly(frames, key)
        return `${key}: ${m.from} → ${m.to} px, ${m.between} frames strictly between, largest step ${m.largest.toFixed(1)} px`
      })
      log.push(
        ...frameLog('The idle line collapses in the table', moved, moves),
        ...frameLog('It collapses on the cards', cards, []),
      )
      assert.equal(await value(wide, 'window.masonN20'), 'true', 'no reload')

      // 4. In the table's narrower columns: a figure fades to its next, a VM's
      // first reading grows its second lines in, and averages of 10 and more
      // ease the row to a second line, the row below moving with it.
      const added = await make('Test run 410')
      count = 5
      // This visit installs the new VM's monitor; the next one reads it.
      await pass(0.4, [9.9, 9.8, 9.7])
      // Recorded at one pixel a point: drawn without a GPU, twice that films a few frames a second.
      const middle = await signedIn('mason-n20-1366', '1366x900', 1)
      const line = (id: string): string =>
        `${row(id)}.children[5].querySelector('.m-testdevices__text > .m-grow').getBoundingClientRect().height`
      assert.match((await figures(middle, added))[0]!, /^—$/)
      assert.equal((await figures(middle, busy))[0], '40% / 9.9 9.8 9.7')
      await middle.command('startRecording', 'n20-load')
      await settle()
      const grown = await sampled(
        'The first reading',
        { line: line(added) },
        async () => await pass(0.62, [9.9, 9.8, 9.7]),
        `${row(added)}.querySelector('.m-testdevices__load') != null`,
        middle,
      )
      const wrapped = await sampled(
        'Averages of 10 and more',
        {
          line: line(busy),
          row: `${row(busy)}.getBoundingClientRect().height`,
          below: `${row(mac)}.getBoundingClientRect().top`,
          load: `(() => { const e = ${row(busy)}.querySelector('.m-testdevices__load'); return e.textContent === '12.4 10.8 11.2' ? e.getBoundingClientRect().height : 0 })()`,
        },
        async () => await pass(0.97, [12.4, 10.8, 11.2]),
        `${row(busy)}.textContent.includes('12.4 10.8 11.2')`,
        middle,
      )
      const drawn = new Set(
        wrapped.map((frame) => frame.load!).filter((height) => height > 0),
      )
      assert.equal(drawn.size, 1, 'each value is on its line from the first')
      await settle()
      await middle.command('stopRecording')
      keepRecording('n20-load', 'vms-load-motion.mp4')
      const eased = (
        [
          [grown, 'line'],
          [wrapped, 'line'],
          [wrapped, 'row'],
          [wrapped, 'below'],
        ] as const
      ).map(([frames, key]) => {
        const m = n14MovesSmoothly(frames, key)
        assert(m.to > m.from, `${key} grows: ${m.from} → ${m.to}`)
        return `${key}: ${m.from} → ${m.to} px, ${m.between} frames strictly between, largest step ${m.largest.toFixed(1)} px`
      })
      log.push(
        ...frameLog(
          'A first reading grows its line in',
          grown,
          eased.slice(0, 1),
        ),
        ...frameLog('The load takes a second line', wrapped, eased.slice(1)),
      )
      writeFileSync(path.join(root, 'n20-vms-frames.log'), log.join('\n'))

      // 5. The table fits its card from its smallest window up, each cell
      // whole, beside a scroll bar that takes width too.
      const whole =
        "(() => { const wrap = document.querySelector('.m-table-wrap'); return wrap.scrollWidth <= wrap.clientWidth && [...wrap.querySelectorAll('.m-grow__clip')].every((e) => e.scrollWidth <= e.clientWidth) })()"
      const small = await signedIn('mason-n20-1280', '1280x900')
      for (const [page, width] of [
        [wide, 1440],
        [middle, 1366],
        [small, 1280],
      ] as const) {
        await holds(
          page,
          `${row(busy)}.textContent.includes('12.4 10.8 11.2')`,
          `the averages at ${width}`,
        )
        for (const bar of [0, 15]) {
          await page.script(
            `document.documentElement.style.width = 'calc(100vw - ${bar}px)'`,
          )
          await settle()
          const at = `${width} less ${bar}`
          assert.equal(await value(page, whole), 'true', `the table at ${at}`)
          assert.equal(await value(page, fits), 'true', `the page at ${at}`)
        }
        await page.script("document.documentElement.style.width = ''")
        await settle()
        if (page === wide) continue
        // A picture leaves a scroll bar's width out, which at 1280 draws cards.
        await page.script("document.documentElement.style.overflow = 'hidden'")
        await page.shot(`vms-tab-${width}.png`)
        await page.script("document.documentElement.style.overflow = ''")
      }

      // 6. The same as cards on a phone; both themes, and text at twice its size.
      assert.equal(
        await value(
          narrow,
          `[...${row(busy)}.querySelectorAll('dt')].map((e) => e.textContent).join()`,
        ),
        'Provider,Size,State,Running,CPU,Memory,Disk,Network,Ends in',
      )
      await narrow.script(
        `${row(busy)}.scrollIntoView({ block: 'start', behavior: 'instant' })`,
      )
      await settle()
      await narrow.shot('vms-tab-narrow.png')
      for (const [page, name] of [
        [wide, 'wide'],
        [narrow, 'narrow'],
      ] as const) {
        for (const look of ['light', 'dark']) {
          await page.script(
            `document.documentElement.dataset.theme = '${look}'`,
          )
          assert.equal(await value(page, fits), 'true', `${name}, ${look}`)
          await settle()
          await page.shot(`n20-${name}-${look}.png`)
        }
        await page.script("document.documentElement.style.fontSize = '200%'")
        await settle()
        assert.equal(await value(page, fits), 'true', `${name} at 200%`)
        await page.shot(`n20-${name}-200.png`)
        await page.script("document.documentElement.style.fontSize = ''")
      }
    } finally {
      used?.end()
      for (const page of pages) await page.close()
      await rig.close()
    }
  })

  it('N26 each node’s card ends with a line and how busy it is: a figure fades to its next, the second lines grow in with a first reading, the load takes a second line where it needs one, and every figure is whole on a phone', async () => {
    const none = { platform: 'win32' as const }
    const n26 = await cluster(path.join(root, 'n26'), {
      workers: [
        { name: 'granite', monitor: none },
        { name: 'quarry', monitor: none, setup: false },
        { name: 'basalt', monitor: none, setup: false, labels: ['hold'] },
        { name: 'slate', monitor: none, setup: false },
      ],
    })
    const master = n26.master.master!
    const gate = path.join(root, 'n26-gate')
    const pages: Browser[] = []
    try {
      await n26.startHost('builds', { monitor: none })
      const p = clientParameters(
        Buffer.from('n26-paul-padding').toString('hex').slice(0, 32),
        DEFAULT_PASSWORD_COSTS,
      )
      await master.people.create(localOperator, {
        name: 'Ada Admin',
        username: 'ada',
        role: 'admin',
        emails: ['ada@example.test'],
        password: {
          clientHash: await clientPasswordHash(PASSWORDS.paul!, p),
          clientParameters: p,
        },
      })
      // basalt is busy with a stage that runs until the gate's file is there.
      const repo = n26.repo('fixtures/hold')
      repo.commit({
        'Masonfile.ts': `
import type { Setup, Stage } from '@mason/types'
export function setup(m: Setup) {
  m.apiVersion(1)
  m.workflow('hold', { triggers: [{ request: true }] }, (w) => {
    w.stage('hold', { on: { labels: ['hold'] }, run: hold })
  })
}
export async function hold(ctx: Stage) {
  const { existsSync } = await import('node:fs')
  while (!existsSync(${JSON.stringify(gate)})) await new Promise((resolve) => setTimeout(resolve, 250))
}
`,
      })
      master.saveProject(localOperator, 'hold', {
        name: 'Hold',
        repository: repo.url,
        rules: [{ pattern: 'master', mode: 'request' }],
        apps: [],
      })
      const created = await n26.api('POST', '/api/v2/runs', {
        project: 'hold',
        branch: 'master',
        workflow: 'hold',
      })
      assert.equal(created.status, 202, created.text)
      await n26.until(
        () => master.scheduler.busy(n26.fingerprint('basalt')),
        120_000,
        'basalt running the stage',
      )
      const GB = 2 ** 30
      /** A node says how busy it is, over its own link. */
      const says = (name: string, fields: Record<string, unknown>): void =>
        void master.nodeMonitors.methods().events!['node.monitor']!(
          {
            ageMs: 0,
            cpuPercent: 38,
            cpuPeakPercent: 61,
            load: [1.9, 2.8, 2.4],
            memoryUsedBytes: 21.6 * GB,
            memoryTotalBytes: 64 * GB,
            diskUsedBytes: 610e9,
            diskTotalBytes: 994e9,
            receivedKbps: 26,
            sentKbps: 1700,
            ...fields,
          },
          master.registry.link(n26.fingerprint(name))!,
        )
      const everyOne = (): void => {
        says('granite', {})
        says('basalt', { cpuPercent: 91, load: [12.4, 10.8, 11.2] })
        says('builds', { cpuPercent: 3, load: [0.2, 0.1, 0.1] })
      }
      says('slate', {})
      await n26.stopWorker('slate')
      await n26.until(
        () => master.registry.link(n26.fingerprint('slate')) == null,
        20_000,
        'slate offline',
      )
      everyOne()

      trust(n26.master)
      const card = (name: string): string =>
        `document.querySelector('[data-node="${name}"]')`
      const signedIn = async (
        name: string,
        size: string,
        scale: 1 | 2,
      ): Promise<Browser> => {
        const page = await browser(name, n26.master, size, { scale })
        pages.push(page)
        await masterSignIn(page, 'ada', PASSWORDS.paul!)
        await holds(page, "location.pathname !== '/sign-in'", 'signed in')
        await page.open('/nodes')
        await page.script("document.documentElement.dataset.theme = 'light'")
        await holds(
          page,
          "document.querySelectorAll('.m-nodes__monitor').length === 5",
          'five nodes',
        )
        // A phone's scroll bar lies over the page; this Chrome's takes 15 px.
        if (page !== pages[0])
          await page.script(
            "document.documentElement.style.scrollbarWidth = 'none'",
          )
        await pause()
        return page
      }
      const fits = 'document.documentElement.scrollWidth <= innerWidth'
      const cells = async (page: Browser, name: string): Promise<string[]> =>
        JSON.parse(
          await value(
            page,
            `JSON.stringify([...${card(name)}.querySelectorAll('.m-nodes__monitor td')].map((cell) => [...cell.querySelector('.m-testdevices__text').children].map((line) => line.textContent).filter(Boolean).join(' / ')))`,
          ),
        ) as string[]
      /** Looks away from the page and back, which reads the nodes at once. */
      const readAgain = async (page: Browser): Promise<void> => {
        await page.script(
          "const away = (hidden) => { Object.defineProperty(document, 'hidden', { configurable: true, value: hidden }); document.dispatchEvent(new Event('visibilitychange')) }; away(true); setTimeout(() => away(false), 100)",
        )
      }
      const log: string[] = []
      // 1. Every card ends with the line, then the table, inside the card.
      const wide = await signedIn('mason-n26', '1440x900', 2)
      const ends =
        "[...document.querySelectorAll('[data-node]')].every((card) => { const wrap = card.lastElementChild; const [a, b] = [card.getBoundingClientRect(), wrap.getBoundingClientRect()]; return wrap.matches('.m-nodes__monitor') && wrap.previousElementSibling.matches('.m-card__body') && getComputedStyle(wrap).borderTopWidth === '1px' && b.left >= a.left && b.right <= a.right && b.bottom <= a.bottom && wrap.scrollWidth <= wrap.clientWidth && parseFloat(getComputedStyle(wrap).borderBottomLeftRadius) === parseFloat(getComputedStyle(card).borderBottomLeftRadius) - 1 })"
      assert.equal(await value(wide, ends), 'true', 'the line and the table')
      assert.equal(
        await value(
          wide,
          `[...${card('granite')}.querySelectorAll('th')].map((e) => e.textContent).join()`,
        ),
        'CPU,Memory,Network',
      )
      assert.deepEqual(await cells(wide, 'granite'), [
        '38% / 1.9 2.8 2.4',
        '34% / Disk 61%',
        '↓ 26 kbps / ↑ 1.7 Mbps',
      ])
      assert.equal((await cells(wide, 'basalt'))[0], '91% / 12.4 10.8 11.2')
      assert.equal((await cells(wide, 'builds'))[0], '3.0% / 0.2 0.1 0.1')
      for (const name of ['quarry', 'slate'])
        assert.deepEqual(await cells(wide, name), ['—', '—', '—'], name)
      for (const [name, word] of [
        ['basalt', 'Busy'],
        ['slate', 'Offline'],
      ] as const)
        assert.equal(
          await value(
            wide,
            `${card(name)}.querySelector('.m-status').textContent.includes('${word}')`,
          ),
          'true',
          word,
        )
      await wide.shot('n26-wide.png')

      // 2. The page reads again by itself: the next figure fades in, with no
      // reload, and nothing else moves.
      await wide.script('window.masonN26 = true')
      const cpu = `${card('granite')}.querySelector('td .m-arrive:not([data-ghost])')`
      const box = (of: string): string => `(${of}).getBoundingClientRect()`
      const place = (of: string): string => `${box(of)}.top + scrollY`
      const cell = (name: string, at: number): string =>
        `${card(name)}.querySelectorAll('td .m-testdevices__text')[${at}]`
      const still = {
        card: `${box(card('granite'))}.height`,
        below: place(card('quarry')),
        last: place(card('builds')),
        load: place(`${card('granite')}.querySelector('.m-testdevices__load')`),
        memory: `${box(cell('granite', 1))}.left`,
        network: `${box(cell('granite', 2))}.left`,
      }
      const faded = await paintedFrames(
        wide,
        'The CPU figure',
        {
          ...still,
          opacity: `100 * getComputedStyle(${cpu}).opacity`,
          next: `${cpu}.textContent === '91%' ? 1 : 0`,
        },
        38_000,
        async () => {
          says('granite', { cpuPercent: 91 })
          // Its own read comes within 30 seconds of the last.
          await pause(5_000)
        },
        `${cpu}.textContent === '91%'`,
      )
      assert(
        faded.some((f) => f.next === 1 && f.opacity! > 0 && f.opacity! < 100),
        'the new figure fades in',
      )
      for (const key of Object.keys(still))
        assert.equal(
          new Set(faded.map((frame) => frame[key])).size,
          1,
          `${key} does not move`,
        )
      assert.equal(await value(wide, 'window.masonN26'), 'true', 'no reload')
      const turn = faded.findIndex((frame) => frame.next === 1)
      log.push(
        ...frameLog(
          'The CPU figure fades to its next, the frames around it',
          faded.slice(Math.max(0, turn - 5), turn + 40),
          [`${faded.length} frames in all; nothing else moved in any`],
        ),
      )

      // 3. On the smallest phone, filmed: a figure fades, a first reading
      // grows its second lines in, and averages of 10 and more take a second
      // line, the cards below moving with each.
      const small = await signedIn('mason-n26-320', '320x844', 1)
      everyOne()
      says('granite', { load: [9.9, 9.8, 9.7] })
      await readAgain(small)
      await holds(
        small,
        `${card('granite')}.textContent.includes('9.9 9.8 9.7')`,
        'the load on one line',
      )
      const line = (name: string): string =>
        `${box(`${card(name)}.querySelector('.m-testdevices__text > .m-grow')`)}.height`
      const show = async (name: string): Promise<void> => {
        await small.script(
          `scrollTo({ top: ${place(`${card(name)}.querySelector('.m-nodes__monitor')`)} - 300, behavior: 'instant' })`,
        )
        await pause()
      }
      await show('granite')
      await small.command('startRecording', 'n26-cards')
      await pause()
      says('granite', { cpuPercent: 64, load: [9.9, 9.8, 9.7] })
      await readAgain(small)
      await holds(small, `${cpu}.textContent === '64%'`, 'the next figure')
      await pause(1_500)
      await show('quarry')
      const grown = await paintedFrames(
        small,
        'The first reading',
        { line: line('quarry'), below: place(card('basalt')) },
        6_000,
        async () => {
          says('quarry', { cpuPercent: 12, load: [0.4, 0.3, 0.2] })
          await readAgain(small)
        },
        `${card('quarry')}.querySelector('.m-testdevices__load') != null`,
      )
      await show('granite')
      const wrapped = await paintedFrames(
        small,
        'Averages of 10 and more',
        {
          line: line('granite'),
          card: `${box(card('granite'))}.height`,
          below: place(card('quarry')),
        },
        6_000,
        async () => {
          says('granite', { cpuPercent: 97, load: [12.4, 10.8, 11.2] })
          await readAgain(small)
        },
        `${card('granite')}.textContent.includes('12.4 10.8 11.2')`,
      )
      await small.command('stopRecording')
      keepRecording('n26-cards', 'node-cards-motion.mp4')
      const eased = (
        [
          [grown, 'line'],
          [grown, 'below'],
          [wrapped, 'line'],
          [wrapped, 'card'],
          [wrapped, 'below'],
        ] as const
      ).map(([frames, key]) => {
        const m = n14MovesSmoothly(frames, key)
        assert(m.to > m.from, `${key} grows: ${m.from} → ${m.to}`)
        return `${key}: ${m.from} → ${m.to} px, ${m.between} frames strictly between, largest step ${m.largest.toFixed(1)} px`
      })
      log.push(
        ...frameLog(
          'A first reading grows its lines in',
          grown,
          eased.slice(0, 2),
        ),
        ...frameLog('The load takes a second line', wrapped, eased.slice(2)),
      )
      writeFileSync(path.join(root, 'n26-cards-frames.log'), log.join('\n'))

      // 4. The widest rates: the table fits its card, CPU starts where the
      // card's header and body do, and each text is whole in its own cell.
      const phone = await signedIn('mason-n26-390', '390x844', 2)
      for (const name of ['granite', 'builds'])
        says(name, {
          cpuPercent: 100,
          load: name === 'granite' ? [12.4, 10.8, 11.2] : [1.9, 2.8, 2.4],
          memoryUsedBytes: 64 * GB,
          diskUsedBytes: 994e9,
          receivedKbps: 999,
          sentKbps: 998_000,
        })
      /** The texts of every table that leave their cell, or are cut by what clips them, the table's scroller aside. */
      const cut = `JSON.stringify([...document.querySelectorAll('.m-nodes__monitor :is(th, td)')].flatMap((cell) => {
        const walk = document.createTreeWalker(cell, NodeFilter.SHOW_TEXT)
        const out = []
        while (walk.nextNode()) {
          const range = document.createRange()
          range.selectNodeContents(walk.currentNode)
          const text = range.getBoundingClientRect()
          if (text.width === 0) continue
          for (let e = walk.currentNode.parentElement; !e.matches('.m-nodes__monitor'); e = e.parentElement) {
            if (e !== cell && getComputedStyle(e).overflowX === 'visible') continue
            const box = e.getBoundingClientRect()
            if (text.left < box.left - 0.5 || text.right > box.right + 0.5 || text.top < box.top - 0.5 || text.bottom > box.bottom + 0.5)
              out.push([walk.currentNode.textContent, e.className || e.tagName, Math.round(text.right - box.right), Math.round(text.bottom - box.bottom)].join(' '))
          }
        }
        return out
      }))`
      const unscrolled =
        "[...document.querySelectorAll('.m-nodes__monitor')].every((wrap) => wrap.scrollWidth <= wrap.clientWidth)"
      const left = (selector: string): string =>
        `(() => { const e = ${card('granite')}.querySelector('${selector}'); const range = document.createRange(); range.selectNodeContents(e); return Math.round(range.getBoundingClientRect().left) })()`
      for (const [page, width] of [
        [phone, 390],
        [small, 320],
      ] as const) {
        await readAgain(page)
        await holds(
          page,
          `['granite', 'builds'].every((name) => document.querySelector('[data-node="' + name + '"]').textContent.includes('998 Mbps'))`,
          'the widest rates',
        )
        await pause()
        assert.equal(
          (await cells(page, 'granite'))[2],
          '↓ 999 kbps / ↑ 998 Mbps',
        )
        assert.equal(await value(page, cut), '[]', `whole at ${width}`)
        assert.equal(await value(page, unscrolled), 'true', `fits at ${width}`)
        const start = await value(page, left('th'))
        assert.equal(await value(page, left('dt')), start, 'as the body')
        assert.equal(
          await value(
            page,
            `Math.round(${card('granite')}.querySelector('.m-glyphbox').getBoundingClientRect().left)`,
          ),
          start,
          'as the header',
        )
        assert.equal(await value(page, left('.m-testdevices__load')), start)
      }
      // At 390 px the usual averages stay on one line; at 320 the larger take two.
      const lineOf = async (page: Browser, name: string): Promise<number> =>
        Number(
          await value(
            page,
            `${box(`${card(name)}.querySelector('.m-testdevices__load')`)}.height`,
          ),
        )
      const one = await lineOf(phone, 'builds')
      assert.equal(await lineOf(small, 'builds'), one)
      assert((await lineOf(small, 'granite')) > one * 1.5, 'two lines at 320')

      // 5. Both themes, and text at twice its size, where the table scrolls
      // in its card on a phone and the page does not.
      for (const [page, name] of [
        [wide, 'wide'],
        [phone, '390'],
        [small, '320'],
      ] as const) {
        await page.script(
          `${card('granite')}.scrollIntoView({ block: 'start', behavior: 'instant' }); scrollBy(0, -80)`,
        )
        for (const look of ['light', 'dark']) {
          await page.script(
            `document.documentElement.dataset.theme = '${look}'`,
          )
          assert.equal(await value(page, fits), 'true', `${name}, ${look}`)
          await pause()
          await page.shot(`n26-${name}-${look}.png`)
        }
        await page.script("document.documentElement.style.fontSize = '200%'")
        await pause()
        assert.equal(await value(page, fits), 'true', `${name} at 200%`)
        if (page === phone)
          assert.equal(await value(page, unscrolled), 'false', 'it scrolls')
        assert.equal(await value(page, cut), '[]', `whole, ${name} at 200%`)
        await page.shot(`n26-${name}-200.png`)
        await page.script("document.documentElement.style.fontSize = ''")
      }
    } finally {
      writeFileSync(gate, '')
      for (const page of pages) await page.close()
      await n26.close()
    }
  })

  it('N29 each node’s card draws its last hour: a reading slides the lines a step, a busier network cross-fades to a new scale, the switches fade a line on every card, a moment is read by pointer, finger and keys, and the switches’ row comes with the first card and goes with the last', async () => {
    const none = { platform: 'win32' as const }
    /** How far the master's clock is ahead: each reading is 2 minutes after the last. */
    let ahead = 0
    const slate = { name: 'slate', monitor: none, setup: false }
    const n29 = await cluster(path.join(root, 'n29'), {
      masterOptions: { now: () => Date.now() + ahead },
      workers: [
        { name: 'granite', monitor: none },
        { name: 'quarry', monitor: none, setup: false },
        { name: 'marble', monitor: none, setup: false },
        slate,
      ],
    })
    const master = n29.master.master!
    const pages: Browser[] = []
    const log: string[] = []
    try {
      await n29.startHost('builds', { monitor: none })
      const p = clientParameters(
        Buffer.from('n29-paul-padding').toString('hex').slice(0, 32),
        DEFAULT_PASSWORD_COSTS,
      )
      await master.people.create(localOperator, {
        name: 'Ada Admin',
        username: 'ada',
        role: 'admin',
        emails: ['ada@example.test'],
        password: {
          clientHash: await clientPasswordHash(PASSWORDS.paul!, p),
          clientParameters: p,
        },
      })
      const GB = 2 ** 30
      /** A node says how busy it was `ago` readings back. */
      const says = (
        name: string,
        fields: Record<string, unknown> = {},
        ago = 0,
      ): void =>
        void master.nodeMonitors.methods().events!['node.monitor']!(
          {
            ageMs: ago * 120_000,
            cpuPercent: 38,
            cpuPeakPercent: 61,
            load: [1.9, 2.8, 2.4],
            memoryUsedBytes: 21.6 * GB,
            memoryTotalBytes: 64 * GB,
            diskUsedBytes: 610e9,
            diskTotalBytes: 994e9,
            receivedKbps: 42_000,
            sentKbps: 17_000,
            ...fields,
          },
          master.registry.link(n29.fingerprint(name))!,
        )
      const hour = (name: string, gap: number[] = []): void => {
        for (let ago = 29; ago >= 0; ago--)
          if (!gap.includes(ago))
            says(
              name,
              {
                cpuPercent: 38 + 20 * Math.sin(ago / 3),
                receivedKbps: 42_000 + 30_000 * Math.sin(ago / 4),
              },
              ago,
            )
      }
      hour('granite')
      hour('quarry', [11, 12, 13, 14, 15])
      hour('builds')
      says('marble')
      hour('slate')
      await n29.stopWorker('slate')
      await n29.until(
        () => master.registry.link(n29.fingerprint('slate')) == null,
        20_000,
        'slate offline',
      )

      trust(n29.master)
      const card = (name: string): string =>
        `document.querySelector('[data-node="${name}"]')`
      const box = (of: string): string => `(${of}).getBoundingClientRect()`
      const signedIn = async (
        name: string,
        size: string,
        scale: 1 | 2,
      ): Promise<Browser> => {
        const page = await browser(name, n29.master, size, { scale })
        pages.push(page)
        await masterSignIn(page, 'ada', PASSWORDS.paul!)
        await holds(page, "location.pathname !== '/sign-in'", 'signed in')
        await page.open('/nodes')
        await page.script(
          "document.documentElement.dataset.theme = 'light'; document.documentElement.style.scrollbarWidth = 'none'",
        )
        await holds(
          page,
          "document.querySelectorAll('.m-load').length === 4",
          'four graphs',
        )
        await pause()
        return page
      }
      // Three pages at once: `wide` is filmed as it plays, `held` has each
      // motion stopped and stepped through, and `phone` is the narrow page.
      const wide = await signedIn('mason-n29', '1440x900', 1)
      const held = await signedIn('mason-n29-held', '1440x900', 1)
      const phone = await signedIn('mason-n29-390', '390x844', 2)
      const both = [wide, held]
      /** Looks away from each page and back, which reads the nodes at once. */
      const readAgain = async (of: Browser[]): Promise<void> => {
        await Promise.all(
          of.map(
            async (page) =>
              await page.script(
                "const away = (hidden) => { Object.defineProperty(document, 'hidden', { configurable: true, value: hidden }); document.dispatchEvent(new Event('visibilitychange')) }; away(true); setTimeout(() => away(false), 100)",
              ),
          ),
        )
      }
      const label = (name: string): string =>
        `${card(name)}.querySelector('.m-load__plot').ariaLabel`
      const shows = async (
        of: Browser[],
        expression: string,
        what: string,
      ): Promise<void> => {
        await Promise.all(
          of.map(async (page) => await holds(page, expression, what)),
        )
      }

      // 1. Under Edit and the state, at the right of the facts, every form as
      // tall as the others; on a phone below the facts, as wide as they are.
      const placed = (narrow: boolean): string =>
        `JSON.stringify([...document.querySelectorAll('[data-node]')].map((card) => {
          const at = (e) => e.getBoundingClientRect()
          const head = at(card.querySelector('header'))
          const facts = at(card.querySelector('.m-nodes__facts'))
          const load = at(card.querySelector('.m-nodes__body > .m-resize'))
          const edit = at(card.querySelector('header button'))
          const near = (a, b) => Math.abs(a - b) <= 1
          const right = load.top >= head.bottom && load.bottom <= at(card.querySelector('.m-nodes__monitor')).top
          return right && (${narrow} ? load.top >= facts.bottom && near(load.left, facts.left) && near(load.width, facts.width) : near(load.right, edit.right) && load.left > facts.right && near(load.top, facts.top)) ? Math.round(load.height) : 'misplaced: ' + card.dataset.node
        }).filter((height, n, all) => n === 0 || height !== all[0]))`
      assert.match(await value(wide, placed(false)), /^\[\d+\]$/)
      assert.match(await value(phone, placed(true)), /^\[\d+\]$/)
      const paths = (name: string, line: string): string =>
        `[...${card(name)}.querySelectorAll('[data-line="${line}"] path')].map((e) => e.getAttribute('d').split('M').length - 1).join()`
      assert.equal(await value(wide, paths('granite', 'cpu')), '1,0')
      assert.equal(await value(wide, paths('quarry', 'cpu')), '2,0', 'a gap')
      assert.equal(await value(wide, paths('marble', 'cpu')), '0,1', 'a dot')
      const said = (name: string): string =>
        `[...${card(name)}.querySelectorAll('.m-load__words, .m-load__still')].filter((e) => getComputedStyle(e).visibility === 'visible').map((e) => e.textContent).join()`
      const GROW = 'The lines grow with each reading, every 2 minutes.'
      const OFFLINE = 'No readings while the node is offline.'
      assert.equal(await value(wide, said('granite')), '')
      assert.equal(await value(wide, said('marble')), GROW)
      assert.equal(await value(wide, said('slate')), OFFLINE)
      await wide.shot('n29-wide.png')

      // From here each motion of a graph or a switch on `held` stops as it begins.
      await held.script(`
        window.masonHeld = []
        const ours = (e) => e.closest('.m-load, .m-toggles') != null || e.matches('.m-nodes__body > .m-resize > *') || e.querySelector(':scope > .m-grow__clip > .m-grow__pad > .m-nodes__keys') != null
        const stop = (event) => {
          if (!ours(event.target)) return
          for (const animation of event.target.getAnimations())
            if (animation.playState === 'running' && !window.masonHeld.includes(animation)) {
              animation.pause()
              window.masonHeld.push(animation)
            }
        }
        for (const type of ['animationstart', 'transitionrun']) document.addEventListener(type, stop, true)
      `)
      /**
       * Steps the held motions `named` (an animation's name or a transition's
       * property) of the elements `of` through their time, and answers what
       * `read` (of the element `e`) says of each at every step.
       */
      const stepped = async (
        named: string,
        of: string,
        read: string,
      ): Promise<number[][]> => {
        const ofThem = `window.masonHeld.filter((a) => (a.animationName ?? a.transitionProperty) === '${named}' && a.effect.target.matches(${JSON.stringify(of)}))`
        await holds(held, `${ofThem}.length > 0`, `${named} of ${of}`)
        await pause(300)
        const steps = JSON.parse(
          await value(
            held,
            `JSON.stringify(${ofThem}.map((a) => { const e = a.effect.target; const { duration } = a.effect.getComputedTiming(); return [0, 0.25, 0.5, 0.75, 0.999].map((part) => { a.currentTime = duration * part; return Number(${read}) }) }))`,
          ),
        ) as number[][]
        log.push(
          `# ${named} of ${of}, at 0, 25, 50, 75 and 99.9% of its time`,
          ...steps.map((values) => values.map((v) => v.toFixed(3)).join('\t')),
          '',
        )
        return steps
      }
      /** Each is further along at every step, from `from` to `to`, and never past either. */
      const eases = (
        steps: number[][],
        from: number,
        to: number,
        what: string,
      ): void => {
        const way = Math.sign(to - from)
        const slack = Math.abs(to - from) * 0.02
        for (const values of steps) {
          assert(
            Math.abs(values[0]! - from) <= slack,
            `${what} begins: ${values}`,
          )
          assert(
            Math.abs(values.at(-1)! - to) <= slack,
            `${what} ends: ${values}`,
          )
          for (const [n, at] of values.entries()) {
            assert(
              (at - from) * way >= -slack && (to - at) * way >= -slack,
              `${what} stays between: ${values}`,
            )
            if (n > 0)
              assert(
                (at - values[n - 1]!) * way > 0,
                `${what} goes on: ${values}`,
              )
          }
        }
      }
      const release = async (): Promise<void> => {
        await held.script(
          'for (const animation of window.masonHeld.splice(0)) animation.finish()',
        )
        await pause(300)
      }
      const OPACITY = 'getComputedStyle(e).opacity'

      // 2. A new reading slides the lines one step, and the table says the same.
      await wide.command('startRecording', 'n29-graph')
      await pause()
      ahead += 120_000
      says('granite', { cpuPercent: 64 })
      await readAgain(both)
      await shows(
        both,
        `${label('granite')}.includes('CPU 64%')`,
        'the reading',
      )
      const slid = await stepped(
        'm-load-slide',
        '[data-node="granite"] .m-load__run',
        'new DOMMatrix(getComputedStyle(e).transform).m41',
      )
      assert.equal(slid.length, 2, 'its own two groups of lines')
      // One step of 2 minutes, and the seconds this took since the last reading.
      const step = slid[0]![0]!
      assert(step >= 300 / 29 - 0.01 && step < 1.5 * (300 / 29), `${step}`)
      eases(slid, step, 0, 'a reading')
      assert.equal(
        await value(
          held,
          `${card('granite')}.querySelector('td .m-arrive:not([data-ghost])').textContent`,
        ),
        '64%',
        'the table agrees',
      )
      await release()
      await pause(1_000)

      // 3. 340 Mbps takes the scale to 500 Mbps: the old one and its lines
      // fade out as the new fade in.
      const scale = `[...${card('granite')}.querySelectorAll('.m-load__scale:not([data-ghost]) span')].map((e) => e.textContent).join()`
      assert.equal(await value(held, scale), '100 Mbps,50 Mbps,0')
      ahead += 120_000
      says('granite', { cpuPercent: 52, receivedKbps: 340_000 })
      await readAgain(both)
      await shows(both, `${scale} === '500 Mbps,250 Mbps,0'`, 'the new scale')
      for (const part of ['.m-load__scale', '.m-load__scaled']) {
        eases(
          await stepped('m-fade-in', `${part}:not([data-ghost])`, OPACITY),
          0,
          1,
          `the new ${part}`,
        )
        eases(
          await stepped('m-fade-out', `${part}[data-ghost]`, OPACITY),
          1,
          0,
          `the old ${part}`,
        )
      }
      await release()
      const whole =
        "[...document.querySelectorAll('.m-load__axis span')].every((e) => { const range = document.createRange(); range.selectNodeContents(e); const [a, b] = [range.getBoundingClientRect(), e.closest('.m-load__axis').getBoundingClientRect()]; return a.left >= b.left - 0.5 && a.right <= b.right + 0.5 })"
      assert.equal(await value(wide, whole), 'true', 'the scales are whole')
      await pause(1_000)

      // 4. One switch fades its line on every card; all off says so.
      const turn = async (of: Browser[], name: string): Promise<void> => {
        for (const page of of)
          await page.script(
            `[...document.querySelectorAll('.m-nodes__keys button')].find((e) => e.textContent.endsWith('${name}')).click()`,
          )
      }
      const memory = '.m-load__line[data-line="memory"]'
      await turn(both, 'Memory')
      const faded = await stepped('opacity', memory, OPACITY)
      assert.equal(faded.length, 4, 'on every card')
      eases(faded, 1, 0, 'a line turned off')
      eases(
        await stepped(
          'opacity',
          '.m-toggles__opt .m-load__stroke[data-line="memory"]',
          OPACITY,
        ),
        1,
        0.3,
        'its key’s stroke',
      )
      await holds(
        held,
        "window.masonHeld.some((a) => a.transitionProperty === 'background-color' && a.effect.target.matches('.m-toggles__opt'))",
        'its key’s fill',
      )
      await release()
      await pause()
      for (const name of ['CPU', 'Network']) await turn(both, name)
      await pause()
      await release()
      const NONE = 'Turn on CPU, memory or network to see its line.'
      for (const page of both)
        for (const name of ['granite', 'quarry', 'marble', 'builds'])
          await holds(page, `${said(name)} === '${NONE}'`, `${name}: all off`)
      await pause(1_000)
      for (const name of ['CPU', 'Memory', 'Network']) await turn(both, name)
      eases(await stepped('opacity', memory, OPACITY), 0, 1, 'a line on again')
      await release()
      await pause()

      // 5. A moment, by pointer and arrow keys on the wide page, by finger on
      // the phone, the box inside its card.
      const reads = (name: string): string =>
        `(() => { const e = ${card(name)}.querySelector('.m-load__box'); return getComputedStyle(e).visibility === 'visible' ? [...e.children].map((line) => line.textContent).join() : '' })()`
      const inside = (name: string): string =>
        `(() => { const [a, b] = [${box(`${card(name)}.querySelector('.m-load__box')`)}, ${box(card(name))}]; return a.left >= b.left && a.right <= b.right })()`
      await wide.command('hoverOn', {
        css: '[data-node="granite"] .m-load__plot',
      })
      await holds(wide, `${reads('granite')} !== ''`, 'the pointer reads')
      const pointed = await value(wide, reads('granite'))
      assert.match(
        pointed,
        /^(28|30) min ago,\d+(\.\d)?%CPU,34%Memory,17 MbpsUpload,\d+ MbpsDownload$/,
      )
      await pause(500)
      await wide.shot('n29-read.png')
      await wide.command('hoverOn', { css: 'h1' })
      await holds(wide, `${reads('granite')} === ''`, 'the pointer left')
      await wide.script(
        `${card('granite')}.querySelector('.m-load__plot').focus()`,
      )
      for (const key of ['left', 'left', 'left'])
        await wide.command('pressKey', { key })
      await holds(
        wide,
        `${reads('granite')}.startsWith('4 min ago,')`,
        'three presses back',
      )
      await wide.command('pressKey', { key: 'right' })
      await holds(
        wide,
        `${reads('granite')}.startsWith('2 min ago,64%CPU')`,
        'one forward',
      )
      await wide.command('pressKey', { key: 'Escape' })
      await holds(wide, `${reads('granite')} === ''`, 'Escape ends it')
      await phone.script(
        `const e = ${card('granite')}.querySelector('.m-load__plot'); e.scrollIntoView({ block: 'center', behavior: 'instant' }); const b = e.getBoundingClientRect(); const fire = (type, part) => e.dispatchEvent(new PointerEvent(type, { bubbles: true, clientX: b.left + b.width * part, clientY: b.top + 20, pointerId: 7, pointerType: 'touch', isPrimary: true })); fire('pointerdown', 0.5); fire('pointermove', 0); fire('pointerup', 0); fire('pointerout', 0)`,
      )
      await holds(phone, `${reads('granite')} !== ''`, 'a finger reads')
      assert.equal(await value(phone, inside('granite')), 'true')
      await phone.shot('n29-touch.png')
      await phone.script(
        "document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerType: 'touch' }))",
      )
      await holds(phone, `${reads('granite')} === ''`, 'a touch elsewhere')

      // 6. The waiting words fade out with the second reading. A node that
      // comes back takes the words' place with its graph, at one height.
      const show = async (name: string): Promise<void> => {
        await wide.script(
          `${card(name)}.scrollIntoView({ block: 'center', behavior: 'smooth' })`,
        )
        await pause(1_000)
      }
      await show('marble')
      ahead += 120_000
      says('marble', { cpuPercent: 45 })
      await readAgain(both)
      await shows(both, `${label('marble')}.includes('CPU 45%')`, 'the second')
      eases(
        await stepped(
          'opacity',
          '[data-node="marble"] .m-load__words',
          OPACITY,
        ),
        1,
        0,
        'the waiting words',
      )
      await release()
      await pause()
      await show('slate')
      const slot = `${card('slate')}.querySelector('.m-nodes__body > .m-resize')`
      const tall = await value(held, `${box(slot)}.height`)
      await n29.startWorker(slate)
      await n29.until(
        () => master.registry.link(n29.fingerprint('slate')) != null,
        20_000,
        'slate back',
      )
      says('slate', { cpuPercent: 22 })
      await readAgain(both)
      await shows(
        both,
        `${card('slate')}.querySelector('.m-load') != null`,
        'slate’s graph',
      )
      const swap = '[data-node="slate"] .m-nodes__body > .m-resize > *'
      eases(
        await stepped('m-fade-in', `${swap}:not([data-ghost])`, OPACITY),
        0,
        1,
        'the graph',
      )
      eases(
        await stepped('m-fade-out', `${swap}[data-ghost]`, OPACITY),
        1,
        0,
        'the offline words',
      )
      assert.equal(await value(held, `${box(slot)}.height`), tall, 'one height')
      await release()
      await pause(1_000)
      await n29.stopWorker('slate')
      await readAgain(both)
      await shows(both, `${said('slate')}.includes('${OFFLINE}')`, 'offline')
      await pause()
      await release()

      // 7. The phone and the wide page, both themes, and text at twice its size.
      const fits = 'document.documentElement.scrollWidth <= innerWidth'
      await Promise.all(
        [
          [held, 'wide'],
          [phone, '390'],
        ].map(async ([of, name]) => {
          const page = of as Browser
          await readAgain([page])
          await page.script(
            `${card('granite')}.scrollIntoView({ block: 'start', behavior: 'instant' }); scrollBy(0, -140)`,
          )
          for (const look of ['light', 'dark']) {
            await page.script(
              `document.documentElement.dataset.theme = '${look}'`,
            )
            await pause()
            if (page === held) await release()
            assert.equal(await value(page, fits), 'true', `${name}, ${look}`)
            await page.shot(`n29-${name}-${look}.png`)
          }
          await page.script("document.documentElement.style.fontSize = '200%'")
          await pause()
          assert.equal(await value(page, fits), 'true', `${name} at 200%`)
          assert.equal(
            await value(page, whole),
            'true',
            `scales, ${name} at 200%`,
          )
          await page.shot(`n29-${name}-200.png`)
          await page.script(
            "document.documentElement.style.fontSize = ''; document.documentElement.dataset.theme = 'light'",
          )
        }),
      )

      // 8. The last card takes the switches with it, and the first brings
      // them back, what is below sliding.
      await wide.script("scrollTo({ top: 0, behavior: 'smooth' })")
      await pause()
      await release()
      const keys =
        '.m-grow:has(> .m-grow__clip > .m-grow__pad > .m-nodes__keys)'
      const HEIGHT = 'e.getBoundingClientRect().height'
      const open = Number(
        await value(held, `${box(`document.querySelector('${keys}')`)}.height`),
      )
      assert(open > 32, `the row is open: ${open}`)
      for (const fingerprint of n29.fingerprints.values())
        master.registry.remove(fingerprint)
      await readAgain(both)
      eases(
        await stepped('grid-template-rows', keys, HEIGHT),
        open,
        0,
        'the switches’ row closing',
      )
      await release()
      await shows(
        both,
        "document.querySelector('.m-nodes__keys') == null && document.body.textContent.includes('No nodes are paired.')",
        'no card and no switches',
      )
      await pause()
      await n29.startWorker({ name: 'basalt', monitor: none, setup: false })
      says('basalt')
      await readAgain(both)
      eases(
        await stepped('grid-template-rows', keys, HEIGHT),
        0,
        open,
        'the switches’ row opening',
      )
      await release()
      await shows(both, `${card('basalt')} != null`, 'the first card')
      await pause(1_000)
      await wide.command('stopRecording')
      keepRecording('n29-graph', 'node-graph-motion.mp4')
    } finally {
      writeFileSync(path.join(root, 'n29-motion.log'), log.join('\n'))
      for (const page of pages) await page.close()
      await n29.close()
    }
  })

  /** Says "whole" when the element `of` has focus and no ancestor cuts its focus ring, else what is wrong. */
  const ringOf = (of: string): string => `(() => {
    const e = document.activeElement
    if (e !== ${of}) return 'focus is on ' + e.outerHTML.slice(0, 80)
    const style = getComputedStyle(e)
    if (!e.matches(':focus-visible') || style.outlineStyle === 'none') return 'no ring'
    const reach = parseFloat(style.outlineWidth) + parseFloat(style.outlineOffset)
    const a = e.getBoundingClientRect()
    for (let up = e.parentElement; up !== document.body; up = up.parentElement) {
      if (getComputedStyle(up).overflowX === 'visible') continue
      const b = up.getBoundingClientRect()
      if (a.left - reach < b.left - 0.5 || a.right + reach > b.right + 0.5 || a.top - reach < b.top - 0.5 || a.bottom + reach > b.bottom + 0.5)
        return 'cut by ' + up.className
    }
    return 'whole'
  })()`

  it('N27 Projects & apps warns administrators alone that the Apple ID needs a sign-in and opens its card, which follows the sign-in; the page’s rows, chips, cards and pills move as they change', async () => {
    const appleId = 'builds@example.com'
    const password = 'Apple-Password-9'
    const apple = new FakeApple(appleId, password)
    const web = new FakeAppleWebSession()
    // Its team's signing cannot be set up here, so nothing asks Apple's API.
    web.refuse = 403
    web.refusePath = /apiKeys/
    apple.web = web
    await apple.start()
    const none = { platform: 'win32' as const }
    const n27 = await cluster(path.join(root, 'n27'), {
      workers: [
        { name: 'granite', labels: ['xcode'], monitor: none },
        { name: 'basalt', labels: ['hold'], setup: false, monitor: none },
      ],
      masterOptions: {
        appleEndpoints: apple.endpoints,
        appleFetch: async () => new Response('{}', { status: 404 }),
      },
    })
    const master = n27.master.master!
    const gate = path.join(root, 'n27-gate')
    const pages: Browser[] = []
    const log: string[] = []
    try {
      const builds = await n27.startHost('builds', { monitor: none })
      await master.settings.set(localOperator, 'host', {
        origin: origin(builds),
        workerOrigin: builds.web!.url,
      })
      for (const [name, username, role, secret] of [
        ['Ada Admin', 'ada', 'admin', PASSWORDS.paul!],
        ['Mona Manager', 'mona', 'manager', PASSWORDS.mona!],
        ['Dev Developer', 'dev', 'developer', PASSWORDS.dev!],
      ] as const) {
        const p = clientParameters(
          Buffer.from(`n27-${username}`.padEnd(16, '-'))
            .toString('hex')
            .slice(0, 32),
          DEFAULT_PASSWORD_COSTS,
        )
        await master.people.create(localOperator, {
          name,
          username,
          role,
          emails: [`${username}@example.test`],
          password: {
            clientHash: await clientPasswordHash(secret, p),
            clientParameters: p,
          },
        })
      }
      await master.settings.set(localOperator, 'nodeTypes', {
        'mac-xcode': { software: { xcode: ['26.1'], xcodeDefault: '26.1' } },
      })

      // Tools builds no app ID; Aurora's are iOS and macOS, Borealis' Android.
      const LONG =
        'feature/a-branch-whose-name-is-sixty-characters-long-in-all1'
      assert.equal(LONG.length, 60)
      const repo = n27.repo('fixtures/tools')
      const files = {
        'Masonfile.ts': `
import type { Setup, Stage } from '@mason/types'
export function setup(m: Setup) {
  m.apiVersion(1)
  m.workflow('app', { triggers: [{ request: true }] }, (w) => {
    w.stage('compile', { on: { labels: ['xcode'] }, tools: { xcode: '26.1' }, run: hold })
  })
  m.workflow('hold', { triggers: [{ request: true }] }, (w) => {
    w.stage('hold', { on: { labels: ['hold'] }, run: hold })
  })
}
export async function hold(ctx: Stage) {
  const { existsSync } = await import('node:fs')
  while (!existsSync(${JSON.stringify(gate)})) await new Promise((resolve) => setTimeout(resolve, 250))
}
`,
      }
      repo.commit(files)
      repo.commit({ 'long.txt': 'long\n' }, LONG)
      const rules = [{ pattern: '**', mode: 'request' as const }]
      master.saveProject(localOperator, 'tools', {
        name: 'Tools',
        repository: repo.url,
        rules,
        apps: [],
      })
      for (const [slug, name, apps] of [
        [
          'aurora',
          'Aurora',
          [
            {
              bundleId: 'com.example.aurora',
              name: 'Aurora',
              platforms: ['ios', 'macos'],
            },
          ],
        ],
        [
          'borealis',
          'Borealis',
          [
            {
              bundleId: 'com.example.borealis',
              name: 'Borealis',
              platforms: ['android'],
            },
          ],
        ],
      ] as const) {
        const app = n27.repo(`fixtures/${slug}`)
        app.commit(files)
        master.saveProject(localOperator, slug, {
          name,
          repository: app.url,
          rules,
          apps: apps.map((entry) => ({
            ...entry,
            platforms: [...entry.platforms],
          })),
        })
      }

      const signIn = async (): Promise<void> => {
        let status = await master.appleSignIn(localOperator, appleId, password)
        if (status.state === 'needsCode')
          status = await master.appleCode(localOperator, apple.code)
        assert.equal(status.state, 'signedIn')
      }
      /** Apple ends the session, and answers no new sign-in the master makes by itself. */
      const lapse = async (): Promise<void> => {
        apple.expire()
        apple.widgetKeyFrom = 'gone'
        assert.equal((await master.apple.check()).state, 'expired')
        apple.widgetKeyFrom = 'signout'
      }
      const LAPSED = `The Apple ID session for ${appleId} has lapsed`
      await signIn()
      await n27.until(
        () => Object.keys(master.appleSigning.setupFailures()).length > 0,
        20_000,
        'the team’s setup refused',
      )
      await lapse()

      trust(n27.master, builds)
      const fits = 'document.documentElement.scrollWidth <= innerWidth'
      const box = (of: string): string => `(${of})?.getBoundingClientRect()`
      const height = (of: string): string => `(${box(of)}?.height ?? 0)`
      const place = (of: string): string => `(${box(of)}?.top + scrollY)`
      /** The page's texts that a box which hides them cuts, one that scrolls or ends in an ellipsis aside. */
      const clipped = `JSON.stringify((() => {
        const page = document.querySelector('.m-page')
        const walk = document.createTreeWalker(page, NodeFilter.SHOW_TEXT)
        const out = []
        while (walk.nextNode()) {
          if (walk.currentNode.parentElement.closest('[data-ghost], .m-sr') != null) continue
          const range = document.createRange()
          range.selectNodeContents(walk.currentNode)
          const text = range.getBoundingClientRect()
          if (text.width === 0) continue
          for (let e = walk.currentNode.parentElement; e !== page; e = e.parentElement) {
            const style = getComputedStyle(e)
            if (style.overflowX === 'visible') continue
            if (style.textOverflow === 'ellipsis' || /auto|scroll/.test(style.overflowX)) break
            const box = e.getBoundingClientRect()
            if (text.left < box.left - 1 || text.right > box.right + 1) {
              out.push(walk.currentNode.textContent + ' in ' + e.className)
              break
            }
          }
        }
        return out
      })())`
      // The page's own: the shell's stand above the page's content.
      const BANNER = "document.querySelector('.m-swap > .m-grow .m-banner')"
      const TILES = "document.querySelector('.m-tiles')"
      const card = (slug: string): string =>
        `document.querySelector('#project-${slug}')`
      const READY = `${TILES} != null && ${card('tools')} != null`
      const opened = async (
        name: string,
        size: string,
        username = 'ada',
        secret = PASSWORDS.paul!,
      ): Promise<Browser> => {
        const page = await browser(name, n27.master, size)
        pages.push(page)
        await masterSignIn(page, username, secret)
        await holds(page, "location.pathname !== '/sign-in'", 'signed in')
        // Light on every page it opens.
        await page.script("localStorage.setItem('mason-appearance', 'light')")
        await page.open('/projects')
        // A phone's scroll bar lies over the page; this Chrome's takes 15 px.
        if (/^3[29]0x/.test(size))
          await page.script(
            "document.documentElement.style.scrollbarWidth = 'none'",
          )
        await holds(page, READY, 'Projects & apps')
        await pause()
        return page
      }
      /** Fails unless each value moves over several frames, and notes how. */
      const eases = (
        title: string,
        frames: N14Frame[],
        ...keys: string[]
      ): Record<string, { from: number; to: number }> => {
        const moves = Object.fromEntries(
          keys.map((key) => [key, n14MovesSmoothly(frames, key)]),
        )
        log.push(
          ...frameLog(
            title,
            frames,
            Object.entries(moves).map(
              ([key, m]) =>
                `${key}: ${m.from} → ${m.to}, ${m.between} frames strictly between, largest step ${m.largest.toFixed(1)}`,
            ),
          ),
        )
        return moves
      }

      // 1. One yellow warning above the tiles, for an administrator alone.
      const wide = await opened('mason-n27', '1440x900')
      assert.equal(
        await value(
          wide,
          `[...document.querySelectorAll('.m-page .m-banner')].filter((e) => e.textContent.includes('Apple ID')).map((e) => e.className + ' ' + e.textContent.includes(${JSON.stringify(LAPSED)}) + ' ' + (e.getBoundingClientRect().bottom <= ${box(TILES)}.top)).join()`,
        ),
        'm-banner m-banner--warning true true',
      )
      for (const [username, secret] of [
        ['mona', PASSWORDS.mona!],
        ['dev', PASSWORDS.dev!],
      ] as const) {
        const other = await opened(
          `mason-n27-${username}`,
          '1440x900',
          username,
          secret,
        )
        assert.equal(await value(other, `${BANNER} == null`), 'true', username)
        await other.close()
      }
      const onHost = await browser('mason-n27-host', builds, '1440x900')
      pages.push(onHost)
      await hostSignIn(onHost, 'ada', PASSWORDS.paul!, '/projects')
      await holds(onHost, READY, 'Projects & apps on the host')
      assert.equal(
        await value(
          onHost,
          `document.body.textContent.includes(${JSON.stringify(LAPSED)})`,
        ),
        'false',
        'the host',
      )
      await onHost.close()

      // 2. No node lists it, and a node's own step is there.
      const granite = n27.fingerprint('granite')
      master.nodeStates.methods().events!['node.reconciled']!(
        {
          inventory: {
            ...master.scheduler.inventoryOf(granite)!,
            checklist: [
              { id: 'android', title: 'Accept the licences', done: false },
            ],
          },
          log: '',
        },
        master.registry.link(granite)!,
      )
      await wide.open('/nodes')
      await holds(
        wide,
        `document.querySelector('[data-node="granite"]')?.textContent.includes('Accept the licences')`,
        'the node’s own step',
      )
      assert.equal(
        await value(
          wide,
          "[...document.querySelectorAll('[data-node]')].some((e) => e.textContent.includes('Apple ID'))",
        ),
        'false',
      )

      // 3. A link to a section of Settings lands on its card, and stays there
      // as the cards above it load.
      await wide.script(
        "[...document.querySelectorAll('a')].find((e) => e.textContent === 'Edit in Settings').click()",
      )
      const marked = (id: string): string =>
        `document.querySelector('.m-sections__index [aria-current="true"]')?.getAttribute('href') === '#${id}'`
      const landed = (id: string): string =>
        `(() => { const e = document.getElementById('${id}'); return e != null && document.querySelector('.m-page [role=status][aria-label^="Loading"]') == null && Math.abs(e.getBoundingClientRect().top - parseFloat(getComputedStyle(e).scrollMarginTop) - (parseFloat(getComputedStyle(document.documentElement).scrollPaddingTop) || 0)) < 2 })()`
      await holds(wide, landed('nodeTypes'), 'the Node types card at the top')
      await pause(1_500)
      assert.equal(await value(wide, landed('nodeTypes')), 'true', 'it stays')
      assert.equal(await value(wide, marked('nodeTypes')), 'true')
      // So does its address opened by itself, and one loaded again.
      await wide.open('/nodes')
      await holds(wide, "location.pathname === '/nodes'", 'the Nodes page')
      await wide.open('/settings#nodeTypes')
      await holds(wide, landed('nodeTypes'), 'the card, by its address')
      await wide.script(
        'window.masonBefore = true; setTimeout(() => location.reload(), 50)',
      )
      await holds(
        wide,
        `window.masonBefore == null && ${landed('nodeTypes')}`,
        'the card, loaded again',
      )
      await pause(1_500)
      assert.equal(await value(wide, landed('nodeTypes')), 'true', 'it stays')
      assert.equal(await value(wide, marked('nodeTypes')), 'true')

      // 4. The warning opens the Apple ID's card, whose banner says the same.
      const CARD = "document.querySelector('#apple-session')"
      const LIVE = `${CARD}.querySelector('.m-banner__title .m-swap:not([data-ghost])')`
      const shows = (text: string): string =>
        `${LIVE}?.textContent.includes(${JSON.stringify(text)})`
      await wide.open('/projects')
      await holds(wide, `${BANNER} != null`, 'the warning')
      // The card's first answer is held back, so its skeleton shows.
      await wide.script(
        "const read = Response.prototype.text; let held = false; Response.prototype.text = async function () { const text = await read.call(this); if (!held && this.url.endsWith('/api/v2/apple/signing')) { held = true; await new Promise((done) => { window.masonAnswer = done }) } return text }",
      )
      await wide.command('startRecording', 'n27-settings')
      await wide.script(
        `[...${BANNER}.querySelectorAll('a')].find((e) => e.textContent === 'Open Settings').click()`,
      )
      await holds(
        wide,
        `window.masonAnswer != null && ${CARD}?.querySelector('[role=status][aria-label^="Loading"]') != null`,
        'the card’s skeleton',
      )
      eases(
        'The card’s skeleton gives way',
        await paintedFrames(
          wide,
          'The card read',
          { card: height(CARD) },
          4_000,
          async () => void (await wide.script('window.masonAnswer()')),
          `${LIVE} != null`,
        ),
        'card',
      )
      await holds(wide, landed('apple-session'), 'the Apple ID card at the top')
      assert.equal(await value(wide, marked('apple-session')), 'true')
      assert.equal(await value(wide, shows(LAPSED)), 'true')
      assert.equal(
        await value(
          wide,
          `${CARD}.querySelector('.m-banner').className.includes('m-banner--warning')`,
        ),
        'true',
      )

      // 5. It follows the sign-in: the words cross-fade and the code form
      // takes the form's place; then the banner collapses as the signing part
      // grows in.
      await fill(wide, '#apple-session input[type="password"]', password)
      const asked = await paintedFrames(
        wide,
        'Apple asks for a code',
        {
          card: height(CARD),
          words: `100 * getComputedStyle(${LIVE}).opacity`,
          next: `${shows('two-factor code')} ? 1 : 0`,
        },
        8_000,
        async () => await press(wide, 'Sign in', '#apple-session'),
        shows('two-factor code'),
      )
      eases('The code form takes the form’s place', asked, 'card')
      assert(
        asked.some((f) => f.next === 1 && f.words! > 0 && f.words! < 100),
        'the warning’s words fade in',
      )
      await fill(
        wide,
        '#apple-session form[aria-label="Send the two-factor code"] input',
        apple.code,
      )
      const pill = `${CARD}.querySelector('.m-card__header .m-arrive:not([data-ghost]) .m-status')?.textContent`
      const ended = await paintedFrames(
        wide,
        'Signed in',
        {
          card: height(CARD),
          banner: height(
            `${CARD}.querySelector('.m-banner')?.closest('.m-grow')`,
          ),
          part: height(`${CARD}.querySelector('li')?.closest('.m-grow')`),
        },
        10_000,
        async () =>
          await press(wide, 'Send code to the master', '#apple-session'),
        `${pill}.includes('Signed in') && ${CARD}.querySelector('.m-banner') == null && ${CARD}.querySelector('li') != null`,
      )
      const moves = eases('Signed in', ended, 'banner', 'part')
      assert(moves.banner!.to < moves.banner!.from && moves.part!.to > 0)
      const FORM = `${CARD}.querySelector('form[aria-label] input[type="password"]')?.closest('.m-grow')`
      for (const open of [true, false])
        eases(
          `Sign in again ${open ? 'opens' : 'closes'} its form`,
          await paintedFrames(
            wide,
            `Sign in again ${String(open)}`,
            { form: height(FORM), card: height(CARD) },
            4_000,
            async () => await press(wide, 'Sign in again', '#apple-session'),
            open ? `${FORM} != null` : `${FORM} == null`,
          ),
          'form',
          'card',
        )
      await wide.command('stopRecording')
      keepRecording('n27-settings', 'settings-apple-motion.mp4')

      // 6. The session lapses while Projects & apps is open and nothing
      // runs: the warning comes by itself. Then a run's stage waits for a Mac.
      await wide.open('/projects')
      await holds(wide, READY, 'Projects & apps')
      assert.equal(await value(wide, `${BANNER} == null`), 'true', 'signed in')
      const phone = await opened('mason-n27-390', '390x844')
      const queued = async (
        branch: string,
        workflow: string,
      ): Promise<string> => {
        const made = await n27.api('POST', '/api/v2/runs', {
          project: 'tools',
          branch,
          workflow,
        })
        assert.equal(made.status, 202, made.text)
        return String(made.json.id)
      }
      const QUEUE = 'document.querySelector(\'section[aria-label="Queue"]\')'
      const row = (stage: string, at: number): string =>
        `[...${QUEUE}.querySelectorAll('li')].filter((e) => e.querySelector('.m-queue__name')?.textContent.endsWith('${stage}'))[${at}]`
      const grow = (of: string): string => `(${of})?.querySelector('.m-grow')`
      const chip = (branch: string): string =>
        `[...${card('tools')}.querySelectorAll('.m-runchips a.m-runchip')].find((e) => e.textContent.includes('${branch}'))`
      await wide.command('startRecording', 'n27-apple')
      await pause()
      const warned = await paintedFrames(
        wide,
        'The session lapses',
        {
          warning: height(`${BANNER}?.closest('.m-grow')`),
          tiles: place(TILES),
        },
        12_000,
        lapse,
        `${BANNER} != null`,
      )
      eases('The warning grows in', warned, 'warning', 'tiles')
      await wide.command('stopRecording')
      let waiting = ''
      const waits = await paintedFrames(
        wide,
        'A stage waits',
        { row: height(grow(row('compile', 0))) },
        12_000,
        async () => {
          waiting = await queued('master', 'app')
        },
        `${row('compile', 0)} != null`,
      )
      eases('The stage’s row grows in', waits, 'row')

      // 7. A run on a new branch: its chip joins at the front, the cards
      // below sliding, and its stage waits below the older one for its node.
      await n27.stopWorker('basalt')
      await wide.command('startRecording', 'n27-queue')
      const recorded = Date.now()
      await pause()
      let held = ''
      const joined = await paintedFrames(
        wide,
        'A run on a new branch',
        {
          chip: height(`${chip(LONG)}?.closest('.m-runchips > .m-grow')`),
          below: place(card('aurora')),
        },
        12_000,
        async () => {
          held = await queued(LONG, 'hold')
        },
        `${chip(LONG)} != null && ${row('hold', 0)} != null`,
      )
      eases('A new branch’s chip joins its stack', joined, 'chip', 'below')
      assert.equal(
        await value(
          wide,
          `${card('tools')}.querySelector('.m-runchips a.m-runchip') === ${chip(LONG)}`,
        ),
        'true',
        'at the front',
      )
      assert.equal(
        await value(
          wide,
          `[...${QUEUE}.querySelectorAll('.m-queue__name')].map((e) => e.textContent).join()`,
        ),
        'tools · compile,tools · hold',
      )
      /** At 390 px the long branch wraps inside its card. */
      const wraps = async (status: string): Promise<void> => {
        await holds(
          phone,
          `${chip(LONG)}?.getAttribute('aria-label').endsWith('${status}')`,
          `the phone’s chip ${status}`,
        )
        await pause()
        assert.equal(
          await value(
            phone,
            `(() => { const e = ${chip(LONG)}; const [a, b] = [e.getBoundingClientRect(), ${card('tools')}.getBoundingClientRect()]; const words = e.querySelector('.m-runchip__branch').getClientRects(); return a.right <= b.right && a.left >= b.left && e.scrollWidth <= e.clientWidth && (words.length > 1 || words[0].height > 24) })()`,
          ),
          'true',
          `it wraps, ${status}`,
        )
        assert.equal(await value(phone, fits), 'true', status)
      }
      await wraps('Running')

      // 8. Its node comes back and the stage starts: its place below the
      // waiting one collapses as it grows in above it.
      const over = `[...${QUEUE}.querySelectorAll('li')].indexOf(${row('hold', 0)}) < [...${QUEUE}.querySelectorAll('li')].indexOf(${row('compile', 0)})`
      const started = await paintedFrames(
        wide,
        'The stage starts',
        {
          above: `(${over}) ? ${height(grow(row('hold', 0)))} : 0`,
          under: `(${over}) ? ${height(grow(row('hold', 1)))} : ${height(grow(row('hold', 0)))}`,
        },
        30_000,
        async () => {
          await n27.startWorker({
            name: 'basalt',
            labels: ['hold'],
            setup: false,
            monitor: none,
          })
        },
        `(${over}) && ${row('hold', 0)}.textContent.includes('Running') && ${row('hold', 1)} == null`,
      )
      const swapped = eases('A stage starts', started, 'above', 'under')
      assert(swapped.above!.to > 0 && swapped.under!.to === 0)

      // The ring of a row and of a chip is drawn whole.
      for (const of of [`${row('hold', 0)}.querySelector('a')`, chip(LONG)]) {
        await wide.script(
          `const e = ${of}; e.scrollIntoView({ block: 'center', behavior: 'instant' }); const all = [...document.querySelectorAll('a, button, input')].filter((c) => c.getClientRects().length > 0 && c.closest('[inert]') == null); all[all.indexOf(e) - 1].focus()`,
        )
        await wide.command('pressKey', { key: 'Tab' })
        await pause(300)
        assert.equal(await value(wide, ringOf(of)), 'whole')
      }

      // 9. Signed in elsewhere, the queue unchanged: the warning collapses.
      // Then the waiting run is cancelled and the other let finish: the rows
      // give way to the line for none.
      await wide.script("scrollTo({ top: 0, behavior: 'instant' })")
      const ending = (Date.now() - recorded) / 1000
      const calm = await paintedFrames(
        wide,
        'Signed in elsewhere',
        {
          warning: height(`${BANNER}?.closest('.m-grow')`),
          tiles: place(TILES),
        },
        12_000,
        signIn,
        `${BANNER} == null`,
      )
      eases('The warning collapses', calm, 'warning', 'tiles')
      const cleared = await paintedFrames(
        wide,
        'All done',
        {
          waiting: height(grow(row('compile', 0))),
          running: height(grow(row('hold', 0))),
        },
        20_000,
        async () => {
          const cancelled = await n27.api(
            'POST',
            `/api/v2/runs/${waiting}/cancel`,
            {},
          )
          assert.equal(cancelled.status, 200, cancelled.text)
          await pause(1_500)
          writeFileSync(gate, '')
        },
        `${QUEUE}.querySelector('li') == null && ${QUEUE}.textContent.includes('Nothing is running.')`,
      )
      eases('The rows collapse', cleared, 'waiting', 'running')
      await wide.command('stopRecording')
      keepRecording('n27-apple', 'n27-apple.mp4')
      keepRecording('n27-queue', 'n27-queue.mp4')
      // The warning's coming, then its going: the end of the other recording.
      execFileSync('ffmpeg', [
        '-y',
        '-loglevel',
        'error',
        '-i',
        path.join(artifacts!, 'n27-apple.mp4'),
        '-i',
        path.join(artifacts!, 'n27-queue.mp4'),
        '-filter_complex',
        `[0:v]fps=60[in];[1:v]fps=60,trim=start=${ending},setpts=PTS-STARTPTS[out];[in][out]concat=n=2:v=1:a=0`,
        '-pix_fmt',
        'yuv420p',
        path.join(artifacts!, 'home-apple-motion.mp4'),
      ])
      await n27.until(
        () => (master.run(held) as Json).status === 'succeeded',
        20_000,
        'the held run done',
      )
      await wraps('Succeeded')
      await phone.shot('n27-390-chip.png')

      // The rest of home-queue-motion.mp4, a recording for each part.
      const films = ['n27-queue']
      const film = async (page: Browser, name: string): Promise<void> => {
        await page.command('startRecording', name)
        films.push(name)
        await pause()
      }
      const cut = async (page: Browser): Promise<void> => {
        await page.command('stopRecording')
        keepRecording(films.at(-1)!, `${films.at(-1)!}.mp4`)
      }

      // 10. The text filter drops a project's card and brings it back.
      await film(wide, 'n27-filter')
      for (const [text, done] of [
        ['aurora', `${card('tools')} == null`],
        ['', `${card('tools')} != null`],
      ] as const) {
        const filtered = await paintedFrames(
          wide,
          `Filter by "${text}"`,
          {
            tools: height(`${card('tools')}?.closest('.m-grow')`),
            aurora: place(card('aurora')),
          },
          3_000,
          async () =>
            await fill(wide, 'input[aria-label="Filter app IDs"]', text),
          done,
        )
        eases(`The text filter, "${text}"`, filtered, 'tools', 'aurora')
      }

      // 11. A platform's answer held back half a second: tiles, cards and
      // panels dim together, and rise to full over several frames.
      const holdAnswers = async (page: Browser): Promise<void> =>
        void (await page.script(
          "const read = Response.prototype.text; Response.prototype.text = async function () { const text = await read.call(this); if (this.url.includes('/api/v2/dashboard')) await new Promise((done) => setTimeout(done, 500)); return text }",
        ))
      const option = async (page: Browser, name: string): Promise<void> =>
        void (await page.script(
          `[...document.querySelectorAll('.m-filter button')].find((e) => e.textContent.startsWith('${name} ')).click()`,
        ))
      const settled = (name: string): string =>
        `document.querySelector('.m-stale[data-stale]') == null && [...document.querySelectorAll('.m-filter button')].find((e) => e.textContent.startsWith('${name} ')).ariaPressed === 'true'`
      await holdAnswers(wide)
      // A busy machine draws too few frames to show a move of 150 or 220 ms
      // part way. What dims still does so in the half second it has.
      await wide.script(
        "const slow = new CSSStyleSheet(); slow.replaceSync('.m-stale:not([data-stale]) { --m-dur-fast: 1s; --m-dur-base: 1s }'); document.adoptedStyleSheets = [slow]",
      )
      for (const [name, dropped] of [
        ['Android', true],
        ['All', false],
      ] as const) {
        const shifted = await paintedFrames(
          wide,
          `The ${name} pill`,
          {
            tiles: `100 * getComputedStyle(${TILES}).opacity`,
            panels:
              "100 * getComputedStyle(document.querySelector('.m-split')).opacity",
            aurora: height(`${card('aurora')}?.closest('.m-grow')`),
          },
          5_000,
          async () => {
            await option(wide, name)
            await pause(200)
          },
          `${settled(name)} && (${card('aurora')} == null) === ${String(dropped)}`,
        )
        eases(`The ${name} pill`, shifted, 'aurora')
        for (const key of ['tiles', 'panels']) {
          const series = shifted.map((frame) => frame[key]!)
          const dim = series.lastIndexOf(Math.min(...series))
          assert(series[dim]! < 60, `${key} dim: ${series[dim]}`)
          const rise = series.slice(dim)
          assert.equal(rise.at(-1), 100, `${key} back to full`)
          assert(
            rise.filter((at) => at > 57 && at < 98).length >= 2,
            `${key} rise over several frames: ${rise.slice(0, 30).join(' ')}`,
          )
        }
      }

      await wide.script('document.adoptedStyleSheets = []')
      await cut(wide)

      // 12. At 390 px the names under the Projects tile collapse and grow back.
      const FOOT = "document.querySelector('.m-tiles .m-stat > .m-grow')"
      await holdAnswers(phone)
      await film(phone, 'n27-names')
      for (const name of ['Android', 'All'])
        eases(
          `The Projects tile’s names at 390 px, ${name}`,
          await paintedFrames(
            phone,
            `The ${name} pill at 390`,
            {
              names: height(FOOT),
              pills: place("document.querySelector('.m-filter')"),
              cards: place("document.querySelector('.m-split')"),
            },
            5_000,
            async () => {
              await option(phone, name)
              await pause(200)
            },
            settled(name),
          ),
          'names',
          'pills',
          'cards',
        )

      await cut(phone)

      // 13. From one project to all: Android's pill grows in from no width,
      // those after it sliding, and the project's chip goes, the thumb on All.
      for (const [page, width] of [
        [wide, 1440],
        [phone, 390],
      ] as const) {
        await page.open('/projects?project=aurora')
        await holds(
          page,
          `${card('aurora')} != null && document.querySelector('.m-dashboard__project button') != null`,
          'one project',
        )
        if (page === phone)
          await page.script(
            "document.documentElement.style.scrollbarWidth = 'none'",
          )
        await pause()
        const pillOf = (name: string): string =>
          `[...document.querySelectorAll('.m-filter button')].find((e) => e.textContent.startsWith('${name} '))`
        assert.equal(await value(page, `${pillOf('Android')} == null`), 'true')
        await film(page, `n27-one-${width}`)
        const whole = await paintedFrames(
          page,
          `Every project at ${width}`,
          {
            android: `(${box(pillOf('Android'))}?.width ?? 0)`,
            after: `${pillOf('macOS')}.offsetLeft`,
            chip: `${box("document.querySelector('.m-dashboard__project')")}.width`,
            pressed: `document.querySelector('.m-filter button[aria-pressed="true"]').textContent.startsWith('All') ? 1 : 0`,
          },
          4_000,
          async () =>
            void (await page.script(
              "document.querySelector('.m-dashboard__project button').click()",
            )),
          `${pillOf('Android')} != null && document.querySelector('.m-dashboard__project button') == null`,
        )
        await cut(page)
        const all = eases(
          `Every project at ${width} px`,
          whole,
          'android',
          'after',
          'chip',
        )
        assert(all.android!.from === 0 && all.chip!.to === 0)
        assert(whole.every((frame) => frame.pressed === 1))
        assert.equal(
          await value(
            page,
            "(() => { const track = document.querySelector('.m-filter'); track.scrollLeft = track.scrollWidth; const [a, b] = [track.getBoundingClientRect(), track.lastElementChild.getBoundingClientRect()]; const last = [...track.querySelectorAll('button')].at(-1).getBoundingClientRect(); track.scrollLeft = 0; return last.right <= a.right + 0.5 && b.width >= 0 })()",
          ),
          'true',
          `the last pill at ${width}`,
        )
        assert.equal(await value(page, fits), 'true', String(width))
      }

      // One film of them all, the phone's in the middle of the frame.
      execFileSync('ffmpeg', [
        '-y',
        '-loglevel',
        'error',
        ...films.flatMap((name) => [
          '-i',
          path.join(artifacts!, `${name}.mp4`),
        ]),
        '-filter_complex',
        [
          ...films.map(
            (_, n) =>
              `[${n}:v]fps=60,scale=w='min(1440,iw)':h='min(900,ih)':force_original_aspect_ratio=decrease,pad=1440:900:(ow-iw)/2:(oh-ih)/2:color=white,setsar=1[v${n}]`,
          ),
          `${films.map((_, n) => `[v${n}]`).join('')}concat=n=${films.length}:v=1:a=0`,
        ].join(';'),
        '-pix_fmt',
        'yuv420p',
        path.join(artifacts!, 'home-queue-motion.mp4'),
      ])

      // 14. A project renamed and its app on more platforms while the page is
      // open, which a run makes it read again: at 390 px both take more lines.
      const AURORA = card('aurora')
      const CHIPS = `${AURORA}.querySelector('.m-approw__platforms:not([data-ghost])')`
      const TITLE = `${AURORA}.querySelector('.m-project__link .m-arrive:not([data-ghost])')`
      const changed = await paintedFrames(
        phone,
        'A project and its app change',
        {
          title: height(`${TITLE}?.parentElement`),
          chips: height(`${CHIPS}?.parentElement`),
          card: height(AURORA),
          fresh: `${CHIPS}.children.length === 5 ? 100 * getComputedStyle(${CHIPS}).opacity : -1`,
        },
        12_000,
        async () => {
          master.saveProject(localOperator, 'aurora', {
            name: 'Aurora and the whole northern sky',
            repository: n27.repo('fixtures/aurora').url,
            rules,
            apps: [
              {
                bundleId: 'com.example.aurora',
                name: 'Aurora',
                platforms: ['ios', 'macos', 'android', 'windows', 'tvos'],
              },
            ],
          })
          await queued('master', 'hold')
        },
        `${CHIPS}.children.length === 5 && ${TITLE}.textContent.includes('northern')`,
      )
      eases('A project and its app change', changed, 'title', 'chips', 'card')
      assert(
        changed.some((frame) => frame.fresh! > 0 && frame.fresh! < 100),
        'the platforms fade in',
      )

      // 15. The warning in both themes, and with text at twice its size.
      await lapse()
      for (const [page, name] of [
        [wide, '1440'],
        [phone, '390'],
      ] as const)
        for (const [where, ready] of [
          ['/projects', `${BANNER} != null`],
          ['/settings', `${LIVE} != null`],
        ] as const) {
          await page.open(where)
          await holds(page, ready, `${where} with the warning`)
          for (const look of ['light', 'dark']) {
            await page.script(
              `document.documentElement.dataset.theme = '${look}'`,
            )
            assert.equal(await value(page, fits), 'true', `${name} ${look}`)
            await pause(300)
            await page.shot(`n27-${where.slice(1)}-${name}-${look}.png`)
          }
          await page.script("document.documentElement.style.fontSize = '200%'")
          await pause()
          assert.equal(await value(page, fits), 'true', `${name} at 200%`)
          await page.shot(`n27-${where.slice(1)}-${name}-200.png`)
          await page.script("document.documentElement.style.fontSize = ''")
        }

      // 16. On the smallest phone at that size every text is whole, and
      // each project's pill inside its card.
      const small = await opened('mason-n27-320', '320x700')
      await small.script("document.documentElement.style.fontSize = '200%'")
      await pause()
      assert.equal(await value(small, fits), 'true', '320 at 200%')
      assert.equal(await value(small, clipped), '[]', 'whole at 320')
      assert.equal(
        await value(
          small,
          "[...document.querySelectorAll('.m-card__header .m-status')].filter((e) => { const [a, b] = [e.getBoundingClientRect(), e.closest('.m-card').getBoundingClientRect()]; return a.left < b.left || a.right > b.right }).map((e) => e.textContent).join()",
        ),
        '',
        'the pills',
      )
      await small.shot('n27-projects-320-200.png')
    } finally {
      writeFileSync(gate, '')
      writeFileSync(path.join(root, 'n27-home-frames.log'), log.join('\n'))
      for (const page of pages) await page.close()
      await n27.close()
      await apple.close()
    }
  })

  it('N28 a whole node row on Test devices opens the node’s editor by pointer, touch and keyboard, its ring whole; rows, counts, pills and the failed read move as they change', async () => {
    const none = { platform: 'win32' as const }
    const n28 = await cluster(path.join(root, 'n28'), {
      coWorker: true,
      engine: { binary: fakeEngineBinary(path.join(root, 'n28-bin')) },
      workers: [
        { name: 'granite', monitor: none },
        { name: 'quarry', setup: false, monitor: none },
      ],
    })
    const master = n28.master.master!
    const pages: Browser[] = []
    const log: string[] = []
    let letGo = (): void => undefined
    try {
      setFakeBrowsers(path.join(n28.root, 'granite-daemon'), {
        probe: {
          state: 'ok',
          source: 'chrome',
          browser: 'Chrome/131.0.6778.86',
          gpu: true,
          videoDecode: true,
          hevc: true,
          checkedAt: new Date().toISOString(),
        },
        supported: ['generic', 'gpu', 'videoDecode', 'hevc'],
        counts: { generic: 0, gpu: 0, videoDecode: 0, hevc: 0 },
        offered: 0,
      })
      const granite = n28.fingerprint('granite')
      await n28.until(
        () =>
          master.nodeDevices.browsersView(granite).probe != null &&
          !master.nodeDevices.view(granite).pending,
        30_000,
        'granite’s browsers, and its configuration applied',
      )
      const p = clientParameters(
        Buffer.from('n28-mona-padding').toString('hex').slice(0, 32),
        DEFAULT_PASSWORD_COSTS,
      )
      await master.people.create(localOperator, {
        name: 'Mona Manager',
        username: 'mona',
        role: 'manager',
        emails: ['mona@example.test'],
        password: {
          clientHash: await clientPasswordHash(PASSWORDS.mona!, p),
          clientParameters: p,
        },
      })
      trust(n28.master)
      const row = (name: string): string =>
        `document.querySelector('.m-nodes__rows button[aria-label="Edit ${name}"]')`
      const names =
        "[...document.querySelectorAll('.m-nodes__rows button')].map((e) => e.ariaLabel.slice(5)).join()"
      const box = (of: string): string => `(${of})?.getBoundingClientRect()`
      const height = (of: string): string => `(${box(of)}?.height ?? 0)`
      const CARD = "document.querySelector('.m-card[aria-label=Nodes]')"
      const fits = 'document.documentElement.scrollWidth <= innerWidth'
      const listed = async (page: Browser): Promise<void> => {
        await holds(
          page,
          "document.querySelectorAll('.m-nodes__rows button').length === 3",
          'three rows',
        )
        await pause()
      }
      const signedIn = async (name: string, size: string): Promise<Browser> => {
        const page = await browser(name, n28.master, size)
        pages.push(page)
        await masterSignIn(page, 'mona', PASSWORDS.mona!)
        await holds(page, "location.pathname !== '/sign-in'", 'signed in')
        await page.open('/test-devices?tab=nodes')
        await listed(page)
        return page
      }
      /** The editor of `name` is open and still. */
      const editing = async (page: Browser, name: string): Promise<void> => {
        await holds(
          page,
          `document.querySelector('dialog[open]')?.textContent.includes('${name}’s test devices') && document.querySelector('dialog .m-resize[data-resizing]') == null`,
          `${name}’s editor`,
        )
        await pause()
      }
      const close = async (page: Browser): Promise<void> => {
        await press(page, 'Close', 'dialog footer')
        await holds(page, "document.querySelector('dialog') == null", 'closed')
      }
      /** The middle of a row's empty space: over the row itself, right of all it says. */
      const empty = async (
        page: Browser,
        name: string,
      ): Promise<{ x: number; y: number }> => {
        const at = JSON.parse(
          await value(
            page,
            `(() => { const row = ${row(name)}; const a = row.getBoundingClientRect(); const walk = document.createTreeWalker(row.querySelector('.m-list__main'), NodeFilter.SHOW_TEXT); let right = 0; while (walk.nextNode()) { const range = document.createRange(); range.selectNodeContents(walk.currentNode); right = Math.max(right, range.getBoundingClientRect().right) } const x = Math.round((right + row.querySelector('.m-chev').getBoundingClientRect().left) / 2); const y = Math.round(a.top + a.height / 2); return JSON.stringify({ x, y, room: x - right, over: document.elementFromPoint(x, y).closest('button') === row }) })()`,
          ),
        ) as { x: number; y: number; room: number; over: boolean }
        assert(at.over && at.room > 20, `${name}’s empty space`)
        return { x: at.x, y: at.y }
      }
      const eases = (
        title: string,
        frames: N14Frame[],
        ...keys: string[]
      ): void => {
        const moves = keys.map((key) => {
          const m = n14MovesSmoothly(frames, key)
          return `${key}: ${m.from} → ${m.to}, ${m.between} frames strictly between, largest step ${m.largest.toFixed(1)}`
        })
        log.push(...frameLog(title, frames, moves))
      }

      // 1. The row under the pointer is lit, across its whole width.
      const wide = await signedIn('mason-n28', '1440x900')
      const own = master.nodeDevices.view(n28.master.identity.fingerprint).node
        .name
      assert.equal(await value(wide, names), `${own},granite,quarry`)
      const back = (name: string): string =>
        `getComputedStyle(${row(name)}).backgroundColor`
      const idle = await value(wide, back('granite'))
      await wide.command('hoverOn', {
        css: 'button[aria-label="Edit granite"]',
      })
      await pause(400)
      const lit = await value(wide, back('granite'))
      assert.notEqual(lit, idle, 'the hovered row is lit')
      assert.equal(await value(wide, back('quarry')), idle)
      assert.equal(
        await value(
          wide,
          `(() => { const [a, b] = [${box(row('granite'))}, ${box(CARD)}]; return a.width >= b.width - 2.5 && getComputedStyle(${row('granite')}).cursor === 'pointer' })()`,
        ),
        'true',
        'the row fills the card',
      )

      // 2. A press on its empty space opens the editor; Close gives focus back.
      await wide.command('tapOnPoint', await empty(wide, 'granite'))
      await editing(wide, 'granite')
      await close(wide)
      assert.equal(
        await value(wide, `document.activeElement === ${row('granite')}`),
        'true',
        'focus is on the row',
      )

      // 3. By keyboard: every row's ring is whole; Enter and Space open it.
      await wide.script(`${row(own)}.focus()`)
      for (const [name, key] of [
        ['granite', 'Enter'],
        ['quarry', 'Space'],
      ] as const) {
        await wide.command('pressKey', { key: 'Tab' })
        await pause(300)
        assert.equal(await value(wide, ringOf(row(name))), 'whole', name)
        await wide.shot(`n28-ring-${name}.png`)
        await wide.command('pressKey', { key })
        await editing(wide, name)
        await close(wide)
        assert.equal(
          await value(wide, `document.activeElement === ${row(name)}`),
          'true',
          `focus is on ${name} after ${key}`,
        )
      }

      // 4. Filmed: the tab loads, each row going from Loading… to its line.
      const holdReads = async (body: string): Promise<void> =>
        void (await wide.script(
          `window.masonText ??= Response.prototype.text; Response.prototype.text = async function () { const text = await window.masonText.call(this); const at = new URL(this.url).pathname; ${body}; return text }`,
        ))
      const tab = async (label: string): Promise<void> =>
        void (await wide.script(
          `[...document.querySelectorAll('nav[aria-label="Test devices"] a')].find((e) => e.textContent === '${label}').click()`,
        ))
      await tab('Devices')
      await holds(wide, `${CARD} == null`, 'the Devices tab')
      await wide.command('startRecording', 'n28-rows')
      await holdReads(
        'if (/^.api.v2.nodes.[^/]+.devices$/.test(at)) await new Promise((done) => setTimeout(done, 700))',
      )
      const item = (at: number): string =>
        `document.querySelectorAll('.m-nodes__rows > li')[${at}]`
      const loaded = await paintedFrames(
        wide,
        'The tab loads',
        {
          loading: `document.querySelector('.m-nodes__rows .m-testdevices__line:not([data-ghost])')?.textContent === 'Loading…' ? 1 : 0`,
          own: height(item(0)),
          granite: height(item(1)),
          quarry: height(item(2)),
          line: `${row('granite')} == null ? 0 : 100 * getComputedStyle(${row('granite')}).opacity`,
        },
        6_000,
        async () => {
          await tab('Nodes')
        },
        "document.querySelectorAll('.m-nodes__rows button').length === 3",
      )
      const first = loaded.findIndex((frame) => frame.loading === 1)
      assert(first >= 0, 'Loading… first')
      eases('The tab loads', loaded.slice(first), 'own', 'granite', 'quarry')
      assert(
        loaded.some((frame) => frame.line! > 0 && frame.line! < 100),
        'the line fades in',
      )
      await holdReads('')

      // 5. A press, a change saved and Close: the row waits for its node,
      // then says it is applied, and nothing in it moves.
      const link = master.registry.link(granite)!
      const request = link.request.bind(link)
      const gate = new Promise<void>((resolve) => {
        letGo = resolve
      })
      link.request = async (
        ...args: Parameters<typeof request>
      ): ReturnType<typeof request> => {
        if (args[0] === 'testDevices.config') await gate
        return await request(...args)
      }
      await wide.command('tapOnPoint', await empty(wide, 'granite'))
      await editing(wide, 'granite')
      await wide.tap('dialog button[aria-label="More browsers"]')
      await press(wide, 'Save', 'dialog footer')
      await wide.visible('Saved granite')
      const PILLS = `${row('granite')}.querySelector('.m-row:not([data-ghost])')`
      const COUNT = `[...${row('granite')}.querySelectorAll('.m-list__main > .m-secondary .m-arrive:not([data-ghost])')][2]`
      const still = {
        row: height(row('granite')),
        below: `${box(row('quarry'))}.top`,
      }
      const closed = await paintedFrames(
        wide,
        'Close with a change waiting',
        {
          ...still,
          waiting: `${PILLS}.textContent.includes('Waiting for granite') ? 1 : 0`,
          pills: `100 * getComputedStyle(${PILLS}).opacity`,
          one: `${COUNT}.textContent === '1' ? 1 : 0`,
          count: `100 * getComputedStyle(${COUNT}).opacity`,
        },
        6_000,
        async () => await close(wide),
        `${PILLS}.textContent.includes('Waiting for granite') && ${COUNT}.textContent === '1'`,
      )
      const applied = await paintedFrames(
        wide,
        'The change applied',
        {
          ...still,
          applied: `${PILLS}.textContent.includes('Applied') ? 1 : 0`,
          pills: `100 * getComputedStyle(${PILLS}).opacity`,
        },
        6_000,
        async () => letGo(),
        `${PILLS}.textContent.includes('Applied')`,
      )
      for (const [frames, key, turned] of [
        [closed, 'pills', 'waiting'],
        [closed, 'count', 'one'],
        [applied, 'pills', 'applied'],
      ] as const)
        assert(
          frames.some((f) => f[turned] === 1 && f[key]! > 0 && f[key]! < 100),
          `the ${key} fade to ${turned}`,
        )
      for (const frames of [closed, applied])
        for (const key of Object.keys(still))
          assert.equal(
            new Set(frames.map((frame) => frame[key])).size,
            1,
            `${key} does not move`,
          )
      log.push(
        ...frameLog('Close with a change waiting', closed, []),
        ...frameLog('The change applied', applied, []),
      )

      // 6. A node paired while an editor is open grows its row in on Close,
      // and one removed collapses it; the others keep theirs.
      const basalt = `${row('basalt')}?.closest('li')`
      await wide.script(`window.masonRow = ${row('granite')}`)
      const reads = { basalt: height(basalt), card: height(CARD) }
      await wide.command('tapOnPoint', await empty(wide, 'granite'))
      await editing(wide, 'granite')
      await n28.startWorker({ name: 'basalt', setup: false, monitor: none })
      eases(
        'A paired node’s row',
        await paintedFrames(
          wide,
          'A paired node',
          reads,
          6_000,
          async () => await close(wide),
          `${row('basalt')} != null`,
        ),
        'basalt',
        'card',
      )
      assert.equal(await value(wide, names), `${own},granite,quarry,basalt`)
      await wide.command('tapOnPoint', await empty(wide, 'granite'))
      await editing(wide, 'granite')
      master.registry.remove(n28.fingerprint('basalt'))
      eases(
        'A removed node’s row',
        await paintedFrames(
          wide,
          'A removed node',
          reads,
          6_000,
          async () => await close(wide),
          `${row('basalt')} == null`,
        ),
        'basalt',
        'card',
      )
      assert.equal(
        await value(wide, `window.masonRow === ${row('granite')}`),
        'true',
        'granite’s row is the same element',
      )

      // 7. The nodes' read fails: the list gives way to the failure.
      await tab('Devices')
      await holds(wide, `${CARD} == null`, 'the Devices tab')
      await holdReads(
        "if (at === '/api/v2/nodes') { await new Promise((done) => setTimeout(done, 1200)); throw new Error('The disk is full') }",
      )
      const SWAP = `${CARD}?.querySelector('.m-swap:not([data-ghost])')`
      const failed = await paintedFrames(
        wide,
        'The nodes’ read fails',
        {
          list: `${SWAP}?.querySelector('.m-nodes__rows button') != null ? 1 : 0`,
          failure: `${SWAP}?.querySelector('.m-empty') != null ? 1 : 0`,
          opacity: `${SWAP} == null ? 0 : 100 * getComputedStyle(${SWAP}).opacity`,
          card: height(CARD),
        },
        6_000,
        async () => await tab('Nodes'),
        `${CARD}?.textContent.includes('The nodes did not load') && ${CARD}.textContent.includes('The disk is full')`,
      )
      const gone = failed.findIndex((frame) => frame.failure === 1)
      assert(gone > 0 && failed[gone - 1]!.list === 1, 'the list first')
      assert(
        failed.slice(gone).some((f) => f.opacity! > 0 && f.opacity! < 100),
        'the failure fades in',
      )
      eases('The nodes’ read fails', failed.slice(gone - 1), 'card')
      await pause()
      await wide.command('stopRecording')
      keepRecording('n28-rows', 'node-rows-motion.mp4')
      await wide.shot('n28-failed.png')

      // 8. On a phone a tap on the row opens it.
      const phone = await signedIn('mason-n28-390', '390x844')
      await phone.tap('button[aria-label="Edit quarry"]')
      await editing(phone, 'quarry')
      await close(phone)

      // 9. Both themes, and text at twice its size: nothing scrolls sideways,
      // and the chevron stays beside the row's text.
      await wide.open('/test-devices?tab=nodes')
      await listed(wide)
      for (const [page, name] of [
        [wide, '1440'],
        [phone, '390'],
      ] as const) {
        for (const look of ['light', 'dark']) {
          await page.script(
            `document.documentElement.dataset.theme = '${look}'`,
          )
          await page.command('hoverOn', {
            css: 'button[aria-label="Edit granite"]',
          })
          assert.equal(await value(page, fits), 'true', `${name}, ${look}`)
          await page.shot(`n28-${name}-${look}.png`)
        }
        await page.script("document.documentElement.style.fontSize = '200%'")
        await pause()
        await page.shot(`n28-${name}-200.png`)
        assert.equal(await value(page, fits), 'true', `${name} at 200%`)
        assert.equal(
          await value(
            page,
            `[...document.querySelectorAll('.m-nodes__rows button')].every((row) => { const a = row.getBoundingClientRect(); const main = row.querySelector('.m-list__main').getBoundingClientRect(); const chev = row.querySelector('.m-chev').getBoundingClientRect(); return row.scrollWidth <= row.clientWidth && chev.left >= main.right && chev.right <= a.right && [...row.querySelectorAll('.m-arrive, .m-status, strong')].every((e) => e.getBoundingClientRect().right <= main.right + 0.5) })`,
          ),
          'true',
          `whole, ${name} at 200%`,
        )
        await page.script("document.documentElement.style.fontSize = ''")
      }
    } finally {
      letGo()
      writeFileSync(path.join(root, 'n28-rows-frames.log'), log.join('\n'))
      for (const page of pages) await page.close()
      await n28.close()
    }
  })

  it('N21 a pool’s sheet sets when builders and testers retire apart: Tester grows its four fields in, and the row’s line says what was saved', async () => {
    const rig = await testerRig(path.join(root, 'n21'))
    const { c: n21 } = rig
    const pages: Browser[] = []
    try {
      await cloudMonth(rig)
      const POOLS = '/api/v2/cloud/pools'
      /** The pool as the API answers it, its tester settings alone. */
      const saved = async (): Promise<Json> => {
        const pool = (
          (await n21.api('GET', POOLS)).json as unknown as Json[]
        ).find((entry) => entry.name === 'linux-cloud')!
        return Object.fromEntries(
          Object.entries(pool).filter(([key]) => key.startsWith('tester')),
        )
      }
      const settings = {
        testerIdleMinutes: 20,
        testerMaxHours: 8,
        testerCpuPercent: 0.5,
        testerSentKbps: 2,
      }
      const put = await n21.api('PUT', `${POOLS}/linux-cloud`, {
        type: 'linux',
        account: 'do',
        region: 'nyc3',
        size: 's-4vcpu-8gb',
        image: 'ubuntu-24-04-x64',
        labels: ['builder'],
        maxNodes: 3,
      })
      assert.equal(put.status, 200, put.text)
      assert.deepEqual(await saved(), {})
      trust(n21.master)
      const signedIn = async (name: string, size: string): Promise<Browser> => {
        const page = await browser(name, n21.master, size, { scale: 2 })
        pages.push(page)
        await masterSignIn(page, 'ada', PASSWORDS.paul!)
        await holds(page, "location.pathname !== '/sign-in'", 'signed in')
        await page.open('/cloud')
        await holds(page, `${row('linux-cloud')} != null`, 'the pool')
        return page
      }
      const settle = async (): Promise<void> =>
        await new Promise((resolve) => setTimeout(resolve, 700))
      const row = (name: string): string =>
        `document.querySelector('[data-pool="${name}"]')`
      const line = `[...${row('linux-cloud')}.querySelectorAll('.m-resize > .m-list__sub.m-swap')].find((e) => e.textContent.startsWith('retire '))`
      const SHEET = '.m-largesheet'
      const HOURS = 'Retire tester VM after hours up'
      const IDLE = 'Retire tester VM after idle minutes'
      const CPU = 'CPU below (%)'
      const SENT = 'Outbound bandwidth below (kbps)'
      const BUILDERS = [
        'Retire builder VM after idle minutes',
        'Retire builder VM after hours up',
      ]
      /** The label of a field in the sheet, by its words without the required mark. */
      const label = (words: string): string =>
        `[...document.querySelectorAll('${SHEET} label')].find((e) => e.textContent.trim().startsWith(${JSON.stringify(words)}))`
      const input = (words: string): string =>
        `document.getElementById(${label(words)}?.htmlFor)`
      const type = async (
        page: Browser,
        words: string,
        text: string,
      ): Promise<void> => {
        const id = await value(page, `${label(words)}.htmlFor`)
        await fill(page, `[id="${id}"]`, text)
      }
      const openSheet = async (page: Browser): Promise<void> => {
        await page.script(
          `${row('linux-cloud')}.scrollIntoView({ block: 'center' }); ${row('linux-cloud')}.querySelector('button[aria-label="Edit linux-cloud"]').click()`,
        )
        await holds(page, `${label(BUILDERS[0]!)} != null`, 'the sheet')
        await settle()
      }
      /** The testers' Reveal: the outer of the two their fields are in. */
      const testers = `${input(HOURS)}?.closest('.m-grow')`
      const inView = async (page: Browser, words: string): Promise<void> => {
        await page.script(`${label(words)}.scrollIntoView({ block: 'start' })`)
        await settle()
      }
      const sampled = async (page: Browser): Promise<N14Frame[]> => {
        await holds(page, 'window.masonN14.done === true', 'the frames')
        return JSON.parse(
          await value(page, 'JSON.stringify(window.masonN14.list)'),
        ) as N14Frame[]
      }
      const log: string[] = []
      const BUILD = 'retire builders after 60 idle minutes or 24 hours'

      // 1. A build pool's two fields speak of builder VMs.
      const wide = await signedIn('mason-n21', '1440x900')
      // A busy machine draws too few frames to show a move of 150 or 220 ms
      // part way.
      await wide.script(
        `for (const time of ['fast', 'base']) document.documentElement.style.setProperty('--m-dur-' + time, '1s')`,
      )
      await holds(wide, `${line}?.textContent === '${BUILD}'`, 'its line')
      await openSheet(wide)
      for (const words of BUILDERS)
        assert.equal(await value(wide, `${input(words)} != null`), 'true')
      for (const words of [HOURS, IDLE, CPU, SENT])
        assert.equal(await value(wide, `${label(words)} == null`), 'true')

      // 2. Tester on: its fields grow in, the hours as wide as those below.
      await inView(wide, BUILDERS[0]!)
      await wide.command('startRecording', 'n21-pool-idle')
      await settle()
      // Closed, the fields are not drawn: their height reads 0.
      const reads = {
        testers: `${testers}?.getBoundingClientRect().height ?? 0`,
        form: `document.querySelector('${SHEET} form').getBoundingClientRect().height`,
      }
      await wide.script(n14SampleScript(reads, 8000))
      await holds(wide, 'window.masonN14.list.length >= 3', 'sampling')
      await press(wide, 'Tester', SHEET)
      const grows = await sampled(wide)
      for (const key of Object.keys(reads)) {
        const move = n14MovesSmoothly(grows, key)
        assert(move.to > move.from, `${key} grows`)
        log.push(
          `${key}: ${move.from} → ${move.to} px, ${move.between} between`,
        )
      }
      log.push(...frameLog('Tester on: its fields grow in', grows, []))
      assert.deepEqual(
        JSON.parse(
          await value(
            wide,
            `JSON.stringify([${[HOURS, IDLE, CPU, SENT].map((words) => `${input(words)}.value`).join(', ')}])`,
          ),
        ),
        ['8', '30', '0.5', '2'],
      )
      const width = async (words: string): Promise<string> =>
        await value(wide, `${input(words)}.getBoundingClientRect().width`)
      assert.equal(await width(HOURS), await width(IDLE))
      assert.equal(await width(IDLE), await width(BUILDERS[0]!))
      await inView(wide, HOURS)
      await wide.shot('pool-sheet-idle-after.png')

      // 3. Out of its range, a field says what it takes.
      await type(wide, IDLE, '9')
      await press(wide, 'Save', SHEET)
      await holds(
        wide,
        `[...document.querySelectorAll('${SHEET} [role=alert]')].some((e) => e.textContent.includes('A whole number from 10 to 1440.')) && ${input(IDLE)}.getAttribute('aria-invalid') === 'true'`,
        'the idle minutes’ error',
      )
      assert.equal(
        await value(
          wide,
          `document.querySelector('${SHEET}').textContent.includes('10–1440')`,
        ),
        'true',
      )
      assert.deepEqual(await saved(), {}, 'nothing saved')

      // 4. Saved: the row's line fades to say both, pushing the row below.
      await type(wide, IDLE, '20')
      const TESTS = 'retire testers after 20 idle minutes or 8 hours'
      await wide.script(
        n14SampleScript(
          {
            opacity: `100 * getComputedStyle(${line}).opacity`,
            both: `${line}.textContent.includes('retire testers') ? 1 : 0`,
            below: `${row('web-browsers')}.getBoundingClientRect().top - ${row('linux-cloud')}.getBoundingClientRect().top`,
          },
          8000,
        ),
      )
      await holds(wide, 'window.masonN14.list.length >= 3', 'sampling')
      await press(wide, 'Save', SHEET)
      await sheetGone(wide)
      await holds(
        wide,
        `${line}?.textContent === '${BUILD} · ${TESTS}'`,
        'the line saying both',
      )
      const fades = await sampled(wide)
      log.push(...frameLog('Saved: the line fades to say both', fades, []))
      const at = fades.findIndex((frame) => frame.both === 1)
      assert(at > 0, 'the line changed while it was sampled')
      assert(
        fades.slice(at).some((f) => f.opacity! > 0 && f.opacity! < 100) &&
          fades.at(-1)!.opacity === 100,
        'the new line fades in',
      )
      n14MovesSmoothly(fades, 'below')
      assert.deepEqual(await saved(), settings)
      await settle()
      await wide.script(
        `${row('linux-cloud')}.scrollIntoView({ block: 'center' })`,
      )
      await settle()
      await wide.shot('pool-row-idle-after.png')

      // 5. On a phone, and with large text, nothing scrolls sideways.
      const narrow = await signedIn('mason-n21-narrow', '390x844')
      /** What scrolls sideways: the page, or a scrolling part of the sheet. */
      const sideways = `[document.documentElement, ...document.querySelectorAll('${SHEET} *')].filter((e) => (e === document.documentElement || ['auto', 'scroll'].includes(getComputedStyle(e).overflowX)) && e.scrollWidth > e.clientWidth).map((e) => e.className || e.tagName).join(', ')`
      assert.equal(await value(narrow, sideways), '', 'the narrow row')
      await openSheet(narrow)
      await inView(narrow, HOURS)
      assert.equal(await value(narrow, sideways), '', 'the narrow sheet')
      await narrow.shot('n21-narrow.png')
      await narrow.script("document.documentElement.style.fontSize = '200%'")
      await inView(narrow, HOURS)
      assert.equal(await value(narrow, sideways), '', 'the large text')
      await narrow.shot('n21-narrow-200.png')

      // 6. Tester off: the fields collapse, and saving forgets the values.
      await openSheet(wide)
      assert.equal(await value(wide, `${input(IDLE)}.value`), '20')
      await inView(wide, BUILDERS[0]!)
      await wide.script(n14SampleScript(reads, 8000))
      await holds(wide, 'window.masonN14.list.length >= 3', 'sampling')
      await press(wide, 'Tester', SHEET)
      const falls = await sampled(wide)
      for (const key of Object.keys(reads)) {
        const move = n14MovesSmoothly(falls, key)
        assert(move.to < move.from, `${key} collapses`)
      }
      log.push(...frameLog('Tester off: its fields collapse', falls, []))
      await press(wide, 'Save', SHEET)
      await sheetGone(wide)
      await holds(wide, `${line}?.textContent === '${BUILD}'`, 'its line again')
      await settle()
      await wide.command('stopRecording')
      keepRecording('n21-pool-idle', 'pool-idle-motion.mp4')
      assert.deepEqual(await saved(), {})
      writeFileSync(path.join(root, 'n21-frames.log'), log.join('\n'))
    } finally {
      for (const page of pages) await page.close()
      await rig.close()
    }
  })

  /** The platform switch's links, the current one starred: `ios,android*`. */
  const switchState =
    "[...document.querySelectorAll('nav[aria-label=\"Build platform\"] a')].map((a) => new URL(a.href).searchParams.get('platform') + (a.getAttribute('aria-current') === 'true' ? '*' : '')).join()"

  /**
   * Samples every frame for 2.5 s from now on the branch page: the builds'
   * `.m-resize` height, its `.m-swap` child (which, and its opacity), and the
   * iOS note's `Reveal` in the heading (open, and its height).
   */
  const SAMPLE_SWITCH = `
    const t0 = performance.now()
    const state = { list: [], done: false, swaps: new WeakMap(), next: 0 }
    window.masonFrames = state
    const read = () => {
      const resize = document.querySelector('main .m-page > .m-resize')
      const swap = resize && resize.querySelector(':scope > .m-swap')
      if (swap && !state.swaps.has(swap)) state.swaps.set(swap, state.next++)
      const note = document.querySelector('.m-page__heading > .m-grow')
      state.list.push({
        t: Math.round(performance.now() - t0),
        height: resize ? Math.round(resize.getBoundingClientRect().height * 10) / 10 : -1,
        fixed: resize ? resize.style.height : '',
        swap: swap ? state.swaps.get(swap) : -1,
        opacity: swap ? Number(getComputedStyle(swap).opacity) : -1,
        empty: document.querySelector('main .m-empty') != null,
        noteOpen: note ? note.hasAttribute('data-open') : null,
        noteHeight: note ? note.getBoundingClientRect().height : -1,
      })
      if (performance.now() - t0 < 2500) requestAnimationFrame(read)
      else state.done = true
    }
    requestAnimationFrame(read)
  `
  /** Frames of the switch to iOS's empty state: the height rises over several frames, the new swap fades in, the note stays closed. */
  const checkSwitchFrames = (
    frames: Array<{
      t: number
      height: number
      fixed: string
      swap: number
      opacity: number
      empty: boolean
      noteOpen: boolean | null
      noteHeight: number
    }>,
  ): void => {
    const log = path.join(artifacts!, 'install-branch-switch.log')
    const from = frames[0]!.height
    const to = frames.at(-1)!.height
    const between = frames.filter(
      (frame) => frame.height > from + 0.5 && frame.height < to - 0.5,
    )
    const steps = frames
      .slice(1)
      .map((frame, n) => frame.height - frames[n]!.height)
    const firstEmpty = frames.find((frame) => frame.empty)
    const lines = [
      `# E13: Alpha's master branch on the host, Android → iOS (no iOS builds), ${frames.length} frames`,
      't_ms\theight_px\tinline_height\tswap\tswap_opacity\tempty\tnote_open\tnote_height',
      ...frames.map((frame) =>
        [
          frame.t,
          frame.height,
          frame.fixed || 'auto',
          frame.swap,
          frame.opacity.toFixed(3),
          frame.empty,
          frame.noteOpen,
          frame.noteHeight,
        ].join('\t'),
      ),
      `from ${from} px (the Android card) to ${to} px (the empty state); ${between.length} frames strictly between; largest step ${Math.max(...steps).toFixed(1)} px; smallest step ${Math.min(...steps).toFixed(1)} px`,
      `the empty state's swap first drawn at opacity ${firstEmpty?.opacity.toFixed(3)}, last frame ${frames.at(-1)!.opacity.toFixed(3)}`,
      `note Reveal closed with height 0 in every frame: ${frames.every((frame) => frame.noteOpen === false && frame.noteHeight === 0)}`,
    ]
    writeFileSync(log, lines.join('\n') + '\n')
    assert(to > from + 20, `the height rises: ${from} → ${to}`)
    assert(
      steps.every((step) => step >= -0.5),
      'the height never falls back',
    )
    // At 60 Hz the move shows three frames in between and no step of most of
    // it; under load one sample spans several painted frames, so a step is
    // judged only between samples ≤34 ms apart, and one frame in between
    // (a jump leaves none at any rate) is enough when samples are further apart.
    const gaps = frames.slice(1).map((frame, n) => frame.t - frames[n]!.t)
    const atFrameRate =
      [...gaps].sort((a, b) => a - b)[Math.floor(gaps.length / 2)]! <= 34
    assert(
      between.length >= (atFrameRate ? 3 : 1),
      `only ${between.length} frames in between`,
    )
    assert(
      Math.max(0, ...steps.filter((_, n) => gaps[n]! <= 34)) <
        (to - from) * 0.8,
      'the height moves in one step',
    )
    assert(firstEmpty != null, 'the empty state was drawn')
    assert(firstEmpty.swap !== frames[0]!.swap, 'the empty state is a new swap')
    assert(
      firstEmpty.opacity < 0.5,
      `the new swap starts at opacity ${firstEmpty.opacity}`,
    )
    assert.equal(frames.at(-1)!.opacity, 1)
    assert.equal(frames.at(-1)!.fixed, '', 'the height settles to auto')
    assert(
      frames.every(
        (frame) => frame.noteOpen === false && frame.noteHeight === 0,
      ),
      'the iOS note stays closed',
    )
  }

  it('E13 the platform switch on Install apps changes the address and the builds in place, marks the platform current and keeps the document', async () => {
    const alpha = Number(
      c.master
        .master!.database.db.prepare('SELECT id FROM apps WHERE slug=?')
        .get(ALPHA)!.id,
    )
    const app = `/apps/${alpha}`
    const branch = `${app}/branches/${branchKey('master')}`
    const h = await browser('mason-e13-tess', host, '1280x860')
    /** Fails unless the page is here, shows this, and is still the same document. */
    const shows = async (
      where: string,
      text: string,
      platforms: string,
    ): Promise<void> => {
      await holds(
        h,
        `location.pathname + location.search === ${JSON.stringify(where)} && document.querySelector('main')?.textContent.includes(${JSON.stringify(text)}) && ${switchState} === ${JSON.stringify(platforms)}`,
        `${where} showing ${text}, the switch ${platforms}`,
      )
      await holds(
        h,
        "window.masonDocument === 'e13'",
        `the same document at ${where}`,
      )
    }
    try {
      await hostSignIn(h, 'tess', PASSWORDS.tess!, '/')
      await h.visible('Choose an app to browse recent builds')
      await h.open(`${app}?platform=android`)
      await h.visible('^Branches with builds for Android\\.$')
      // A marker on the window: a full load would lose it.
      await h.script("window.masonDocument = 'e13'")
      await shows(
        `${app}?platform=android`,
        'Branches with builds for Android.',
        'ios,android*',
      )
      // The app: iOS has no builds, and names the platforms that do.
      await h.tap('nav[aria-label="Build platform"] a[href$="platform=ios"]')
      await shows(
        `${app}?platform=ios`,
        'There are currently no builds for iOS.',
        'ios*,android',
      )
      await h.tap(`main a.m-list__row[href$="${app}?platform=android"]`)
      await shows(
        `${app}?platform=android`,
        'Branches with builds for Android.',
        'ios,android*',
      )
      // The branch: Android's builds, then iOS's empty state, then back.
      await h.tap(`a.m-list__row[href^="${branch}?"]`)
      await shows(
        `${branch}?platform=android`,
        'Android builds · newest first',
        'ios,android*',
      )
      await holds(
        h,
        "document.querySelector('main .m-catalog-build button.m-btn') != null",
        'Alpha’s Android build with its Install',
      )
      // Each frame through the switch: the builds' height, the new swap's
      // opacity and the iOS note's Reveal (install-branch-switch.log).
      await holds(
        h,
        "document.querySelector('main .m-page > .m-resize')?.style.height === ''",
        'the builds settled before sampling',
      )
      await h.script(SAMPLE_SWITCH)
      await h.tap('nav[aria-label="Build platform"] a[href$="platform=ios"]')
      await shows(`${branch}?platform=ios`, 'No iOS builds', 'ios*,android')
      await holds(h, 'window.masonFrames?.done === true', 'the sampled frames')
      checkSwitchFrames(
        JSON.parse(await value(h, 'JSON.stringify(window.masonFrames.list)')),
      )
      await holds(
        h,
        "document.querySelector('main .m-catalog-build') == null",
        'no builds listed for iOS',
      )
      await h.tap(
        'nav[aria-label="Build platform"] a[href$="platform=android"]',
      )
      await shows(
        `${branch}?platform=android`,
        'Android builds · newest first',
        'ios,android*',
      )
      await holds(
        h,
        "document.querySelector('main .m-catalog-build button.m-btn') != null && document.cookie.split('; ').includes('mason-platform=android')",
        'the Android build again, the platform remembered',
      )
    } finally {
      await h.close()
    }
  })

  it('E14 Back and Forward walk Install apps, an app, its branch and a platform switch, each restoring its address and content', async () => {
    const alpha = Number(
      c.master
        .master!.database.db.prepare('SELECT id FROM apps WHERE slug=?')
        .get(ALPHA)!.id,
    )
    const app = `/apps/${alpha}`
    const branch = `${app}/branches/${branchKey('master')}`
    const b = await browser('mason-e14-tess', c.master, '1280x860')
    /** Fails unless the page is here, shows this, and is still the same document. */
    const shows = async (
      where: string,
      text: string,
      platforms: string,
    ): Promise<void> => {
      await holds(
        b,
        `location.pathname + location.search === ${JSON.stringify(where)} && document.querySelector('main')?.textContent.includes(${JSON.stringify(text)}) && ${switchState} === ${JSON.stringify(platforms)}`,
        `${where} showing ${text}, the switch ${platforms}`,
      )
      await holds(
        b,
        "window.masonDocument === 'e14'",
        `the same document at ${where}`,
      )
    }
    // Install apps, Alpha, master, then iOS: each step and its content.
    const steps: Array<[string, string, string]> = [
      [
        '/apps?platform=android',
        'Choose an app to browse recent builds.',
        'ios,android*,macos',
      ],
      [
        `${app}?platform=android`,
        'Branches with builds for Android.',
        'ios,android*',
      ],
      [
        `${branch}?platform=android`,
        'Android builds · newest first',
        'ios,android*',
      ],
      [`${branch}?platform=ios`, 'No iOS builds', 'ios*,android'],
    ]
    try {
      await masterSignIn(b, 'tess', PASSWORDS.tess!)
      await b.visible('Choose an app to browse recent builds')
      await b.open('/apps?platform=android')
      await b.visible('Choose an app to browse recent builds')
      await b.script("window.masonDocument = 'e14'")
      await shows(...steps[0]!)
      await b.tap(`a.m-list__row[href="${app}?platform=android"]`)
      await shows(...steps[1]!)
      await b.tap(`a.m-list__row[href^="${branch}?"]`)
      await shows(...steps[2]!)
      await b.tap('nav[aria-label="Build platform"] a[href$="platform=ios"]')
      await shows(...steps[3]!)
      // Back to Install apps a step at a time, then Forward to iOS again.
      for (const step of [steps[2]!, steps[1]!, steps[0]!]) {
        await b.script('history.back()')
        await shows(...step)
      }
      for (const step of [steps[1]!, steps[2]!, steps[3]!]) {
        await b.script('history.forward()')
        await shows(...step)
      }
      await holds(
        b,
        "document.querySelector('main .m-catalog-build') == null",
        'no builds listed for iOS',
      )
      await b.script('history.back()')
      await shows(...steps[2]!)
      await holds(
        b,
        "document.querySelector('main .m-catalog-build button.m-btn') != null",
        'Alpha’s Android build again',
      )
    } finally {
      await b.close()
    }
  })

  it('E15 each build on Alpha’s branch page names its run, and the closed answer card and iOS note add nothing to the layout', async () => {
    const alpha = Number(
      c.master
        .master!.database.db.prepare('SELECT id FROM apps WHERE slug=?')
        .get(ALPHA)!.id,
    )
    const page = `/apps/${alpha}/branches/${branchKey('master')}?platform=android`
    const run = Number(runs['build-alpha@master'].number)
    const h = await browser('mason-e15-tess', host, '1280x860')
    try {
      await hostSignIn(h, 'tess', PASSWORDS.tess!, page)
      await h.visible('^Android builds · newest first$')
      await holds(
        h,
        "document.querySelectorAll('main .m-catalog-build').length > 0",
        'Alpha’s builds',
      )
      const rows = JSON.parse(
        await value(
          h,
          "JSON.stringify([...document.querySelectorAll('main .m-catalog-build')].map((row) => [row.querySelector('.m-t-headline').textContent, row.querySelector('.m-btn').getAttribute('aria-label')]))",
        ),
      ) as Array<[string, string]>
      for (const [headline, label] of rows) {
        assert.match(headline, new RegExp(`^\\S+ \\(\\S+\\) · Run ${run}$`))
        assert.match(label, new RegExp(` · Run ${run}$`))
      }
      await h.shot('install-branch-after.png')
    } finally {
      await h.close()
    }
    // The settled layout at two of .m-page's widths: the closed Reveals add nothing.
    const log = path.join(artifacts!, 'install-branch-gaps.log')
    writeFileSync(
      log,
      `# E15: Alpha's master branch on Android, on the host as tess (${page})\n`,
    )
    for (const size of ['1280x860', '560x860']) {
      const b = await browser(`mason-e15-gaps-${size}`, host, size)
      try {
        await hostSignIn(b, 'tess', PASSWORDS.tess!, page)
        await b.visible('^Android builds · newest first$')
        await holds(
          b,
          "document.querySelector('main .m-page > .m-resize')?.style.height === '' && document.querySelectorAll('main .m-catalog-build').length > 0",
          'the settled builds',
        )
        const read = JSON.parse(
          await value(
            b,
            `JSON.stringify((() => {
              const page = document.querySelector('main .m-page')
              const style = getComputedStyle(page)
              const nav = [...page.children].find((child) => child.matches('nav[aria-label="Build platform"]'))
              const card = nav.nextElementSibling
              const builds = card.nextElementSibling
              const heading = document.querySelector('.m-page__heading')
              const desc = heading.querySelector(':scope > p.m-page__desc')
              const note = desc.nextElementSibling
              const headingStyle = getComputedStyle(heading)
              const box = heading.getBoundingClientRect()
              return {
                width: innerWidth,
                rowGap: parseFloat(style.rowGap),
                card: card.className + (card.hasAttribute('data-open') ? '[open]' : '[closed]'),
                builds: builds.className,
                switchBottom: nav.getBoundingClientRect().bottom,
                cardHeight: card.getBoundingClientRect().height,
                buildsTop: builds.getBoundingClientRect().top,
                note: note.className + (note.hasAttribute('data-open') ? '[open]' : '[closed]'),
                noteHeight: note.getBoundingClientRect().height,
                descBottom: desc.getBoundingClientRect().bottom,
                headingContentBottom: box.bottom - parseFloat(headingStyle.paddingBottom) - parseFloat(headingStyle.borderBottomWidth),
              }
            })())`,
          ),
        ) as Record<string, number | string>
        const gap = Number(read.buildsTop) - Number(read.switchBottom)
        const descGap =
          Number(read.headingContentBottom) - Number(read.descBottom)
        appendFileSync(
          log,
          [
            `## ${size}`,
            `.m-page row-gap ${read.rowGap} px; between the switch and the builds: ${read.card} (height ${read.cardHeight} px)`,
            `switch bottom ${read.switchBottom} → builds (${read.builds}) top ${read.buildsTop}: gap ${gap.toFixed(2)} px (row-gap ${read.rowGap})`,
            `description bottom ${read.descBottom}; .m-page__heading content bottom ${read.headingContentBottom}: difference ${descGap.toFixed(2)} px, with the note's ${read.note} (height ${read.noteHeight} px) after it`,
            '',
          ].join('\n'),
        )
        assert.equal(read.card, 'm-grow[closed]')
        assert.equal(read.builds, 'm-resize')
        assert.equal(read.note, 'm-grow[closed]')
        assert(Math.abs(gap - Number(read.rowGap)) < 0.5, `gap ${gap}`)
        assert(Math.abs(descGap) < 0.5, `description gap ${descGap}`)
      } finally {
        await b.close()
      }
    }
    // The two widths take different gaps from .m-page.
    const text = readFileSync(log, 'utf8')
    const gaps = [...text.matchAll(/row-gap (\d+(?:\.\d+)?) px;/g)].map(
      (match) => match[1],
    )
    assert.equal(gaps.length, 2)
    assert.notEqual(gaps[0], gaps[1])
  })

  it('N9 the worker’s page: a developer opens it through a device ticket and reads its two runs, the master connected and no engine; a tester has no Runs', async () => {
    const master = c.master.master!
    const n9 = await c.startWorker({ name: 'n9', labels: ['n9'], setup: false })
    const fingerprint = c.fingerprints.get('n9')!
    const pages: Browser[] = []
    try {
      const repo = c.repo('fixtures/pages')
      repo.commit(
        {
          'Masonfile.ts': `
import type { Setup, Stage } from '@mason/types'
export function setup(m: Setup) {
  m.apiVersion(1)
  m.workflow('page', { triggers: [{ request: true }] }, (w) => {
    w.stage('page', { on: { labels: ['n9'] }, run: page })
  })
}
export async function page(ctx: Stage) {
  ctx.log.info('on the worker n9')
}
`,
        },
        'master',
        'Pages Masonfile',
      )
      master.saveProject(localOperator, 'pages', {
        name: 'Pages',
        repository: repo.url,
        rules: [{ pattern: 'master', mode: 'request' }],
        apps: [],
      })
      for (let n = 0; n < 2; n++) {
        const created = await c.api('POST', '/api/v2/runs', {
          project: 'pages',
          branch: 'master',
          workflow: 'page',
        })
        assert.equal(created.status, 202, created.text)
        const done = await c.until(
          () => {
            const run = master.run(created.json.id) as Json
            return ['succeeded', 'failed', 'cancelled', 'unstable'].includes(
              run.status,
            )
              ? run
              : undefined
          },
          120_000,
          `pages run ${n + 1}`,
        )
        assert.equal(done.status, 'succeeded', master.scheduler.logs(done.id))
      }
      await c.until(
        () => n9.worker!.journal.recentStages().length === 2,
        30_000,
        'both stages in n9’s recent runs',
      )
      assert.deepEqual(
        n9
          .worker!.journal.recentStages()
          .map((run) => [run.project, run.stage]),
        [
          ['pages', 'page'],
          ['pages', 'page'],
        ],
      )
      trust(n9)
      const ticket = `/device-ticket?node=${encodeURIComponent(fingerprint)}&next=%2F`
      const hop = async (b: Browser): Promise<void> => {
        await b.open(ticket)
        await holds(
          b,
          `location.origin === ${JSON.stringify(origin(n9))} && document.querySelector('h1')?.textContent === 'This worker'`,
          'the worker’s page through the ticket',
        )
      }
      const developer = await browser('mason-n9-dev', c.master, '1440x900')
      pages.push(developer)
      await masterSignIn(developer, 'dev', PASSWORDS.dev!)
      await holds(developer, "location.pathname !== '/sign-in'", 'signed in')
      await hop(developer)
      await holds(
        developer,
        'document.querySelectorAll(\'[aria-label="Recent runs"] [data-run]\').length === 2',
        'both runs in Recent',
      )
      await developer.visible('Connected')
      await developer.visible('This worker runs no device engine')
      await developer.visible('Dev Developer')
      await holds(
        developer,
        "[...document.querySelectorAll('[aria-label=\"Recent runs\"] [data-run]')].every((row) => row.textContent.includes('pages · page') && row.textContent.includes('master') && row.textContent.includes('Succeeded'))",
        'each run’s project, stage, branch and result',
      )
      await developer.shot('worker-page-runs.png')
      // The three widths of screens.test.ts, each a fresh browser through the ticket.
      for (const [width, height] of [
        [390, 844],
        [834, 1194],
        [1440, 900],
      ] as const) {
        const sized = await browser(
          `mason-n9-${width}`,
          c.master,
          `${width}x${height}`,
        )
        pages.push(sized)
        await masterSignIn(sized, 'dev', PASSWORDS.dev!)
        await holds(sized, "location.pathname !== '/sign-in'", 'signed in')
        await hop(sized)
        await holds(
          sized,
          'document.querySelectorAll(\'[aria-label="Recent runs"] [data-run]\').length === 2',
          `both runs at ${width}`,
        )
        await holds(
          sized,
          'document.documentElement.scrollWidth <= innerWidth',
          `no horizontal scroll at ${width}`,
        )
        await sized.shot(`worker-page-${width}.png`)
        await sized.close()
      }
      // A tester: the page, no Runs section.
      const tester = await browser('mason-n9-tess', c.master, '1440x900')
      pages.push(tester)
      await masterSignIn(tester, 'tess', PASSWORDS.tess!)
      await holds(tester, "location.pathname !== '/sign-in'", 'signed in')
      await hop(tester)
      await tester.visible('Connected')
      await new Promise((resolve) => setTimeout(resolve, 1000))
      await holds(
        tester,
        "![...document.querySelectorAll('h2')].some((h) => h.textContent === 'Runs')",
        'no Runs section for a tester',
      )
    } finally {
      for (const page of pages) await page.close()
    }
  })
  /** The newest recording called `name` (.mp4) under the daemon's output, encoded as `file` (.webm) into the artifacts. */
  const webm = (name: string, file: string): void => {
    const found: Array<{ file: string; at: number }> = []
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name)
        if (entry.isDirectory()) walk(full)
        else if (entry.name === `${name}.mp4`)
          found.push({ file: full, at: statSync(full).mtimeMs })
      }
    }
    walk(path.join(realpathSync(parent!), 'mason-output'))
    const newest = found.sort((a, b) => b.at - a.at)[0]
    if (newest == null) throw new Error(`no recording ${name}.mp4`)
    execFileSync('ffmpeg', [
      '-y',
      '-loglevel',
      'error',
      '-i',
      newest.file,
      '-c:v',
      'libvpx-vp9',
      '-b:v',
      '0',
      '-crf',
      '36',
      '-an',
      path.join(artifacts!, file),
    ])
  }

  it('N10 each node’s editor sets its browsers: Save greys out until a count changes, GPU ×2 reaches config.json and the closed sheet’s line reads 2 shared browsers in place, a lost GPU’s row collapses while its notice grows in; Settings has no Browsers card; a tester has no Nodes tab', async () => {
    const n10 = await cluster(path.join(root, 'n10'), {
      engine: { binary: fakeEngineBinary(path.join(root, 'n10-bin')) },
      workers: [{ name: 'studio' }],
    })
    const log = 'settings-browsers-n10.log'
    writeFileSync(path.join(artifacts!, log), '')
    const note = (line: string): void =>
      appendFileSync(path.join(artifacts!, log), `${line}\n`)
    const pages: Browser[] = []
    const home = (name: string): string => path.join(n10.root, `${name}-daemon`)
    const macProbe = {
      state: 'ok',
      source: 'chrome',
      browser: 'Chrome/131.0.6778.86',
      gpu: true,
      videoDecode: true,
      hevc: true,
      checkedAt: new Date().toISOString(),
    }
    const counts = { generic: 0, gpu: 0, videoDecode: 0, hevc: 0 }
    try {
      const linux = await n10.startHost('linux')
      setFakeBrowsers(home('studio'), {
        probe: macProbe,
        supported: ['generic', 'gpu', 'videoDecode', 'hevc'],
        counts,
        offered: 0,
      })
      setFakeBrowsers(home('linux'), {
        probe: {
          ...macProbe,
          source: 'chromium',
          browser: 'Chrome/158.0.7300.0',
          gpu: false,
          videoDecode: false,
          hevc: false,
        },
        supported: ['generic'],
        counts,
        offered: 0,
      })
      const master = n10.master.master!
      const studio = n10.fingerprint('studio')
      const host = n10.fingerprint('linux')
      await n10.until(
        () =>
          master.nodeDevices.browsersView(studio).probe != null &&
          master.nodeDevices.browsersView(host).probe != null,
        30_000,
        'both probes on the master',
      )
      note('studio (worker): fake probe gpu, videoDecode, hevc')
      note('linux (host): fake probe without a GPU')
      for (const [key, name, role] of [
        ['mona', 'Mona Manager', 'manager'],
        ['tess', 'Tess Tester', 'tester'],
      ] as const) {
        const p = clientParameters(
          Buffer.from(`n10-${key}`.padEnd(16, '-'))
            .toString('hex')
            .slice(0, 32),
          DEFAULT_PASSWORD_COSTS,
        )
        await master.people.create(localOperator, {
          name,
          username: key,
          role,
          emails: [`${key}@example.test`],
          password: {
            clientHash: await clientPasswordHash(PASSWORDS[key]!, p),
            clientParameters: p,
          },
        })
      }
      trust(n10.master, linux)
      const manager = await browser('mason-n10-mona', n10.master, '1440x900')
      pages.push(manager)
      await masterSignIn(manager, 'mona', PASSWORDS.mona!)
      await holds(manager, "location.pathname !== '/sign-in'", 'signed in')
      await manager.open('/test-devices?tab=nodes')
      const BLOCK = 'dialog section[aria-label="Browsers"]'
      const BLOCK_EL = `document.querySelector('${BLOCK}')`
      const words = (css: string): string =>
        `[...document.querySelectorAll(${JSON.stringify(css)})].map((e) => e.textContent.replace(/[\\uE000-\\uF8FF]/g, '').trim())`
      const setRow = (title: string): string =>
        `[...document.querySelectorAll('dialog li.m-browsers__set')].find((li) => li.querySelector('.m-list__title')?.textContent === ${JSON.stringify(title)})`
      const SAVE =
        "[...document.querySelectorAll('dialog footer button')].find((b) => b.textContent.includes('Save'))"
      const step = async (title: string, label: string): Promise<void> => {
        await manager.script(
          `${setRow(title)}.querySelector('button[aria-label=${JSON.stringify(label)}]').click()`,
        )
      }
      const line = (name: string): string =>
        `[...document.querySelectorAll('.m-testdevices__line')].find((l) => l.querySelector('strong')?.textContent.startsWith(${JSON.stringify(name)}))?.textContent ?? ''`
      const edit = async (name: string): Promise<void> => {
        await holds(
          manager,
          `document.querySelector('button[aria-label="Edit ${name}"]') != null && document.querySelector('dialog') == null`,
          `Edit ${name}`,
        )
        await manager.tap(`button[aria-label="Edit ${name}"]`)
        await holds(
          manager,
          `${BLOCK_EL}?.textContent.includes('Total:') && document.querySelector('dialog .m-resize[data-resizing]') == null`,
          `${name}’s editor and its browsers`,
        )
      }
      const closeEditor = async (): Promise<void> => {
        await manager.script(
          "[...document.querySelectorAll('dialog footer button')].find((b) => b.textContent.trim() === 'Close').click()",
        )
        await holds(
          manager,
          "document.querySelector('dialog') == null",
          'the editor gone',
        )
      }
      // 2. The host's badges, then the worker's.
      await edit('linux')
      await holds(
        manager,
        `JSON.stringify(${words(`${BLOCK} .m-chip:not(.m-chip--mono)`)}) === '["No GPU"]' && JSON.stringify(${words(`${BLOCK} .m-browsers__set .m-list__title`)}) === '["Generic"]'`,
        'the host’s No GPU chip, only Generic offered',
      )
      await closeEditor()
      await edit('studio')
      await holds(
        manager,
        `JSON.stringify(${words(`${BLOCK} .m-chip:not(.m-chip--mono)`)}) === '["GPU","Video decode","HEVC"]'`,
        'the worker’s three capability chips',
      )
      note(
        'the worker shows GPU, Video decode and HEVC; the host No GPU, only Generic offered',
      )
      // 1. Save is greyed out on open; GPU 2 enables it, GPU 0 greys it again.
      await holds(manager, `${SAVE}.disabled`, 'Save disabled on open')
      await manager.shot('node-editor-save-disabled.png')
      const SAMPLE_SAVE = `
        const t0 = performance.now()
        const state = { list: [], done: false }
        window.masonSave = state
        const read = () => {
          const save = ${SAVE}
          state.list.push({ t: Math.round(performance.now() - t0), disabled: save.disabled, opacity: Number(getComputedStyle(save).opacity), fading: save.getAnimations().some((a) => a.transitionProperty === 'opacity' && a.playState === 'running') })
          if (performance.now() - t0 < 600) requestAnimationFrame(read)
          else state.done = true
        }
        requestAnimationFrame(read)
      `
      type Fade = {
        t: number
        disabled: boolean
        opacity: number
        fading: boolean
      }
      const fade = async (title: string, label: string): Promise<Fade[]> => {
        await manager.script(SAMPLE_SAVE)
        await step(title, label)
        await step(title, label)
        await holds(manager, 'window.masonSave.done', 'Save’s frames')
        return JSON.parse(
          await value(manager, 'JSON.stringify(window.masonSave.list)'),
        ) as Fade[]
      }
      await manager.command('startRecording', 'n10-save-fade')
      const up = await fade('GPU', 'More browsers')
      const down = await fade('GPU', 'Fewer browsers')
      await manager.command('stopRecording')
      webm('n10-save-fade', 'node-editor-save-fade.webm')
      // A frame drawn mid-fade, or the opacity transition seen running.
      const between = (frames: Fade[]): number =>
        frames.filter(
          (f) => f.fading || (f.opacity > 0.46 && f.opacity < 0.995),
        ).length
      const shown = (frames: Fade[]): string =>
        frames
          .map((f) => `${f.opacity.toFixed(2)}${f.fading ? '*' : ''}`)
          .join(' ')
      note(`Save enabling: ${shown(up)} (* its opacity transition running)`)
      note(`Save greying: ${shown(down)}`)
      assert.equal(up.at(-1)!.disabled, false)
      assert.equal(up.at(-1)!.opacity, 1)
      assert.equal(down.at(-1)!.disabled, true)
      assert(down.at(-1)!.opacity < 0.5)
      assert(between(up) >= 1, `Save enabling in ${between(up)} frames`)
      assert(between(down) >= 1, `Save greying in ${between(down)} frames`)
      // 3. GPU 1 saved and closed, then GPU 2: the closed sheet's line reads 2 in place.
      const config = path.join(home('studio'), 'config.json')
      const pushedGpu = async (count: number): Promise<unknown> =>
        await n10.until(
          () => {
            if (!existsSync(config)) return undefined
            const browsers = (
              JSON.parse(readFileSync(config, 'utf8')) as {
                browsers?: Record<string, number>
              }
            ).browsers
            return browsers?.gpu === count ? browsers : undefined
          },
          20_000,
          `GPU ×${count} in the worker’s config.json`,
        )
      await step('GPU', 'More browsers')
      await press(manager, 'Save', 'dialog footer')
      await manager.visible('Saved studio')
      await pushedGpu(1)
      await holds(manager, `${SAVE}.disabled`, 'Save greyed out after the save')
      await closeEditor()
      await holds(
        manager,
        `${line('studio')}.includes('0 shared devices · 1 shared browser')`,
        'the line reads 1 shared browser',
      )
      await edit('studio')
      await step('GPU', 'More browsers')
      await holds(
        manager,
        `${BLOCK_EL}.textContent.includes('Total: 2 browsers')`,
        'Total: 2 browsers',
      )
      // Sampled from Save: the line, polled while the node applies the
      // change, and read again on Close, changes its count in place.
      await manager.script(`
        const t0 = performance.now()
        const state = { list: [], done: false, phase: 'save' }
        window.masonClose = state
        const lines = () => [...document.querySelectorAll('.m-nodes__rows > li')]
        // Without the old text that fades out over a new one.
        const said = (e) => { const copy = e?.cloneNode(true); copy?.querySelectorAll('[data-ghost]').forEach((ghost) => ghost.remove()); return copy?.textContent ?? '' }
        const frame = (source) => {
          const dialog = document.querySelector('dialog')
          const sheet = dialog?.querySelector('.m-largesheet')
          const scrim = dialog?.querySelector('.m-scrim')
          state.list.push({
            t: Math.round(performance.now() - t0),
            source,
            phase: state.phase,
            lines: lines().map((li) => { const r = li.getBoundingClientRect(); return { top: Math.round(r.top * 10) / 10, height: Math.round(r.height * 10) / 10, loading: li.textContent.includes('Loading…'), text: said(li.querySelector('.m-list__main > .m-secondary')) } }),
            dialog: dialog != null,
            popover: dialog?.matches(':popover-open') ?? false,
            modal: dialog?.matches(':modal') ?? false,
            sheet: sheet ? Number(getComputedStyle(sheet).opacity) : -1,
            scrim: scrim ? Number(getComputedStyle(scrim).opacity) : -1,
          })
        }
        // An exit's animationend, read before the dialog handles it: the frame it ends on.
        window.addEventListener('animationend', (event) => {
          if (event.target.matches?.('dialog .m-largesheet, dialog .m-scrim')) frame('animationend')
        }, true)
        const read = () => {
          frame('frame')
          const studio = ${line('studio')}
          if ((state.phase === 'close' && document.querySelector('dialog') == null && studio.includes('2 shared browsers') && state.after++ > 10) || performance.now() - t0 > 60000) state.done = true
          else requestAnimationFrame(read)
        }
        state.after = 0
        ;[...document.querySelectorAll('dialog footer button')].find((b) => b.textContent.includes('Save')).click()
        requestAnimationFrame(read)
      `)
      const pushed = await pushedGpu(2)
      note(`studio config.json browsers: ${JSON.stringify(pushed)}`)
      await holds(manager, `${SAVE}.disabled`, 'Save greyed out after the save')
      await manager.script(`
        window.masonClose.phase = 'close'
        ;[...document.querySelectorAll('dialog footer button')].find((b) => b.textContent.trim() === 'Close').click()
      `)
      await holds(manager, 'window.masonClose.done', 'the Close frames')
      type CloseFrame = {
        t: number
        source: string
        phase: string
        lines: Array<{
          top: number
          height: number
          loading: boolean
          text: string
        }>
        dialog: boolean
        popover: boolean
        modal: boolean
        sheet: number
        scrim: number
      }
      const sampled = JSON.parse(
        await value(manager, 'JSON.stringify(window.masonClose.list)'),
      ) as CloseFrame[]
      // From the last frame before Close, so the log stays short.
      const closedAt = sampled.findIndex((f) => f.phase === 'close')
      const frames = sampled.slice(Math.max(0, closedAt - 1))
      const closing = frames.filter((f) => f.phase === 'close')
      const savedLines = new Set(
        sampled
          .slice(0, closedAt)
          .map((f) => f.lines.map((l) => l.text).join(' | ')),
      )
      const closeLog = path.join(artifacts!, 'nodes-list-close.log')
      writeFileSync(
        closeLog,
        [
          `# N10: the worker's editor closed after GPU ×2 saved; ${frames.length} frames from the last before Close (${sampled.length} sampled from Save)`,
          `# the lines while the editor was open after Save: ${[...savedLines].join(' → ')}`,
          '# t(ms) source phase dialog popover modal sheet-opacity scrim-opacity | each line: top height loading text',
          ...frames.map(
            (f) =>
              `${f.t} ${f.source} ${f.phase} ${f.dialog} ${f.popover} ${f.modal} ${f.sheet.toFixed(3)} ${f.scrim.toFixed(3)} | ${f.lines.map((l) => `${l.top} ${l.height} ${l.loading} ${l.text}`).join(' | ')}`,
          ),
          '',
        ].join('\n'),
      )
      // Drawn: the dialog in the top layer as a popover.
      const open = closing.filter((f) => f.dialog && f.popover)
      const last = open.at(-1)!
      const fading = open.filter(
        (f) =>
          f.source === 'frame' &&
          f.sheet > 0.05 &&
          f.sheet < 0.95 &&
          f.scrim > 0.05,
      )
      const lineKeys = new Set(
        sampled.map((f) =>
          JSON.stringify(f.lines.map((l) => [l.top, l.height])),
        ),
      )
      const texts = (n: number): Set<string> =>
        new Set(sampled.map((f) => f.lines[n]?.text ?? ''))
      const summary = [
        `every frame from Save: ${frames[0]!.lines.length} lines, positions ${lineKeys.size === 1 ? 'unchanged' : `changed (${lineKeys.size} sets)`}, none showing Loading…: ${sampled.every((f) => f.lines.every((l) => !l.loading))}`,
        `studio's line: ${[...texts(1)].join(' → ')}`,
        `first frame after Close: popover ${closing[0]!.popover}, modal ${closing[0]!.modal}; ${fading.length} frames fading; last frame before removal: sheet ${last.sheet.toFixed(3)}, scrim ${last.scrim.toFixed(3)}`,
      ]
      appendFileSync(closeLog, `${summary.join('\n')}\n`)
      for (const line of summary) note(line)
      assert(sampled.every((f) => f.lines.every((l) => !l.loading)))
      assert.equal(lineKeys.size, 1, 'a line moved or resized')
      assert(closing[0]!.popover && !closing[0]!.modal, 'leaves as a popover')
      assert(fading.length >= 1, `the sheet faded in ${fading.length} frames`)
      assert(last.sheet <= 0.05 && last.scrim <= 0.05, 'faded out')
      assert(!frames.at(-1)!.dialog, 'the dialog is removed')
      for (let n = 0; n < frames[0]!.lines.length; n += 1)
        if (
          frames.some((f) => f.lines[n]?.text.includes(' · 2 shared browsers'))
        )
          assert.deepEqual(
            [...texts(n)].map((t) => t.replace(/ · [^·]+$/, '')),
            [
              '0 shared devices · 1 shared browser',
              '0 shared devices · 2 shared browsers',
            ],
          )
        else assert.equal(texts(n).size, 1, `line ${n} changed`)
      await manager.shot('nodes-list-after.png')
      // 4. The worker's browser loses its GPU while its editor is open.
      await edit('studio')
      await manager.command('startRecording', 'n10-browsers-grow')
      await manager.script(`
        const t0 = performance.now()
        const state = { list: [], done: false, settled: 0 }
        window.masonGrow = state
        const height = (e) => e ? Math.round(e.getBoundingClientRect().height * 10) / 10 : -1
        const moving = (e) => e != null && e.getAnimations().some((a) => a.transitionProperty === 'grid-template-rows' && a.playState === 'running')
        // Read after each paint (a task after the frame), so a Resize's
        // ResizeObserver has set the height that frame drew.
        const next = () => requestAnimationFrame(() => setTimeout(read, 0))
        const read = () => {
          const sets = [...document.querySelectorAll('dialog li.m-browsers__set > .m-grow')]
          const notice = document.querySelector('${BLOCK} .m-settings__notice')?.closest('.m-grow')
          const screen = document.querySelector('dialog section[aria-label="This node’s screen"] h3')
          const frame = {
            t: Math.round(performance.now() - t0),
            sets: sets.map(height),
            notice: height(notice),
            rowMoving: moving(sets[1]),
            noticeMoving: moving(notice),
            screen: screen ? Math.round(screen.getBoundingClientRect().top * 10) / 10 : -1,
          }
          state.list.push(frame)
          const quiet = notice != null && document.querySelector('dialog .m-grow[data-leaving], dialog .m-resize[data-resizing]') == null && sets.slice(1).every((s) => s.getBoundingClientRect().height === 0)
          state.settled = quiet ? state.settled + 1 : 0
          if (state.settled > 20 || performance.now() - t0 > 45000) state.done = true
          else next()
        }
        next()
      `)
      setFakeBrowsers(home('studio'), {
        probe: {
          ...macProbe,
          renderer: 'SwiftShader',
          gpu: false,
          videoDecode: false,
          hevc: false,
        },
        supported: ['generic'],
        counts: { ...counts, gpu: 2 },
        offered: 0,
      })
      await n10.until(
        () =>
          master.nodeDevices.browsersView(studio).withdrawn.length > 0
            ? true
            : undefined,
        30_000,
        'the GPU set withdrawn on the master',
      )
      await press(manager, 'Re-check', BLOCK)
      const notice =
        'GPU: 2 browsers withdrawn — GPU is no longer detected. The count is kept.'
      await holds(
        manager,
        `${BLOCK_EL}.querySelector('.m-settings__notice')?.textContent.includes(${JSON.stringify(notice)})`,
        'the withdrawn notice',
      )
      await holds(manager, 'window.masonGrow.done', 'the withdrawal’s frames')
      await manager.command('stopRecording')
      webm('n10-browsers-grow', 'node-editor-browsers-grow.webm')
      type GrowFrame = {
        t: number
        sets: number[]
        notice: number
        rowMoving: boolean
        noticeMoving: boolean
        screen: number
      }
      const grow = JSON.parse(
        await value(manager, 'JSON.stringify(window.masonGrow.list)'),
      ) as GrowFrame[]
      // From the last frame before anything moved.
      const startAt = grow.findIndex(
        (f, n) =>
          n > 0 &&
          (f.notice !== grow[n - 1]!.notice ||
            f.sets[1] !== grow[n - 1]!.sets[1]),
      )
      const moving = grow.slice(Math.max(0, startAt - 1))
      const first = moving[0]!
      const end = moving.at(-1)!
      const gpuStart = first.sets[1]!
      // A frame drawn mid-collapse, or its grid-template-rows transition running.
      const rowSteps = moving.filter(
        (f) => f.rowMoving || (f.sets[1]! > 0.5 && f.sets[1]! < gpuStart - 0.5),
      ).length
      const noticeEnd = end.notice
      const noticeSteps = moving.filter(
        (f) => f.noticeMoving || (f.notice > 0.5 && f.notice < noticeEnd - 0.5),
      ).length
      // Each step per 60 Hz frame: the page is sampled when it paints, and a
      // loaded machine paints less often than that.
      const jumps = moving
        .slice(1)
        .map(
          (f, n) =>
            Math.abs(f.screen - moving[n]!.screen) /
            Math.max(1, (f.t - moving[n]!.t) / (1000 / 60)),
        )
      const sum = (values: number[]): number =>
        values.reduce((total, v) => total + Math.max(v, 0), 0)
      const expected =
        Math.max(noticeEnd, 0) -
        Math.max(first.notice, 0) +
        sum(end.sets) -
        sum(first.sets)
      const growLines = [
        `# N10 step 4: Re-check after the GPU was lost; ${moving.length} frames from the first move`,
        '# t(ms) set-reveal-heights(generic,gpu,videoDecode,hevc) notice-reveal-height screen-heading-top; * its height transition running; read after each paint',
        ...moving.map(
          (f) =>
            `${f.t} ${f.sets.join(',')}${f.rowMoving ? '*' : ''} ${f.notice}${f.noticeMoving ? '*' : ''} ${f.screen}`,
        ),
        `GPU row ${gpuStart} → ${end.sets[1]} px over ${rowSteps} frames between; notice 0 → ${noticeEnd} px over ${noticeSteps} frames between`,
        `This node’s screen: ${first.screen} → ${end.screen} (expected ${(first.screen + expected).toFixed(1)}); largest step per 60 Hz frame ${Math.max(...jumps).toFixed(1)} px, half the GPU row ${(gpuStart / 2).toFixed(1)} px`,
      ]
      for (const entry of growLines.slice(-2)) note(entry)
      writeFileSync(
        path.join(root, 'n10-browsers-grow.log'),
        `${growLines.join('\n')}\n`,
      )
      assert(rowSteps >= 2, `the GPU row collapsed in ${rowSteps} frames`)
      assert(noticeSteps >= 2, `the notice grew in ${noticeSteps} frames`)
      assert(
        Math.max(...jumps) <= gpuStart / 2,
        `This node’s screen jumped ${Math.max(...jumps)} px`,
      )
      assert(
        Math.abs(end.screen - (first.screen + expected)) <= 2,
        `This node’s screen ended at ${end.screen}, not ${first.screen + expected}`,
      )
      assert.equal(master.nodeDevices.browsersView(studio).sets.gpu, 2)
      await closeEditor()
      await holds(
        manager,
        `${line('studio')}.includes('0 shared browsers')`,
        'the line reads 0 shared browsers',
      )
      note(
        'withdrawn: the GPU row collapsed, its notice grew in; the line reads 0 shared browsers',
      )
      // 5. Settings has no Browsers section; a tester has no Nodes tab.
      const settings = await browser(
        'mason-n10-settings',
        n10.master,
        '1440x4600',
      )
      pages.push(settings)
      await masterSignIn(settings, 'mona', PASSWORDS.mona!)
      await holds(settings, "location.pathname !== '/sign-in'", 'signed in')
      await settings.open('/settings')
      await holds(
        settings,
        "document.getElementById('testSecrets') != null && document.getElementById('browsers') == null && ![...document.querySelectorAll('nav[aria-label=\"Settings sections\"] a')].some((a) => a.textContent === 'Browsers')",
        'Settings without Browsers',
      )
      await settings.shot('settings-browsers-after.png')
      note('Settings: no Browsers section or card')
      const tester = await browser('mason-n10-tess', n10.master, '1280x860')
      pages.push(tester)
      await masterSignIn(tester, 'tess', PASSWORDS.tess!)
      await holds(tester, "location.pathname !== '/sign-in'", 'signed in')
      await tester.open('/test-devices?tab=nodes')
      await new Promise((resolve) => setTimeout(resolve, 2000))
      await holds(
        tester,
        'document.querySelector(\'nav[aria-label="Test devices"]\') == null && document.querySelector(\'button[aria-label^="Edit "]\') == null',
        'no Nodes tab for a tester',
      )
      note('tester: no Nodes tab')
    } finally {
      for (const page of pages) await page.close()
      await n10.close()
    }
  })

  /** The Devices tab's fixture: the approved sample's eleven devices, and a phone whose address was never read. */
  const SHARED = {
    galaxy: 'GS24-1182@node-a',
    mine: 'IP16P-0093@node-a',
    noAddress: 'PX8B-0301@node-a',
    alex: 'PX9-0417@node-a',
    chrome: 'chrome-1@node-b',
    simulator: 'SIM-7F21@node-b',
    preparing: 'PX8-0275@node-b',
    emulator: 'emulator-5554@node-b',
    failed: 'GTS9-0532@node-c',
    ipad: 'IPA-2210@node-c',
    offline: 'IP15-0641@node-c',
    tv: 'ATV-0038@node-c',
  }
  /**
   * Those twelve devices as the front socket lists them, with their leases:
   * 5 free, 3 leased (one by `own`), and one each offline, preparing, not
   * ready and without an address. The preparing phone makes the tab read
   * the devices again every 3 s.
   */
  const listedDevices = (
    own: string,
    alex: string,
    sam: string,
  ): { devices: Json[]; leases: FakeFrontLease[] } => {
    const now = Date.now()
    const inMinutes = (minutes: number): string =>
      new Date(now + minutes * 60_000).toISOString()
    const leases = (
      [
        [SHARED.alex, alex, 'login tests', 42.5],
        [SHARED.mine, own, 'filter-icon branch', 65.5],
        [SHARED.chrome, sam, 'smoke run', 12.5],
      ] as const
    ).map(([device, holder, label, minutes], n) => ({
      id: `L-${n + 1}`,
      device,
      holder,
      label,
      startsAt: inMinutes(-10),
      expiresAt: inMinutes(minutes),
      state: 'active',
    }))
    const reserved = (holder: string, hours: number): Json => ({
      reservations: [
        {
          holder,
          startsAt: inMinutes(hours * 60),
          expiresAt: inMinutes(hours * 60 + 60),
        },
      ],
    })
    const devices = (
      [
        [SHARED.alex, 'Pixel 9', 'android device'],
        [
          SHARED.galaxy,
          'Galaxy S24',
          'android device',
          { model: 'SM-S921U', ...reserved(sam, 5) },
        ],
        [SHARED.mine, 'iPhone 16 Pro', 'ios device'],
        [SHARED.emulator, 'Pixel 9 emulator', 'android emulator'],
        [
          SHARED.simulator,
          'iPhone 17 simulator',
          'ios simulator',
          reserved(alex, 3),
        ],
        [SHARED.chrome, 'Chrome', 'web browser'],
        [SHARED.ipad, 'iPad Air', 'ipados device'],
        [
          SHARED.offline,
          'iPhone 15',
          'ios device',
          { ready: false, state: 'offline' },
        ],
        [
          SHARED.preparing,
          'Pixel 8',
          'android device',
          {
            ready: false,
            state: 'device',
            prep: { state: 'preparing', step: 'address' },
          },
        ],
        [
          SHARED.failed,
          'Galaxy Tab S9',
          'android device',
          {
            ready: false,
            state: 'device',
            prep: { state: 'failed', reason: 'USB debugging is off' },
          },
        ],
        [
          SHARED.tv,
          'Living room TV',
          'tvos device',
          { model: 'Apple TV 4K', ...reserved(alex, 26) },
        ],
        [
          SHARED.noAddress,
          'Pixel 8 Black loaner',
          'android device',
          {
            prep: {
              state: 'ready',
              reason: 'no Wi-Fi IPv4 address; join the test network',
            },
            ...reserved(sam, 6),
          },
        ],
      ] as Array<[string, string, string, Json?]>
    ).map(([id, name, type, more]) => {
      const lease = leases.find((entry) => entry.device === id)
      const [platform, kind] = type.split(' ')
      return {
        id,
        hub: id.split('@')[1],
        localId: id.split('@')[0],
        name,
        platform,
        kind,
        ready: true,
        ...more,
        ...(lease == null
          ? {}
          : {
              lease: {
                holder: lease.holder,
                label: lease.label,
                startsAt: lease.startsAt,
                expiresAt: lease.expiresAt,
              },
            }),
      }
    })
    return { devices, leases }
  }

  /** Records the browser's screen while `during` runs, and keeps the driver's MP4 in the artifacts. */
  const filmed = async (
    b: Browser,
    file: string,
    during: () => Promise<void>,
  ): Promise<void> => {
    await b.command('startRecording', { path: file })
    let saved: string | undefined
    try {
      await during()
    } finally {
      const stopped = (await b.command('stopRecording')) as {
        data?: { path?: string }
      }
      saved = stopped?.data?.path
    }
    const output = path.join(realpathSync(parent!), 'mason-output')
    const newest = readdirSync(output, { recursive: true })
      .map(String)
      .filter((entry) => path.basename(entry) === path.basename(saved ?? file))
      .map((entry) => path.join(output, entry))
      .sort((a, z) => statSync(z).mtimeMs - statSync(a).mtimeMs)[0]
    if (newest == null) throw new Error(`no recording ${file} under ${output}`)
    copyFileSync(newest, path.join(artifacts!, file))
  }

  /**
   * What the Devices tab's frames read, installed in the page as `devices`:
   * a row, one of its groups of controls by what the group offers (the
   * fading copy of an old one too), how far the columns' edges and a new
   * group's buttons have moved from where they were first drawn.
   */
  const DEVICES_PAGE = `
    const row = (id) => document.querySelector('[data-device="' + id + '"]')
    const box = (element) => element?.getBoundingClientRect()
    const groups = (id, line) => [...(row(id)?.querySelectorAll('.m-testdevices__' + line) ?? [])]
    const offers = (group) => [...group.querySelectorAll('[data-action]')].map((e) => e.dataset.action).join(' ')
    const live = (id, line) => groups(id, line).find((g) => g.closest('[data-ghost]') == null)
    const edges = (id) => [...document.querySelectorAll('.m-testdevices__table th'), ...(row(id)?.children ?? [])].map((e) => box(e).left)
    const placed = new WeakMap()
    let first
    window.devices = {
      height: (id) => box(row(id))?.height ?? 0,
      top: (id) => box(row(id)).top,
      line: (id, line) => box(live(id, line)?.parentElement)?.height ?? 0,
      opacity: (id, line, offered) => {
        const group = groups(id, line).find((g) => offers(g) === offered)
        return group == null ? 0 : Number(getComputedStyle(group).opacity) * 100
      },
      ghosts: (id, line) => groups(id, line).filter((g) => g.dataset.ghost != null).length,
      cell: (id, words) => {
        const text = [...(row(id)?.querySelectorAll('.m-swap') ?? [])].find((e) => e.textContent.includes(words))
        return text == null ? 0 : Number(getComputedStyle(text).opacity) * 100
      },
      edges: (id) => {
        const now = edges(id)
        first ??= now
        return Math.max(0, ...now.map((left, n) => Math.abs(left - first[n])))
      },
      sideways: (id) => {
        const group = live(id, 'actions')
        if (group == null) return 0
        const now = [...group.children].map((e) => box(e).left)
        if (!placed.has(group)) placed.set(group, now)
        return Math.max(0, ...now.map((left, n) => Math.abs(left - placed.get(group)[n])))
      },
      lines: (id) => new Set([...live(id, 'actions').children].map((e) => Math.round(box(e).top))).size,
      offers: (id, line) => { const g = live(id, line); return g == null ? null : offers(g) },
      restart: () => { first = undefined },
    }
  `

  /** A cluster of the Devices tab's scenarios, as `devicesSuite` makes it. */
  interface DevicesSuite {
    cluster: Cluster
    /** The master engine's home, which the fake engine's listings are set for. */
    home: string
    /** The signed-in person, and two more, as the engine names a holder. */
    own: string
    alex: string
    sam: string
    /** Writes lines to the scenario's log. */
    note: (...lines: string[]) => void
    /** The listing, changed in place and then listed with `list`. */
    state: { devices: Json[]; leases: FakeFrontLease[] }
    list: () => void
    /** Lists `listedDevices` again. */
    reset: () => void
    deviceIn: (id: string) => Json
    shows: (
      b: Browser,
      pill: string,
      rows: readonly string[] | number,
      chips?: readonly string[],
    ) => Promise<void>
    open: (b: Browser, suffix: string) => Promise<void>
    click: (b: Browser, css: string) => Promise<void>
    settledPage: (b: Browser) => Promise<void>
    watch: (
      b: Browser,
      title: string,
      reads: Record<string, string>,
      still: Record<string, string>,
      act: () => Promise<void> | void,
      ms: number,
    ) => Promise<Record<string, { from: number; to: number }>>
  }
  /**
   * A cluster of its own whose front socket lists `listedDevices`, with what
   * its scenarios share: the listing to change, the log to write, and what
   * the Devices tab shows, checked and sampled.
   */
  const devicesSuite = async (
    name: string,
    log: string,
  ): Promise<DevicesSuite> => {
    const nodes = await cluster(path.join(root, name), {
      engine: { binary: fakeEngineBinary(path.join(root, `${name}-bin`)) },
    })
    try {
      writeFileSync(path.join(artifacts!, log), '')
      const note = (...lines: string[]): void =>
        appendFileSync(path.join(artifacts!, log), `${lines.join('\n')}\n`)
      const home = path.join(nodes.root, 'master-daemon')
      const master = nodes.master.master!
      const person = async (name: string): Promise<string> => {
        const { id } = await master.people.create(localOperator, {
          name,
          role: 'developer',
          emails: [`${name.split(' ')[0]!.toLowerCase()}@example.test`],
        })
        return `account:${id}`
      }
      const own = `account:${String(
        master.database.db
          .prepare("SELECT id FROM accounts WHERE username='paul'")
          .get()!.id,
      )}`
      const alex = await person('Alex Kim')
      const sam = await person('Sam Ortiz')
      const state = listedDevices(own, alex, sam)
      const list = (): void => {
        setFakeFrontListing(home, state.devices)
        setFakeFrontLeases(home, state.leases)
      }
      const reset = (): void => {
        Object.assign(state, listedDevices(own, alex, sam))
        list()
      }
      const deviceIn = (id: string): Json =>
        state.devices.find((device) => device.id === id)
      reset()
      trust(nodes.master)

      const PILL = "document.querySelector('.m-testdevices__pill')?.textContent"
      const ROWS =
        "[...document.querySelectorAll('[data-device]')].map((row) => row.dataset.device)"
      const CHIPS =
        "[...document.querySelectorAll('.m-testdevices__chips .m-chip span:first-child')].map((chip) => chip.textContent)"
      /** Waits for the pill, then notes and checks what the page shows. */
      const shows = async (
        b: Browser,
        pill: string,
        rows: readonly string[] | number,
        chips: readonly string[] = [],
      ): Promise<void> => {
        const count = typeof rows === 'number' ? rows : rows.length
        await holds(
          b,
          `${PILL} === ${JSON.stringify(pill)} && ${ROWS}.length === ${count} && document.querySelector('[data-ghost]') == null`,
          `${pill}, ${count} rows`,
        )
        const seen = JSON.parse(
          await value(
            b,
            `JSON.stringify({ address: location.pathname + location.search, rows: ${ROWS}, chips: ${CHIPS} })`,
          ),
        ) as { address: string; rows: string[]; chips: string[] }
        note(
          `${seen.address}: "${pill}"; chips: ${seen.chips.join(', ') || 'none'}; rows: ${seen.rows.join(', ') || 'none'}`,
        )
        if (typeof rows !== 'number')
          assert.deepEqual([...seen.rows].sort(), [...rows].sort())
        assert.deepEqual(seen.chips, chips)
      }
      const open = async (b: Browser, suffix: string): Promise<void> => {
        note(`$ open ${suffix}`)
        await b.open(suffix)
        await holds(
          b,
          ROWS + '.length > 0 || document.querySelector(".m-empty") != null',
          suffix,
        )
        await b.script(DEVICES_PAGE)
      }
      const click = async (b: Browser, css: string): Promise<void> => {
        await b.script(`document.querySelector(${JSON.stringify(css)}).click()`)
      }
      /** Waits until nothing on the page moves; a failure names what still does. */
      const settledPage = async (b: Browser): Promise<void> => {
        const unsettled = `[
          ...[...document.querySelectorAll('[data-ghost], [data-resizing], .m-grow[data-leaving]')].map((e) => e.outerHTML.slice(0, 200)),
          ...document.getAnimations().filter((a) => a.timeline === document.timeline && a.playState === 'running' && a.effect.getComputedTiming().endTime !== Infinity).map((a) => (a.transitionProperty ?? a.animationName) + ' of ' + a.effect.target.outerHTML.slice(0, 200)),
        ]`
        await holds(b, `${unsettled}.length === 0`, 'the page settled').catch(
          async (error: unknown) => {
            throw new Error(
              `${String(error)}: ${await value(b, `${unsettled}.join('; ')`)}`,
            )
          },
        )
      }

      /**
       * Samples a change on every frame: `act` runs once the first frames
       * are in. Each of `moving` goes from its first value to its last over
       * several frames and never past it; each of `still` stays at 0.
       */
      const watch = async (
        b: Browser,
        title: string,
        reads: Record<string, string>,
        still: Record<string, string>,
        act: () => Promise<void> | void,
        ms: number,
      ): Promise<Record<string, { from: number; to: number }>> => {
        await settledPage(b)
        await b.script('devices.restart()')
        await b.script(n14SampleScript({ ...reads, ...still }, ms))
        await act()
        await holds(b, 'window.masonN14.done === true', `${title}: the frames`)
        const frames = JSON.parse(
          await value(b, 'JSON.stringify(window.masonN14.list)'),
        ) as N14Frame[]
        // Only the frames of the change, with one still frame on each side.
        const keys = Object.keys(reads)
        const same = (a: N14Frame, z: N14Frame): boolean =>
          keys.every((key) => a[key] === z[key])
        const start = frames.findIndex((frame) => !same(frame, frames[0]!))
        const end = frames.findLastIndex(
          (frame) => !same(frame, frames.at(-1)!),
        )
        const change = frames.slice(Math.max(0, start - 1), end + 2)
        note(...frameLog(title, start < 0 ? frames.slice(0, 1) : change, []))
        const moved: Record<string, { from: number; to: number }> = {}
        for (const key of keys) {
          const { from, to, between, largest } = n14MovesSmoothly(change, key)
          const series = change.map((frame) => frame[key]!)
          const way = Math.sign(to - from)
          assert(
            series.every(
              (at, n) =>
                (n === 0 || (at - series[n - 1]!) * way > -1) &&
                (to - at) * way > -1,
            ),
            `${title}: ${key} passes its end or turns back: ${series.join(' ')}`,
          )
          note(
            `${key}: ${from} → ${to}, ${between} frames strictly between, largest step ${largest.toFixed(1)}`,
          )
          moved[key] = { from, to }
        }
        for (const key of Object.keys(still)) {
          const most = Math.max(...frames.map((frame) => frame[key]!))
          const least = Math.min(...frames.map((frame) => frame[key]!))
          assert(most <= 0.1 && least >= 0, `${title}: ${key} moved by ${most}`)
          note(`${key}: still`)
        }
        note('')
        return moved
      }
      return {
        cluster: nodes,
        home,
        own,
        alex,
        sam,
        note,
        state,
        list,
        reset,
        deviceIn,
        shows,
        open,
        click,
        settledPage,
        watch,
      }
    } catch (error) {
      await nodes.close()
      throw error
    }
  }

  it('N15 the Devices tab filters by its address, and its rows leave, join and change in place smoothly', async () => {
    const suite = await devicesSuite('n15', 'devices-filter-address.log')
    const { home, own, alex, sam, note, state, list, reset, deviceIn } = suite
    const { shows, open, click, settledPage, watch } = suite
    const n15 = suite.cluster
    const pages: Browser[] = []
    try {
      /** Someone else leases a device, in both listings, told by an event as the engine tells it. */
      const grant = (id: string, holder: string): void => {
        const lease = {
          id: `L-${id}`,
          device: id,
          holder,
          label: 'nightly',
          startsAt: new Date().toISOString(),
          expiresAt: new Date(Date.now() + 30.5 * 60_000).toISOString(),
          state: 'active',
        }
        state.leases = [...state.leases, lease]
        deviceIn(id).lease = {
          holder,
          label: lease.label,
          expiresAt: lease.expiresAt,
        }
        list()
        sendFakeFrontEvent(home, { type: 'lease.granted', device: id })
      }
      const release = (id: string): void => {
        state.leases = state.leases.filter((lease) => lease.device !== id)
        delete deviceIn(id).lease
        list()
        sendFakeFrontEvent(home, { type: 'lease.released', device: id })
      }
      const address = {
        ipv4: '10.10.6.24',
        source: 'adb',
        readAt: new Date().toISOString(),
      }
      const inRow = (id: string, action: string): string =>
        `[data-device="${id}"] .m-resize > :not([data-ghost]) [data-action="${action}"]`
      const POLL = 4500
      const EVENT = 1800
      const swapReads = (
        id: string,
        line: 'actions' | 'prep',
        from: string,
        to: string,
      ): Record<string, string> => ({
        old: `devices.opacity('${id}', '${line}', '${from}')`,
        new: `devices.opacity('${id}', '${line}', '${to}')`,
      })
      const stillReads = (
        id: string,
        other: string,
      ): Record<string, string> => ({
        columns: `devices.edges('${other}')`,
        sideways: `devices.sideways('${id}')`,
      })
      /** Leases a free device with the page's own sheet, up to its last press. */
      const fillLease = async (b: Browser, id: string): Promise<void> => {
        await click(b, inRow(id, 'lease'))
        await holds(
          b,
          "[...document.querySelectorAll('dialog[open] button')].some((e) => e.type === 'submit')",
          'the lease sheet',
        )
        await fill(
          b,
          'dialog[open] label + input, dialog[open] input:not([inputmode])',
          'n15 check',
        )
        await new Promise((resolve) => setTimeout(resolve, 600))
      }
      const submitLease = async (b: Browser): Promise<void> =>
        await click(b, 'dialog[open] button[type="submit"]')

      /**
       * Keeps the page's scrollbar drawn: a list that comes to fit the window
       * takes the scrollbar away, which widens every page by its width.
       */
      const holdScrollbar = async (b: Browser): Promise<void> => {
        await b.script("document.documentElement.style.overflowY = 'scroll'")
      }

      /** The changes a person sees live, each sampled: with "Free" on, a row leaves and another joins; then with no filter, rows change in place. */
      const live = async (b: Browser, narrow: boolean): Promise<void> => {
        const size = narrow ? '390x844' : '1440x900'
        reset()
        await open(b, '/test-devices?filterLease=free')
        await holdScrollbar(b)
        await shows(b, '5 of 12 devices', 5, ['Free'])
        await watch(
          b,
          `${size}, "Free" on: ${SHARED.simulator} is leased; its row leaves`,
          {
            row: `devices.height('${SHARED.simulator}')`,
            below: `devices.top('${SHARED.emulator}')`,
          },
          { columns: `devices.edges('${SHARED.galaxy}')` },
          () => {
            deviceIn(SHARED.simulator).lease = {
              holder: alex,
              label: 'nightly',
              expiresAt: new Date(Date.now() + 30.5 * 60_000).toISOString(),
            }
            list()
          },
          POLL,
        )
        await shows(b, '4 of 12 devices', 4, ['Free'])
        await watch(
          b,
          `${size}, "Free" on: ${SHARED.noAddress} gets its address; its row joins`,
          {
            row: `devices.height('${SHARED.noAddress}')`,
            below: `devices.top('${SHARED.emulator}')`,
          },
          { columns: `devices.edges('${SHARED.galaxy}')` },
          () => {
            deviceIn(SHARED.noAddress).address = address
            list()
          },
          POLL,
        )
        await shows(b, '5 of 12 devices', 5, ['Free'])
        await holds(
          b,
          `document.querySelector('${inRow(SHARED.noAddress, 'lease')}') != null`,
          'its Lease button',
        )

        reset()
        await open(b, '/test-devices')
        await holdScrollbar(b)
        await shows(b, '12 devices', 12)
        const ipad = SHARED.ipad
        await fillLease(b, ipad)
        await watch(
          b,
          `${size}: ${ipad} is leased on the page`,
          {
            row: `devices.height('${ipad}')`,
            below: `devices.top('${SHARED.offline}')`,
            lease: `devices.cell('${ipad}', 'n15 check')`,
            ...swapReads(
              ipad,
              'actions',
              'lease commands',
              'view release commands',
            ),
          },
          stillReads(ipad, SHARED.galaxy),
          async () => await submitLease(b),
          EVENT,
        )
        await watch(
          b,
          `${size}: ${ipad} is released on the page`,
          {
            row: `devices.height('${ipad}')`,
            below: `devices.top('${SHARED.offline}')`,
            ...swapReads(
              ipad,
              'actions',
              'view release commands',
              'lease commands',
            ),
          },
          stillReads(ipad, SHARED.galaxy),
          async () => await click(b, inRow(ipad, 'release')),
          EVENT,
        )
        await b.visible('Released iPad Air')
        await holds(
          b,
          "![...document.querySelectorAll('.m-toast')].some((e) => /null|error/i.test(e.textContent))",
          'no error',
        )

        // Someone else leases a device through the API; a manager ends it.
        Object.assign(state, listedDevices(own, alex, sam))
        const tv = SHARED.tv
        await watch(
          b,
          `${size}: someone else leases ${tv}`,
          swapReads(tv, 'actions', 'lease commands', 'end commands'),
          stillReads(tv, SHARED.galaxy),
          () => grant(tv, alex),
          EVENT,
        )
        await click(b, inRow(tv, 'end'))
        await holds(
          b,
          "document.querySelector('dialog[open][role=alertdialog]')?.textContent.includes('Alex Kim')",
          'the End lease alert naming the holder',
        )
        await press(b, 'End lease', 'dialog[open]')
        await holds(
          b,
          `document.querySelector('dialog') == null && devices.offers('${tv}', 'actions') === 'lease commands'`,
          'the Alert closed and Lease back, End lease gone',
        )
        note(`${size}: End lease on ${tv}: the Alert closed, Lease is back`, '')

        // A free phone goes offline and returns, by the devices' poll alone.
        Object.assign(state, listedDevices(own, alex, sam))
        const emulator = SHARED.emulator
        await watch(
          b,
          `${size}: ${emulator} goes offline`,
          swapReads(emulator, 'actions', 'lease commands', 'commands'),
          stillReads(emulator, SHARED.galaxy),
          () => {
            deviceIn(emulator).ready = false
            list()
          },
          POLL,
        )
        await watch(
          b,
          `${size}: ${emulator} is back`,
          swapReads(emulator, 'actions', 'commands', 'lease commands'),
          stillReads(emulator, SHARED.galaxy),
          () => {
            deviceIn(emulator).ready = true
            list()
          },
          POLL,
        )

        // The not-ready phone is leased: its line loses Retry, then has it again.
        const failed = SHARED.failed
        await watch(
          b,
          `${size}: someone else leases ${failed}, which is not ready`,
          swapReads(failed, 'prep', 'retry', ''),
          stillReads(failed, SHARED.galaxy),
          () => grant(failed, alex),
          EVENT,
        )
        await holds(
          b,
          `document.querySelector('[data-device="${failed}"]').textContent.includes('Not ready: USB debugging is off')`,
          'its chip stays',
        )
        await watch(
          b,
          `${size}: that lease ends`,
          swapReads(failed, 'prep', '', 'retry'),
          stillReads(failed, SHARED.galaxy),
          () => release(failed),
          EVENT,
        )
        // Pressed just after a poll, so the press and not the next poll brings the change.
        const polls = (): number =>
          fakeEngineRequests(home).filter(
            (request) =>
              request.method === 'GET' && request.url === '/v1/devices',
          ).length
        await watch(
          b,
          `${size}: ${failed} is prepared again with Retry`,
          swapReads(failed, 'prep', 'retry', ''),
          stillReads(failed, SHARED.galaxy),
          async () => {
            const before = polls()
            await n15.until(() => polls() > before || undefined, 5000, 'a poll')
            deviceIn(failed).prep = { state: 'preparing', step: 'address' }
            list()
            await click(b, inRow(failed, 'retry'))
          },
          POLL + 1500,
        )
        await holds(
          b,
          `document.querySelector('[data-device="${failed}"]').textContent.includes('Preparing — address')`,
          'its next step',
        )
        reset()
      }

      /** The same changes on film, unsampled: sampling and recording slow each other. */
      const film = async (b: Browser, file: string): Promise<void> => {
        reset()
        await open(b, '/test-devices?filterLease=free')
        const pause = async (ms: number): Promise<void> =>
          await new Promise((resolve) => setTimeout(resolve, ms))
        const change = async (id: string): Promise<void> => {
          list()
          sendFakeFrontEvent(home, { type: 'device.updated', device: id })
          await pause(1700)
        }
        await settledPage(b)
        await filmed(b, file, async () => {
          await pause(800)
          deviceIn(SHARED.simulator).lease = {
            holder: alex,
            label: 'nightly',
            expiresAt: new Date(Date.now() + 30.5 * 60_000).toISOString(),
          }
          await change(SHARED.simulator)
          deviceIn(SHARED.noAddress).address = address
          await change(SHARED.noAddress)
          await fillLease(b, SHARED.galaxy)
          // Without the filter, so the leased row stays and grows.
          await click(b, 'dialog[open] .m-formsheet__foot button')
          await pause(700)
          await click(b, '.m-testdevices__chips [data-action="all"]')
          await pause(1200)
          await fillLease(b, SHARED.galaxy)
          await submitLease(b)
          await pause(1700)
          await click(b, inRow(SHARED.galaxy, 'release'))
          await pause(1700)
        })
        reset()
      }

      const firstCheck = async (b: Browser): Promise<void> => {
        await open(
          b,
          '/test-devices?filterLease=free&filterNode=node-b&filterNode=node-c',
        )
        await shows(
          b,
          '4 of 12 devices',
          [SHARED.simulator, SHARED.emulator, SHARED.ipad, SHARED.tv],
          ['node-b', 'node-c', 'Free'],
        )
      }

      const wide = await browser('mason-n15', n15.master, '1440x900')
      pages.push(wide)
      await masterSignIn(wide, 'paul', PASSWORDS.paul!)
      await wide.visible('Projects & apps')
      await firstCheck(wide)
      note('$ reload')
      await wide.script('location.reload()')
      await shows(
        wide,
        '4 of 12 devices',
        [SHARED.simulator, SHARED.emulator, SHARED.ipad, SHARED.tv],
        ['node-b', 'node-c', 'Free'],
      )
      note('$ remove "node-c"')
      await click(wide, '[data-action="node node-c"]')
      await shows(
        wide,
        '2 of 12 devices',
        [SHARED.simulator, SHARED.emulator],
        ['node-b', 'Free'],
      )
      await holds(wide, "!location.search.includes('node-c')", 'no node-c')
      note('$ Back')
      await wide.script('history.back()')
      await shows(wide, '4 of 12 devices', 4, ['node-b', 'node-c', 'Free'])
      // The Test commands tab's own names stay, and it never sees the filter.
      const both = `device=${encodeURIComponent(SHARED.galaxy)}&node=node-a`
      await open(wide, `/test-devices?${both}&filterLease=taken`)
      await shows(
        wide,
        '3 of 12 devices',
        [SHARED.alex, SHARED.mine, SHARED.chrome],
        ['Taken'],
      )
      note('$ Show all devices')
      await click(wide, '.m-testdevices__chips [data-action="all"]')
      await shows(wide, '12 devices', 12)
      await holds(
        wide,
        `location.search === ${JSON.stringify(`?${both}`)}`,
        'device and node kept',
      )
      await open(wide, `/test-devices?${both}&filterLease=taken`)
      const tab = async (name: string): Promise<void> => {
        note(`$ tab ${name}`)
        await wide.script(
          `[...document.querySelectorAll('nav[aria-label="Test devices"] a')].find((a) => a.textContent === ${JSON.stringify(name)}).click()`,
        )
      }
      await tab('Test commands')
      await holds(
        wide,
        "location.search.includes('tab=commands') && location.search.includes('device=') && location.search.includes('node=node-a') && !location.search.includes('filter')",
        'the commands tab, without the filter',
      )
      await tab('Devices')
      await shows(wide, '12 devices', 12)
      await open(wide, '/test-devices?filterLease=nonsense')
      await shows(wide, '12 devices', 12)
      await open(wide, '/test-devices?filterNode=gone')
      await shows(wide, '0 of 12 devices', 0, ['gone'])
      await wide.visible('No devices match')
      await wide.shot('devices-filter-none-1440.png')
      note('$ Show all devices, in the empty state')
      await click(wide, '.m-empty button')
      await shows(wide, '12 devices', 12)
      await open(wide, '/test-devices?filterLease=unavailable')
      await shows(
        wide,
        '4 of 12 devices',
        [SHARED.offline, SHARED.preparing, SHARED.failed, SHARED.noAddress],
        ['Unavailable'],
      )
      const phone = `document.querySelector('[data-device="${SHARED.noAddress}"]')`
      await holds(
        wide,
        `${phone}.textContent.includes('Unavailable') && ${phone}.textContent.includes('No address: no Wi-Fi IPv4 address') && ${phone}.querySelector('[data-action="retry"]') != null && ${phone}.querySelector('[data-action="lease"]') == null`,
        'the phone with no address: Unavailable, its chip and Retry, no Lease',
      )
      await live(wide, false)

      // Where the actions of a leased row need a second line.
      const lines = async (
        b: Browser,
        title: string,
        still: boolean,
      ): Promise<void> => {
        reset()
        const ipad = SHARED.ipad
        const count = async (): Promise<string> =>
          await value(b, `devices.lines('${ipad}')`)
        const reads = {
          actions: `devices.line('${ipad}', 'actions')`,
          below: `devices.top('${SHARED.offline}')`,
        }
        assert.equal(await count(), '1', `${title}: Lease and Commands`)
        await fillLease(b, ipad)
        await watch(
          b,
          `${title}: ${ipad} is leased; its actions take a second line`,
          {
            ...reads,
            ...swapReads(
              ipad,
              'actions',
              'lease commands',
              'view release commands',
            ),
          },
          still ? stillReads(ipad, SHARED.galaxy) : {},
          async () => await submitLease(b),
          EVENT,
        )
        assert.equal(await count(), '2', `${title}: View, Release and Commands`)
        await watch(
          b,
          `${title}: ${ipad} is released; its actions take one line again`,
          {
            ...reads,
            ...swapReads(
              ipad,
              'actions',
              'view release commands',
              'lease commands',
            ),
          },
          still ? stillReads(ipad, SHARED.galaxy) : {},
          async () => await click(b, inRow(ipad, 'release')),
          EVENT,
        )
        assert.equal(await count(), '1', `${title}: Lease and Commands again`)
      }
      // The window alone changes its width: the text wraps again at once, and no row cuts its last line off.
      await open(wide, '/test-devices')
      await shows(wide, '12 devices', 12)
      const reason = `document.querySelector('[data-device="${SHARED.noAddress}"] .m-testdevices__prep')`
      const heights: number[] = []
      for (const [orientation, width] of [
        ['PORTRAIT', 900],
        ['LANDSCAPE', 1440],
      ] as const) {
        await settledPage(wide)
        await wide.script(
          n14SampleScript(
            {
              width: 'innerWidth',
              height: `${reason}.getBoundingClientRect().height`,
              cut: "Math.max(...[...document.querySelectorAll('.m-testdevices__shared .m-resize:not(.m-resize--width)')].map((box) => box.firstElementChild.getBoundingClientRect().height - box.getBoundingClientRect().height))",
            },
            EVENT,
          ),
        )
        await wide.command('setOrientation', { orientation })
        await holds(wide, 'window.masonN14.done === true', 'the frames')
        const frames = JSON.parse(
          await value(wide, 'JSON.stringify(window.masonN14.list)'),
        ) as N14Frame[]
        assert.equal(frames.at(-1)!.width, width)
        const cut = Math.max(...frames.map((frame) => frame.cut!))
        note(
          `the window becomes ${width} px wide: the reason is ${frames.at(-1)!.height} px high, at most ${cut} px of any row cut in ${frames.length} frames`,
        )
        assert(cut <= 0.1, `a window ${width} px wide cuts ${cut} px of a row`)
        heights.push(frames.at(-1)!.height!)
      }
      assert(heights[0]! > heights[1]!, `the reason wraps: ${heights.join()}`)

      const middle = await browser('mason-n15-middle', n15.master, '1000x900')
      pages.push(middle)
      await masterSignIn(middle, 'paul', PASSWORDS.paul!)
      await middle.visible('Projects & apps')
      await open(middle, '/test-devices')
      await shows(middle, '12 devices', 12)
      await lines(middle, '1000x900', true)

      const narrow = await browser('mason-n15-narrow', n15.master, '390x844')
      pages.push(narrow)
      await masterSignIn(narrow, 'paul', PASSWORDS.paul!)
      await holds(narrow, "location.pathname !== '/sign-in'", 'signed in')
      await firstCheck(narrow)
      await live(narrow, true)
      await open(narrow, '/test-devices')
      await shows(narrow, '12 devices', 12)
      await narrow.script("document.documentElement.style.fontSize = '150%'")
      await lines(narrow, '390x844 at 150% text', true)

      await film(wide, 'devices-filter-live-1440.mp4')
      await film(narrow, 'devices-filter-live-390.mp4')
    } finally {
      for (const page of pages) await page.close()
      await n15.close()
    }
  })
  /** What the filter sheet's frames read, installed in the page as `sheet`: an option by its name, its count, its tick, the thumb, the chips. */
  const SHEET_PAGE = `
    const form = () => document.querySelector('dialog[open] .m-testdevices__filter')
    const rect = (element) => element.getBoundingClientRect()
    const options = () => [...form().querySelectorAll('.m-filter__opt, label')]
    const words = (option) => option.querySelector('span').firstChild.textContent.trim()
    const named = (name) => options().find((option) => words(option) === name)
    const live = (element) => element.querySelector('.m-arrive:not([data-ghost])').textContent
    const said = (option) => words(option) + ' ' + live(option.querySelector('.m-count'))
    const group = (n) => [...form().querySelectorAll('fieldset')[n].querySelectorAll('.m-filter__opt, label')]
    const chips = (labels) => [...document.querySelectorAll('.m-testdevices__chips .m-resize > *')].find((e) => [...e.querySelectorAll('.m-chip')].map((chip) => chip.firstElementChild.textContent).join(' ') === labels)
    let before
    const boxes = () => new Map([...form().querySelectorAll('input')].map((input) => [input, rect(input)]))
    /** An element's own text drawn outside a box that clips it, except where a box in between scrolls it into view. */
    const clipped = (root) => {
      const found = []
      for (const element of root.querySelectorAll('*')) {
        if (element.matches('.m-icon, .m-sr') || ![...element.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim() !== '')) continue
        const range = document.createRange()
        range.selectNodeContents(element)
        const text = range.getBoundingClientRect()
        let sideways = false
        let down = false
        for (let up = element; up != null && up !== document.documentElement; up = up.parentElement) {
          const style = getComputedStyle(up)
          if (style.overflowX === 'visible' && style.overflowY === 'visible') continue
          const box = rect(up)
          sideways ||= up.matches('.m-filter')
          down ||= /auto|scroll/.test(style.overflowY) && !up.matches('.m-filter')
          const cut = (!sideways && (text.left < box.left - 1 || text.right > box.right + 1)) || (!down && (text.top < box.top - 1 || text.bottom > box.bottom + 1))
          if (cut) found.push(element.textContent + ' in ' + up.className)
        }
        if (!sideways && (text.left < -1 || text.right > innerWidth + 1)) found.push(element.textContent + ' off the page')
      }
      return found
    }
    window.sheet = {
      open: () => form() != null,
      groups: () => [0, 1, 2].map((n) => group(n).map((option) => (option.matches('[aria-pressed=true], :has(input:checked)') ? '*' : '') + said(option))),
      primary: () => live(document.querySelector('dialog[open] button[type=submit]')),
      choose: (name) => { const option = named(name); (option.querySelector('input') ?? option).click() },
      thumb: () => new DOMMatrix(getComputedStyle(form().querySelector('.m-filter'), '::before').transform).m41,
      tick: (name) => Number(getComputedStyle(named(name).querySelector('input'), '::after').opacity) * 100,
      count: (name) => rect(named(name).querySelector('.m-count > .m-resize')).width,
      option: (name) => { const option = named(name); return option == null ? 0 : rect(option.closest('.m-grow__clip')).height },
      chips: (labels) => { const group = chips(labels); return group == null ? 0 : Number(getComputedStyle(group).opacity) * 100 },
      chipsRow: () => { const row = document.querySelector('.m-testdevices__chips'); return row == null ? 0 : rect(row.closest('.m-grow')).height },
      list: () => rect(document.querySelector('.m-testdevices__shared > .m-resize')).height,
      hold: () => { before = boxes() },
      moved: () => { const now = boxes(); return Math.max(...[...before].map(([input, was]) => Math.max(Math.abs(now.get(input).left - was.left), Math.abs(now.get(input).top - was.top)))) },
      clipped: () => [form()?.closest('.m-formsheet') ?? document.querySelector('.m-testdevices__shared > .m-card__header'), document.querySelector('.m-testdevices__chips')].filter((e) => e != null).flatMap(clipped),
      ring: () => {
        const element = document.activeElement
        const style = getComputedStyle(element)
        if (!element.matches(':focus-visible') || style.outlineStyle === 'none') return 'no ring on ' + element.outerHTML.slice(0, 80)
        const reach = parseFloat(style.outlineOffset) + parseFloat(style.outlineWidth)
        const own = rect(element)
        for (let up = element.parentElement; up != null && up !== document.body; up = up.parentElement) {
          if (getComputedStyle(up).overflowX === 'visible') continue
          const box = rect(up)
          if (own.left - reach < box.left || own.right + reach > box.right || own.top - reach < box.top || own.bottom + reach > box.bottom) return 'cut by ' + up.className
        }
        return 'whole'
      },
    }
  `

  it('N16 the funnel’s sheet filters devices: its counts, an option that joins, Show, Reset and Cancel, on a phone, with large text and with Reduce Motion', async () => {
    const suite = await devicesSuite('n16', 'devices-filter-sheet.log')
    const { note, state, list, reset, shows, click, settledPage, watch } = suite
    const pages: Browser[] = []
    const CLICK = 1000
    const POLL = 4500
    const NEW = 'chrome-9@node-d'
    const APPLIED =
      '/test-devices?filterLease=free&filterNode=node-b&filterNode=node-c'
    const MATCHING = [SHARED.simulator, SHARED.emulator, SHARED.ipad, SHARED.tv]
    const FUNNEL = '.m-iconbadge--out'
    try {
      const open = async (b: Browser, suffix: string): Promise<void> => {
        await suite.open(b, suffix)
        await b.script(SHEET_PAGE)
      }
      /** Opens the sheet from the funnel, which has focus as after a press. */
      const openSheet = async (b: Browser): Promise<void> => {
        note('$ press the funnel')
        await b.script(
          `const funnel = document.querySelector('${FUNNEL}'); funnel.focus(); funnel.click()`,
        )
        await holds(b, 'sheet.open()', 'the sheet')
        await settledPage(b)
      }
      const choice = async (b: Browser, name: string): Promise<void> => {
        await b.script(`sheet.choose(${JSON.stringify(name)})`)
      }
      const choose = async (b: Browser, ...names: string[]): Promise<void> => {
        for (const name of names) {
          note(`$ choose ${name}`)
          await choice(b, name)
        }
        await settledPage(b)
      }
      /** Notes the sheet's three groups and its primary, and gives them back. */
      const sheetSays = async (
        b: Browser,
      ): Promise<{ groups: string[][]; primary: string }> => {
        const says = JSON.parse(
          await value(
            b,
            'JSON.stringify({ groups: sheet.groups(), primary: sheet.primary() })',
          ),
        ) as { groups: string[][]; primary: string }
        note(
          `lease: ${says.groups[0]!.join(', ')}; types: ${says.groups[1]!.join(', ')}; nodes: ${says.groups[2]!.join(', ')}; primary: ${says.primary}`,
        )
        return says
      }
      const closed = async (b: Browser): Promise<void> =>
        await holds(b, "document.querySelector('dialog') == null", 'closed')
      const show = async (b: Browser): Promise<void> => {
        note('$ press the primary')
        await click(b, 'dialog[open] button[type="submit"]')
      }
      const cancel = async (b: Browser): Promise<void> => {
        note('$ Cancel')
        await press(b, 'Cancel', 'dialog[open]')
        await closed(b)
      }
      const at = async (b: Browser, address: string): Promise<void> =>
        assert.equal(
          await value(b, 'location.pathname + location.search'),
          address,
        )
      const thumb = { thumb: 'sheet.thumb()' }
      const removeChip = (b: Browser, action: string): Promise<void> =>
        click(b, `.m-testdevices__chips > * > * [data-action="${action}"]`)
      /** The funnel says how many filters are on, and has focus. */
      const badge = async (b: Browser, count: number): Promise<void> =>
        await holds(
          b,
          `document.activeElement === document.querySelector('${FUNNEL}') && document.activeElement.getAttribute('aria-label') === 'Filter devices, ${count} active' && document.activeElement.querySelector('.m-badge .m-arrive:not([data-ghost])').textContent === '${count}'`,
          `focus on the funnel, whose badge says ${count}`,
        )
      const unclipped = async (b: Browser, title: string): Promise<void> => {
        assert.equal(await value(b, "sheet.clipped().join('; ')"), '', title)
        assert.equal(
          await value(
            b,
            "document.documentElement.scrollWidth <= document.documentElement.clientWidth ? '' : [...document.querySelectorAll('body *')].filter((e) => e.getBoundingClientRect().right > document.documentElement.clientWidth + 1 && e.closest('.m-table-wrap') == null).map((e) => e.tagName + '.' + e.className + ' ' + Math.round(e.getBoundingClientRect().right)).join('; ') || 'scrolls'",
          ),
          '',
          `${title}: no sideways scroll`,
        )
        note(`${title}: nothing clipped, no sideways scroll`)
      }
      /** The sheet filled in as the person would: Free, node-b, node-c. */
      const draft = async (
        b: Browser,
        size: string,
        reduced = false,
      ): Promise<void> => {
        await open(b, '/test-devices')
        await shows(b, '12 devices', 12)
        await openSheet(b)
        assert.deepEqual((await sheetSays(b)).groups, [
          ['*All 12', 'Free 5', 'Taken 3', 'Unavailable 4'],
          [
            'Android device 5',
            'Android emulator 1',
            'iOS device 2',
            'iOS simulator 1',
            'iPadOS device 1',
            'tvOS device 1',
            'Web browser 1',
          ],
          ['node-a 4', 'node-b 4', 'node-c 4'],
        ])
        await holds(
          b,
          "document.activeElement.matches('dialog[open] .m-filter__opt[aria-pressed=true]')",
          'focus on the chosen pill',
        )
        await watch(
          b,
          `${size}: Free is chosen; the thumb slides`,
          thumb,
          {},
          async () => await choice(b, 'Free'),
          CLICK,
        )
        await watch(
          b,
          `${size}: node-b is ticked; its tick, and All’s count of one digit fewer`,
          {
            tick: "sheet.tick('node-b')",
            // With Reduce Motion a count's width goes straight to its end as the numbers cross-fade.
            ...(reduced ? {} : { count: "sheet.count('All')" }),
          },
          {},
          async () => await choice(b, 'node-b'),
          CLICK,
        )
        await choose(b, 'node-c')
        const { groups, primary } = await sheetSays(b)
        assert.equal(primary, 'Show 4 devices')
        assert.deepEqual(groups[0], [
          'All 8',
          '*Free 4',
          'Taken 1',
          'Unavailable 3',
        ])
        assert.equal(groups[1]!.includes('iOS device 0'), true)
        assert.deepEqual(groups[2], ['node-a 1', '*node-b 2', '*node-c 2'])
      }

      const wide = await browser('mason-n16', suite.cluster.master, '1440x900')
      pages.push(wide)
      await masterSignIn(wide, 'paul', PASSWORDS.paul!)
      await wide.visible('Projects & apps')
      await draft(wide, '1440x900')
      await wide.shot('devices-filter-sheet-1440.png')
      note('$ press the primary')
      await watch(
        wide,
        '1440x900: Show 4 devices; the chips row grows and the list shrinks',
        { chips: 'sheet.chipsRow()', list: 'sheet.list()' },
        {},
        async () => await click(wide, 'dialog[open] button[type="submit"]'),
        CLICK,
      )
      await closed(wide)
      await shows(wide, '4 of 12 devices', MATCHING, [
        'node-b',
        'node-c',
        'Free',
      ])
      await at(wide, APPLIED)
      await badge(wide, 3)
      await wide.shot('devices-filter-active-1440.png')

      await openSheet(wide)
      note('$ Reset')
      await press(wide, 'Reset', 'dialog[open]')
      await settledPage(wide)
      assert.equal((await sheetSays(wide)).primary, 'Show 12 devices')
      await holds(
        wide,
        "document.querySelector('dialog[open] .m-formsheet__lead').getAttribute('aria-disabled') === 'true'",
        'Reset dimmed',
      )
      await cancel(wide)
      await at(wide, APPLIED)
      await shows(wide, '4 of 12 devices', MATCHING, [
        'node-b',
        'node-c',
        'Free',
      ])

      const removed = {
        old: "sheet.chips('node-b node-c Free')",
        new: "sheet.chips('node-b Free')",
      }
      await watch(
        wide,
        '1440x900: the chip node-c is removed; the old chips fade out as the new fade in',
        { ...removed, list: 'sheet.list()' },
        {},
        async () => await removeChip(wide, 'node node-c'),
        CLICK,
      )
      await badge(wide, 2)

      // Unavailable, each device with its own status.
      await open(wide, '/test-devices')
      await openSheet(wide)
      await choose(wide, 'Unavailable')
      await show(wide)
      await closed(wide)
      await shows(
        wide,
        '4 of 12 devices',
        [SHARED.offline, SHARED.preparing, SHARED.failed, SHARED.noAddress],
        ['Unavailable'],
      )
      for (const [id, status] of [
        [SHARED.offline, 'Offline'],
        [SHARED.preparing, 'Preparing'],
        [SHARED.failed, 'Not ready'],
        [SHARED.noAddress, 'Unavailable'],
      ] as const) {
        await holds(
          wide,
          `document.querySelector('[data-device="${id}"] td:nth-child(4)').textContent.includes('${status}')`,
          `${id}: ${status}`,
        )
        note(`${id}: ${status}`)
      }

      // A device on a new node, while the sheet is open.
      const joins = async (b: Browser, size: string): Promise<void> => {
        await open(b, '/test-devices')
        await openSheet(b)
        await b.script('sheet.hold()')
        await watch(
          b,
          `${size}: a device on node-d is listed; its option grows in last, no other moves`,
          { option: "sheet.option('node-d')" },
          { others: 'sheet.moved()' },
          () => {
            state.devices = [
              ...state.devices,
              {
                id: NEW,
                hub: 'node-d',
                localId: 'chrome-9',
                name: 'Chrome 9',
                platform: 'web',
                kind: 'browser',
                ready: true,
              },
            ]
            list()
          },
          POLL,
        )
        const { groups } = await sheetSays(b)
        assert.deepEqual(groups[2], [
          'node-a 4',
          'node-b 4',
          'node-c 4',
          'node-d 1',
        ])
        assert.equal(groups[0]![0], '*All 13')
        await cancel(b)
        reset()
      }
      await joins(wide, '1440x900')

      /** From the keyboard: a chip's ring, the chosen pill's and the first Type checkbox's are whole. */
      const rings = async (b: Browser, size: string): Promise<void> => {
        const whole = async (what: string): Promise<void> => {
          assert.equal(await value(b, 'sheet.ring()'), 'whole', what)
          note(`${size}: the focus ring of ${what} is whole`)
        }
        await open(b, APPLIED)
        await b.script(`document.querySelector('${FUNNEL}').focus()`)
        await b.command('pressKey', { key: 'Tab' })
        await holds(b, "document.activeElement.matches('.m-chip')", 'a chip')
        await whole('the first chip')
        await b.script(`document.querySelector('${FUNNEL}').focus()`)
        await b.command('pressKey', { key: 'Enter' })
        await holds(b, 'sheet.open()', 'the sheet')
        await settledPage(b)
        await whole('the chosen pill')
        for (let n = 0; n < 4; n++) {
          if ((await value(b, 'document.activeElement.type')) === 'checkbox')
            break
          await b.command('pressKey', { key: 'Tab' })
        }
        await holds(
          b,
          "document.activeElement === document.querySelector('dialog[open] input')",
          'the first checkbox',
        )
        await whole('the first Type checkbox')
        await b.command('pressKey', { key: 'Escape' })
        await closed(b)
        await at(b, APPLIED)
        await badge(b, 3)
      }
      await rings(wide, '1440x900')

      const large = async (b: Browser, size: string): Promise<void> => {
        await open(b, APPLIED)
        await b.script("document.documentElement.style.fontSize = '200%'")
        await settledPage(b)
        await unclipped(b, `${size}, 200% text, the header and the chips`)
        await openSheet(b)
        await unclipped(b, `${size}, 200% text, the sheet`)
        await cancel(b)
        await b.script("document.documentElement.style.fontSize = ''")
      }
      await large(wide, '1440x900')

      const narrow = await browser(
        'mason-n16-narrow',
        suite.cluster.master,
        '390x844',
      )
      pages.push(narrow)
      await masterSignIn(narrow, 'paul', PASSWORDS.paul!)
      await holds(narrow, "location.pathname !== '/sign-in'", 'signed in')
      await draft(narrow, '390x844')
      const layout = JSON.parse(
        await value(
          narrow,
          `(() => {
            const box = (css) => document.querySelector('dialog[open] ' + css).getBoundingClientRect()
            const surface = box('.m-formsheet')
            const pills = [...document.querySelectorAll('dialog[open] .m-filter__opt')].map((e) => e.getBoundingClientRect())
            const foot = [...document.querySelectorAll('dialog[open] .m-formsheet__foot .m-btn')].map((e) => e.getBoundingClientRect())
            return JSON.stringify({
              bottom: innerHeight - surface.bottom,
              pillsInside: pills.every((p) => p.left >= surface.left && p.right <= surface.right),
              pillLines: new Set(pills.map((p) => p.top)).size,
              footLines: new Set(foot.map((p) => p.top)).size,
              footHeights: [...new Set(foot.map((p) => p.height))],
              sideways: document.documentElement.scrollWidth - document.documentElement.clientWidth,
            })
          })()`,
        ),
      ) as Json
      note(`390x844: ${JSON.stringify(layout)}`)
      assert(
        Math.abs(layout.bottom) < 1,
        `on the bottom edge: ${layout.bottom}`,
      )
      assert.equal(layout.pillsInside, true)
      assert.equal(layout.pillLines, 1)
      assert.equal(layout.footLines, 1)
      assert.equal(layout.footHeights.length, 1)
      assert(layout.sideways <= 0)
      await narrow.shot('devices-filter-sheet-390.png')
      note('$ drag the sheet down 120 px')
      await narrow.script(`
        const head = document.querySelector('dialog[open] .m-formsheet__head')
        const box = head.getBoundingClientRect()
        const fire = (type, dy) => head.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, clientX: box.left + box.width / 2, clientY: box.top + 10 + dy, pointerId: 7, pointerType: 'touch', isPrimary: true }))
        fire('pointerdown', 0)
        for (let dy = 10; dy <= 120; dy += 10) { fire('pointermove', dy); await new Promise(requestAnimationFrame) }
        fire('pointerup', 120)
      `)
      await closed(narrow)
      await at(narrow, '/test-devices')
      await shows(narrow, '12 devices', 12)
      await openSheet(narrow)
      await choose(narrow, 'Free', 'node-b', 'node-c')
      await show(narrow)
      await closed(narrow)
      await shows(narrow, '4 of 12 devices', MATCHING, [
        'node-b',
        'node-c',
        'Free',
      ])
      await badge(narrow, 3)
      await narrow.shot('devices-filter-active-390.png')
      await watch(
        narrow,
        '390x844: the chip node-c is removed',
        removed,
        {},
        async () => await removeChip(narrow, 'node node-c'),
        CLICK,
      )
      await watch(
        narrow,
        '390x844: the chip Free is removed and a line empties',
        {
          old: "sheet.chips('node-b Free')",
          new: "sheet.chips('node-b')",
          chips: 'sheet.chipsRow()',
        },
        {},
        async () => await removeChip(narrow, 'lease'),
        CLICK,
      )
      await rings(narrow, '390x844')
      await large(narrow, '390x844')

      /** The sheet's motions and the chips', on film, unsampled. */
      const film = async (b: Browser, file: string): Promise<void> => {
        await open(b, '/test-devices')
        await settledPage(b)
        const pause = async (ms = 900): Promise<void> =>
          await new Promise((resolve) => setTimeout(resolve, ms))
        const step = async (css: string): Promise<void> => {
          await click(b, css)
          await pause()
        }
        await filmed(b, file, async () => {
          await pause(600)
          await b.script(
            `const funnel = document.querySelector('${FUNNEL}'); funnel.focus(); funnel.click()`,
          )
          await pause(1200)
          for (const name of ['Free', 'node-b', 'node-c']) {
            await choice(b, name)
            await pause()
          }
          await step('dialog[open] button[type="submit"]')
          await pause(400)
          await removeChip(b, 'node node-c')
          await pause()
          // On a phone this one empties a line.
          await removeChip(b, 'lease')
          await pause()
          await removeChip(b, 'all')
          await pause()
        })
      }
      await film(wide, 'devices-filter-motion-1440.mp4')
      await film(narrow, 'devices-filter-motion-390.mp4')

      // Reduce Motion: the same steps, the same ends.
      for (const [b, size] of [
        [wide, '1440x900, Reduce Motion'],
        [narrow, '390x844, Reduce Motion'],
      ] as const) {
        await b.command('setDeviceEmulation', {
          mediaFeatures: { 'prefers-reduced-motion': 'reduce' },
        })
        await draft(b, size, true)
        await show(b)
        await closed(b)
        await shows(b, '4 of 12 devices', MATCHING, [
          'node-b',
          'node-c',
          'Free',
        ])
        await at(b, APPLIED)
        await badge(b, 3)
        await b.script(
          "window.faded = []; document.querySelector('.m-testdevices__chips').addEventListener('animationstart', (event) => { if (event.target.dataset.ghost != null) window.faded.push(event.animationName) })",
        )
        await watch(
          b,
          `${size}: the chip node-c is removed`,
          removed,
          {},
          async () => await removeChip(b, 'node node-c'),
          CLICK,
        )
        assert.equal(await value(b, 'window.faded.join()'), 'm-fade-out')
      }
    } finally {
      for (const page of pages) await page.close()
      await suite.cluster.close()
    }
  })
})
