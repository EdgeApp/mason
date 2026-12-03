import assert from 'node:assert/strict'
import { describe, it } from 'mocha'
import { Link, type MethodTable } from '../../link/link.js'
import { memoryPair } from '../../link/wire.js'
import { logNodeMethods } from '../../node/logForwarder.js'
import {
  encodeTailCursor,
  SystemLogRing,
  SystemLogTail,
} from '../../node/systemLog.js'
import { LogReadError } from './store.js'
import { LinkSystemLogSource, type SystemLogMember } from './systemSource.js'
import { LOGS_TAIL } from './types.js'

/** A master's link to a node whose methods the test gives. */
function pair(nodeMethods: MethodTable): { master: Link; node: Link } {
  const [a, b] = memoryPair()
  const master = new Link(a, {
    localRole: 'master',
    peerRole: 'worker',
    dialer: true,
    methods: {},
    peer: { fingerprint: 'fp-w1', version: 'test' },
  })
  const node = new Link(b, {
    localRole: 'worker',
    peerRole: 'master',
    dialer: false,
    methods: nodeMethods,
  })
  return { master, node }
}

const tailOf = (
  node: string,
  role: 'master' | 'worker' | 'host',
  lines: string[],
): SystemLogTail => {
  let at = Date.parse('2026-12-02T12:00:00.000Z')
  const ring = new SystemLogRing(100, () => at++)
  for (const text of lines) ring.push(text)
  return new SystemLogTail({
    data: '/nonexistent-mason-data',
    role,
    node: (): string => node,
    ring,
    env: {},
  })
}

const rejectsWith = async (
  promise: Promise<unknown>,
  status: number,
  message: RegExp,
): Promise<void> => {
  await assert.rejects(promise, (error: unknown) => {
    assert(error instanceof LogReadError, String(error))
    assert.equal(error.status, status)
    assert.match(error.message, message)
    return true
  })
}

describe('LinkSystemLogSource: system lines read from the node itself', () => {
  const members = (connected = true): SystemLogMember[] => [
    { name: 'm', role: 'master', fingerprint: 'fp-m', connected: true },
    { name: 'w1', role: 'worker', fingerprint: 'fp-w1', connected },
    { name: 'h', role: 'host', fingerprint: 'fp-h', connected: false },
  ]

  it('reads the master’s own name in process, and a node’s over its link, newest first and paged', async () => {
    const local = tailOf('m', 'master', ['Data: /srv/m', 'listening on 1'])
    const w1 = tailOf('w1', 'worker', ['one', 'two', 'three'])
    const { master, node } = pair(logNodeMethods({ tail: w1 }))
    try {
      const source = new LinkSystemLogSource({
        members: (): SystemLogMember[] => members(),
        link: (fingerprint): Link | undefined =>
          fingerprint === 'fp-w1' ? master : undefined,
        local,
      })
      assert.equal(source.kind, 'link')
      const own = await source.lines({ node: 'm', q: 'listening', limit: 10 })
      assert.deepEqual(
        own.records.map((line) => [line.node, line.role, line.text]),
        [['m', 'master', 'listening on 1']],
      )
      assert.equal(own.next, undefined)
      const page = await source.lines({ node: 'w1', limit: 2 })
      assert.deepEqual(
        page.records.map((line) => [line.node, line.role, line.text]),
        [
          ['w1', 'worker', 'three'],
          ['w1', 'worker', 'two'],
        ],
      )
      assert.equal(typeof page.next, 'string')
      const rest = await source.lines({
        node: 'w1',
        before: page.next!,
        limit: 2,
      })
      assert.deepEqual(
        rest.records.map((line) => line.text),
        ['one'],
      )
      assert.equal(rest.next, undefined)
      // With no CA yet the master is no member: its own name still reads in process.
      const early = new LinkSystemLogSource({
        members: (): SystemLogMember[] => [],
        link: (): Link | undefined => undefined,
        local,
      })
      assert.equal(
        (await early.lines({ node: 'm', limit: 1 })).records.length,
        1,
      )
    } finally {
      master.close()
      node.close()
    }
  })

  it('answers 404 for a name no member has, 503 for a node that is not connected, and refuses a cursor it did not make', async () => {
    const closed = pair({})
    closed.master.close()
    const source = new LinkSystemLogSource({
      members: (): SystemLogMember[] => members(false),
      link: (fingerprint): Link | undefined =>
        fingerprint === 'fp-h' ? closed.master : undefined,
    })
    await rejectsWith(
      source.lines({ node: 'nowhere', limit: 5 }),
      404,
      /^unknown node nowhere$/,
    )
    // The master's own name, with no local tail to read.
    await rejectsWith(
      source.lines({ node: 'm', limit: 5 }),
      404,
      /unknown node m/,
    )
    await rejectsWith(
      source.lines({ node: 'w1', limit: 5 }),
      503,
      /^node w1 is not connected$/,
    )
    // Connected in the list, but its link is gone or closed.
    const gone = new LinkSystemLogSource({
      members: (): SystemLogMember[] =>
        members(true).map((m) => ({ ...m, connected: true })),
      link: (fingerprint): Link | undefined =>
        fingerprint === 'fp-h' ? closed.master : undefined,
    })
    await rejectsWith(
      gone.lines({ node: 'w1', limit: 5 }),
      503,
      /not connected/,
    )
    await rejectsWith(gone.lines({ node: 'h', limit: 5 }), 503, /not connected/)
    await assert.rejects(
      source.lines({ node: 'w1', before: 'junk', limit: 5 }),
      /not one this node made/,
    )
    // A well-formed cursor passes the check and reaches the node's answer.
    await rejectsWith(
      source.lines({
        node: 'w1',
        before: encodeTailCursor(
          `${'1'.padStart(15, '0')}:m:${'2'.padStart(15, '0')}`,
        ),
        limit: 5,
      }),
      503,
      /not connected/,
    )
  })

  it('a node that times out is not connected; one that fails or answers nonsense says so with 503', async () => {
    const cases: Array<[MethodTable, RegExp]> = [
      // A node that never answers.
      [
        { requests: { [LOGS_TAIL]: () => new Promise(() => undefined) } },
        /^node w1 is not connected$/,
      ],
      // A node without a tail of its own.
      [
        logNodeMethods({}),
        /^node w1 could not read its system log: This node keeps no system log$/,
      ],
      // A node that answers something else.
      [
        { requests: { [LOGS_TAIL]: () => ({ rows: [] }) } },
        /could not read its system log: a malformed answer/,
      ],
      [
        { requests: { [LOGS_TAIL]: () => null } },
        /could not read its system log: a malformed answer/,
      ],
    ]
    for (const [methods, message] of cases) {
      const { master, node } = pair(methods)
      try {
        const source = new LinkSystemLogSource({
          members: (): SystemLogMember[] => members(),
          link: (): Link | undefined => master,
          timeoutMs: 200,
        })
        await rejectsWith(source.lines({ node: 'w1', limit: 5 }), 503, message)
      } finally {
        master.close()
        node.close()
      }
    }
    // The node checks the query it is given too.
    const { master, node } = pair(
      logNodeMethods({ tail: tailOf('w1', 'worker', []) }),
    )
    try {
      await assert.rejects(
        master.request(LOGS_TAIL, { limit: 0 }),
        /limit is 1 to 1000/,
      )
      // The link closing mid-request is a node that is not connected.
      const source = new LinkSystemLogSource({
        members: (): SystemLogMember[] => members(),
        link: (): Link | undefined => master,
      })
      const pending = source.lines({ node: 'w1', limit: 5 })
      master.close()
      await rejectsWith(pending, 503, /not connected/)
    } finally {
      node.close()
    }
  })
})
