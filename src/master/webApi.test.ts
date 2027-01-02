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
import {
  permissions,
  roles,
  type Permission,
  type Role,
} from '../shared/permissions.js'
import { cluster, type Cluster } from '../test/cluster.js'
import { insertMachine } from '../test/addressRig.js'
import { proofLog } from '../test/proofLog.js'
import { repository, version } from '../version.js'
import { CLI_VERSION_HEADER, oldestCliVersion } from '../shared/cliVersion.js'
import { controlRequest } from '../node/control.js'
import { asKeyPermissions, asApiKey } from '../shared/api/settings.js'
import type { MeshStatus } from '../shared/api/mesh.js'
import { policy, permissionsOf } from './permissions.js'
import { localOperator, rank } from './roles.js'
import { masterNodeInfo } from './web.js'
import { feedSessions } from '../test/sshSessionFeeder.js'
import type {
  DeviceCommandRecord,
  SshSessionRecord,
  SystemLogLine,
} from '../shared/api/logs.js'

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
    const tester = master().keys.create(localOperator, {
      role: 'tester',
    }).token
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

  it('U4.11 GET /api/v2/mesh members carry via: relay for a node paired at machine:<id>, with no address', async () => {
    const admin = master().keys.create(localOperator, { role: 'admin' }).token
    const db = master().registry.db
    db.prepare(
      "INSERT INTO nodes(fingerprint,public_key,certificate_hash,role,host,port,name,added_at,labels,mesh_name,mesh_port) VALUES('mldsa65:u411','','','worker','machine:tm-abcdef2345',19816,'v',0,'[]','u411',19826)",
    ).run()
    try {
      const shown = await request(c.master, 'GET', '/api/v2/mesh', {
        authorization: `Bearer ${admin}`,
      })
      assert.equal(shown.status, 200, shown.text)
      const members = (shown.json as MeshStatus).members
      const relayedMember = members.find((member) => member.name === 'u411')!
      assert.equal(relayedMember.via, 'relay')
      assert.equal(relayedMember.addr, '')
      assert(
        members
          .filter((member) => member.name !== 'u411')
          .every((member) => member.via === 'direct'),
      )
    } finally {
      db.prepare("DELETE FROM nodes WHERE fingerprint='mldsa65:u411'").run()
    }
  })

  it('POST /api/v2/nodes at machine:<id> needs that machine as an SSH session does: a manager pairing another person’s machine, or one that is not live, is refused before any forward', async () => {
    const manager = master().keys.create(localOperator, { role: 'manager' })
    const admin = master().keys.create(localOperator, { role: 'admin' }).token
    const db = master().database.db
    insertMachine(db, 'tm-theirs2345', 'a', 'd1', 'ready', 'key:someone')
    insertMachine(db, 'tm-ownedby234', 'a', 'd2', 'ready', `key:${manager.id}`)
    insertMachine(
      db,
      'tm-creating23',
      'a',
      'd3',
      'creating',
      `key:${manager.id}`,
    )
    const relay = master().relay
    const forward = relay.forward.bind(relay)
    const forwarded: string[] = []
    relay.forward = async (machine: string): Promise<never> => {
      forwarded.push(machine)
      throw new Error('no machine in this test')
    }
    // A well-formed key, so only the gate stands before the forward.
    const pairingKey = `mason1:mldsa65:${'A'.repeat(43)}.${'B'.repeat(43)}.${'C'.repeat(43)}`
    const pair = async (
      machine: string,
      key: string,
    ): Promise<{ status: number; json: { error?: string } }> =>
      await c.api(
        'POST',
        '/api/v2/nodes',
        { address: `machine:${machine}:19816`, key: pairingKey },
        key,
      )
    try {
      for (const machine of [
        'tm-theirs2345',
        'tm-creating23',
        'tm-unknown234',
      ]) {
        const refused = await pair(machine, manager.token)
        assert.equal(refused.status, 404, JSON.stringify(refused.json))
        assert.equal(refused.json.error, `No test machine ${machine}`)
      }
      assert.deepEqual(forwarded, [])
      // Its own live machine, or any for an administrator, is dialed.
      for (const [machine, key] of [
        ['tm-ownedby234', manager.token],
        ['tm-theirs2345', admin],
      ] as const) {
        const reply = await pair(machine, key)
        assert.notEqual(reply.status, 404, JSON.stringify(reply.json))
        assert.notEqual(reply.status, 201, JSON.stringify(reply.json))
      }
      assert.deepEqual(forwarded, ['tm-ownedby234', 'tm-theirs2345'])
    } finally {
      relay.forward = forward
      db.prepare(
        "DELETE FROM test_machines WHERE id IN ('tm-theirs2345','tm-ownedby234','tm-creating23')",
      ).run()
    }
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

  it('M3 refuses a mason CLI of an older major with 426, and leaves every other caller and GET /api/v2/node alone', async () => {
    const oldest = oldestCliVersion(version)
    const [major] = version.split('.').map(Number) as [number]
    assert.equal(oldest, `${major}.0.0`)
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
    // The major's first, its prereleases, and anything newer.
    for (const cli of [
      oldest,
      `${oldest}-dev.1`,
      version,
      `${major}.99.0`,
      `${major + 1}.0.0`,
    ])
      assert.equal((await keys(cli)).status, 200, cli)
    const older = await keys(`${major - 1}.9.9`)
    assert.equal(older.status, 426)
    assert.deepEqual(older.json, {
      error: `This mason CLI (${major - 1}.9.9) speaks Mason ${major - 1}; this master runs ${version}. Run \`mason update\`.`,
      oldest,
      version,
    })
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

  it('tells a mason CLI both versions for a route it does not have, and anyone else Not found', async () => {
    const [major] = version.split('.').map(Number) as [number]
    const newer = `${major + 1}.0.0`
    const authorization = `Bearer ${
      master().keys.create(localOperator, {
        role: 'developer',
        name: 'missing route probe',
      }).token
    }`
    const missing = await request(
      c.master,
      'POST',
      '/api/v2/example/route?secret=1',
      { authorization, [CLI_VERSION_HEADER]: newer },
    )
    assert.equal(missing.status, 404)
    assert.deepEqual(missing.json, {
      error: `This master runs Mason ${version} and has no POST /api/v2/example/route, which mason ${newer} asked for. Update this master.`,
      version,
    })
    const plain = await request(c.master, 'GET', '/api/v2/example', {
      authorization,
    })
    assert.equal(plain.status, 404)
    assert.deepEqual(plain.json, { error: 'Not found' })
    // A path the test-devices proxy hides stays hidden.
    const hidden = await request(
      c.master,
      'GET',
      '/api/v2/test-devices/config/devices',
      { authorization, [CLI_VERSION_HEADER]: newer },
    )
    assert.equal(hidden.status, 404)
    assert.deepEqual(hidden.json, { error: 'Not found' })
  })
})

describe('Master web API: the audit log through the master’s app', function () {
  this.timeout(120_000)
  let c: Cluster
  before(async () => {
    c = await cluster(root(), { workers: [{ name: 'w1' }] })
  })
  after(async () => {
    await c?.close()
  })
  const master = (): NonNullable<RunningNode['master']> => c.master.master!
  const token = (role: Role, permissions?: Permission[]): string =>
    master().keys.create(localOperator, {
      role,
      name: `logs ${role}`,
      ...(permissions == null ? {} : { permissions }),
    }).token
  const get = async (route: string, key: string): Promise<Reply> =>
    await request(c.master, 'GET', `/api/v2/logs${route}`, {
      authorization: `Bearer ${key}`,
    })
  /** Polls an async check until it gives a value. */
  const waitFor = async <T>(
    check: () => Promise<T | undefined | false>,
    label: string,
    ms = 10_000,
  ): Promise<T> => {
    const deadline = Date.now() + ms
    for (;;) {
      const value = await check()
      if (value !== undefined && value !== false) return value
      if (Date.now() > deadline)
        throw new Error(`Timed out waiting for ${label}`)
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
  }
  const names = async (): Promise<{ master: string; w1: string }> => {
    const status = await c.until(
      () => {
        const mesh = master().mesh.status()
        return mesh.members.length === 2 && mesh.members[1]!.connected
          ? mesh
          : undefined
      },
      10_000,
      'the mesh with w1',
    )
    return { master: status.members[0]!.name, w1: status.members[1]!.name }
  }

  it('the four routes answer through masterApp, ahead of masterApi’s catch-all, to audit.read only', async () => {
    const manager = token('manager')
    const at = Date.now()
    const record: DeviceCommandRecord = {
      id: 'webapi-spool:1',
      at: new Date(at).toISOString(),
      node: 'w1',
      deviceId: 'w1-1@w1',
      deviceModel: '',
      platform: 'mock',
      principal: 'key:7',
      kind: 'command',
      name: 'inputText',
      argsRedacted: { text: { redacted: 10 } },
      result: 'ok',
      durationMs: 4,
    }
    master().logs.outbox.enqueue([
      {
        stream: 'device_command',
        id: record.id,
        at,
        data: JSON.stringify(record),
      },
    ])
    await waitFor(
      async () =>
        (await get('/device-commands?device=w1-1%40w1', manager)).json?.records
          ?.length === 1,
      'the record drained',
    )
    const shown = await get('/device-commands?device=w1-1%40w1', manager)
    assert.deepEqual(shown.json, { records: [record] })
    const status = await get('/status', manager)
    assert.equal(status.status, 200, status.text)
    assert.equal(status.json.store, 'local')
    assert.equal(status.json.retentionDays, 30)
    assert.equal(status.json.systemSource, 'link')
    assert.equal(status.json.counts.deviceCommands, 1)
    assert.equal(typeof status.json.outbox.master, 'number')
    assert.equal((await get('/device-commands?kind=nope', manager)).status, 400)
    for (const key of [
      token('tester'),
      token('developer'),
      token('manager', ['testDevices.read', 'testDevices.lease']),
    ])
      for (const route of [
        '/device-commands',
        '/ssh-sessions',
        '/system?node=x',
        '/status',
      ])
        assert.equal((await get(route, key)).status, 403, route)
    assert.equal((await get('/status', token('admin'))).status, 200)
  })

  it('system lines: the master’s own in process, a worker’s over its link, 404 for no such node and 503 while it is away', async () => {
    const manager = token('manager')
    const { master: masterName, w1 } = await names()
    const own = await get(`/system?node=${masterName}&limit=1000`, manager)
    assert.equal(own.status, 200, own.text)
    const ownLines = own.json.records as SystemLogLine[]
    assert(ownLines.length > 0)
    for (const line of ownLines) {
      assert.equal(line.node, masterName)
      assert.equal(line.role, 'master')
      assert.equal(line.source, 'masond')
    }
    const worker = await get(`/system?node=${w1}&source=masond`, manager)
    assert.equal(worker.status, 200, worker.text)
    const workerLines = worker.json.records as SystemLogLine[]
    assert(workerLines.some((line) => /Paired with master/.test(line.text)))
    for (const line of workerLines) {
      assert.equal(line.node, w1)
      assert.equal(line.role, 'worker')
    }
    const filtered = await get(`/system?node=${w1}&q=Paired`, manager)
    assert(
      (filtered.json.records as SystemLogLine[]).every((line) =>
        line.text.includes('Paired'),
      ),
    )
    const page = await get(`/system?node=${w1}&limit=1`, manager)
    assert.equal(page.json.records.length, 1)
    if (workerLines.length > 1) {
      const next = await get(
        `/system?node=${w1}&limit=1&before=${encodeURIComponent(page.json.next)}`,
        manager,
      )
      assert.notEqual(next.json.records[0].id, page.json.records[0].id)
    }
    const unknown = await get('/system?node=nowhere', manager)
    assert.equal(unknown.status, 404)
    assert.deepEqual(unknown.json, { error: 'unknown node nowhere' })
    assert.equal(
      (await get(`/system?node=${w1}&before=junk`, manager)).status,
      400,
    )
    await c.drop('w1', 1500, async () => {
      await c.until(
        () => !master().mesh.status().members[1]!.connected,
        5000,
        'w1 away',
      )
      const away = await get(`/system?node=${w1}`, manager)
      assert.equal(away.status, 503, away.text)
      assert.deepEqual(away.json, { error: `node ${w1} is not connected` })
    })
  })

  it('SSH sessions from the feeder appear through the API with their ends; none is open', async () => {
    const manager = token('manager')
    const ids = await feedSessions({
      data: c.master.dir,
      sessions: 3,
      waitMs: 50,
    })
    const sessions = await waitFor(async () => {
      const reply = await get('/ssh-sessions', manager)
      const found = (reply.json.records as SshSessionRecord[]).filter(
        (record) => ids.includes(record.id) && record.end != null,
      )
      return found.length === 3 ? found : undefined
    }, 'the feeder’s sessions')
    for (const session of sessions) {
      assert(session.bytesIn > 0 && session.bytesOut > 0)
      assert.equal(session.forwards.length, 1)
    }
    assert.deepEqual(
      (await get('/ssh-sessions?open=true', manager)).json.records,
      [],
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
