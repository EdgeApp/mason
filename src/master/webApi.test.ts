import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync } from 'node:fs'
import path from 'node:path'
import { after, before, describe, it } from 'mocha'
import { pinnedFetch } from '../node/pinnedFetch.js'
import type { RunningNode } from '../node/serve.js'
import {
  asNodeInfo,
  asSessionInfo,
  type NodeInfo,
} from '../shared/api/index.js'
import { permissions, roles, type Role } from '../shared/permissions.js'
import { cluster, type Cluster } from '../test/cluster.js'
import { proofLog } from '../test/proofLog.js'
import { repository, version } from '../version.js'
import { CLI_VERSION_HEADER, oldestCliVersion } from '../shared/cliVersion.js'
import { controlRequest } from '../node/control.js'
import { asKeyPermissions, asApiKey } from '../shared/api/settings.js'
import type { MeshStatus } from '../shared/api/mesh.js'
import { policy, permissionsOf } from './permissions.js'
import { localOperator, rank } from './roles.js'
import { masterNodeInfo } from './web.js'

const root = (): string =>
  mkdtempSync(path.join(realpathSync(process.env.MASON_TEST_ROOT!), 'webapi-'))

interface Reply {
  status: number
  // API responses are read field by field in assertions.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  json: any
  text: string
}

/** A request to a node's web listener, logged to the proof log. */
async function request(
  node: RunningNode,
  method: string,
  route: string,
  headers: Record<string, string> = {},
): Promise<Reply> {
  const response = await pinnedFetch(
    node.web!.url.replace(/\/\/[^:]+:/, '//127.0.0.1:') + route,
    { method, headers },
    node.web!.certificate?.pin,
  )
  const text = await response.text()
  let json: unknown
  try {
    json = JSON.parse(text)
  } catch {
    json = undefined
  }
  proofLog(`${method} ${route}`, `${response.status} ${text}`)
  return { status: response.status, json, text }
}

describe('Master web API: node and session', function () {
  this.timeout(120_000)
  let c: Cluster
  before(async () => {
    c = await cluster(root(), { master: { testEndpoints: true } })
  })
  after(async () => {
    await c?.close()
  })
  const master = (): NonNullable<RunningNode['master']> => c.master.master!

  it('the shared permission names are exactly the policy table’s, and each role holds those at or below it', () => {
    assert.deepEqual(Object.keys(policy).sort(), [...permissions].sort())
    for (const role of roles)
      assert.deepEqual(
        permissionsOf(role),
        permissions.filter((name) => rank(role) >= rank(policy[name])),
      )
    assert.deepEqual(permissionsOf('tester'), [
      'builds.read',
      'devices.register',
      'testDevices.read',
    ])
    assert.deepEqual(permissionsOf('admin'), [...permissions])
  })

  it('GET /api/v2/keys/permissions offers each role’s permissions cut to the caller’s own; a tester may not ask', async () => {
    const token = (role: Role): string =>
      master().keys.create(localOperator, { role, name: `offer ${role}` }).token
    const manager = await request(c.master, 'GET', '/api/v2/keys/permissions', {
      authorization: `Bearer ${token('manager')}`,
    })
    assert.equal(manager.status, 200, manager.text)
    const offer = asKeyPermissions(manager.json)
    assert.deepEqual(offer.roles.manager, permissionsOf('manager'))
    assert.deepEqual(offer.roles.admin, permissionsOf('manager'))
    assert.deepEqual(offer.roles.tester, permissionsOf('tester'))
    assert(!offer.roles.admin.includes('testDevices.shell'))
    assert.equal(
      offer.areas.find((area) => area.area === 'testDevices')?.label,
      'Test devices',
    )
    // A listed key is offered only its list.
    const listed = master().keys.create(localOperator, {
      role: 'developer',
      permissions: ['keys.create', 'testDevices.read'],
    }).token
    const narrow = await request(c.master, 'GET', '/api/v2/keys/permissions', {
      authorization: `Bearer ${listed}`,
    })
    assert.deepEqual(asKeyPermissions(narrow.json).roles.developer, [
      'keys.create',
      'testDevices.read',
    ])
    assert.deepEqual(asKeyPermissions(narrow.json).roles.tester, [
      'testDevices.read',
    ])
    const tester = await request(c.master, 'GET', '/api/v2/keys/permissions', {
      authorization: `Bearer ${token('tester')}`,
    })
    assert.equal(tester.status, 403, tester.text)
  })

  it('creates a key with a permission list over HTTPS and the control socket, and lists it', async () => {
    const admin = master().keys.create(localOperator, { role: 'admin' }).token
    const created = await pinnedFetch(
      c.master.web!.url.replace(/\/\/[^:]+:/, '//127.0.0.1:') + '/api/v2/keys',
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${admin}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          role: 'developer',
          name: 'listed over https',
          permissions: ['testDevices.lease', 'testDevices.read'],
        }),
      },
      c.master.web!.certificate?.pin,
    )
    assert.equal(created.status, 201)
    const key = asApiKey(await created.json())
    assert.deepEqual(key.permissions, ['testDevices.read', 'testDevices.lease'])
    const made = asApiKey(
      await controlRequest(c.master.dir, 'keys.create', {
        role: 'tester',
        name: 'listed over the socket',
        permissions: ['testDevices.read'],
      }),
    )
    assert.deepEqual(made.permissions, ['testDevices.read'])
    const listed = await request(c.master, 'GET', '/api/v2/keys', {
      authorization: `Bearer ${admin}`,
    })
    const byId = new Map(
      (listed.json as unknown[]).map((entry) => {
        const each = asApiKey(entry)
        return [each.id, each]
      }),
    )
    assert.deepEqual(byId.get(key.id)!.permissions, [
      'testDevices.read',
      'testDevices.lease',
    ])
    assert.deepEqual(byId.get(made.id)!.permissions, ['testDevices.read'])
    const refused = await controlRequest(c.master.dir, 'keys.create', {
      role: 'tester',
      permissions: ['testDevices.lease'],
    }).then(
      () => undefined,
      (error: Error) => error.message,
    )
    assert.match(refused!, /The tester role cannot use testDevices\.lease/)
  })

  it('GET /api/v2/mesh shows the CA, the members and the revoked serials to nodes.read, never a key; a tester gets 403', async () => {
    const admin = master().keys.create(localOperator, { role: 'admin' }).token
    const tester = master().keys.create(localOperator, { role: 'tester' }).token
    const shown = await request(c.master, 'GET', '/api/v2/mesh', {
      authorization: `Bearer ${admin}`,
    })
    assert.equal(shown.status, 200, shown.text)
    const status = shown.json as MeshStatus
    assert.match(status.ca!.fingerprint, /^sha256:[0-9a-f]{64}$/)
    assert.equal(status.members[0]!.role, 'master')
    assert.equal(status.members[0]!.name, status.ca!.masterName)
    assert.deepEqual(status.revoked, [])
    assert(!shown.text.includes('PRIVATE KEY'))
    assert(!shown.text.includes('private_key'))
    assert(!shown.text.includes('privateKey'))
    // The control socket answers the same.
    const control = (await controlRequest(
      c.master.dir,
      'mesh.status',
      {},
    )) as MeshStatus
    assert.equal(control.ca!.fingerprint, status.ca!.fingerprint)
    const refused = await request(c.master, 'GET', '/api/v2/mesh', {
      authorization: `Bearer ${tester}`,
    })
    assert.equal(refused.status, 403, refused.text)
  })

  it('GET /api/v2/node answers without a session: role, version, sign-in, state and test endpoints', async () => {
    const plain = await request(c.master, 'GET', '/api/v2/node')
    assert.equal(plain.status, 200, plain.text)
    const info: NodeInfo = asNodeInfo(plain.json)
    assert.deepEqual(plain.json, {
      role: 'master',
      version,
      setupNeeded: false,
      signIn: { password: true, providers: [] },
      state: 'ok',
      testEndpoints: true,
      ...(repository == null ? {} : { release: { repository, version } }),
      cli: { oldest: oldestCliVersion(version) },
    })
    assert.equal(info.masterOrigin, undefined)
    // The origins and the offered methods follow the settings.
    await master().settings.set(localOperator, 'master', {
      origin: 'https://mason.example.test',
    })
    await master().settings.set(localOperator, 'host', {
      origin: 'https://builds.example.test',
    })
    await master().settings.set(localOperator, 'signIn', {
      methods: [
        {
          id: 'google',
          name: 'Google',
          type: 'oidc',
          issuer: 'https://accounts.example.test',
          clientId: 'mason',
          clientSecret: 'never-shown',
        },
        {
          id: 'off',
          name: 'Off',
          type: 'oidc',
          issuer: 'https://accounts.example.test',
          clientId: 'mason',
          clientSecret: 'never-shown',
          enabled: false,
        },
      ],
    })
    const set = await request(c.master, 'GET', '/api/v2/node')
    assert.equal(set.json.masterOrigin, 'https://mason.example.test')
    assert.equal(set.json.hostOrigin, 'https://builds.example.test')
    assert.deepEqual(set.json.signIn, {
      password: true,
      providers: [{ id: 'google', name: 'Google' }],
    })
    assert.doesNotMatch(set.text, /never-shown/)
    // A master with no account yet asks for setup.
    assert.equal(
      masterNodeInfo({
        role: 'master',
        testEndpoints: false,
        configured: () => false,
        master: master(),
      }).setupNeeded,
      true,
    )
  })

  it('GET /api/v2/session names the permissions each role holds and the person’s emails', async () => {
    for (const role of roles) {
      const person = await master().people.create(localOperator, {
        name: `Session ${role}`,
        role,
        emails: [`${role}@example.com`, `${role}.second@example.com`],
      })
      const { token } = master().auth.start(person.id, '127.0.0.1')
      const reply = await request(c.master, 'GET', '/api/v2/session', {
        cookie: `__Host-mason-master=${token}`,
      })
      assert.equal(reply.status, 200, reply.text)
      const session = asSessionInfo(reply.json)
      assert.equal(session.accountId, person.id)
      assert.equal(session.role, role)
      assert.match(session.csrf, /^[A-Za-z0-9_-]{43}$/)
      assert.deepEqual(session.permissions, permissionsOf(role as Role))
      assert.deepEqual(session.emails, [
        { email: `${role}@example.com`, confirmed: true },
        { email: `${role}.second@example.com`, confirmed: true },
      ])
      assert.deepEqual(Object.keys(reply.json).sort(), [
        'accountId',
        'csrf',
        'emails',
        'name',
        'permissions',
        'role',
      ])
    }
  })

  it('GET /api/v2/session is a browser session’s only: an API key is not one', async () => {
    const key = master().keys.create(localOperator, {
      role: 'manager',
      name: 'session probe',
    }).token
    const reply = await request(c.master, 'GET', '/api/v2/session', {
      authorization: `Bearer ${key}`,
    })
    assert.equal(reply.status, 401)
    assert.deepEqual(reply.json, { error: 'Not signed in' })
  })

  it('M3 refuses an older or other-major mason CLI with 426, and leaves every other caller and GET /api/v2/node alone', async () => {
    const oldest = oldestCliVersion(version)
    const [major, minor] = oldest.split('.').map(Number) as [number, number]
    const key = master().keys.create(localOperator, {
      role: 'developer',
      name: 'gate probe',
    }).token
    const keys = (cli?: string): Promise<Reply> =>
      request(c.master, 'GET', '/api/v2/projects', {
        authorization: `Bearer ${key}`,
        ...(cli == null ? {} : { [CLI_VERSION_HEADER]: cli }),
      })
    // No header: not a CLI's request, unchanged.
    assert.equal((await keys()).status, 200)
    // The oldest accepted, its prereleases, and anything newer of the major.
    for (const cli of [oldest, `${oldest}-dev.1`, version, `${major}.99.0`])
      assert.equal((await keys(cli)).status, 200, cli)
    const older = minor === 0 ? undefined : `${major}.${minor - 1}.9`
    if (older != null) {
      const refused = await keys(older)
      assert.equal(refused.status, 426)
      assert.deepEqual(refused.json, {
        error: `This mason CLI (${older}) is older than the oldest master ${version} accepts (${oldest}). Run \`mason update\`.`,
        oldest,
        version,
      })
    }
    const other = await keys(`${major + 1}.0.0`)
    assert.equal(other.status, 426)
    assert.equal(
      other.json.error,
      `This mason CLI (${major + 1}.0.0) speaks Mason ${major + 1}; this master runs ${version}. Run \`mason update\`.`,
    )
    for (const bad of ['banana', '1.2', `${version}.1`, '1'.repeat(65)]) {
      const refused = await keys(bad)
      assert.equal(refused.status, 426, bad)
      assert.match(refused.json.error, /not a semver version.*mason update/)
      assert.equal(refused.json.oldest, oldest)
    }
    // Every /api/ route, signed in or not; never the node's own description.
    assert.equal(
      (
        await request(c.master, 'GET', '/api/v2/session', {
          [CLI_VERSION_HEADER]: '0.0.1',
        })
      ).status,
      426,
    )
    const node = await request(c.master, 'GET', '/api/v2/node', {
      [CLI_VERSION_HEADER]: '0.0.1',
    })
    assert.equal(node.status, 200)
    assert.equal(asNodeInfo(node.json).cli?.oldest, oldest)
    // A page is not the API.
    assert.notEqual(
      (
        await request(c.master, 'GET', '/sign-in', {
          [CLI_VERSION_HEADER]: '0.0.1',
        })
      ).status,
      426,
    )
  })
})

describe('Master web API: the logShipping area', function () {
  this.timeout(120_000)
  let c: Cluster
  before(async () => {
    c = await cluster(root())
  })
  after(async () => {
    await c?.close()
  })

  it('a manager reads it and is refused a write; an administrator writes it; the password reads as {set: true}; provisioned is refused over HTTP and the control socket', async () => {
    const master = c.master.master!
    const token = (role: Role): string =>
      master.keys.create(localOperator, { role, name: `logShipping ${role}` })
        .token
    const auth = (role: Role): Record<string, string> => ({
      authorization: `Bearer ${token(role)}`,
    })
    const read = await request(
      c.master,
      'GET',
      '/api/v2/settings/logShipping',
      auth('manager'),
    )
    assert.equal(read.status, 200, read.text)
    assert.equal(read.json.store, 'local')
    assert.deepEqual(read.json.password, { set: false })
    const refused = await c.api(
      'PUT',
      '/api/v2/settings/logShipping',
      { retentionDays: 40 },
      token('manager'),
    )
    assert.equal(refused.status, 403, refused.text)
    const admin = token('admin')
    const written = await c.api(
      'PUT',
      '/api/v2/settings/logShipping',
      {
        url: 'https://opensearch.example.test:9200',
        username: 'mason',
        password: 'pw-logshipping-route',
        retentionDays: 40,
      },
      admin,
    )
    assert.equal(written.status, 200, written.text)
    assert.deepEqual(written.json.password, { set: true })
    assert(!written.text.includes('pw-logshipping-route'))
    const again = await request(
      c.master,
      'GET',
      '/api/v2/settings/logShipping',
      { authorization: `Bearer ${admin}` },
    )
    assert(!again.text.includes('pw-logshipping-route'))
    assert.equal(again.json.retentionDays, 40)
    const short = await c.api(
      'PUT',
      '/api/v2/settings/logShipping',
      { retentionDays: 20 },
      admin,
    )
    assert.equal(short.status, 400, short.text)
    assert.match(
      short.json.error,
      /retentionDays is a whole number from 30 to 365/,
    )
    const provisioned = await c.api(
      'PUT',
      '/api/v2/settings/logShipping',
      { provisioned: null },
      admin,
    )
    assert.equal(provisioned.status, 400, provisioned.text)
    assert.match(provisioned.json.error, /set by Create on DigitalOcean/)
    await assert.rejects(
      controlRequest(c.master.dir, 'settings.set', {
        area: 'logShipping',
        value: {
          provisioned: {
            account: 'do',
            databaseId: 'x',
            name: 'mason-logs-x',
            region: 'nyc3',
            size: 's',
            version: '2',
            state: 'online',
            createdAt: 1,
          },
        },
      }),
      /set by Create on DigitalOcean/,
    )
    await controlRequest(c.master.dir, 'settings.set', {
      area: 'logShipping',
      value: { retentionDays: 50 },
    })
    assert.equal(master.settings.value('logShipping')!.retentionDays, 50)
    assert.equal(
      master.settings.value('logShipping')!.url,
      'https://opensearch.example.test:9200',
    )
  })
})
