import { randomUUID } from 'node:crypto'
import { readFileSync, realpathSync } from 'node:fs'
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http'
import type { AddressInfo } from 'node:net'
import { fileURLToPath } from 'node:url'

// A fake of DigitalOcean's Managed Databases API, as Create on DigitalOcean
// uses it: the options, create, status, firewall, CA and delete routes. A
// cluster turns `online` a set time after it is created, and its connection
// is a real (or fake) OpenSearch the fake is told about. `GET /ip` answers a
// public address as api.ipify.org does; `POST /test/ip` changes it. Every
// request is printed with the password and the bearer token replaced by
// ‹redacted›. It runs in tests and, as a program, in end-to-end runs.

export const USAGE = `Usage: node lib/test/fakeDoDatabases.js --port <n> --connection <https://host:port>
  --password-file <file>  [--user <name>] (doadmin)  [--ca <PEM file>]
  [--online-after <seconds>] (0)  [--public-address <IPv4>] (203.0.113.7)
  [--fail-create 401|422]`

export const REDACTED = '‹redacted›'

/** DigitalOcean's answer to a create past the account's limit. */
export const QUOTA_BODY = JSON.stringify({
  id: 'unprocessable_entity',
  message: 'You have reached the database cluster limit for your account',
})
/** DigitalOcean's answer to a bad token. */
export const UNAUTHORIZED_BODY = JSON.stringify({
  id: 'Unauthorized',
  message: 'Unable to authenticate you',
})

export const FAKE_REGIONS = ['nyc3', 'sfo3', 'ams3']
export const FAKE_SIZES = ['db-s-1vcpu-2gb', 'db-s-2vcpu-4gb']

export interface FakeDoDatabasesOptions {
  /** The clusters' connection: `https://<host>:<port>`. */
  connection: string
  /** The connection's user; `doadmin` by default. */
  user?: string
  password: string
  /** The clusters' CA, a PEM; `…/ca` answers 404 without one. */
  ca?: string
  /** What `GET /ip` answers; 203.0.113.7 by default. */
  publicAddress?: string
  /** How long after its create a cluster is `online`; at once by default. */
  onlineAfterMs?: number
  /** Answer every create with DigitalOcean's 401 or 422 error. */
  failCreate?: 401 | 422
  /** Prints each request; silent by default. */
  log?: (line: string) => void
  now?: () => number
}

/** One request the fake received. */
export interface FakeDoRequest {
  method: string
  path: string
  body: unknown
  authorization: string
}

interface FakeDatabase {
  id: string
  name: string
  engine: string
  version: string
  region: string
  size: string
  num_nodes: number
  tags: string[]
  created: number
}

export class FakeDoDatabases {
  /** `http://127.0.0.1:<port>`. */
  url = ''
  readonly requests: FakeDoRequest[] = []
  readonly databases = new Map<string, FakeDatabase>()
  /** Each cluster's firewall rules as last set. */
  readonly firewalls = new Map<string, unknown[]>()
  publicAddress: string
  onlineAfterMs: number
  failCreate: 401 | 422 | undefined
  /** Answers the next API requests with these statuses, one each. */
  failNext: number[] = []
  private server: Server | undefined
  private readonly tokens = new Set<string>()
  private readonly host: string
  private readonly port: number
  private readonly user: string
  private readonly now: () => number

  constructor(private readonly options: FakeDoDatabasesOptions) {
    const url = new URL(options.connection)
    this.host = url.hostname
    this.port = Number(url.port === '' ? 443 : url.port)
    this.user = options.user ?? 'doadmin'
    this.publicAddress = options.publicAddress ?? '203.0.113.7'
    this.onlineAfterMs = options.onlineAfterMs ?? 0
    this.failCreate = options.failCreate
    this.now = options.now ?? Date.now
  }

  /** The API base Mason is given: `<url>/v2`. */
  get api(): string {
    return `${this.url}/v2`
  }

  async start(port = 0): Promise<void> {
    const server = createServer((req, res): void => {
      const chunks: Buffer[] = []
      req.on('data', (chunk: Buffer) => chunks.push(chunk))
      req.on('end', () => {
        this.handle(req, res, Buffer.concat(chunks).toString())
      })
    })
    await new Promise<void>((resolve, reject): void => {
      server.once('error', reject)
      server.listen(port, '127.0.0.1', (): void => resolve())
    })
    this.server = server
    this.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  }

  async close(): Promise<void> {
    const server = this.server
    if (server == null) return
    this.server = undefined
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }

  /** A line with every secret the fake knows replaced. */
  redact(line: string): string {
    let out = line
    for (const secret of [this.options.password, ...this.tokens])
      if (secret !== '') out = out.split(secret).join(REDACTED)
    return out
  }

  private print(line: string): void {
    this.options.log?.(this.redact(`${new Date().toISOString()} ${line}`))
  }

  private status(database: FakeDatabase): string {
    return this.now() - database.created >= this.onlineAfterMs
      ? 'online'
      : 'creating'
  }

  private view(database: FakeDatabase): Record<string, unknown> {
    const password = this.options.password
    return {
      id: database.id,
      name: database.name,
      engine: database.engine,
      version: database.version,
      region: database.region,
      size: database.size,
      num_nodes: database.num_nodes,
      tags: database.tags,
      status: this.status(database),
      created_at: new Date(database.created).toISOString(),
      connection: {
        protocol: 'https',
        uri: `https://${this.user}:${password}@${this.host}:${this.port}`,
        database: '',
        host: this.host,
        port: this.port,
        user: this.user,
        password,
        ssl: true,
      },
    }
  }

  private handle(
    req: IncomingMessage,
    res: ServerResponse,
    text: string,
  ): void {
    const url = new URL(req.url!, 'http://fake')
    const authorization = req.headers.authorization ?? ''
    const token = /^Bearer (.+)$/.exec(authorization)?.[1]
    if (token != null) this.tokens.add(token)
    let body: unknown
    try {
      body = text === '' ? undefined : JSON.parse(text)
    } catch {
      body = text
    }
    this.requests.push({
      method: req.method!,
      path: url.pathname + url.search,
      body,
      authorization,
    })
    const route = `${req.method} ${url.pathname}`
    this.print(
      `→ ${route}${url.search}${token == null ? '' : ` Bearer ${token}`}${text === '' ? '' : ` ${text}`}`,
    )
    const send = (status: number, value?: unknown, raw?: string): void => {
      const out = raw ?? (value === undefined ? '' : JSON.stringify(value))
      res.writeHead(status, {
        'Content-Type': out.startsWith('{') ? 'application/json' : 'text/plain',
      })
      res.end(out)
      // The CA is shown by its size: no certificate in a test log.
      const shown = out.replace(
        /"certificate":"([^"]*)"/,
        (_all, base64: string) =>
          `"certificate":"‹the CA PEM as base64, ${base64.length} characters›"`,
      )
      this.print(
        `← ${status}${shown === '' ? '' : ` ${shown.length > 800 ? `${shown.slice(0, 800)}… (${shown.length} bytes)` : shown}`}`,
      )
    }
    if (route === 'GET /ip') {
      send(200, undefined, this.publicAddress)
      return
    }
    if (route === 'POST /test/ip') {
      this.publicAddress = text.trim()
      send(204)
      return
    }
    if (token == null || token.trim() === '') {
      send(401, undefined, UNAUTHORIZED_BODY)
      return
    }
    const notFound = (): void =>
      send(404, {
        id: 'not_found',
        message: 'The resource you were accessing could not be found.',
      })
    const failure = this.failNext.shift()
    if (failure != null) {
      send(failure, {
        id: failure === 401 ? 'Unauthorized' : 'server_error',
        message:
          failure === 401
            ? 'Unable to authenticate you'
            : 'Server Error: please try again',
      })
      return
    }
    let match: RegExpExecArray | null
    if (route === 'GET /v2/databases/options') {
      send(200, {
        options: {
          opensearch: {
            regions: FAKE_REGIONS,
            versions: ['1', '2'],
            layouts: [
              { num_nodes: 1, sizes: FAKE_SIZES },
              { num_nodes: 3, sizes: [FAKE_SIZES[1]] },
            ],
          },
        },
      })
    } else if (route === 'POST /v2/databases') {
      if (this.failCreate === 401) {
        send(401, undefined, UNAUTHORIZED_BODY)
        return
      }
      if (this.failCreate === 422) {
        send(422, undefined, QUOTA_BODY)
        return
      }
      const spec = (body ?? {}) as Record<string, unknown>
      const missing = ['name', 'engine', 'version', 'region', 'size'].find(
        (field) => typeof spec[field] !== 'string',
      )
      if (missing != null || typeof spec.num_nodes !== 'number') {
        send(422, {
          id: 'unprocessable_entity',
          message: `${missing ?? 'num_nodes'} is required`,
        })
        return
      }
      if (
        !FAKE_REGIONS.includes(spec.region as string) ||
        !FAKE_SIZES.includes(spec.size as string)
      ) {
        send(422, {
          id: 'unprocessable_entity',
          message: `invalid region or size: ${String(spec.region)}, ${String(spec.size)}`,
        })
        return
      }
      const database: FakeDatabase = {
        id: randomUUID(),
        name: spec.name as string,
        engine: spec.engine as string,
        version: spec.version as string,
        region: spec.region as string,
        size: spec.size as string,
        num_nodes: spec.num_nodes,
        tags: Array.isArray(spec.tags) ? (spec.tags as string[]) : [],
        created: this.now(),
      }
      this.databases.set(database.id, database)
      send(201, { database: { ...this.view(database), status: 'creating' } })
    } else if (
      (match = /^(GET|DELETE) \/v2\/databases\/([^/]+)$/.exec(route)) != null
    ) {
      const database = this.databases.get(match[2]!)
      if (database == null) notFound()
      else if (match[1] === 'GET') send(200, { database: this.view(database) })
      else {
        this.databases.delete(database.id)
        this.firewalls.delete(database.id)
        send(204)
      }
    } else if (
      (match = /^(GET|PUT) \/v2\/databases\/([^/]+)\/firewall$/.exec(route)) !=
      null
    ) {
      const database = this.databases.get(match[2]!)
      if (database == null) notFound()
      else if (match[1] === 'GET')
        send(200, { rules: this.firewalls.get(database.id) ?? [] })
      else {
        const rules = (body as { rules?: unknown } | undefined)?.rules
        if (
          !Array.isArray(rules) ||
          !rules.every(
            (rule: { type?: unknown; value?: unknown }) =>
              rule.type === 'ip_addr' && typeof rule.value === 'string',
          )
        ) {
          send(422, {
            id: 'unprocessable_entity',
            message: 'rules are {type: ip_addr, value}',
          })
          return
        }
        this.firewalls.set(database.id, rules)
        send(204)
      }
    } else if (
      (match = /^GET \/v2\/databases\/([^/]+)\/ca$/.exec(route)) != null
    ) {
      if (!this.databases.has(match[1]!) || this.options.ca == null) notFound()
      else
        send(200, {
          ca: {
            certificate: Buffer.from(this.options.ca).toString('base64'),
          },
        })
    } else notFound()
  }
}

class UsageError extends Error {}

/** Reads the command line into the fake's options and its port. */
export function parseFakeArgs(argv: string[]): {
  port: number
  options: Omit<FakeDoDatabasesOptions, 'log'>
} {
  const values = new Map<string, string>()
  const known = new Set([
    'port',
    'connection',
    'user',
    'password-file',
    'ca',
    'online-after',
    'public-address',
    'fail-create',
  ])
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    const name = arg.replace(/^--/, '')
    if (!arg.startsWith('--') || !known.has(name))
      throw new UsageError(`Unknown argument ${arg}`)
    const value = argv[++i]
    if (value == null) throw new UsageError(`${arg} needs a value`)
    values.set(name, value)
  }
  const required = (name: string): string => {
    const value = values.get(name)
    if (value == null) throw new UsageError(`--${name} is required`)
    return value
  }
  const port = Number(required('port'))
  if (!Number.isInteger(port) || port < 0 || port > 65535)
    throw new UsageError('--port is 0 to 65535')
  const connection = required('connection')
  if (!/^https?:\/\/[^/\s]+\/?$/.test(connection))
    throw new UsageError('--connection is https://host:port')
  const onlineAfter = Number(values.get('online-after') ?? '0')
  if (!Number.isFinite(onlineAfter) || onlineAfter < 0)
    throw new UsageError('--online-after is a number of seconds')
  const failCreate = values.get('fail-create')
  if (failCreate != null && failCreate !== '401' && failCreate !== '422')
    throw new UsageError('--fail-create is 401 or 422')
  const ca = values.get('ca')
  return {
    port,
    options: {
      connection,
      password: readFileSync(required('password-file'), 'utf8').trim(),
      onlineAfterMs: onlineAfter * 1000,
      ...(values.has('user') ? { user: values.get('user')! } : {}),
      ...(ca == null ? {} : { ca: readFileSync(ca, 'utf8') }),
      ...(values.has('public-address')
        ? { publicAddress: values.get('public-address')! }
        : {}),
      ...(failCreate == null
        ? {}
        : { failCreate: Number(failCreate) as 401 | 422 }),
    },
  }
}

/** Starts the fake from a command line; undefined after a usage error (printed). */
export async function runFake(
  argv: string[],
  out: (line: string) => void,
  err: (line: string) => void,
): Promise<FakeDoDatabases | undefined> {
  let parsed: ReturnType<typeof parseFakeArgs>
  try {
    parsed = parseFakeArgs(argv)
  } catch (error) {
    if (!(error instanceof UsageError)) throw error
    err(`fakeDoDatabases: ${error.message}`)
    err(USAGE)
    return undefined
  }
  const fake = new FakeDoDatabases({ ...parsed.options, log: out })
  await fake.start(parsed.port)
  out(`fakeDoDatabases listening on ${fake.url}`)
  return fake
}

const entry = process.argv[1]
if (entry != null && realpathSync(entry) === fileURLToPath(import.meta.url)) {
  const fake = await runFake(
    process.argv.slice(2),
    (line) => console.log(line),
    (line) => console.error(line),
  )
  if (fake == null) process.exitCode = 2
  else
    for (const signal of ['SIGINT', 'SIGTERM'] as const)
      process.once(signal, () => {
        void fake.close().then(() => process.exit(0))
      })
}
