import assert from 'node:assert/strict'
import { describe, it } from 'mocha'
import {
  BadCursor,
  containsPattern,
  decodeCursor,
  deviceCommandSearch,
  encodeCursor,
  pageOf,
  sshSessionSearch,
  systemLineSearch,
} from './query.js'

describe('OpenSearch queries', () => {
  it('OSQ1 each device-command filter becomes its term, with since and until as a range on at', () => {
    const search = deviceCommandSearch({
      device: 'pixel@w1',
      principal: 'key:k1',
      lease: 'lease-1',
      node: 'w1',
      kind: 'step',
      flow: 'flow-1',
      result: 'failed',
      since: 1000,
      until: 2000,
      limit: 100,
    })
    assert.deepEqual(search, {
      size: 101,
      sort: [{ at: { order: 'desc' } }, { id: { order: 'desc' } }],
      query: {
        bool: {
          filter: [
            { term: { deviceId: 'pixel@w1' } },
            { term: { principal: 'key:k1' } },
            { term: { leaseId: 'lease-1' } },
            { term: { node: 'w1' } },
            { term: { kind: 'step' } },
            { term: { flowId: 'flow-1' } },
            { term: { result: 'failed' } },
            { range: { at: { gte: 1000, lte: 2000, format: 'epoch_millis' } } },
          ],
        },
      },
      track_total_hits: false,
    })
    assert.deepEqual(
      deviceCommandSearch({ since: 5, limit: 1 }).query.bool.filter,
      [{ range: { at: { gte: 5, format: 'epoch_millis' } } }],
    )
    assert.deepEqual(
      deviceCommandSearch({ until: 5, limit: 1 }).query.bool.filter,
      [{ range: { at: { lte: 5, format: 'epoch_millis' } } }],
    )
    assert.deepEqual(deviceCommandSearch({ limit: 1 }).query, {
      bool: { filter: [] },
    })
  })

  it('OSQ2 SSH sessions sort by start; open=true is must_not exists end, open=false exists end', () => {
    const open = sshSessionSearch({
      principal: 'key:k',
      machine: 'm1',
      open: true,
      since: 1,
      limit: 10,
    })
    assert.deepEqual(open.sort, [
      { start: { order: 'desc' } },
      { id: { order: 'desc' } },
    ])
    assert.deepEqual(open.query, {
      bool: {
        filter: [
          { term: { principal: 'key:k' } },
          { term: { machine: 'm1' } },
          { range: { start: { gte: 1, format: 'epoch_millis' } } },
        ],
        must_not: [{ exists: { field: 'end' } }],
      },
    })
    assert.deepEqual(sshSessionSearch({ open: false, limit: 10 }).query, {
      bool: { filter: [{ exists: { field: 'end' } }] },
    })
  })

  it('OSQ3 system lines filter by node, source and q as an escaped wildcard on text.raw', () => {
    assert.deepEqual(
      systemLineSearch({
        node: 'w1',
        source: 'engine',
        q: 'a*b?c\\d',
        until: 9,
        limit: 1000,
      }).query.bool.filter,
      [
        { term: { node: 'w1' } },
        { term: { source: 'engine' } },
        { wildcard: { 'text.raw': { value: '*a\\*b\\?c\\\\d*' } } },
        { range: { at: { lte: 9, format: 'epoch_millis' } } },
      ],
    )
    assert.deepEqual(
      systemLineSearch({ node: 'w1', q: '', limit: 5 }).query.bool.filter,
      [{ term: { node: 'w1' } }],
    )
    assert.equal(containsPattern('plain'), '*plain*')
  })

  it('OSQ4 the cursor round-trips into search_after; a bad cursor is BadCursor', () => {
    const cursor = encodeCursor([1764633600000, 'r:dc:7'])
    assert.match(cursor, /^[A-Za-z0-9_-]+$/)
    assert.deepEqual(decodeCursor(cursor), [1764633600000, 'r:dc:7'])
    assert.deepEqual(
      deviceCommandSearch({ before: cursor, limit: 2 }).search_after,
      [1764633600000, 'r:dc:7'],
    )
    for (const bad of [
      'not base64!',
      Buffer.from('not json').toString('base64url'),
      encodeCursor(['a', 'b']),
      encodeCursor([1]),
      encodeCursor([1, 2]),
      Buffer.from('{"a":1}').toString('base64url'),
      Buffer.from('[1e999,"x"]').toString('base64url'),
    ])
      assert.throws(
        () => decodeCursor(bad),
        (e: unknown) =>
          e instanceof BadCursor &&
          e.message === 'The cursor is not one this log store made',
      )
    assert.throws(
      () => systemLineSearch({ node: 'w1', before: 'x.y', limit: 1 }),
      BadCursor,
    )
  })

  it('OSQ5 a page has next only when there is one more hit, from the last returned hit', () => {
    const hits = (
      n: number,
    ): {
      hits: {
        hits: Array<{
          _index: string
          _id: string
          _source: { id: string }
          sort: unknown[]
        }>
      }
    } => ({
      hits: {
        hits: Array.from({ length: n }, (_, i) => ({
          _index: 'x',
          _id: `${i}`,
          _source: { id: `${i}` },
          sort: [100 - i, `${i}`],
        })),
      },
    })
    assert.deepEqual(pageOf(hits(2), 2), {
      records: [{ id: '0' }, { id: '1' }],
    })
    const page = pageOf(hits(3), 2)
    assert.deepEqual(page.records, [{ id: '0' }, { id: '1' }])
    assert.deepEqual(decodeCursor(page.next!), [99, '1'])
    assert.deepEqual(pageOf(hits(0), 5), { records: [] })
  })
})
