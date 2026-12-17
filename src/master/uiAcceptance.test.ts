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
import { createHash, X509Certificate } from 'node:crypto'
import {
  appendFileSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { after, before, describe, it } from 'mocha'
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
import { FakeCloud } from '../test/fakeCloud.js'
import { fakeEngineBinary, setFakeBrowsers } from '../test/fakeEngine.js'
import {
  connectMason,
  type MasonDaemon as Daemon,
} from '../test/masonBrowser.js'
import type { NodeRecord } from './nodes.js'
import { localOperator } from './roles.js'

// Replies are read field by field.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any
const sha = (data: Buffer): string =>
  createHash('sha256').update(data).digest('hex')
const quote = (value: string): string =>
  "'" + value.replaceAll("'", "'\\''") + "'"
/** A certificate's public key pin, as Chrome's SPKI list takes it. */
const spki = (cert: Buffer): string =>
  createHash('sha256')
    .update(
      new X509Certificate(cert).publicKey.export({
        type: 'spki',
        format: 'der',
      }),
    )
    .digest('base64')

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
  const origin = (node: RunningNode): string =>
    node.web!.url.replace(/\/\/[^:]+:/, '//127.0.0.1:')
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

  /**
   * Writes the browser wrapper: Chrome trusting the suite's master's and
   * host's certificates, the identity fixture's, and each given node's (a
   * case's own cluster serves its own identity certificates). Each attach
   * starts a fresh Chrome from it, so it applies from the next one.
   */
  const trust = (...nodes: RunningNode[]): void => {
    const pins = [
      ...[c.master, host, ...nodes].map((node) =>
        node.web!.certificate!.pin.replace(/^sha256\/\//, ''),
      ),
      spki(identity.certificate),
    ].join(',')
    writeFileSync(
      wrapper,
      `#!/bin/sh\nexec ${quote(browserBin!)} --host-resolver-rules=${quote('MAP identity.example.test 127.0.0.1')} --ignore-certificate-errors-spki-list=${quote(pins)} "$@"\n`,
      { mode: 0o700 },
    )
  }

  /** A fresh Chrome (its own profile) at a window size, on a node's origin. */
  const browser = async (
    name: string,
    node: RunningNode,
    windowSize: string,
  ): Promise<{
    open: (suffix: string) => Promise<void>
    visible: (text: string) => Promise<void>
    gone: (text: string) => Promise<void>
    tap: (css: string) => Promise<void>
    type: (css: string, text: string) => Promise<void>
    script: (script: string) => Promise<unknown>
    command: (name: string, value?: unknown) => Promise<unknown>
    shot: (file: string) => Promise<void>
    close: () => Promise<void>
  }> => {
    const base = origin(node)
    const device = await daemon.attach({
      device: name,
      platform: 'web',
      url: base,
      extra: { browser: wrapper, windowSize },
      artifacts: 'none',
      commandTimeout: 30000,
      // Mason writes reports here; the artifacts directory holds only proof.
      outputDir: path.join(realpathSync(parent!), 'mason-output'),
    })
    const retry = async (step: () => Promise<unknown>): Promise<void> => {
      try {
        await step()
      } catch (error) {
        // A navigation can land mid-command; the page is asked once more.
        if (!/navigated|execution context|find context/i.test(String(error)))
          throw error
        await step()
      }
    }
    return {
      open: async (suffix): Promise<void> => {
        await device.command('openBrowser', { url: base + suffix })
      },
      visible: async (text): Promise<void> =>
        await retry(
          async () =>
            await device.command('assertVisible', { text, timeout: 30000 }),
        ),
      gone: async (text): Promise<void> =>
        await retry(
          async () =>
            await device.command('assertNotVisible', { text, timeout: 30000 }),
        ),
      tap: async (css): Promise<void> =>
        await retry(async () => await device.command('tapOn', { css })),
      type: async (css, text): Promise<void> => {
        await device.command('tapOn', { css })
        await device.command('inputText', { text })
      },
      script: async (script): Promise<unknown> =>
        await device.command('evalBrowserScript', { script }),
      command: async (command, value): Promise<unknown> =>
        await device.command(command, value),
      shot: async (file): Promise<void> => {
        // Let fonts and layout settle before the capture.
        await new Promise((resolve) => setTimeout(resolve, 500))
        writeFileSync(path.join(artifacts!, file), await device.screenshot())
      },
      close: async (): Promise<void> => {
        // Detach only: the daemon is shared by every scenario here.
        await daemon.detach(name).catch(() => undefined)
      },
    }
  }
  type Browser = Awaited<ReturnType<typeof browser>>
  /** Runs a check in the page until it stops throwing, for up to 20 seconds. */
  const settled = async (b: Browser, check: string): Promise<void> => {
    const deadline = Date.now() + 20_000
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
  /** The master's sign-in form, by username or email. */
  const masterSignIn = async (
    b: Browser,
    identifier: string,
    password: string,
  ): Promise<void> => {
    await b.open('/sign-in')
    await b.visible('^Sign in$')
    await b.type('#sign-in-username', identifier)
    await b.type('#sign-in-password', password)
    await b.tap('form[name="sign-in"] button[type="submit"]')
  }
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
        `document.querySelector('${edit}') != null`,
        'the edit block',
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
      const saved = c.master.master!.people.get(localOperator, people.nora!)
      assert.equal(saved.name, 'Nora Renamed')
      assert.equal(saved.role, 'developer')
      assert.deepEqual(saved.emails, [
        { email: 'nora2@example.test', confirmed: true },
      ])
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
        `document.querySelector('${edit}') != null`,
        'the edit block',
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
      const alphaRow = `#project-fixture li.m-approw:has(a[href="${alphaPage}"])`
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

  /** A value the page computes, read back through the driver as text. */
  const value = async (b: Browser, expression: string): Promise<string> =>
    String(
      ((await b.script(`return String(${expression})`)) as { data?: unknown })
        ?.data ?? '',
    )

  /** Sets a React-controlled field's value as typing would (a select's too). */
  const fill = async (b: Browser, css: string, text: string): Promise<void> => {
    await b.script(
      `const e = document.querySelector(${JSON.stringify(css)}); Object.getOwnPropertyDescriptor(Object.getPrototypeOf(e), 'value').set.call(e, ${JSON.stringify(text)}); e.dispatchEvent(new Event(e.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }))`,
    )
  }
  /** Presses the button whose words are `text` (its icon's glyph aside), inside `scope` (the page by default). */
  const press = async (
    b: Browser,
    text: string,
    scope = 'document',
  ): Promise<void> => {
    await b.script(
      `const button = [...${scope === 'document' ? 'document' : `document.querySelector(${JSON.stringify(scope)})`}.querySelectorAll('button, [role=menuitem]')].find((e) => e.textContent.replace(/[\\uE000-\\uF8FF]/g, '').trim() === ${JSON.stringify(text)} && !e.disabled); if (button == null) throw new Error('No button ' + ${JSON.stringify(text)}); button.click()`,
    )
  }
  /** Waits until the page's expression is true, or fails saying what did not happen. */
  const holds = async (
    b: Browser,
    expression: string,
    what: string,
  ): Promise<void> => {
    const deadline = Date.now() + 30_000
    for (;;) {
      const done = await value(b, `Boolean(${expression})`).catch(() => '')
      if (done === 'true') return
      if (Date.now() > deadline) throw new Error(`Timed out: ${what}`)
      await new Promise((resolve) => setTimeout(resolve, 250))
    }
  }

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

  it('N4 an administrator requests a run from the run page’s sheet, follows it live to its approval, approves it, and cancels another after the confirm', async () => {
    const master = c.master.master!
    const log = 'run-actions.log'
    writeFileSync(path.join(artifacts!, log), '')
    const note = (line: string): void =>
      appendFileSync(path.join(artifacts!, log), `${line}\n`)
    const b = await browser('mason-n4', c.master, '1440x900')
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
      await b.script(
        "const s = document.querySelector('form[name=\"request-run\"] select[name=\"workflow\"]'); if (![...s.options].some((o) => o.value === 'release')) throw new Error('The workflows are ' + [...s.options].map((o) => o.value)); Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(s, 'release'); s.dispatchEvent(new Event('change', { bubbles: true }))",
      )
      await holds(
        b,
        "document.body.textContent.includes('Parameters of release')",
        'the release’s parameters',
      )
      await b.shot('request-run-sheet.png')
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
      note(
        `$ Request run: master, release, channel testers\n  → /runs/${id} (Run ${job.number})`,
      )
      // Followed live to its approval: the status, the bubble, the box.
      await holds(
        b,
        "['running', 'awaiting_approval'].includes(document.querySelector('[data-run-status]')?.dataset.runStatus) && document.querySelector('.m-gbubble[data-stage=\"approve\"]')?.dataset.status === 'awaiting_approval' && document.querySelector('[data-approval=\"approve\"]') != null && window.__n4 === true",
        'the approval, live',
      )
      note(
        `  live: status ${await status()}, approve awaiting_approval, no reload`,
      )
      await b.type('[data-approval="approve"] input', 'First release')
      await b.shot('run-approve.png')
      await b.tap('[data-approval="approve"] .m-btn--primary')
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
    } finally {
      await b.close()
    }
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
      await tester.visible('No shared devices')
      await holds(
        tester,
        'document.querySelector(\'nav[aria-label="Test devices"]\') == null && document.querySelector(\'[data-device^="n8-1@"]\') == null',
        'Devices only, without n8-1',
      )
      note('tester: Devices only; n8-1 not listed before sharing')
      // A tester asking for Nodes gets Devices.
      await tester.open('/test-devices?tab=nodes')
      await tester.visible('No shared devices')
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
        "document.querySelector('.m-list__row button') != null",
        'the master’s Edit',
      )
      await manager.tap('.m-list__row button')
      await manager.visible('Found on')
      await holds(
        manager,
        'document.querySelector(\'button[aria-label^="Share n8-1"]\') != null && document.querySelector(\'button[aria-label^="Share n8-2"]\') != null',
        'n8-1 and n8-2 found',
      )
      await manager.tap('button[aria-label^="Share n8-1"]')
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
   * Samples every painted frame for `ms`: each named expression, a number
   * (a height or a top in px), into `window.masonN14`.
   */
  const sampleFrames = (reads: Record<string, string>, ms: number): string => `
    const t0 = performance.now()
    const state = { list: [], done: false }
    window.masonN14 = state
    const read = () => {
      const frame = { t: Math.round(performance.now() - t0) }
      ${Object.entries(reads)
        .map(
          ([name, expression]) =>
            `try { frame[${JSON.stringify(name)}] = Math.round((${expression}) * 10) / 10 } catch { frame[${JSON.stringify(name)}] = -1 }`,
        )
        .join('\n      ')}
      state.list.push(frame)
      if (performance.now() - t0 < ${ms}) next()
      else state.done = true
    }
    // Read after each frame is painted, once Resize's observer has run.
    const next = () => requestAnimationFrame(() => setTimeout(read, 0))
    next()
  `
  type N14Frame = Record<string, number>
  /** The frames strictly between a series' first and last value: it moved over several frames, never in one. */
  const movesSmoothly = (
    frames: N14Frame[],
    key: string,
  ): { from: number; to: number; between: number; largest: number } => {
    const series = frames.map((frame) => frame[key]!)
    const from = series[0]!
    const to = series.at(-1)!
    const low = Math.min(from, to)
    const high = Math.max(from, to)
    const between = series.filter(
      (value) => value > low + 0.5 && value < high - 0.5,
    ).length
    const largest = Math.max(
      0,
      ...series.slice(1).map((value, n) => Math.abs(value - series[n]!)),
    )
    assert(high - low > 4, `${key} moves: ${from} → ${to}`)
    assert(
      between >= 2,
      `${key}: only ${between} frames in between: ${series.join(' ')}`,
    )
    assert(
      largest < (high - low) * 0.8,
      `${key} moves in one step: ${series.join(' ')}`,
    )
    return { from, to, between, largest }
  }
  const frameLog = (
    title: string,
    frames: N14Frame[],
    summary: string[],
  ): string[] => {
    const keys = Object.keys(frames[0]!)
    return [
      `# ${title}, ${frames.length} frames`,
      keys.join('\t'),
      ...frames.map((frame) => keys.map((key) => frame[key]).join('\t')),
      ...summary,
      '',
    ]
  }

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
    const b = await browser('mason-n14', c.master, '1440x1150')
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
        `[...document.querySelectorAll('${sheet} input')].some((e) => e.value === 'on-prem') && [...document.querySelectorAll('${sheet} input')].some((e) => e.value === 'builder, setup')`,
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
      await b.script(sampleFrames(reads, 1200))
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
      await b.script(sampleFrames(reads, 1200))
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
          const m = movesSmoothly(frames, name)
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
        `[...document.querySelectorAll('${sheet} input')].some((e) => e.value === 'on-prem') && [...document.querySelectorAll('${sheet} input')].some((e) => e.value === 'builder, setup')`,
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
      await b.open('/nodes')
      await b.visible('^Nodes$')
      await press(b, 'Add a pool on DigitalOcean')
      await b.visible('^Add a pool on DigitalOcean$')
      await holds(
        b,
        "document.querySelector('.m-largesheet')?.textContent.includes('Reading the regions')",
        'the text fields while the catalog is held',
      )
      await new Promise((resolve) => setTimeout(resolve, 600))
      const machineResize = `[...document.querySelectorAll('.m-resize')].find((e) => e.querySelector(':scope > .m-formsection > legend')?.textContent === 'Machine')`
      const poolReads = {
        machine: `${machineResize}.getBoundingClientRect().height`,
        capacity: `[...document.querySelectorAll('.m-formsection')].find((e) => e.querySelector('legend')?.textContent === 'Capacity and retirement').getBoundingClientRect().top`,
      }
      await b.script(sampleFrames(poolReads, 1500))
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
            const m = movesSmoothly(poolFrames, name)
            return `${name}: ${m.from} → ${m.to} px, ${m.between} frames strictly between, largest step ${m.largest.toFixed(1)} px`
          }),
        ),
      )
      await holds(
        b,
        `[...document.querySelectorAll('.m-largesheet input')].some((e) => e.value === 'cloud') && [...document.querySelectorAll('.m-largesheet input')].some((e) => e.value === 'builder') && document.querySelector('.m-largesheet').textContent.includes('A node or pool labelled builder takes builds; one labelled setup runs setup.') && !document.querySelector('.m-largesheet').textContent.includes('Could not list')`,
        'Type cloud, Labels builder, the help naming both, no warning',
      )
      await new Promise((resolve) => setTimeout(resolve, 400))
      await b.shot('pool-sheet-after.png')
      await press(b, 'Cancel', '.m-largesheet')
      await b.gone('^Add a pool on DigitalOcean$')
      // The permanent node sheet on do-node, its first read held.
      shutCatalog()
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
      await b.script(sampleFrames(nodeReads, 1500))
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
            const m = movesSmoothly(nodeFrames, name)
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
        "document.querySelector('.m-formsheet select') != null && [...document.querySelectorAll('.m-formsheet input')].some((e) => e.value === 'cloud') && [...document.querySelectorAll('.m-formsheet input')].some((e) => e.value === 'builder')",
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
    assert(between.length >= 3, `only ${between.length} frames in between`)
    assert(
      Math.max(...steps) < (to - from) * 0.8,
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
  it('N10 Settings → Browsers: a manager reads each node’s probe, offers GPU ×2 on the worker and it reaches its config.json; a lost GPU shows withdrawn with its count kept; a tester has no Browsers card', async () => {
    const n10 = await cluster(path.join(root, 'n10'), {
      engine: { binary: fakeEngineBinary(path.join(root, 'n10-bin')) },
      workers: [{ name: 'studio' }],
    })
    const log = 'settings-browsers-n10.log'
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
      const manager = await browser('mason-n10-mona', n10.master, '1440x1000')
      pages.push(manager)
      await masterSignIn(manager, 'mona', PASSWORDS.mona!)
      await holds(manager, "location.pathname !== '/sign-in'", 'signed in')
      await manager.open('/settings')
      const block = (name: string): string =>
        `document.querySelector('#browsers section[aria-label=${JSON.stringify(name)}]')`
      const words = (css: string): string =>
        `[...document.querySelectorAll(${JSON.stringify(css)})].map((e) => e.textContent.replace(/[-]/g, '').trim())`
      await holds(
        manager,
        `${block('studio')}?.textContent.includes('This node offers 0 browsers') && ${block('linux')}?.textContent.includes('This node offers')`,
        'the worker’s and the host’s blocks',
      )
      await holds(
        manager,
        `JSON.stringify(${words('#browsers section[aria-label="studio"] .m-chip:not(.m-chip--mono)')}) === '["GPU","Video decode","HEVC"]'`,
        'the worker’s three capability chips',
      )
      await holds(
        manager,
        `JSON.stringify(${words('#browsers section[aria-label="linux"] .m-chip:not(.m-chip--mono)')}) === '["No GPU"]'`,
        'the host’s No GPU chip',
      )
      await press(manager, 'Edit', '#browsers section[aria-label="linux"]')
      await holds(
        manager,
        `JSON.stringify(${words('#browsers section[aria-label="linux"] .m-list__title')}) === '["Generic"]'`,
        'only Generic offered on the host',
      )
      await press(manager, 'Cancel', '#browsers section[aria-label="linux"]')
      note(
        'the worker shows GPU, Video decode and HEVC; the host No GPU, only Generic offered',
      )
      // GPU ×2 on the worker.
      await press(manager, 'Edit', '#browsers section[aria-label="studio"]')
      // The GPU row (Generic is first): + twice from 0.
      for (let i = 0; i < 2; i += 1)
        await manager.script(
          `document.querySelector('#browsers section[aria-label="studio"] li:nth-child(2) button[aria-label="More browsers"]').click()`,
        )
      await holds(
        manager,
        `${block('studio')}.textContent.includes('Total: 2 browsers')`,
        'Total: 2 browsers',
      )
      await press(manager, 'Save', '#browsers section[aria-label="studio"]')
      await manager.visible('Browsers saved')
      const config = path.join(home('studio'), 'config.json')
      const pushed = await n10.until(
        () => {
          if (!existsSync(config)) return undefined
          const browsers = (
            JSON.parse(readFileSync(config, 'utf8')) as {
              browsers?: Record<string, number>
            }
          ).browsers
          return browsers?.gpu === 2 ? browsers : undefined
        },
        20_000,
        'GPU ×2 in the worker’s config.json',
      )
      note(`studio config.json browsers: ${JSON.stringify(pushed)}`)
      await holds(
        manager,
        `${block('studio')}.textContent.includes('GPU: 2 browsers') && ${block('studio')}.textContent.includes('This node offers 2 browsers')`,
        'the read view says GPU: 2 browsers',
      )
      // The worker's browser loses its GPU.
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
      await manager.open('/settings')
      const notice =
        'GPU: 2 browsers withdrawn — GPU is no longer detected. The count is kept.'
      await holds(
        manager,
        `${block('studio')}?.querySelector('.m-settings__notice')?.textContent.includes(${JSON.stringify(notice)}) && ${block('studio')}.textContent.includes('This node offers 0 browsers')`,
        'the withdrawn notice',
      )
      await manager.script(
        "document.getElementById('browsers').scrollIntoView({ block: 'start' })",
      )
      await manager.shot('settings-browsers-withdrawn.png')
      const stored = master.nodeDevices.browsersView(studio).sets.gpu
      assert.equal(stored, 2)
      note(
        `withdrawn on the page: ${notice} (stored ${JSON.stringify(stored)})`,
      )
      // A tester has no Browsers card.
      const tester = await browser('mason-n10-tess', n10.master, '1280x860')
      pages.push(tester)
      await masterSignIn(tester, 'tess', PASSWORDS.tess!)
      await holds(tester, "location.pathname !== '/sign-in'", 'signed in')
      await tester.open('/settings')
      await new Promise((resolve) => setTimeout(resolve, 2000))
      await holds(
        tester,
        "document.getElementById('browsers') == null && ![...document.querySelectorAll('nav[aria-label=\"Settings sections\"] a')].some((a) => a.textContent === 'Browsers')",
        'no Browsers card for a tester',
      )
      note('tester: no Browsers card')
    } finally {
      for (const page of pages) await page.close()
      await n10.close()
    }
  })
})
