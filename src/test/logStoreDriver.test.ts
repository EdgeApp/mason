import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import {
  appendFileSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { after, before, beforeEach, describe, it } from 'mocha'
import { verify } from './fakeEngine.js'
import { FakeOpenSearch } from './fakeOpenSearch.js'
import { generate, runDriver, timeArg, USAGE } from './logStoreDriver.js'

// Policies are read field by field in assertions.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any

const DAY = 86_400_000
const driver = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  'logStoreDriver.js',
)

describe('logStoreDriver', () => {
  let fake: FakeOpenSearch
  let dir: string
  let connection: string[]

  before(async () => {
    fake = new FakeOpenSearch({ password: 'Driver-pw-7' })
    await fake.start()
    dir = mkdtempSync(path.join(process.env.MASON_TEST_ROOT!, 'driver-'))
    writeFileSync(path.join(dir, 'password'), 'Driver-pw-7\n', { mode: 0o600 })
    writeFileSync(path.join(dir, 'ca.pem'), fake.ca)
    connection = [
      '--url',
      fake.url,
      '--user',
      'admin',
      '--password-file',
      path.join(dir, 'password'),
      '--ca',
      path.join(dir, 'ca.pem'),
    ]
  })
  after(async () => {
    await fake.close()
  })
  beforeEach(() => {
    fake.indices.clear()
    fake.templates.clear()
    fake.policies.clear()
    fake.down = false
  })

  async function run(
    ...argv: string[]
  ): Promise<{ code: number; out: string[]; err: string[] }> {
    const out: string[] = []
    const err: string[] = []
    const code = await runDriver(
      argv,
      (l) => out.push(l),
      (l) => err.push(l),
    )
    for (const l of [...out, ...err])
      assert(!l.includes('Driver-pw-7'), `password in ${l}`)
    return { code, out, err }
  }

  const small = [
    '--records',
    '60',
    '--days',
    '3',
    '--sessions',
    '4',
    '--system',
    '40',
    '--batch',
    '25',
    '--paged-device',
    '30',
    '--run',
    't1',
  ]

  it('LSD1 store installs the templates and the policy and writes every stream in batches, one acknowledgement each', async () => {
    const { code, out } = await run(
      'store',
      ...connection,
      '--prefix',
      'e1-t',
      ...small,
    )
    assert.equal(code, 0, out.join('\n'))
    assert.equal(out[0], 'opensearch opensearch 2.19.0')
    assert.match(
      out[1]!,
      /^installed prefix e1-t: templates written 4, policy written \(delete at min_index_age 31d\), retention ism$/,
    )
    const acks = out.filter((l) => l.startsWith('ack '))
    assert.deepEqual(
      acks.map((l) => l.replace(/ in \d+ ms$/, '')),
      [
        'ack device_command batch 1/3: 25 rows',
        'ack device_command batch 2/3: 25 rows',
        'ack device_command batch 3/3: 10 rows',
        'ack ssh_session start batch 1/1: 4 rows',
        'ack ssh_session end batch 1/1: 4 rows',
        'ack system batch 1/2: 25 rows',
        'ack system batch 2/2: 15 rows',
      ],
    )
    assert.match(
      out.at(-1)!,
      /^run t1: device commands 60, ssh sessions 4, system lines 40, rejected 0, oldest \d{4}-/,
    )
    assert.equal(
      new Set(
        fake
          .docs('e1-t-device-commands-*')
          .map((d) => d.at!.toString().slice(0, 10)),
      ).size,
      3,
    )
    const again = await run(
      'store',
      ...connection,
      '--prefix',
      'e1-t',
      ...small,
    )
    assert.match(again.out[1]!, /templates written 0, policy unchanged/)
    assert.match(
      again.out.at(-1)!,
      /device commands 60, ssh sessions 4, system lines 40/,
    )
  })

  it('LSD2 --retention-days 90 installs the policy at 91 days; --malformed keeps a row aside', async () => {
    const { code, out } = await run(
      'store',
      ...connection,
      '--prefix',
      'e1-u',
      '--retention-days',
      '90',
      '--records',
      '5',
      '--sessions',
      '0',
      '--system',
      '0',
      '--malformed',
      '1',
    )
    assert.equal(code, 0)
    assert.match(out[1]!, /policy written \(delete at min_index_age 91d\)/)
    assert.equal(
      (fake.policies.get('e1-u-logs')!.policy as Json).states[0].transitions[0]
        .conditions.min_index_age,
      '91d',
    )
    assert.match(
      out.find((l) => l.startsWith('ack device_command'))!,
      /6 rows in \d+ ms, 1 refused and dropped$/,
    )
    assert.match(out.at(-1)!, /device commands 5, .* rejected 1/)
  })

  it('LSD3 a rejected batch fails the run, or with --retry is written again once OpenSearch answers', async () => {
    fake.itemStatus = (): number => 503
    const failed = await run(
      'store',
      ...connection,
      '--prefix',
      'e1-v',
      '--records',
      '3',
      '--sessions',
      '0',
      '--system',
      '0',
    )
    assert.equal(failed.code, 3)
    assert.match(
      failed.out.at(-1)!,
      /^rejected device_command batch 1\/1 after \d+ ms: StoreUnavailable: OpenSearch is unreachable/,
    )
    let calls = 0
    fake.itemStatus = (): number | undefined => (++calls <= 3 ? 503 : undefined)
    const retried = await run(
      'store',
      ...connection,
      '--prefix',
      'e1-v',
      '--records',
      '3',
      '--sessions',
      '0',
      '--system',
      '0',
      '--retry',
      '--retry-every',
      '0',
      '--no-install',
    )
    fake.itemStatus = undefined
    assert.equal(retried.code, 0)
    assert.match(retried.out[0]!, /^rejected device_command batch 1\/1/)
    assert.equal(retried.out.filter((l) => l.startsWith('rejected ')).length, 1)
    assert.equal(retried.out.filter((l) => l.startsWith('ack ')).length, 1)
  })

  it('LSD4 read prints pages with each filter, since, limit and the cursor; system lines go through OpenSearchSystemSource', async () => {
    await run('store', ...connection, '--prefix', 'e1-r', ...small)
    const paged = await run(
      'read',
      'device-commands',
      ...connection,
      '--prefix',
      'e1-r',
      '--device',
      'paged-1@w1',
      '--limit',
      '10',
      '--all',
    )
    assert.equal(paged.code, 0)
    assert.equal(paged.out.filter((l) => l.startsWith('page ')).length, 3)
    assert.equal(paged.out.at(-1), 'total 30 records, 30 distinct ids')
    const first = await run(
      'read',
      'device-commands',
      ...connection,
      '--prefix',
      'e1-r',
      '--limit',
      '7',
      '--pages',
      '1',
    )
    const next = /next (\S+)$/.exec(first.out[1]!)![1]!
    const second = await run(
      'read',
      'device-commands',
      ...connection,
      '--prefix',
      'e1-r',
      '--limit',
      '7',
      '--before',
      next,
      '--show',
    )
    assert.match(second.out[1]!, /^page 1: 7 records, first t1:dc:/)
    assert.equal(second.out.filter((l) => l.startsWith('{')).length, 7)
    for (const filter of [
      '--principal key:k1',
      '--lease lease-3',
      '--node w2',
      '--kind flow',
      '--flow flow-1',
      '--result failed',
      '--since 2h',
      '--until 1d',
    ]) {
      const result = await run(
        'read',
        'device-commands',
        ...connection,
        '--prefix',
        'e1-r',
        '--limit',
        '1000',
        ...filter.split(' '),
      )
      assert.equal(result.code, 0, filter)
      const total = Number(/^total (\d+)/.exec(result.out.at(-1)!)![1])
      assert(total > 0 && total < 60, `${filter}: ${total}`)
    }
    const open = await run(
      'read',
      'ssh-sessions',
      ...connection,
      '--prefix',
      'e1-r',
      '--open',
    )
    assert.equal(open.out.at(-1), 'total 0 records, 0 distinct ids')
    const machines = await run(
      'read',
      'ssh-sessions',
      ...connection,
      '--prefix',
      'e1-r',
      '--machine',
      'machine-1',
    )
    assert.equal(machines.out.at(-1), 'total 1 records, 1 distinct ids')
    const system = await run(
      'read',
      'system',
      ...connection,
      '--prefix',
      'e1-r',
      '--node',
      'w1',
      '--q',
      '[a*b?]',
    )
    assert.match(system.out[0]!, /through OpenSearchSystemSource$/)
    assert.equal(system.out.at(-1), 'total 1 records, 1 distinct ids')
    const engine = await run(
      'read',
      'system',
      ...connection,
      '--prefix',
      'e1-r',
      '--node',
      'w2',
      '--source',
      'masond',
      '--limit',
      '1000',
    )
    assert.equal(engine.out.at(-1), 'total 20 records, 20 distinct ids')
    const nobody = await run(
      'read',
      'system',
      ...connection,
      '--prefix',
      'e1-r',
      '--node',
      'never-seen',
    )
    assert.equal(nobody.code, 0)
    assert.equal(nobody.out.at(-1), 'total 0 records, 0 distinct ids')
  })

  it('LSD5 read failures: LogReadError 503 for system lines, StoreUnavailable and BadCursor for records', async () => {
    fake.down = true
    const system = await run(
      'read',
      'system',
      ...connection,
      '--prefix',
      'e1-r',
      '--node',
      'w1',
    )
    assert.equal(system.code, 3)
    assert.match(
      system.out.at(-1)!,
      /^LogReadError 503: OpenSearch is unreachable: /,
    )
    const records = await run(
      'read',
      'device-commands',
      ...connection,
      '--prefix',
      'e1-r',
    )
    assert.equal(records.code, 3)
    assert.match(
      records.out.at(-1)!,
      /^StoreUnavailable: OpenSearch is unreachable: /,
    )
    fake.down = false
    const cursor = await run(
      'read',
      'device-commands',
      ...connection,
      '--prefix',
      'e1-r',
      '--before',
      'nope!',
    )
    assert.equal(cursor.code, 3)
    assert.equal(
      cursor.out.at(-1),
      'BadCursor: The cursor is not one this log store made',
    )
  })

  it('LSD6 prune --now prints the deleted count; --retention-days 90 deletes none', async () => {
    await run('store', ...connection, '--prefix', 'e1-p', ...small)
    const none = await run(
      'prune',
      ...connection,
      '--prefix',
      'e1-p',
      '--now',
      '+31d',
      '--retention-days',
      '90',
    )
    assert.equal(none.code, 0)
    assert.match(
      none.out[0]!,
      /^pruned 0 records from e1-p \(retention 90 days, now /,
    )
    const all = await run(
      'prune',
      ...connection,
      '--prefix',
      'e1-p',
      '--now',
      '+31d',
    )
    assert.match(
      all.out[0]!,
      /^pruned 104 records from e1-p \(retention 30 days/,
    )
    assert.deepEqual(
      fake.indexNames().filter((n) => n.startsWith('e1-p-')),
      [],
    )
    const now = await run(
      'prune',
      ...connection,
      '--prefix',
      'e1-p',
      '--now',
      new Date().toISOString(),
    )
    assert.match(now.out[0]!, /^pruned 0 records/)
    const plain = await run('prune', ...connection, '--prefix', 'e1-p')
    assert.equal(plain.code, 0)
  })

  it('LSD7 a missing argument, a bad value or an unknown subcommand exits 2 with the usage', async () => {
    const cases: Array<[string[], RegExp]> = [
      [[], /^No subcommand$/],
      [['launch'], /^Unknown subcommand launch$/],
      [['store', '--user', 'a'], /^--url is required$/],
      [['store', '--url'], /^--url needs a value$/],
      [
        ['store', ...connection, '--prefix', 'p', '--records', '-1'],
        /^--records must be a whole number$/,
      ],
      [
        ['read', ...connection, '--prefix', 'p'],
        /^read needs device-commands, ssh-sessions or system$/,
      ],
      [
        ['read', 'system', ...connection, '--prefix', 'p'],
        /^read system needs --node$/,
      ],
      [
        [
          'read',
          'device-commands',
          ...connection,
          '--prefix',
          'p',
          '--limit',
          '0',
        ],
        /^--limit is 1 to 1000$/,
      ],
      [
        [
          'read',
          'device-commands',
          ...connection,
          '--prefix',
          'p',
          '--since',
          'yesterday',
        ],
        /^Not a time: yesterday$/,
      ],
    ]
    for (const [argv, message] of cases) {
      const { code, err } = await run(...argv)
      assert.equal(code, 2, argv.join(' '))
      assert.match(err[0]!, message)
      assert.equal(err[1], USAGE)
    }
    const refused = await run('store', ...connection, '--prefix', 'mason-ssh')
    assert.equal(refused.code, 1)
    assert.match(refused.err[0]!, /cannot contain the word ssh/)
  })

  it('LSD8 runs as a program: prints and exits with the code', async () => {
    const exec = promisify(execFile)
    await assert.rejects(
      exec(process.execPath, [driver, 'nope']),
      (e: { code?: number; stderr?: string }) =>
        e.code === 2 &&
        e.stderr!.includes('Usage: node lib/test/logStoreDriver.js'),
    )
    const { stdout } = await exec(process.execPath, [
      driver,
      'prune',
      ...connection,
      '--prefix',
      'e1-x',
    ])
    assert.match(stdout, /^pruned 0 records from e1-x/)
  })

  it('LSD9 times are ISO, relative before now, or + after now', () => {
    const now = Date.UTC(2026, 11, 2)
    assert.equal(timeArg('30m', now), now - 1_800_000)
    assert.equal(timeArg('2h', now), now - 7_200_000)
    assert.equal(timeArg('+31d', now), now + 31 * DAY)
    assert.equal(timeArg('2026-12-01T00:00:00Z', now), now - DAY)
    const rows = generate('g', now + 3_600_000, {
      records: 20,
      days: 2,
      sessions: 1,
      system: 2,
      nodes: 2,
      pagedDevice: 5,
      malformed: 1,
    })
    assert.equal(rows.commands.length, 21)
    assert.equal(
      rows.commands.filter((r) => r.data.includes('paged-1@')).length,
      5,
    )
    assert(rows.commands.every((r) => r.at <= now + 3_600_000))
    assert.equal(
      JSON.parse(rows.commands.find((r) => r.id === 'g:dc:0')!.data)
        .argsRedacted.text,
      'typed-0',
    )
    assert.equal(
      JSON.parse(rows.commands.find((r) => r.id === 'g:dc:13')!.data).error
        .length,
      1000,
    )
    assert.equal(rows.sessionEnds.length, 1)
    assert.deepEqual(
      rows.system.map((r) => r.id),
      [`w1:engine:g-daemon.log:0`, 'w2:masond:g:1'],
    )
  })

  it('LSD10 seed-local spreads records and sessions over the days in a fake local store', async () => {
    const db = path.join(dir, 'seed.sqlite')
    const seeded = await run(
      'seed-local',
      '--db',
      db,
      '--records',
      '320',
      '--sessions',
      '32',
      '--days',
      '32',
      '--run',
      's',
    )
    assert.equal(seeded.code, 0, seeded.err.join('\n'))
    assert.match(
      seeded.out[0]!,
      /^seeded 320 device commands and 32 ssh sessions over 32 days into /,
    )
    // Two of the 32 days are past the 30.
    assert.match(
      seeded.out[1]!,
      /^local store: device commands 320, ssh sessions 32, oldest \S+; within the last 30 days: 330$/,
    )
  })

  it('LSD11 switch --to opensearch prints the phases and copied/total, resumes from the saved cursor, and --to local puts the local store and the link source back', async () => {
    const db = path.join(dir, 'switch.sqlite')
    await run(
      'seed-local',
      '--db',
      db,
      '--records',
      '500',
      '--sessions',
      '20',
      '--days',
      '32',
      '--run',
      'w',
    )
    const prefix = ['--prefix', 'e2-test', '--page-size', '100']
    // A first run stopped after its first pages: the saved cursor.
    const { DatabaseSync } = await import('node:sqlite')
    const first = await run(
      'switch',
      '--db',
      db,
      '--to',
      'opensearch',
      ...connection,
      ...prefix,
    )
    assert.equal(first.code, 0, first.err.join('\n'))
    assert.equal(first.out[0], 'saved switch: none')
    const phases = first.out.filter((l) => l.startsWith('phase '))
    assert.match(
      phases[0]!,
      // Saved as the install step ends: the local drain still runs until
      // the copy pauses it.
      /^phase copy copied 0\/520 store local systemSource link drain running$/,
    )
    assert.match(
      phases.at(-1)!,
      /^phase done copied 490\/490 store opensearch systemSource opensearch drain running$/,
    )
    assert(first.out.includes('host configureNodes {"system":true,"tailMb":4}'))
    assert(first.out.includes('host useSystemSource opensearch'))
    assert(first.out.includes('host clearLocal'))
    assert(first.out.includes('audit logs.store opensearch'))
    assert(first.out.includes('local store: device commands 0, ssh sessions 0'))
    assert(
      first.out.includes(
        'opensearch e2-test: device commands 470, ssh sessions 20',
      ),
    )
    assert.equal(first.out.at(-1), 'switch: phase done copied 490/490')
    // Resume: a saved copy record carries on from its cursor.
    const handle = new DatabaseSync(db)
    const record = JSON.parse(
      (
        handle
          .prepare("SELECT value FROM log_meta WHERE key='switch'")
          .get() as { value: string }
      ).value,
    )
    handle.prepare("UPDATE log_meta SET value=? WHERE key='switch'").run(
      JSON.stringify({
        ...record,
        phase: 'copy',
        copied: 300,
        total: 520,
        cursor: {
          stream: 'device_command',
          before: Buffer.from(`${Date.now()}:zzz`).toString('base64url'),
        },
      }),
    )
    handle.close()
    // New records since: the resumed copy reads them from the cursor on.
    await run(
      'seed-local',
      '--db',
      db,
      '--records',
      '500',
      '--sessions',
      '20',
      '--days',
      '32',
      '--run',
      'v',
    )
    const resumed = await run(
      'switch',
      '--db',
      db,
      '--to',
      'opensearch',
      ...connection,
      ...prefix,
    )
    assert.equal(resumed.code, 0, resumed.err.join('\n'))
    assert.equal(
      resumed.out[0],
      'saved switch: phase copy, copied 300/520, cursor in device_command',
    )
    assert.match(
      resumed.out.find((l) => l.startsWith('phase '))!,
      // Its first page added to the saved 300.
      /^phase copy copied 400\/520 store local systemSource link drain held$/,
    )
    assert.equal(resumed.out.at(-1), 'switch: phase done copied 790/790')
    assert(
      resumed.out.includes(
        'opensearch e2-test: device commands 940, ssh sessions 40',
      ),
    )
    // Back to local.
    const back = await run(
      'switch',
      '--db',
      db,
      '--to',
      'local',
      ...connection,
      ...prefix,
    )
    assert.equal(back.code, 0, back.err.join('\n'))
    assert(back.out.includes('host configureNodes {"system":false,"tailMb":4}'))
    assert(back.out.includes('host useStore local'))
    assert(back.out.includes('host useSystemSource link'))
    assert(back.out.includes('audit logs.store local'))
    assert(
      back.out.includes(
        'in use: store local, systemSource link, flags {"system":false,"tailMb":4}',
      ),
    )
    assert(
      back.out.includes(
        'opensearch e2-test: device commands 940, ssh sessions 40',
      ),
    )
    assert.equal(back.out.at(-1), 'switch: none')
    const wrong = await run(
      'switch',
      '--db',
      db,
      '--to',
      'elsewhere',
      ...connection,
      ...prefix,
    )
    assert.equal(wrong.code, 2)
  })

  it('LSD12 bound --queue-mb 1 drops system lines, refuses a node record, holds the master’s, and accepts all again after a drain', async function () {
    // Filling a 1 MB queue a row at a time is a few thousand SQLite commits,
    // twice: well under a second on a fast disk, up to half a minute on a
    // slow virtual one.
    this.timeout(120_000)
    const bounded = await run(
      'bound',
      '--queue-mb',
      '1',
      '--db',
      path.join(dir, 'bound.sqlite'),
    )
    assert.equal(bounded.code, 0, bounded.err.join('\n'))
    const out = bounded.out
    assert.match(
      out[0]!,
      /^queue at its bound: \d+ node records accepted, \d+ rows, \d+ bytes of 1048576 \(1 MB\)$/,
    )
    assert.equal(
      out[1],
      'system lines dropped: 50 of 50 (from nodes and the master), droppedSystem 50',
    )
    assert.equal(out[2], "a node's record: refuse")
    assert.equal(out[3], "the master's own record: hold")
    assert.equal(
      out[4],
      'notice: Log send queue at its bound (1 MB): system lines are being dropped, nodes are holding records',
    )
    assert.equal(out[5], 'queue unchanged: true')
    assert.match(
      out[6]!,
      /^after a drain: 0 rows, 0 bytes; local store \d+ device commands$/,
    )
    assert.equal(
      out[7],
      'accepted again: system accept, node record accept, master record accept',
    )
    assert.equal(out[8], 'notice: none')
    const temp = await run('bound')
    assert.equal(temp.code, 0, temp.err.join('\n'))
  })

  /** Writes numbered lines and rotates as the engine's logger does. */
  function engineLog(file: string): {
    write: (n: number) => void
    rotate: () => void
  } {
    let next = 1
    let count = 0
    writeFileSync(file, '')
    return {
      write: (n): void => {
        for (let i = 0; i < n; i++) appendFileSync(file, `line ${next++}\n`)
      },
      rotate: (): void => {
        renameSync(file, `${file}.1`)
        writeFileSync(file, `-- log rotation 42 ${++count} --\n`)
      },
    }
  }

  it('LSD13 follow writes every line once across rotations, with a unique position each, and prints the reads that rotated and the gaps', async () => {
    const file = path.join(dir, 'follow-daemon.log')
    const lines = path.join(dir, 'follow-lines.txt')
    const positions = path.join(dir, 'follow-positions.txt')
    const log = engineLog(file)
    log.write(5)
    const running = run(
      'follow',
      '--file',
      file,
      '--out',
      lines,
      '--positions',
      positions,
      '--interval-ms',
      '20',
      '--for-ms',
      '600',
    )
    for (let i = 0; i < 4; i++) {
      await new Promise((resolve) => setTimeout(resolve, 60))
      log.write(5)
      log.rotate()
      log.write(5)
    }
    const { code, out } = await running
    assert.equal(code, 0)
    const written = readFileSync(lines, 'utf8').trim().split('\n')
    assert.deepEqual(
      written,
      Array.from({ length: 45 }, (_, i) => `line ${i + 1}`),
    )
    const spots = readFileSync(positions, 'utf8').trim().split('\n')
    assert.equal(spots.length, 45)
    assert.equal(new Set(spots).size, 45)
    assert.equal(new Set(spots.map((spot) => spot.split(':')[0])).size, 5)
    assert(
      out.some((line) =>
        /^read \d+: \d+ lines, 1 rotations, 0 missed$/.test(line),
      ),
      out.join('\n'),
    )
    assert.match(
      out.at(-2)!,
      /^reads: \d+, lines: 45, most rotations in one read: 1$/,
    )
    assert.equal(out.at(-1), 'gaps: 0')
    // Four rotations between two reads: two files missed, and said so.
    const gap = path.join(dir, 'gap-daemon.log')
    const gapLog = engineLog(gap)
    gapLog.write(1)
    const missed = run(
      'follow',
      '--file',
      gap,
      '--out',
      path.join(dir, 'gap.txt'),
      '--interval-ms',
      '400',
      '--for-ms',
      '100',
    )
    await new Promise((resolve) => setTimeout(resolve, 50))
    for (let i = 0; i < 4; i++) {
      gapLog.write(1)
      gapLog.rotate()
    }
    const result = await missed
    assert.equal(result.code, 0)
    assert(
      result.out.includes(
        "daemon.log rotated 2 more times than the follower could read; those files' lines were not read",
      ),
      result.out.join('\n'),
    )
    assert.equal(result.out.at(-1), 'gaps: 2')
    const bad = await run('follow', '--file', gap)
    assert.equal(bad.code, 2)
  })

  it('LSD14 follow stops at SIGTERM with a last read; tail trims a 3 MiB log to 1 MiB from a line boundary', async () => {
    const file = path.join(dir, 'term-daemon.log')
    const lines = path.join(dir, 'term-lines.txt')
    writeFileSync(file, 'one\n')
    const child = spawn(
      process.execPath,
      [
        driver,
        'follow',
        '--file',
        file,
        '--out',
        lines,
        '--interval-ms',
        '5000',
      ],
      { stdio: ['ignore', 'pipe', 'inherit'] },
    )
    let stdout = ''
    child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString()))
    for (
      let i = 0;
      i < 500 && readFileSync(lines, { flag: 'a+' }).length === 0;
      i++
    )
      await new Promise((resolve) => setTimeout(resolve, 10))
    appendFileSync(file, 'two\n')
    child.kill('SIGTERM')
    const [code] = (await once(child, 'exit')) as [number]
    assert.equal(code, 0)
    assert.equal(readFileSync(lines, 'utf8'), 'one\ntwo\n')
    assert.match(stdout, /gaps: 0\n$/)

    const role = path.join(dir, 'master.log')
    const line = (n: number): string =>
      `service ${String(n).padStart(8, '0')} ${'s'.repeat(50)}\n`
    writeFileSync(
      role,
      Array.from({ length: (3 * 1024 * 1024) / 64 }, (_, n) => line(n)).join(
        '',
      ),
    )
    const trimmed = await run('tail', '--file', role, '--tail-mb', '1')
    assert.equal(trimmed.code, 0, trimmed.err.join('\n'))
    assert.match(
      trimmed.out[0]!,
      /^trimmed .*master\.log: 3342336 -> \d+ bytes$/,
    )
    const size = statSync(role).size
    assert(size <= 1024 * 1024 && size > 1024 * 1024 - 64, String(size))
    assert.match(readFileSync(role, 'utf8'), /^service \d{8} s{50}\n/)
    const left = await run('tail', '--file', role, '--tail-mb', '1')
    assert.match(left.out[0]!, /^left .*: \d+ bytes, not over 2 MiB$/)
    assert.equal((await run('tail', '--file', role, '--tail-mb', '0')).code, 2)
  })

  it('LSD15 principal writes a 0600 header line the fake engine’s front socket accepts for that node, and prints only its path', async () => {
    const key = Buffer.alloc(32, 7)
    const keyFile = path.join(dir, 'principal.key')
    writeFileSync(keyFile, key, { mode: 0o600 })
    const header = path.join(dir, 'principal.hdr')
    const { code, out } = await run(
      'principal',
      '--key-file',
      keyFile,
      '--node',
      'e4',
      '--role',
      'admin',
      '--perms',
      'testDevices.read,testDevices.lease,testDevices.manage',
      '--out',
      header,
    )
    assert.equal(code, 0)
    assert.deepEqual(out, [header])
    assert.equal(statSync(header).mode & 0o777, 0o600)
    const text = readFileSync(header, 'utf8')
    const match = /^X-Mason-Principal: (v1\.[\w-]+\.[\w-]+)\n$/.exec(text)
    assert(match != null, text)
    const checked = verify(key, 'e4', match[1])
    assert('principal' in checked, JSON.stringify(checked))
    assert.equal(checked.principal.role, 'admin')
    assert.deepEqual(checked.principal.perms, [
      'testDevices.read',
      'testDevices.lease',
      'testDevices.manage',
    ])
    assert.deepEqual(verify(key, 'other', match[1]), {
      refused: 'another node',
    })
    writeFileSync(keyFile, 'short')
    assert.equal(
      (
        await run(
          'principal',
          '--key-file',
          keyFile,
          '--node',
          'e4',
          '--role',
          'admin',
          '--perms',
          'x',
          '--out',
          header,
        )
      ).code,
      2,
    )
  })
})
