// Typed text as its length in the device-command records of a whole cluster:
// a master and its workers, each with a built mason-engine over mock
// devices, beside an older release's worker and an older release's engine.
// Skipped unless MASON_TYPED_TEXT_E2E=1; it needs `make engine-build`,
// `npm run build`, MASON_OLD_RELEASE, the unpacked release v2.19.0 for this
// computer, and MASON_ARTIFACTS, where it writes the log that proves it. Run
// it compiled, from lib/:
//
//   MASON_TYPED_TEXT_E2E=1 MASON_OLD_RELEASE=<dir> MASON_ARTIFACTS=<dir> \
//     npx mocha --require=./lib/test/fixtureRoots.test.js --timeout 900000 \
//     lib/master/typedText.e2e.test.js
import assert from 'node:assert/strict'
import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs'
import { createServer, type AddressInfo } from 'node:net'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { after, before, describe, it } from 'mocha'
import { LOGS_DB } from '../node/logsDb.js'
import { pinnedFetch } from '../node/pinnedFetch.js'
import { cluster, isolatedEngineEnv, type Cluster } from '../test/cluster.js'

// Replies and records are read field by field.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any

/** Every node's one mock device. */
const DEVICE = 'tt-1'
/** A character that occurs nowhere else in a node's files. */
const KEY = '😀'
/** The flow's step, as written. */
const STEP = '${WORK_NOTE}'
/** The steps of `typeOn`, in the order of their records. */
const STEPS = [
  'command:inputText',
  'command:setClipboard',
  'command:pressKey',
  'step:inputText',
  'flow:inline.yaml',
]

/** What `typeOn` types on a node: a text of its own for each step. */
interface Typed {
  text: string
  copied: string
  variable: string
}

const typedOn = (name: string): Typed => ({
  text: `typed on ${name}`,
  copied: `copied on the ${name} node`,
  variable: `typed by a flow on ${name}`,
})

const length = (text: string): { redacted: number } => ({
  redacted: [...text].length,
})

/** The arguments the records of `typeOn` hold; `variable` is the flow's typed variable as its record has it. */
const argsOf = (typed: Typed, variable: unknown): Json[] => [
  { text: length(typed.text) },
  { text: length(typed.copied) },
  { key: { redacted: 1 } },
  { text: length(STEP) },
  {
    appId: 'com.example',
    env: { APP_AREA: 'settings', WORK_NOTE: variable },
    source: 'inline',
  },
]

/** A port nothing listens on: every engine's mesh listener is on this computer. */
async function freePort(): Promise<number> {
  const server = createServer()
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  await new Promise((resolve) => server.close(resolve))
  return port
}

/** A node of the cluster, as the scenarios use it. */
interface Member {
  name: string
  /** Its data directory. */
  data: string
  fingerprint: string
  /** Its device's id in the cluster. */
  device: string
}

describe('Typed text in the records of a cluster', function () {
  this.timeout(900_000)
  const enabled = process.env.MASON_TYPED_TEXT_E2E === '1'
  const engine = path.resolve('dist/engine/bin/mason-engine')
  let release: string
  let proof: string
  let root: string
  let engineEnv: NodeJS.ProcessEnv
  let c: Cluster
  let older: ChildProcess | undefined
  /** The command rows the older release's worker held for the master. */
  let waiting: Json[] = []

  const note = (line = ''): void => appendFileSync(proof, line + '\n')

  before(async function () {
    if (!enabled) this.skip()
    if (!process.env.MASON_OLD_RELEASE)
      throw new Error('MASON_OLD_RELEASE names no directory')
    if (!process.env.MASON_ARTIFACTS)
      throw new Error('MASON_ARTIFACTS names no directory')
    release = path.resolve(process.env.MASON_OLD_RELEASE)
    for (const file of [
      engine,
      path.join(release, 'bin', 'masond'),
      path.join(release, 'bin', 'mason-engine'),
    ])
      if (!existsSync(file)) throw new Error(`Not there: ${file}`)
    mkdirSync(process.env.MASON_ARTIFACTS, { recursive: true })
    proof = path.join(process.env.MASON_ARTIFACTS, 'cluster-and-older-node.log')
    writeFileSync(
      proof,
      '# A record is shown as <kind>:<name> and its arguments; the leases’ own are left out.\n\n',
    )

    root = mkdtempSync(
      path.join(realpathSync(process.env.MASON_TEST_ROOT!), 'typed-text-'),
    )
    engineEnv = {
      ...process.env,
      MASON_ENGINE_DISCOVERY: 'mock',
      MAESTRO_D_MOCK_DEVICES: DEVICE,
      MAESTRO_D_CODE_SIGN_CLONE_ROOT: path.join(root, 'clones'),
    }
    c = await cluster(path.join(root, 'cluster'), {
      workers: [{ name: 'bench', meshPort: await freePort() }],
      master: { meshPort: await freePort() },
      engine: { binary: engine, env: engineEnv },
    })
  })
  after(async () => {
    if (older != null && older.exitCode == null && older.signalCode == null) {
      const exited = new Promise((resolve) => older!.once('exit', resolve))
      older.kill('SIGTERM')
      const late = setTimeout(() => older!.kill('SIGKILL'), 30_000)
      await exited
      clearTimeout(late)
    }
    await c?.close()
  })

  const eventually = async <T>(
    label: string,
    check: () => T | undefined | Promise<T | undefined>,
    limitMs = 60_000,
  ): Promise<T> => {
    const deadline = Date.now() + limitMs
    for (;;) {
      const value = await check()
      if (value !== undefined) return value
      if (Date.now() > deadline)
        throw new Error(`Not within ${limitMs / 1000} s: ${label}`)
      await delay(250)
    }
  }

  /** A request to the master with its API key, noted with its answer's status. */
  const send = async (
    method: string,
    route: string,
    body?: unknown,
    lease?: string,
  ): Promise<Json> => {
    const reply = await pinnedFetch(
      c.master.web!.url.replace(/\/\/[^:]+:/, '//127.0.0.1:') + route,
      {
        method,
        headers: {
          Authorization: `Bearer ${c.admin}`,
          ...(lease == null ? {} : { 'X-Maestro-Lease': lease }),
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      },
      c.master.identity.pin,
    )
    const text = await reply.text()
    note(
      `$ ${method} ${route}${body === undefined ? '' : ` ${JSON.stringify(body)}`}`,
    )
    note(`HTTP ${reply.status}`)
    assert.equal(reply.status, 200, `${method} ${route}: ${text}`)
    return JSON.parse(text)
  }

  /** Shares a node's device, and answers the node once the cluster lists the device. */
  const join = async (
    name: string,
    data: string,
    fingerprint: string,
  ): Promise<Member> => {
    const devices = c.master.master!.nodeDevices
    await eventually(`${name}'s device`, () =>
      devices.view(fingerprint).discovered.some(({ id }) => id === DEVICE)
        ? true
        : undefined,
    )
    await send(
      'PUT',
      `/api/v2/nodes/${encodeURIComponent(fingerprint)}/devices/${DEVICE}`,
      {},
    )
    const device = `${DEVICE}@${devices.view(fingerprint).node.meshName!}`
    await eventually(`${device} in the master's listing`, async () => {
      const reply = await c.api('GET', '/api/v2/test-devices/devices')
      return (reply.json?.devices ?? []).some(({ id }: Json) => id === device)
        ? true
        : undefined
    })
    return { name, data, fingerprint, device }
  }

  /** Runs `during` while the master has no link to a node; the engines' mesh stays. */
  const unlinked = async (
    node: Member,
    during: () => Promise<void>,
  ): Promise<void> => {
    const { database, registry } = c.master.master!
    const { port } = database.db
      .prepare('SELECT port FROM nodes WHERE fingerprint=?')
      .get(node.fingerprint) as { port: number }
    const point = database.db.prepare(
      'UPDATE nodes SET port=? WHERE fingerprint=?',
    )
    point.run(1, node.fingerprint)
    registry.link(node.fingerprint)?.close()
    await c.until(
      () => registry.link(node.fingerprint) == null,
      10_000,
      `${node.name} to drop`,
    )
    try {
      await during()
    } finally {
      point.run(port, node.fingerprint)
      await registry.dial(node.fingerprint)
    }
    await c.until(
      () => registry.link(node.fingerprint),
      30_000,
      `${node.name} to relink`,
    )
  }

  /** The commands of a scenario, on a node's device through the master. */
  const typeOn = async (
    node: Member,
    typed: Typed,
    run: (steps: () => Promise<void>) => Promise<void> = (steps) => steps(),
  ): Promise<void> => {
    const { lease } = await send('POST', '/api/v2/test-devices/leases', {
      device: node.device,
      holder: 'typed-text',
    })
    const base = `/api/v2/test-devices/devices/${node.device}`
    await send('POST', `${base}/attach`, { platform: 'mock' }, lease.id)
    await run(async () => {
      const command = (name: string, body: unknown): Promise<Json> =>
        send('POST', `${base}/commands/${name}`, body, lease.id)
      await command('inputText', { text: typed.text })
      await command('setClipboard', { text: typed.copied })
      await command('pressKey', { key: KEY })
      const flow = [
        'appId: com.example',
        'env:',
        '  APP_AREA: settings',
        `  WORK_NOTE: ${typed.variable}`,
        '---',
        `- inputText: ${STEP}`,
        '',
      ].join('\n')
      await send('POST', `${base}/flows`, { yaml: flow }, lease.id)
    })
    await send(
      'DELETE',
      `/api/v2/test-devices/leases/${lease.id}`,
      undefined,
      lease.id,
    )
  }

  /** A query's rows from a node's `logs.sqlite`, read only. */
  const rowsOf = (node: Member, sql: string, ...values: string[]): Json[] => {
    const db = new DatabaseSync(path.join(node.data, LOGS_DB), {
      readOnly: true,
      timeout: 5000,
    })
    try {
      return db.prepare(sql).all(...values)
    } finally {
      db.close()
    }
  }

  const kindAndName = ({ kind, name }: Json): string => `${kind}:${name}`

  /** The records of the steps a node holds for the master, once it has them all, as `logs.sqlite` holds them. */
  const outboxOf = async (node: Member): Promise<Json[]> => {
    const sql =
      "SELECT stream,id,at,data FROM log_outbox WHERE stream='device_command' ORDER BY seq"
    const rows = await eventually(`${node.name}'s waiting records`, () => {
      const held = rowsOf(node, sql).filter(
        ({ data }) => JSON.parse(data).kind !== 'lease',
      )
      return held.length >= STEPS.length ? held : undefined
    })
    note(`$ sqlite3 ${node.name}/${LOGS_DB} "${sql}"`)
    for (const { data } of rows) {
      const record = JSON.parse(data)
      note(`${kindAndName(record)} ${JSON.stringify(record.argsRedacted)}`)
    }
    assert.deepEqual(
      rows.map(({ data }) => kindAndName(JSON.parse(data))),
      STEPS,
    )
    return rows
  }

  /** What the master answers and holds of a device's steps: their arguments, which must agree. */
  const stored = async (
    master: Member,
    device: string,
    ids?: readonly string[],
  ): Promise<{ args: Json[]; rows: string }> => {
    const route = `/api/v2/logs/device-commands?device=${encodeURIComponent(device)}&limit=200`
    const steps = (records: Json[]): Json[] =>
      records.filter(
        ({ id, kind }) =>
          kind !== 'lease' && (ids == null || ids.includes(id as string)),
      )
    const bySeq = (a: Json, b: Json): number =>
      Number(a.id.split(':').pop()) - Number(b.id.split(':').pop())
    await eventually(`the records of ${device}`, async () => {
      const reply = await c.api('GET', route)
      assert.equal(reply.status, 200, reply.text)
      return steps(reply.json.records).length >= STEPS.length ? true : undefined
    })
    const records = steps((await send('GET', route)).records).sort(bySeq)
    for (const record of records)
      note(`${kindAndName(record)} ${JSON.stringify(record.argsRedacted)}`)
    assert.deepEqual(records.map(kindAndName), STEPS)
    const sql = 'SELECT * FROM device_commands WHERE device_id=?'
    const rows = steps(rowsOf(master, sql, device)).sort(bySeq)
    note(`$ sqlite3 master/${LOGS_DB} "${sql.replace('?', `'${device}'`)}"`)
    for (const row of rows) note(`${kindAndName(row)} ${row.args}`)
    const args = records.map(({ argsRedacted }) => argsRedacted)
    assert.deepEqual(
      rows.map((row) => JSON.parse(row.args)),
      args,
    )
    return { args, rows: JSON.stringify(rows) }
  }

  const absent = (what: string, held: string, texts: string[]): void => {
    for (const text of texts) {
      const times = held.split(text).length - 1
      note(`${JSON.stringify(text)} in ${what}: ${times}`)
      assert.equal(times, 0, `${what} holds ${JSON.stringify(text)}`)
    }
  }

  const masterNode = (): Member => {
    const { fingerprint } = c.master.identity
    const { meshName } = c.master.master!.nodeDevices.view(fingerprint).node
    return {
      name: 'master',
      data: c.master.dir,
      fingerprint,
      device: `${DEVICE}@${meshName!}`,
    }
  }

  it('E3 a master and a worker of this build record typed text as its length', async () => {
    note('# E3: a master and a worker of this build')
    const { fingerprint } = c.master.identity
    const master = await join('master', c.master.dir, fingerprint)
    const bench = await join(
      'bench',
      c.workers.get('bench')!.dir,
      c.fingerprint('bench'),
    )
    for (const node of [master, bench]) {
      const typed = typedOn(node.name)
      await typeOn(node, typed)
      const { args } = await stored(master, node.device)
      assert.deepEqual(args, argsOf(typed, length(typed.variable)))
    }
    const texts = [master, bench].flatMap(({ name }) =>
      Object.values(typedOn(name)),
    )
    for (const node of [master, bench]) {
      const spool = path.join(node.data, 'engine', 'audit')
      const segments = readdirSync(spool).filter((file) =>
        file.endsWith('.jsonl'),
      )
      assert(segments.length > 0, `${node.name} has no spool`)
      const files = [
        ...[LOGS_DB, `${LOGS_DB}-wal`].map((file) =>
          path.join(node.data, file),
        ),
        ...segments.map((file) => path.join(spool, file)),
      ]
      const held = files.map((file) => readFileSync(file, 'utf8')).join('\n')
      // The files are the ones the records went through.
      assert(held.includes('setClipboard'), `${node.name} holds no record`)
      const what = `${node.name}'s ${files.map((file) => path.basename(file)).join(', ')}`
      absent(what, held, [...texts, KEY])
    }
    note()
  })

  it('E4 the master stores the typed fields of an older release’s worker as lengths', async () => {
    note('# E4: a worker of release v2.19.0, a process of its own')
    const data = path.join(root, 'older')
    const home = path.join(root, 'older-home')
    mkdirSync(home, { recursive: true })
    const args = [
      'worker',
      '--data',
      data,
      '--listen',
      '127.0.0.1',
      '--port',
      '0',
      '--link-port',
      '0',
      '--mesh-port',
      String(await freePort()),
    ]
    note('$ <v2.19.0>/bin/masond worker --listen 127.0.0.1 --port 0 …')
    older = spawn(path.join(release, 'bin', 'masond'), args, {
      env: {
        ...Object.fromEntries(
          Object.entries(isolatedEngineEnv(root, 'older', engineEnv)).filter(
            ([name]) => !/^MASON_(?!ENGINE_DISCOVERY$)/.test(name),
          ),
        ),
        HOME: home,
        MASON_DAEMON_HOME: path.join(root, 'older-daemon'),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const lines: string[] = []
    for (const stream of [older.stdout!, older.stderr!])
      createInterface({ input: stream }).on('line', (line) => lines.push(line))
    const said = (pattern: RegExp): Promise<string> =>
      eventually(`the older worker's ${pattern.source}`, () => {
        if (older!.exitCode != null)
          throw new Error(`It ended: ${lines.join('\n')}`)
        return lines.map((line) => pattern.exec(line)?.[1]).find(Boolean)
      })
    const key = await said(/Pairing key: (\S+)/)
    const port = await said(/Link: 127\.0\.0\.1:(\d+)/)
    const { registry } = c.master.master!
    const { fingerprint } = await registry.add(`127.0.0.1:${port}`, key)
    await registry.assign(fingerprint, {
      name: 'older',
      type: '',
      labels: [],
      slots: 1,
    })
    const node = await join('older', data, fingerprint)
    const typed = typedOn('older')

    await typeOn(node, typed, (steps) =>
      unlinked(node, async () => {
        await steps()
        waiting = await outboxOf(node)
      }),
    )
    // The older worker made its records with the texts in them.
    assert.deepEqual(
      waiting.map((row) => JSON.parse(row.data).argsRedacted),
      [
        { text: typed.text },
        { text: typed.copied },
        { key: KEY },
        { text: STEP },
        argsOf(typed, typed.variable)[4],
      ],
    )

    const { args: kept, rows } = await stored(masterNode(), node.device)
    assert.deepEqual(kept, argsOf(typed, typed.variable))
    absent("the master's rows", rows, [typed.text, typed.copied, KEY, STEP])
    note()
  })

  it('E5a a worker of this build with an older engine passes on the typed fields as lengths', async () => {
    note(
      '# E5a: a worker of this build that runs the engine of release v2.19.0',
    )
    const engineBinary = path.join(release, 'bin', 'mason-engine')
    note('$ <v2.19.0>/bin/mason-engine --version')
    note(execFileSync(engineBinary, ['--version'], { encoding: 'utf8' }).trim())
    const worker = await c.startWorker({
      name: 'mixed',
      meshPort: await freePort(),
      engineBinary,
    })
    const node = await join('mixed', worker.dir, c.fingerprint('mixed'))
    const typed = typedOn('mixed')
    let held: Json[] = []
    await typeOn(node, typed, (steps) =>
      unlinked(node, async () => {
        await steps()
        held = await outboxOf(node)
      }),
    )
    const wanted = argsOf(typed, typed.variable)
    assert.deepEqual(
      held.map((row) => JSON.parse(row.data).argsRedacted),
      wanted,
    )
    const texts = [typed.text, typed.copied, KEY, STEP]
    absent("the worker's waiting rows", JSON.stringify(held), texts)
    const { args, rows } = await stored(masterNode(), node.device)
    assert.deepEqual(args, wanted)
    absent("the master's rows", rows, texts)
    note()
  })

  it('E5b an upgraded master stores waiting rows with lengths and leaves stored records as they are', async () => {
    note('# E5b: a master that starts with rows an older version left')
    assert.equal(waiting.length, STEPS.length, 'E4 took no rows')
    const typed = typedOn('older')
    const master = masterNode()
    // The same records under ids the master has not stored yet.
    const renamed = (row: Json, by: number): Json => {
      const [spool, seq] = row.id.split(':')
      const id = `${spool}:${Number(seq) + by}`
      return {
        ...row,
        id,
        data: JSON.stringify({ ...JSON.parse(row.data), id }),
      }
    }
    const left = waiting.map((row) => renamed(row, 1_000_000))
    const old = JSON.parse(renamed(waiting[0], 2_000_000).data)
    assert.deepEqual(old.argsRedacted, { text: typed.text })
    const all = 'SELECT * FROM device_commands ORDER BY id'
    let earlier: Json[] = []
    await c.restartMaster(() => {
      const db = new DatabaseSync(path.join(master.data, LOGS_DB))
      try {
        const insert = db.prepare(
          'INSERT INTO log_outbox(stream,id,at,data) VALUES (?,?,?,?)',
        )
        for (const { stream, id, at, data } of left)
          insert.run(stream, id, at, data)
        db.prepare(
          `INSERT INTO device_commands(id,at,node,device_id,device_model,platform,lease_id,principal,kind,name,args,result,duration_ms)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        ).run(
          old.id,
          Date.parse(old.at),
          old.node,
          old.deviceId,
          old.deviceModel,
          old.platform,
          old.leaseId,
          old.principal,
          old.kind,
          old.name,
          JSON.stringify(old.argsRedacted),
          old.result,
          old.durationMs,
        )
      } finally {
        db.close()
      }
      note('$ # with the master stopped, its log_outbox is given:')
      for (const { data } of left) {
        const record = JSON.parse(data)
        note(`${kindAndName(record)} ${JSON.stringify(record.argsRedacted)}`)
      }
      note('$ # and its device_commands a record in the old form:')
      note(`${kindAndName(old)} ${JSON.stringify(old.argsRedacted)}`)
      earlier = rowsOf(master, all)
    })
    note('$ # the master is started')

    const ids = left.map(({ id }) => id as string)
    const { args, rows } = await stored(master, old.deviceId, ids)
    assert.deepEqual(args, argsOf(typed, typed.variable))
    absent("the waiting rows' records", rows, [
      typed.text,
      typed.copied,
      KEY,
      STEP,
    ])

    const now = new Map(rowsOf(master, all).map((row) => [row.id, row]))
    note(`$ sqlite3 master/${LOGS_DB} "SELECT args … WHERE id='${old.id}'"`)
    note(now.get(old.id)?.args)
    assert(earlier.some(({ id }) => id === old.id))
    for (const row of earlier) assert.deepEqual(now.get(row.id), row)
    note(`records stored before the start: ${earlier.length}, all unchanged`)
    note()
  })
})
