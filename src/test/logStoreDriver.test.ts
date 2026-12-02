import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { after, before, beforeEach, describe, it } from 'mocha'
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
      /6 rows in \d+ ms, 1 kept in e1-u-rejected-\*$/,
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
})
