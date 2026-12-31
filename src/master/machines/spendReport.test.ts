import assert from 'node:assert/strict'
import { describe, it } from 'mocha'
import { asTestMachineSpend } from '../../shared/api/testMachines.js'
import type { SpendRow } from './spend.js'
import {
  spendReport,
  spendSpan,
  type SpendReportOptions,
} from './spendReport.js'

describe('The spend report', () => {
  const machine = (
    item: string,
    owner: string,
    dollars: number,
    more: Partial<SpendRow> = {},
  ): SpendRow => ({
    kind: 'testMachines',
    item,
    owner,
    hours: 2,
    dollars,
    labels: [],
    ...more,
  })
  /** One charge of each kind, as its source answers it. */
  const charges: SpendRow[] = [
    machine('tm-1', 'key:k1', 10, {
      labels: ['sweep', 'gate'],
      project: 'web',
    }),
    machine('tm-2', 'key:k1', 5, { labels: ['sweep', 'sweep'] }),
    machine('tm-3', 'key:k2', 3),
    // Taken by k2 of k1's machine, and copied to another region.
    ...['ts-1', 'ts-1@sfo3'].map(
      (item): SpendRow => ({
        kind: 'testSnapshots',
        item,
        owner: 'key:k2',
        hours: 24,
        dollars: 1,
        labels: ['sweep', 'gate'],
        project: 'web',
      }),
    ),
    {
      kind: 'testStorage',
      item: 'space',
      owner: 'key:k2',
      dollars: 0.5,
      labels: ['e2e'],
    },
    { kind: 'deviceFarm', owner: 'account:1', dollars: 4 },
    { kind: 'deviceFarm', owner: 'deviceFarm', dollars: 2 },
    {
      kind: 'pools',
      item: 'linux',
      poolMachine: 7,
      owner: 'pool linux',
      hours: 10,
      dollars: 20,
    },
    { kind: 'pools', item: 'linux', owner: 'pool linux', dollars: 0.25 },
  ]
  const TOTAL = 46.75
  const options = (
    more: Partial<SpendReportOptions> = {},
  ): SpendReportOptions => ({
    month: '2026-12',
    nameOf: (owner) => `<${owner}>`,
    ...more,
  })
  const snapshots = { count: 1, dollars: 2, included: true }

  it('U6 lists every kind by key, largest first, the pools as one', () => {
    const answer = spendReport(charges, 'key', options())
    assert.deepEqual(answer, {
      month: '2026-12',
      by: 'key',
      rows: [
        {
          key: 'pools',
          name: '<pools>',
          machines: 1,
          hours: 10,
          dollars: 20.25,
        },
        { key: 'key:k1', name: '<key:k1>', machines: 2, hours: 4, dollars: 15 },
        {
          key: 'key:k2',
          name: '<key:k2>',
          machines: 1,
          hours: 2,
          dollars: 5.5,
        },
        {
          key: 'account:1',
          name: '<account:1>',
          machines: 0,
          hours: 0,
          dollars: 4,
        },
        {
          key: 'deviceFarm',
          name: '<deviceFarm>',
          machines: 0,
          hours: 0,
          dollars: 2,
        },
      ],
      total: TOTAL,
      snapshots,
    })
    assert.deepEqual(asTestMachineSpend(answer), {
      ...answer,
      more: undefined,
      unread: undefined,
      rows: answer.rows.map((row) => ({
        ...row,
        label: undefined,
        project: undefined,
      })),
    })
  })

  it('U6 counts a charge whole under each of its labels, once under one given twice, and once in the total', () => {
    const answer = spendReport(charges, 'label', options())
    assert.deepEqual(answer.rows, [
      { label: 'pools', machines: 1, hours: 10, dollars: 20.25 },
      { label: 'sweep', machines: 2, hours: 4, dollars: 17 },
      { label: 'gate', machines: 1, hours: 2, dollars: 12 },
      { label: 'none', machines: 1, hours: 2, dollars: 9 },
      { label: 'e2e', machines: 0, hours: 0, dollars: 0.5 },
    ])
    assert.equal(answer.total, TOTAL)
  })

  it('U6 splits a pool machine between the projects that used it and the pools; equal rows go by name', () => {
    const shares = new Map([
      [
        7,
        new Map([
          ['web', 0.5],
          ['app', 0.2],
        ]),
      ],
    ])
    const answer = spendReport(charges, 'project', options({ shares }))
    assert.deepEqual(answer.rows, [
      { project: 'web', machines: 2, hours: 7, dollars: 22 },
      { project: 'none', machines: 2, hours: 4, dollars: 14.5 },
      { project: 'pools', machines: 1, hours: 3, dollars: 6.25 },
      { project: 'app', machines: 1, hours: 2, dollars: 4 },
    ])
    assert.equal(answer.total, TOTAL)
    // One used all its life leaves nothing for the pools, rounding aside.
    const pool = charges.filter((row) => row.poolMachine != null)
    const thirds = new Map([
      [7, new Map(['c', 'b', 'a'].map((name) => [name, 1 / 3]))],
    ])
    assert.deepEqual(
      spendReport(pool, 'project', options({ shares: thirds })).rows.map(
        (row) => row.project,
      ),
      ['a', 'b', 'c'],
    )
    // With no shares it is all the pools'.
    assert.deepEqual(spendReport(pool, 'project', options()).rows, [
      { project: 'pools', machines: 1, hours: 10, dollars: 20 },
    ])
  })

  it('U6 names the eight largest keys alone, and with a limit sums the rest', () => {
    const many = Array.from({ length: 12 }, (_, i) =>
      machine(`tm-${i}`, `key:k${String(i).padStart(2, '0')}`, i + 1),
    )
    const asked: string[] = []
    const nameOf = (owner: string): string => {
      asked.push(owner)
      return owner.toUpperCase()
    }
    const all = spendReport(many, 'key', options({ nameOf }))
    assert.equal(all.rows.length, 12)
    assert.equal('more' in all, false)
    assert.deepEqual(
      asked,
      ['11', '10', '09', '08', '07', '06', '05', '04'].map((k) => `key:k${k}`),
    )
    assert.deepEqual(
      all.rows.map((row) => row.name != null),
      Array.from({ length: 12 }, (_, i) => i < 8),
    )
    const short = spendReport(many, 'key', options({ limit: 8 }))
    assert.deepEqual(
      short.rows.map((row) => row.dollars),
      [12, 11, 10, 9, 8, 7, 6, 5],
    )
    assert.deepEqual(short.more, { count: 4, dollars: 10 })
    assert.equal(short.total, 78)
    assert.equal(
      'more' in spendReport(many, 'key', options({ limit: 12 })),
      false,
    )
    // A name is asked for by key alone.
    asked.length = 0
    spendReport(many, 'label', options({ nameOf }))
    spendReport(many, 'project', options({ nameOf }))
    assert.deepEqual(asked, [])
  })

  it('U6 lists a caller of free machines alone without a limit, and not at all with one; nothing else free is listed', () => {
    const free = [
      machine('tm-1', 'key:k1', 1),
      machine('tm-2', 'key:free', 0),
      { ...charges[3]!, owner: 'key:none', dollars: 0, hours: 0 },
    ]
    const all = spendReport(free, 'key', options())
    assert.deepEqual(all.rows.at(-1), {
      key: 'key:free',
      name: '<key:free>',
      machines: 1,
      hours: 2,
      dollars: 0,
    })
    assert.equal(all.rows.length, 2)
    // A snapshot with no time in the month is not stored in it.
    assert.equal(all.snapshots.count, 0)
    for (const limit of [1, 8]) {
      const short = spendReport(free, 'key', options({ limit }))
      assert.deepEqual(
        short.rows.map((row) => row.key),
        ['key:k1'],
      )
      assert.equal('more' in short, false)
    }
    assert.deepEqual(
      spendReport(free.slice(1), 'key', options({ limit: 8 })).rows,
      [],
    )
  })

  it('U6 shows one caller their own charges and the instance’s snapshots, which their rows do not hold', () => {
    for (const by of ['key', 'label', 'project'] as const) {
      const own = spendReport(charges, by, options({ owner: 'key:k1' }))
      assert.equal(own.total, 15)
      assert(own.rows.every((row) => row[by] !== 'pools'))
      assert.deepEqual(own.snapshots, { count: 1, dollars: 2 })
    }
    assert.deepEqual(spendReport(charges, 'key', options({ owner: 'key:x' })), {
      month: '2026-12',
      by: 'key',
      rows: [],
      total: 0,
      snapshots: { count: 1, dollars: 2 },
    })
  })

  it('U6 names the kinds that could not be read, and is silent when all were', () => {
    assert.deepEqual(
      spendReport([], 'key', options({ unread: ['pools', 'testSnapshots'] })),
      {
        month: '2026-12',
        by: 'key',
        rows: [],
        total: 0,
        snapshots: { count: 0, dollars: 0, included: true },
        unread: ['pools', 'testSnapshots'],
      },
    )
    assert.equal(
      'unread' in spendReport([], 'key', options({ unread: [] })),
      false,
    )
  })

  it('U6 reads a month up to now, a past one whole, a later one as nothing, and refuses what is no month', () => {
    const now = Date.UTC(2026, 11, 2, 12)
    const dec = Date.UTC(2026, 11, 1)
    const jan = Date.UTC(2027, 0, 1)
    assert.deepEqual(spendSpan(undefined, now), {
      month: '2026-12',
      start: dec,
      end: now,
    })
    assert.deepEqual(spendSpan('2026-12', now), spendSpan(undefined, now))
    assert.deepEqual(spendSpan('2026-12', dec), {
      month: '2026-12',
      start: dec,
      end: dec,
    })
    assert.deepEqual(spendSpan('2026-11', now), {
      month: '2026-11',
      start: Date.UTC(2026, 10, 1),
      end: dec,
    })
    assert.deepEqual(spendSpan('2027-01', now), {
      month: '2027-01',
      start: jan,
      end: jan,
    })
    for (const month of [
      '2026-13',
      '2026-00',
      '2026-1',
      '26-01',
      '',
      '2026-12-01',
    ])
      assert.throws(() => spendSpan(month, now), /^Error: month is YYYY-MM$/)
  })
})
