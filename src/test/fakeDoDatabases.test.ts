import assert from 'node:assert/strict'
import { spawn, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { after, before, describe, it } from 'mocha'
import {
  FAKE_REGIONS,
  FAKE_SIZES,
  QUOTA_BODY,
  REDACTED,
  runFake,
  UNAUTHORIZED_BODY,
  USAGE,
} from './fakeDoDatabases.js'

const program = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  'fakeDoDatabases.js',
)
const PASSWORD = 'Fake-do-cluster-pw-9'
const TOKEN = 'dop_v1_fake_token_77'
const CA =
  '-----BEGIN CERTIFICATE-----\nMIIBfakeCA\n-----END CERTIFICATE-----\n'

/** The fake as a child process: its printed lines and its URL. */
class Child {
  readonly lines: string[] = []
  readonly errors: string[] = []
  url = ''
  private constructor(readonly process: ChildProcess) {}

  static async start(args: string[]): Promise<Child> {
    const child = new Child(
      spawn(process.execPath, [program, ...args], {
        stdio: ['ignore', 'pipe', 'pipe'],
      }),
    )
    const first = new Promise<string>((resolve, reject) => {
      createInterface({ input: child.process.stdout! }).on('line', (line) => {
        child.lines.push(line)
        if (child.lines.length === 1) resolve(line)
      })
      child.process.once('exit', (code) => {
        reject(new Error(`exited ${code}: ${child.errors.join('\n')}`))
      })
    })
    createInterface({ input: child.process.stderr! }).on('line', (line) =>
      child.errors.push(line),
    )
    const line = await first
    const match =
      /^fakeDoDatabases listening on (http:\/\/127\.0\.0\.1:\d+)$/.exec(line)
    assert(match != null, line)
    child.url = match[1]!
    return child
  }

  async call(
    method: string,
    route: string,
    body?: string,
    token: string | null = TOKEN,
  ): Promise<{ status: number; text: string }> {
    const response = await fetch(`${this.url}${route}`, {
      method,
      headers: token == null ? {} : { Authorization: `Bearer ${token}` },
      ...(body == null ? {} : { body }),
    })
    return { status: response.status, text: await response.text() }
  }

  async stop(): Promise<number | null> {
    const exited = once(this.process, 'exit')
    this.process.kill('SIGTERM')
    const [code] = (await exited) as [number | null]
    return code
  }
}

describe('fakeDoDatabases, the program', function () {
  this.timeout(60_000)
  let dir: string
  let args: string[]
  const runs: Child[] = []

  before(() => {
    dir = mkdtempSync(path.join(process.env.MASON_TEST_ROOT!, 'fake-do-'))
    writeFileSync(path.join(dir, 'password'), `${PASSWORD}\n`, { mode: 0o600 })
    writeFileSync(path.join(dir, 'ca.pem'), CA)
    args = [
      '--port',
      '0',
      '--connection',
      'https://127.0.0.1:19690',
      '--user',
      'admin',
      '--password-file',
      path.join(dir, 'password'),
      '--ca',
      path.join(dir, 'ca.pem'),
      '--public-address',
      '203.0.113.9',
    ]
  })
  after(() => {
    for (const run of runs) {
      for (const line of [...run.lines, ...run.errors]) {
        assert(!line.includes(PASSWORD), `password in ${line}`)
        assert(!line.includes(TOKEN), `token in ${line}`)
      }
      run.process.kill()
    }
  })

  it('answers every route: options, create, the status before and after --online-after, firewall, CA, delete, /ip and /test/ip', async () => {
    const fake = await Child.start([...args, '--online-after', '1'])
    runs.push(fake)
    const options = await fake.call('GET', '/v2/databases/options')
    assert.equal(options.status, 200)
    assert.deepEqual(JSON.parse(options.text).options.opensearch, {
      regions: FAKE_REGIONS,
      versions: ['1', '2'],
      layouts: [
        { num_nodes: 1, sizes: FAKE_SIZES },
        { num_nodes: 3, sizes: [FAKE_SIZES[1]] },
      ],
    })
    const spec = {
      name: 'mason-logs-abcdef12',
      engine: 'opensearch',
      version: '2',
      region: 'nyc3',
      size: FAKE_SIZES[0],
      num_nodes: 1,
      tags: ['mason', 'mason-logs'],
    }
    const created = await fake.call(
      'POST',
      '/v2/databases',
      JSON.stringify(spec),
    )
    assert.equal(created.status, 201)
    const database = JSON.parse(created.text).database
    assert.equal(database.status, 'creating')
    assert.equal(database.name, spec.name)
    const id = database.id as string
    const before = JSON.parse(
      (await fake.call('GET', `/v2/databases/${id}`)).text,
    ).database
    assert.equal(before.status, 'creating')
    await new Promise((resolve) => setTimeout(resolve, 1100))
    const online = JSON.parse(
      (await fake.call('GET', `/v2/databases/${id}`)).text,
    ).database
    assert.equal(online.status, 'online')
    assert.deepEqual(
      {
        host: online.connection.host,
        port: online.connection.port,
        user: online.connection.user,
        password: online.connection.password,
      },
      { host: '127.0.0.1', port: 19690, user: 'admin', password: PASSWORD },
    )
    const rules = [{ type: 'ip_addr', value: '203.0.113.9' }]
    assert.equal(
      (
        await fake.call(
          'PUT',
          `/v2/databases/${id}/firewall`,
          JSON.stringify({ rules }),
        )
      ).status,
      204,
    )
    assert.deepEqual(
      JSON.parse((await fake.call('GET', `/v2/databases/${id}/firewall`)).text),
      { rules },
    )
    const bad = await fake.call(
      'PUT',
      `/v2/databases/${id}/firewall`,
      JSON.stringify({ rules: [{ type: 'tag', value: 'x' }] }),
    )
    assert.equal(bad.status, 422)
    const ca = JSON.parse(
      (await fake.call('GET', `/v2/databases/${id}/ca`)).text,
    )
    assert.equal(Buffer.from(ca.ca.certificate, 'base64').toString(), CA)
    assert.equal(
      (await fake.call('GET', '/ip', undefined, null)).text,
      '203.0.113.9',
    )
    assert.equal(
      (await fake.call('POST', '/test/ip', '203.0.113.10', null)).status,
      204,
    )
    assert.equal(
      (await fake.call('GET', '/ip', undefined, null)).text,
      '203.0.113.10',
    )
    const anonymous = await fake.call(
      'GET',
      '/v2/databases/options',
      undefined,
      null,
    )
    assert.equal(anonymous.status, 401)
    assert.equal(anonymous.text, UNAUTHORIZED_BODY)
    const invalid = await fake.call(
      'POST',
      '/v2/databases',
      JSON.stringify({ ...spec, region: 'mars1' }),
    )
    assert.equal(invalid.status, 422)
    const missing = await fake.call('POST', '/v2/databases', '{}')
    assert.equal(missing.status, 422)
    assert.equal((await fake.call('DELETE', `/v2/databases/${id}`)).status, 204)
    assert.equal((await fake.call('GET', `/v2/databases/${id}`)).status, 404)
    assert.equal((await fake.call('GET', `/v2/databases/${id}/ca`)).status, 404)
    assert.equal(
      (await fake.call('PUT', `/v2/databases/${id}/firewall`, '{}')).status,
      404,
    )
    assert.equal((await fake.call('DELETE', `/v2/databases/${id}`)).status, 404)
    assert.equal((await fake.call('GET', '/v2/nothing')).status, 404)
    assert.equal(await fake.stop(), 0)
    // The secrets are printed only as ‹redacted›.
    const requestLines = fake.lines.filter((line) => line.includes('→ '))
    assert(requestLines.length > 10)
    for (const line of requestLines)
      if (line.includes('Bearer'))
        assert(line.includes(`Bearer ${REDACTED}`), line)
    assert(
      requestLines.filter((line) => line.includes(`Bearer ${REDACTED}`))
        .length > 10,
    )
    assert(
      fake.lines.some(
        (line) =>
          line.includes('"status":"online"') &&
          line.includes(`"password":"${REDACTED}"`),
      ),
      fake.lines.join('\n'),
    )
    assert(fake.lines.some((line) => line.includes(`Bearer ${REDACTED}`)))
    // The CA by its size only.
    const caLine = fake.lines.find((line) => line.includes('"certificate"'))
    assert.match(
      caLine!,
      /"certificate":"‹the CA PEM as base64, \d+ characters›"/,
    )
  })

  it('--fail-create 422 and 401 answer DigitalOcean’s error bodies byte for byte', async () => {
    for (const [status, body] of [
      ['422', QUOTA_BODY],
      ['401', UNAUTHORIZED_BODY],
    ] as const) {
      const fake = await Child.start([...args, '--fail-create', status])
      runs.push(fake)
      const created = await fake.call(
        'POST',
        '/v2/databases',
        JSON.stringify({ name: 'x' }),
      )
      assert.equal(created.status, Number(status))
      assert.equal(created.text, body)
      assert.equal(await fake.stop(), 0)
    }
    assert.equal(
      QUOTA_BODY,
      '{"id":"unprocessable_entity","message":"You have reached the database cluster limit for your account"}',
    )
    assert.equal(
      UNAUTHORIZED_BODY,
      '{"id":"Unauthorized","message":"Unable to authenticate you"}',
    )
  })

  it('a bad flag exits non-zero with the usage line', async () => {
    for (const bad of [
      ['--bogus', '1'],
      ['--port', '0'],
      [...args, '--fail-create', '500'],
      [...args.slice(0, 2), '--connection', 'ftp://x', '--password-file', 'p'],
      [...args, '--online-after', '-1'],
      [...args, '--port', '70000'],
      [...args, '--user'],
    ]) {
      const child = spawn(process.execPath, [program, ...bad], {
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      let err = ''
      child.stderr.on('data', (chunk: Buffer) => (err += chunk.toString()))
      const [code] = (await once(child, 'exit')) as [number]
      assert.equal(code, 2, bad.join(' '))
      assert.match(err, /^fakeDoDatabases: /)
      assert(err.includes(USAGE.split('\n')[0]!), err)
    }
    const err: string[] = []
    assert.equal(
      await runFake(
        ['--nope'],
        () => undefined,
        (line) => err.push(line),
      ),
      undefined,
    )
    assert.deepEqual(err, ['fakeDoDatabases: Unknown argument --nope', USAGE])
  })
})
