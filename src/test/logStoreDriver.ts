import { randomBytes } from 'node:crypto'
import {
  appendFileSync,
  chmodSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { OpenSearchClient } from '../master/logs/openSearch/client.js'
import {
  installIndices,
  retentionPolicy,
  streamPattern,
  streamPatterns,
} from '../master/logs/openSearch/indices.js'
import {
  OpenSearchLogStore,
  OpenSearchSystemSource,
} from '../master/logs/openSearch/openSearchStore.js'
import { LogReadError, type Page } from '../master/logs/store.js'
import type { OutboxRow, OutboxStream } from '../master/logs/types.js'
import { QueueBound } from '../master/logs/queueBound.js'
import { LogShipping, SWITCH_META } from '../master/logs/shipping.js'
import type {
  DeviceCommandRecord,
  SshSessionRecord,
} from '../shared/api/logs.js'
import { LogFollower } from '../node/followLog.js'
import { trimToTail } from '../node/localTail.js'
import { signPrincipal } from '../node/principal.js'
import type { Permission, Role } from '../shared/permissions.js'
import {
  FakeLocalLogStore,
  fakeLogHost,
  openFakeLogs,
} from './fakeLocalLogStore.js'

// The log store's end-to-end driver: writes, reads and prunes against a real
// OpenSearch (or the fake) through the store Mason uses. Usage: `usage` below.

export const USAGE = `Usage: node lib/test/logStoreDriver.js <subcommand> [options]

Connection (every subcommand):
  --url <https://host:port>  --user <name>  --password-file <file>
  [--ca <PEM file>]  --prefix <index prefix>  [--retention-days <n>] (30)
  [--allow-http]

store   installs the templates and the policy, then writes generated records
        [--records <n>] (10000)  [--days <n>] (3)  [--sessions <n>] (20)
        [--system <n>] (1000)  [--nodes <n>] (2)  [--batch <n>] (1000)
        [--paged-device <n>] (250)  [--malformed <n>] (0)  [--run <tag>]
        [--retry] (retry a rejected batch every --retry-every seconds, 5)
        [--no-install] (write only: no version check, templates or policy)
read    device-commands | ssh-sessions | system, one page or more
        [--device|--principal|--lease|--node|--kind|--flow|--result <v>]
        [--machine <v>] [--open] [--source <v>] [--q <text>]
        [--since <ISO|30m|2h|7d>] [--until <…>] [--before <cursor>]
        [--limit <n>] (100)  [--pages <n>] (1)  [--all]  [--show]
prune   deletes the daily indices past the retention
        [--now <ISO|+31d>]

seed-local  fills a fake local store (P7's tables) with records over days
        --db <logs.sqlite>  [--records <n>] (50000)  [--sessions <n>] (200)
        [--days <n>] (32)  [--run <tag>]
switch  switches a fake local store to OpenSearch, or back, through
        LogShipping; a second run resumes a switch a kill stopped
        --db <logs.sqlite>  --to opensearch|local  (and the connection)
        [--tail-mb <n>] (4)  [--page-size <n>] (1000)
bound   the master queue's bound: fills a fake outbox to it, then shows
        what is dropped, refused and held, and that a drain accepts again
        [--db <logs.sqlite>]  [--queue-mb <n>] (1)

The short local tail (no connection):
follow  follows a log the engine rotates with LogFollower until SIGTERM,
        SIGINT or --for-ms, writing each line to --out; prints each read
        that went past a rotation or missed a file, then the gaps
        --file <daemon.log>  --out <file>  [--interval-ms <n>] (1000)
        [--positions <file>] (<file>:<offset> per line)  [--for-ms <n>]
tail    trims a service log to its last --tail-mb MiB, as LocalTail does,
        when it is over twice that
        --file <role.log>  --tail-mb <n>
principal  writes an X-Mason-Principal header line for an engine's front
        socket to --out (mode 0600), signed for 60 s; prints only the path
        --key-file <32-byte key>  --node <name>  --role <role>
        --perms <p,p,…>  --out <file>  [--sub <subject>] (key:e2e)`

const DAY_MS = 86_400_000

/** A usage error: exit 2 with the usage. */
class UsageError extends Error {}

type Options = Map<string, string | true>

const FLAGS = new Set([
  'allow-http',
  'retry',
  'no-install',
  'open',
  'all',
  'show',
])

function parse(argv: string[]): {
  command: string
  args: string[]
  options: Options
} {
  const [command, ...rest] = argv
  if (command == null) throw new UsageError('No subcommand')
  const options: Options = new Map()
  const args: string[] = []
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]!
    if (!arg.startsWith('--')) {
      args.push(arg)
      continue
    }
    const name = arg.slice(2)
    if (FLAGS.has(name)) {
      options.set(name, true)
      continue
    }
    const value = rest[++i]
    if (value == null) throw new UsageError(`${arg} needs a value`)
    options.set(name, value)
  }
  return { command, args, options }
}

function text(options: Options, name: string): string | undefined {
  const value = options.get(name)
  return typeof value === 'string' ? value : undefined
}

function required(options: Options, name: string): string {
  const value = text(options, name)
  if (value == null) throw new UsageError(`--${name} is required`)
  return value
}

function count(options: Options, name: string, fallback: number): number {
  const value = text(options, name)
  if (value == null) return fallback
  const n = Number(value)
  if (!Number.isInteger(n) || n < 0)
    throw new UsageError(`--${name} must be a whole number`)
  return n
}

/** ISO 8601, a relative `30m`/`2h`/`7d` before now, or `+31d` after now. */
export function timeArg(value: string, now: number): number {
  const relative = /^(\+)?(\d+)([mhd])$/.exec(value)
  if (relative != null) {
    const unit = { m: 60_000, h: 3_600_000, d: DAY_MS }[
      relative[3] as 'm' | 'h' | 'd'
    ]
    const ms = Number(relative[2]) * unit
    return relative[1] === '+' ? now + ms : now - ms
  }
  const ms = Date.parse(value)
  if (Number.isNaN(ms)) throw new UsageError(`Not a time: ${value}`)
  return ms
}

function connect(options: Options): {
  client: OpenSearchClient
  prefix: string
  retentionDays: number
} {
  const url = required(options, 'url')
  const username = required(options, 'user')
  const password = readFileSync(
    required(options, 'password-file'),
    'utf8',
  ).replace(/\r?\n$/, '')
  const caFile = text(options, 'ca')
  const prefix = required(options, 'prefix')
  const retentionDays = count(options, 'retention-days', 30)
  const client = new OpenSearchClient(
    {
      url,
      username,
      password,
      ...(caFile == null
        ? {}
        : { caCertificate: readFileSync(caFile, 'utf8') }),
    },
    { allowHttp: options.get('allow-http') === true },
  )
  return { client, prefix, retentionDays }
}

/** The generated records of a `store` run, in outbox rows by stream. */
export function generate(
  run: string,
  now: number,
  sizes: {
    records: number
    days: number
    sessions: number
    system: number
    nodes: number
    pagedDevice: number
    malformed: number
  },
): {
  commands: OutboxRow[]
  sessionStarts: OutboxRow[]
  sessionEnds: OutboxRow[]
  system: OutboxRow[]
} {
  let seq = 0
  const row = (
    stream: OutboxStream,
    id: string,
    at: number,
    data: unknown,
  ): OutboxRow => ({
    seq: ++seq,
    stream,
    id,
    at,
    data: JSON.stringify(data),
  })
  const today = Math.floor(now / DAY_MS) * DAY_MS
  const span = Math.max(1, now - today)
  const days = Math.max(1, sizes.days)
  const nodes = Math.max(1, sizes.nodes)
  const commands: OutboxRow[] = []
  for (let i = 0; i < sizes.records; i++) {
    const at =
      today - (i % days) * DAY_MS + Math.floor(((i * 0.6180339887) % 1) * span)
    // The paged device's records are all on w1, so it has exactly that many.
    const node = i < sizes.pagedDevice ? 'w1' : `w${(i % nodes) + 1}`
    const kind = (['command', 'step', 'flow', 'install', 'lease'] as const)[
      i % 5
    ]
    const variant = i % 10
    const failed = i % 13 === 0
    const record = {
      id: `${run}:dc:${i}`,
      at: new Date(at).toISOString(),
      node,
      ...(i % 4 === 0 ? { entryNode: 'm' } : {}),
      deviceId: i < sizes.pagedDevice ? 'paged-1@w1' : `mock-${i % 7}@${node}`,
      deviceModel: i % 2 === 0 ? 'Pixel 8' : 'iPhone 13 Pro',
      platform: i % 2 === 0 ? 'android' : 'ios',
      leaseId: `lease-${i % 20}`,
      principal: `key:k${i % 5}`,
      clientLabel: 'logStoreDriver',
      clientAddress: '127.0.0.1',
      kind,
      name:
        variant === 0
          ? 'inputText'
          : variant === 1
            ? 'launchApp'
            : variant === 2
              ? 'evalScript'
              : 'tapOn',
      argsRedacted:
        variant === 0
          ? { text: `typed-${i}` }
          : variant === 1
            ? {
                appId: 'co.edgesecure.app',
                env: {
                  API_HOST: 'api.example.test',
                  API_TOKEN: { redacted: 12 },
                },
                vars: { USER: `u${i}`, PASSWORD: { redacted: 9 } },
              }
            : variant === 2
              ? { script: `${'x'.repeat(4096 - 12)}…(+8 chars)` }
              : { text: 'OK', nested: { depth: { value: i } } },
      result: failed ? 'failed' : 'ok',
      ...(failed
        ? { error: `E${i} `.padEnd(1000, 'element not found; ') }
        : {}),
      durationMs: i % 500,
      ...(i % 3 === 0 ? { flowId: `flow-${i % 11}` } : {}),
      ...(i % 50 === 0 ? { costUsd: 0.002 } : {}),
      ...(i % 97 === 0 ? { spoolDropped: 1 } : {}),
    }
    commands.push(row('device_command', record.id, at, record))
  }
  for (let j = 0; j < sizes.malformed; j++) {
    const at = now - j * 1000
    const id = `${run}:bad:${j}`
    commands.push(
      row('device_command', id, at, {
        id,
        at: new Date(at).toISOString(),
        node: 'w1',
        deviceId: `mock-0@w1`,
        deviceModel: '',
        platform: 'android',
        principal: 'key:k0',
        kind: 'command',
        name: 'tapOn',
        argsRedacted: {},
        result: 'ok',
        durationMs: 'slow',
      }),
    )
  }
  const sessionStarts: OutboxRow[] = []
  const sessionEnds: OutboxRow[] = []
  for (let k = 0; k < sizes.sessions; k++) {
    const start = now - (k + 1) * 600_000
    const base = {
      id: `${run}:ssh:${k}`,
      node: 'm',
      principal: `key:k${k % 5}`,
      machine: `machine-${k % 4}`,
      transport: (['websocket', 'host', 'stage', 'local'] as const)[k % 4],
      address: '127.0.0.1',
      start: new Date(start).toISOString(),
      bytesIn: 0,
      bytesOut: 0,
      forwards: [],
    }
    sessionStarts.push(row('ssh_session', base.id, start, base))
    sessionEnds.push(
      row('ssh_session', base.id, start, {
        ...base,
        end: new Date(start + 300_000).toISOString(),
        endReason: 'client',
        bytesIn: 1000 + k,
        bytesOut: 2000 + k,
        forwards: [{ host: '127.0.0.1', port: 8080, bytes: 10 * k }],
      }),
    )
  }
  const system: OutboxRow[] = []
  for (let j = 0; j < sizes.system; j++) {
    const at = now - j * 1000
    const node = `w${(j % nodes) + 1}`
    const source = j % 2 === 0 ? 'engine' : 'masond'
    const id =
      source === 'engine'
        ? `${node}:engine:${run}-daemon.log:${j * 120}`
        : `${node}:masond:${run}:${j}`
    system.push(
      row('system', id, at, {
        id,
        at: new Date(at).toISOString(),
        node,
        role: 'worker',
        source,
        level: j % 25 === 0 ? 'warn' : 'info',
        text:
          j % 100 === 0
            ? `restart [a*b?] after ${j} lines`
            : `request ${j} on ${node} done`,
      }),
    )
  }
  return { commands, sessionStarts, sessionEnds, system }
}

function batches<T>(rows: T[], size: number): T[][] {
  const out: T[][] = []
  for (let i = 0; i < rows.length; i += size) out.push(rows.slice(i, i + size))
  return out
}

async function store(
  options: Options,
  out: (line: string) => void,
): Promise<number> {
  const sizes = {
    records: count(options, 'records', 10_000),
    days: count(options, 'days', 3),
    sessions: count(options, 'sessions', 20),
    system: count(options, 'system', 1000),
    nodes: count(options, 'nodes', 2),
    pagedDevice: count(options, 'paged-device', 250),
    malformed: count(options, 'malformed', 0),
  }
  const batchSize = Math.max(1, count(options, 'batch', 1000))
  const retryMs = count(options, 'retry-every', 5) * 1000
  const { client, prefix, retentionDays } = connect(options)
  const now = Date.now()
  const run = text(options, 'run') ?? randomBytes(3).toString('hex')
  const retry = options.get('retry') === true
  const store = new OpenSearchLogStore({
    client,
    prefix,
    retentionDays: (): number => retentionDays,
  })
  try {
    if (options.get('no-install') !== true) {
      const info = await client.info()
      out(`opensearch ${info.distribution} ${info.version}`)
      const installed = await installIndices(client, prefix, retentionDays)
      const minAge = (
        retentionPolicy(prefix, retentionDays).policy.states as Array<{
          transitions: Array<{ conditions: { min_index_age: string } }>
        }>
      )[0]!.transitions[0]!.conditions.min_index_age
      out(
        `installed prefix ${prefix}: templates written ${installed.templatesWritten}, policy ${policyLine(installed.policyWritten, minAge)}, retention ${installed.retention}${installed.message == null ? '' : ` (${installed.message})`}`,
      )
    }
    const rows = generate(run, now, sizes)
    const groups: Array<[string, OutboxRow[]]> = [
      ['device_command', rows.commands],
      ['ssh_session start', rows.sessionStarts],
      ['ssh_session end', rows.sessionEnds],
      ['system', rows.system],
    ]
    for (const [label, all] of groups) {
      const parts = batches(all, batchSize)
      for (let b = 0; b < parts.length; b++) {
        const batch = parts[b]!
        for (;;) {
          const started = Date.now()
          try {
            const before = store.rejectedRows
            await store.write(batch)
            const rejected = store.rejectedRows - before
            out(
              `ack ${label} batch ${b + 1}/${parts.length}: ${batch.length} rows in ${Date.now() - started} ms${rejected === 0 ? '' : `, ${rejected} kept in ${prefix}-rejected-*`}`,
            )
            break
          } catch (error) {
            out(
              `rejected ${label} batch ${b + 1}/${parts.length} after ${Date.now() - started} ms: ${(error as Error).name}: ${(error as Error).message}`,
            )
            if (!retry) return 3
            await new Promise((resolve) => setTimeout(resolve, retryMs))
          }
        }
      }
    }
    await client.refresh(streamPatterns(prefix))
    const status = await store.status()
    const system = await client.count([streamPattern(prefix, 'system')])
    out(
      `run ${run}: device commands ${status.counts.deviceCommands}, ssh sessions ${status.counts.sshSessions}, system lines ${system}, rejected ${await store.rejectedCount()}, oldest ${status.oldest ?? 'none'}`,
    )
    return 0
  } finally {
    await store.close()
  }
}

function policyLine(written: boolean, minAge: string): string {
  return `${written ? 'written' : 'unchanged'} (delete at min_index_age ${minAge})`
}

/** The `read` subcommand's filters, as the store's queries take them. */
function filters(options: Options, now: number): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const name of [
    'device',
    'principal',
    'lease',
    'node',
    'kind',
    'flow',
    'result',
    'machine',
    'source',
    'q',
    'before',
  ]) {
    const value = text(options, name)
    if (value != null) out[name] = value
  }
  if (options.get('open') === true) out.open = true
  for (const name of ['since', 'until']) {
    const value = text(options, name)
    if (value != null) out[name] = timeArg(value, now)
  }
  const limit = count(options, 'limit', 100)
  if (limit < 1 || limit > 1000) throw new UsageError('--limit is 1 to 1000')
  out.limit = limit
  return out
}

async function read(
  stream: string | undefined,
  options: Options,
  out: (line: string) => void,
): Promise<number> {
  if (
    stream !== 'device-commands' &&
    stream !== 'ssh-sessions' &&
    stream !== 'system'
  )
    throw new UsageError('read needs device-commands, ssh-sessions or system')
  const query = filters(options, Date.now())
  if (stream === 'system' && query.node == null)
    throw new UsageError('read system needs --node')
  const { client, prefix, retentionDays } = connect(options)
  const store = new OpenSearchLogStore({
    client,
    prefix,
    retentionDays: (): number => retentionDays,
  })
  const source = new OpenSearchSystemSource(client, prefix)
  const pages =
    options.get('all') === true
      ? Infinity
      : Math.max(1, count(options, 'pages', 1))
  out(
    `read ${stream} ${JSON.stringify(query)}${stream === 'system' ? ' through OpenSearchSystemSource' : ''}`,
  )
  const ids: string[] = []
  try {
    let before = query.before as string | undefined
    for (let n = 1; n <= pages; n++) {
      const q = { ...query, ...(before == null ? {} : { before }) }
      let page: Page<{ id: string }>
      if (stream === 'device-commands')
        page = await store.deviceCommands(q as never)
      else if (stream === 'ssh-sessions')
        page = await store.sshSessions(q as never)
      else page = await source.lines(q as never)
      ids.push(...page.records.map((r) => r.id))
      out(
        `page ${n}: ${page.records.length} records${page.records.length === 0 ? '' : `, first ${page.records[0]!.id}, last ${page.records.at(-1)!.id}`}, next ${page.next ?? 'none'}`,
      )
      if (options.get('show') === true)
        for (const record of page.records) out(JSON.stringify(record))
      before = page.next
      if (before == null) break
    }
    out(`total ${ids.length} records, ${new Set(ids).size} distinct ids`)
    return 0
  } catch (error) {
    if (error instanceof LogReadError) {
      out(`LogReadError ${error.status}: ${error.message}`)
      return 3
    }
    out(`${(error as Error).name}: ${(error as Error).message}`)
    return 3
  } finally {
    await store.close()
  }
}

async function prune(
  options: Options,
  out: (line: string) => void,
): Promise<number> {
  const nowArg = text(options, 'now')
  const now = nowArg == null ? Date.now() : timeArg(nowArg, Date.now())
  const { client, prefix, retentionDays } = connect(options)
  const store = new OpenSearchLogStore({
    client,
    prefix,
    retentionDays: (): number => retentionDays,
  })
  try {
    const pruned = await store.prune(now)
    out(
      `pruned ${pruned} records from ${prefix} (retention ${retentionDays} days, now ${new Date(now).toISOString()})`,
    )
    return 0
  } finally {
    await store.close()
  }
}

/** `seed-local`: records and sessions spread over days in a fake local store. */
async function seedLocal(
  options: Options,
  out: (line: string) => void,
): Promise<number> {
  const file = required(options, 'db')
  const records = count(options, 'records', 50_000)
  const sessionCount = count(options, 'sessions', 200)
  const days = Math.max(1, count(options, 'days', 32))
  const run = text(options, 'run') ?? randomBytes(3).toString('hex')
  const now = Date.now()
  const made = generate(run, now, {
    records,
    days,
    sessions: 0,
    system: 0,
    nodes: 2,
    pagedDevice: 0,
    malformed: 0,
  })
  const commands = made.commands.map(
    (row) => JSON.parse(row.data) as DeviceCommandRecord,
  )
  // Sessions over the same days as the records, each closed.
  const today = Math.floor(now / DAY_MS) * DAY_MS
  const span = Math.max(1, now - today)
  const sessions: SshSessionRecord[] = []
  for (let k = 0; k < sessionCount; k++) {
    const start =
      today - (k % days) * DAY_MS + Math.floor(((k * 0.414213562) % 1) * span)
    sessions.push({
      id: `${run}:ssh:${k}`,
      node: 'm',
      principal: `key:k${k % 5}`,
      machine: `machine-${k % 4}`,
      transport: (['websocket', 'host', 'stage', 'local'] as const)[k % 4]!,
      address: '127.0.0.1',
      start: new Date(start).toISOString(),
      end: new Date(start + 60_000).toISOString(),
      endReason: 'client',
      bytesIn: 1000 + k,
      bytesOut: 2000 + k,
      forwards: [],
    })
  }
  const db = openFakeLogs(file)
  try {
    const local = new FakeLocalLogStore(db)
    local.insert(commands, sessions)
    const since = now - 30 * DAY_MS
    const recent =
      commands.filter((r) => Date.parse(r.at) >= since).length +
      sessions.filter((r) => Date.parse(r.start) >= since).length
    const status = await local.status()
    out(
      `seeded ${commands.length} device commands and ${sessions.length} ssh sessions over ${days} days into ${file}`,
    )
    out(
      `local store: device commands ${status.counts.deviceCommands}, ssh sessions ${status.counts.sshSessions}, oldest ${status.oldest ?? 'none'}; within the last 30 days: ${recent}`,
    )
    return 0
  } finally {
    db.close()
  }
}

/** The `logShipping` value a `switch` run connects with. */
function shippingValue(options: Options): Record<string, unknown> {
  const caFile = text(options, 'ca')
  return {
    store: 'opensearch',
    url: required(options, 'url'),
    username: required(options, 'user'),
    password: readFileSync(required(options, 'password-file'), 'utf8').replace(
      /\r?\n$/,
      '',
    ),
    ...(caFile == null ? {} : { caCertificate: readFileSync(caFile, 'utf8') }),
    indexPrefix: required(options, 'prefix'),
    retentionDays: count(options, 'retention-days', 30),
    tailMb: count(options, 'tail-mb', 4),
    queueMb: 1024,
  }
}

/** `switch`: LogShipping over a fake host on the given database. */
async function switchStore(
  options: Options,
  out: (line: string) => void,
): Promise<number> {
  const file = required(options, 'db')
  const to = required(options, 'to')
  if (to !== 'opensearch' && to !== 'local')
    throw new UsageError('--to is opensearch or local')
  let value = shippingValue(options)
  const db = openFakeLogs(file)
  const local = new FakeLocalLogStore(db)
  const host = fakeLogHost(local, db)
  const saved = host.meta.get(SWITCH_META)
  if (saved != null) {
    const record = JSON.parse(saved) as {
      phase: string
      copied: number
      total: number
      cursor?: { stream: string }
    }
    out(
      `saved switch: phase ${record.phase}, copied ${record.copied}/${record.total}${record.cursor == null ? '' : `, cursor in ${record.cursor.stream}`}`,
    )
  } else out('saved switch: none')
  const shipping = new LogShipping({
    host,
    setting: (): Record<string, unknown> => value,
    audit: (_actor, action, target): void => {
      out(`audit ${action} ${target}`)
    },
    testEndpoints: options.get('allow-http') === true,
    log: out,
    pageSize: Math.max(1, count(options, 'page-size', 1000)),
    onSwitch: (status): void => {
      out(
        `phase ${status.phase} copied ${status.copied}/${status.total} store ${host.current().kind} systemSource ${host.systemSource().kind} drain ${host.held() ? 'held' : 'running'}${status.error == null ? '' : ` error ${status.error}`}`,
      )
    },
  })
  try {
    await shipping.start()
    await shipping.idle()
    if (to === 'local') {
      value = { ...value, store: 'local' }
      await shipping.apply(value)
      await shipping.idle()
    }
    for (const event of host.events) out(`host ${event}`)
    const status = await local.status()
    out(
      `local store: device commands ${status.counts.deviceCommands}, ssh sessions ${status.counts.sshSessions}`,
    )
    out(
      `in use: store ${host.current().kind}, systemSource ${host.systemSource().kind}, flags ${JSON.stringify(host.flags() ?? null)}`,
    )
    const { client, prefix } = connect(options)
    try {
      await client.refresh(streamPatterns(prefix))
      const commands = await client.count([
        streamPattern(prefix, 'device-commands'),
      ])
      const sessions = await client.count([streamPattern(prefix, 'ssh')])
      out(
        `opensearch ${prefix}: device commands ${commands}, ssh sessions ${sessions}`,
      )
    } finally {
      await client.close()
    }
    const record = shipping.status().switch
    out(
      `switch: ${record == null ? 'none' : `phase ${record.phase} copied ${record.copied}/${record.total}`}`,
    )
    return record == null || record.phase === 'done' ? 0 : 3
  } finally {
    await shipping.stop()
    await host.close()
    db.close()
  }
}

/** `bound`: the master queue at its bound, then drained. */
async function bound(
  options: Options,
  out: (line: string) => void,
): Promise<number> {
  const queueMb = Math.max(1, count(options, 'queue-mb', 1))
  const file =
    text(options, 'db') ??
    path.join(mkdtempSync(path.join(tmpdir(), 'mason-bound-')), 'logs.sqlite')
  const db = openFakeLogs(file)
  // The queue fills a row per commit; with WAL, NORMAL syncs at checkpoints
  // instead of on every commit, and a process crash still loses nothing.
  db.exec('PRAGMA synchronous=NORMAL')
  const local = new FakeLocalLogStore(db)
  const host = fakeLogHost(local, db)
  const queue = new QueueBound({
    queue: (): { rows: number; bytes: number } => host.queue(),
    queueMb: (): number => queueMb,
  })
  const now = Date.now()
  const made = generate('bound', now, {
    records: 2000,
    days: 1,
    sessions: 0,
    system: 0,
    nodes: 2,
    pagedDevice: 0,
    malformed: 0,
  })
  let n = 0
  const record = (origin: string): Omit<OutboxRow, 'seq'> => {
    const base = made.commands[n++ % made.commands.length]!
    const id = `${origin}-${n}`
    return {
      stream: 'device_command',
      id,
      at: base.at,
      data: JSON.stringify({ ...JSON.parse(base.data), id }),
    }
  }
  const system = (i: number): Omit<OutboxRow, 'seq'> => {
    const id = `w1:masond:bound:${i}`
    return {
      stream: 'system',
      id,
      at: now,
      data: JSON.stringify({
        id,
        at: new Date(now).toISOString(),
        node: 'w1',
        role: 'worker',
        source: 'masond',
        text: `line ${i} `.padEnd(400, '.'),
      }),
    }
  }
  try {
    // The drain is held: the queue grows to its bound.
    let accepted = 0
    for (let i = 0; queue.decide('device_command', 'node') === 'accept'; i++) {
      accepted += host.enqueue([record('node')])
      if (i > 1_000_000) throw new Error('the queue never reached its bound')
    }
    const filled = host.queue()
    out(
      `queue at its bound: ${accepted} node records accepted, ${filled.rows} rows, ${filled.bytes} bytes of ${queue.boundBytes()} (${queueMb} MB)`,
    )
    let dropped = 0
    for (let i = 0; i < 50; i++)
      if (queue.decide('system', i % 2 === 0 ? 'node' : 'master') === 'drop')
        dropped++
    out(
      `system lines dropped: ${dropped} of 50 (from nodes and the master), droppedSystem ${queue.droppedSystem}`,
    )
    out(`a node's record: ${queue.decide('device_command', 'node')}`)
    out(`the master's own record: ${queue.decide('ssh_session', 'master')}`)
    out(`notice: ${queue.notice() ?? 'none'}`)
    const unchanged = host.queue()
    out(
      `queue unchanged: ${unchanged.rows === filled.rows && unchanged.bytes === filled.bytes}`,
    )
    host.resume()
    while (host.queue().rows > 0) await host.drainOnce()
    const drained = host.queue()
    out(
      `after a drain: ${drained.rows} rows, ${drained.bytes} bytes; local store ${(await local.status()).counts.deviceCommands} device commands`,
    )
    const after = [
      `system ${queue.decide('system', 'node')}`,
      `node record ${queue.decide('device_command', 'node')}`,
      `master record ${queue.decide('device_command', 'master')}`,
    ]
    out(`accepted again: ${after.join(', ')}`)
    host.enqueue([system(1), record('node'), record('master')])
    out(`notice: ${queue.notice() ?? 'none'}`)
    return 0
  } finally {
    await host.close()
    db.close()
  }
}

/** `follow`: LogFollower over a rotating log, until stopped. */
async function follow(
  options: Options,
  out: (line: string) => void,
): Promise<number> {
  const file = required(options, 'file')
  const output = required(options, 'out')
  const positions = text(options, 'positions')
  const interval = Math.max(1, count(options, 'interval-ms', 1000))
  const forMs =
    text(options, 'for-ms') == null ? undefined : count(options, 'for-ms', 0)
  writeFileSync(output, '')
  if (positions != null) writeFileSync(positions, '')
  const follower = new LogFollower(file)
  let stop = false
  let wake: (() => void) | undefined
  const halt = (): void => {
    stop = true
    wake?.()
  }
  process.once('SIGTERM', halt)
  process.once('SIGINT', halt)
  const end = forMs == null ? undefined : Date.now() + forMs
  let reads = 0
  let lines = 0
  let most = 0
  let gaps = 0
  try {
    for (;;) {
      const last = stop || (end != null && Date.now() >= end)
      const read = follower.read()
      reads++
      lines += read.lines.length
      most = Math.max(most, read.rotations)
      gaps = read.state.gaps
      if (read.lines.length > 0) {
        appendFileSync(output, read.lines.map((l) => l.text + '\n').join(''))
        if (positions != null)
          appendFileSync(
            positions,
            read.lines.map((l) => `${l.file}:${l.offset}\n`).join(''),
          )
      }
      if (read.rotations > 0 || read.missedFiles > 0)
        out(
          `read ${reads}: ${read.lines.length} lines, ${read.rotations} rotations, ${read.missedFiles} missed`,
        )
      if (read.missedFiles > 0)
        out(
          `daemon.log rotated ${read.missedFiles} more times than the follower could read; those files' lines were not read`,
        )
      if (last) break
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, interval)
        wake = (): void => {
          clearTimeout(timer)
          resolve()
        }
      })
    }
  } finally {
    process.off('SIGTERM', halt)
    process.off('SIGINT', halt)
    follower.close()
  }
  out(`reads: ${reads}, lines: ${lines}, most rotations in one read: ${most}`)
  out(`gaps: ${gaps}`)
  return 0
}

/** `tail`: the service-log trim, once. */
function tail(options: Options, out: (line: string) => void): number {
  const file = required(options, 'file')
  const tailMb = count(options, 'tail-mb', 0)
  if (tailMb < 1) throw new UsageError('--tail-mb must be 1 or more')
  const before = statSync(file).size
  const trimmed = trimToTail(file, tailMb * 1024 * 1024)
  const after = statSync(file).size
  out(
    trimmed
      ? `trimmed ${file}: ${before} -> ${after} bytes`
      : `left ${file}: ${before} bytes, not over ${2 * tailMb} MiB`,
  )
  return 0
}

/** `principal`: a signed front-socket header, in a 0600 file. */
function principal(options: Options, out: (line: string) => void): number {
  const key = readFileSync(required(options, 'key-file'))
  if (key.length !== 32)
    throw new UsageError('--key-file must hold the 32-byte principal key')
  const output = required(options, 'out')
  const now = Math.floor(Date.now() / 1000)
  const header = signPrincipal(key, {
    sub: text(options, 'sub') ?? 'key:e2e',
    role: required(options, 'role') as Role,
    perms: required(options, 'perms')
      .split(',')
      .filter((perm) => perm !== '') as Permission[],
    node: required(options, 'node'),
    iat: now,
    exp: now + 60,
  })
  writeFileSync(output, `X-Mason-Principal: ${header}\n`, { mode: 0o600 })
  chmodSync(output, 0o600)
  out(output)
  return 0
}

/** Runs the driver; returns the exit code. */
export async function runDriver(
  argv: string[],
  out: (line: string) => void,
  err: (line: string) => void,
): Promise<number> {
  try {
    const { command, args, options } = parse(argv)
    if (command === 'store') return await store(options, out)
    if (command === 'read') return await read(args[0], options, out)
    if (command === 'prune') return await prune(options, out)
    if (command === 'seed-local') return await seedLocal(options, out)
    if (command === 'switch') return await switchStore(options, out)
    if (command === 'bound') return await bound(options, out)
    if (command === 'follow') return await follow(options, out)
    if (command === 'tail') return tail(options, out)
    if (command === 'principal') return principal(options, out)
    throw new UsageError(`Unknown subcommand ${command}`)
  } catch (error) {
    if (error instanceof UsageError) {
      err(error.message)
      err(USAGE)
      return 2
    }
    err(`${(error as Error).name}: ${(error as Error).message}`)
    return 1
  }
}

const entry = process.argv[1]
if (entry != null && realpathSync(entry) === fileURLToPath(import.meta.url)) {
  process.exitCode = await runDriver(
    process.argv.slice(2),
    (line) => console.log(line),
    (line) => console.error(line),
  )
}
