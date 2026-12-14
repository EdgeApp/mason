import assert from 'node:assert/strict'
import { describe, it } from 'mocha'
import type { NodeSelector } from '../../types/mason/index.js'
import type { PoolAnswer } from './cloud/pools.js'
import {
  entryText,
  nodeText,
  PlacementTracker,
  type EntryStep,
} from './placement.js'

/** A tracker whose appends are kept, by `<job>/<stage>`, line by line. */
const tracker = (): {
  tracker: PlacementTracker
  log: (key: string) => string[]
  all: () => string[]
} => {
  const lines: Array<[string, string]> = []
  return {
    tracker: new PlacementTracker((job, stage, text) => {
      for (const line of text.split('\n').slice(0, -1))
        lines.push([`${job}/${stage}`, line])
    }),
    log: (key) => lines.filter(([at]) => at === key).map(([, line]) => line),
    all: () => lines.map(([at, line]) => `${at} ${line}`),
  }
}

const linux: NodeSelector = { type: 'on-prem', os: 'linux', arch: 'x64' }
const mac: NodeSelector = { type: 'on-prem', os: 'macos', labels: ['signing'] }

const answer = (
  fields: Partial<PoolAnswer> & { pool: string },
): PoolAnswer => ({
  reason: `Waiting for a ${fields.pool} machine to start`,
  serving: true,
  skipped: [],
  ...fields,
})

describe('Placement log', () => {
  it('names entries and nodes as the log does', () => {
    assert.equal(entryText(undefined), 'any node')
    assert.equal(entryText('android'), 'android')
    assert.equal(entryText({}), 'any node')
    assert.equal(entryText({ labels: [] }), 'any node')
    assert.equal(
      entryText({
        type: 'on-prem',
        os: 'linux',
        arch: 'x64',
        labels: ['builder'],
      }),
      'on-prem linux x64 [builder]',
    )
    assert.equal(entryText({ labels: ['a', 'b'] }), '[a, b]')
    assert.equal(
      nodeText({
        name: 'beer1',
        state: 'busy',
        with: [
          { project: 'TeamStation', number: 12, stage: 'build/android' },
          { project: 'Edge', number: 3, stage: 'test' },
        ],
      }),
      'beer1 busy with TeamStation #12 build/android, Edge #3 test',
    )
    assert.equal(
      nodeText({ name: 'bern', state: 'held', stage: 'build/ios' }),
      'bern held for build/ios',
    )
    // Another project's stages are counted, not named.
    assert.equal(
      nodeText({
        name: 'mac1',
        state: 'busy',
        with: [{ project: 'app', number: 4, stage: 'test' }],
        others: 1,
      }),
      'mac1 busy with app #4 test, and 1 stage of another project',
    )
    assert.equal(
      nodeText({ name: 'mac1', state: 'busy', with: [], others: 2 }),
      'mac1 busy (2 stages of other projects)',
    )
    assert.equal(
      nodeText({ name: 'mac1', state: 'held' }),
      'mac1 held for another run',
    )
    assert.equal(nodeText({ name: 'x', state: 'disabled' }), 'x disabled')
    assert.equal(
      nodeText({ name: 'x', state: 'quarantined', why: 'disk full' }),
      'x quarantined: disk full',
    )
    assert.equal(nodeText({ name: 'x', state: 'offline' }), 'x offline')
    assert.equal(nodeText({ name: 'x', state: 'draining' }), 'x draining')
    assert.equal(nodeText({ name: 'x', state: 'unfit' }), 'x cannot run it')
    assert.equal(
      nodeText({ name: 'x', state: 'unfit', blocked: true }),
      'x waits for a manual step on the Nodes or Settings page',
    )
  })

  it('U5.1 writes Looking for a node once, each entry’s nodes, nothing for an unchanged pass, and forgets a stage placed, cancelled or of an ended run', () => {
    const t = tracker()
    const entries = [linux, mac]
    const steps: EntryStep[] = [
      {
        index: 0,
        entry: linux,
        nodes: [
          {
            name: 'beer1',
            state: 'busy',
            with: [{ project: 'TeamStation', number: 7, stage: 'test' }],
          },
          { name: 'beer2', state: 'held', stage: 'build/ios' },
          { name: 'beer3', state: 'disabled' },
          { name: 'lager1', state: 'quarantined', why: 'disk full' },
          { name: 'lager2', state: 'offline' },
        ],
      },
      { index: 1, entry: mac, nodes: [] },
    ]
    t.tracker.walked('r1', 'build', { entries, steps })
    const first = [
      'Placement: Looking for a node: on-prem linux x64 | on-prem macos [signing]',
      'Placement: Entry 1 (on-prem linux x64): no free node — beer1 busy with TeamStation #7 test; beer2 held for build/ios; beer3 disabled; lager1 quarantined: disk full; lager2 offline',
      'Placement: Entry 2: no node matches',
    ]
    assert.deepEqual(t.log('r1/build'), first)
    // The same pass again writes nothing.
    t.tracker.walked('r1', 'build', { entries, steps })
    assert.deepEqual(t.log('r1/build'), first)
    // A change writes the summary again, without Looking.
    t.tracker.walked('r1', 'build', { entries, steps: steps.slice(1) })
    assert.deepEqual(t.log('r1/build').slice(3), [
      'Placement: Entry 2: no node matches',
    ])
    assert.deepEqual(t.tracker.keys(), ['r1/build'])
    // Placed: the line, and it is forgotten.
    t.tracker.walked('r1', 'build', {
      entries,
      steps: steps.slice(0, 1),
      placed: {
        node: 'bern',
        type: 'on-prem',
        os: 'macos',
        arch: 'arm64',
        entry: 1,
      },
    })
    assert.equal(
      t.log('r1/build').at(-1),
      'Placement: Placed on bern (on-prem macos arm64), entry 2 of 2',
    )
    assert.deepEqual(t.tracker.keys(), [])
    // A node with no type: no gap where the type goes.
    t.tracker.walked('r1', 'untyped', {
      entries,
      steps: steps.slice(0, 1),
      placed: { node: 'zzz', type: '', os: 'macos', arch: 'arm64', entry: 0 },
    })
    assert.equal(
      t.log('r1/untyped').at(-1),
      'Placement: Placed on zzz (macos arm64), entry 1 of 2',
    )
    // Cancelled, and a run that ends, are forgotten too.
    t.tracker.walked('r1', 'a', { entries, steps })
    t.tracker.walked('r1', 'b', { entries, steps })
    t.tracker.walked('r2', 'a', { entries, steps })
    t.tracker.drop('r1', 'a')
    assert.deepEqual(t.tracker.keys(), ['r1/b', 'r2/a'])
    t.tracker.drop('r2')
    t.tracker.drop('r1')
    assert.deepEqual(t.tracker.keys(), [])
    // Setup's reason, when no pool says why it waits.
    t.tracker.walked('r3', '@setup', {
      entries: [{ labels: ['setup'] }],
      steps: [{ index: 0, entry: { labels: ['setup'] }, nodes: [] }],
      reason: 'No connected node is labelled setup',
    })
    assert.deepEqual(t.log('r3/@setup'), [
      'Placement: Looking for a node: [setup]',
      'Placement: Entry 1: no node matches',
      'Placement: Waiting: No connected node is labelled setup',
    ])
  })

  it('U5.2 names the pools skipped, then the machine it starts or the pool it waits for', () => {
    const t = tracker()
    const step = (pool: PoolAnswer): EntryStep[] => [
      { index: 0, entry: linux, nodes: [], answer: pool },
    ]
    t.tracker.walked('r1', 'build', {
      entries: [linux],
      steps: step(
        answer({
          pool: 'corona',
          reason: 'Starting a corona machine',
          skipped: [
            { pool: 'milk-tart-pool', reason: 'Its VM host milk is offline' },
          ],
          starting: 'proxmox on corona, 9000, 4c-8g-64d',
        }),
      ),
    })
    t.tracker.walked('r1', 'build', {
      entries: [linux],
      steps: step(answer({ pool: 'corona' })),
    })
    assert.deepEqual(t.log('r1/build').slice(2), [
      'Placement: Skipping pool milk-tart-pool: Its VM host milk is offline',
      'Placement: Starting a corona machine (proxmox on corona, 9000, 4c-8g-64d)',
      'Placement: Entry 1: no node matches',
      'Placement: Waiting for corona: Waiting for a corona machine to start',
    ])
    // A last pool that cannot serve is skipped too.
    t.tracker.walked('r1', 'build', {
      entries: [linux],
      steps: step(
        answer({ pool: 'corona', reason: 'Backing off', serving: false }),
      ),
    })
    assert.equal(
      t.log('r1/build').at(-1),
      'Placement: Skipping pool corona: Backing off',
    )
  })

  it('U5.3 a wait that moves from one pool to another falls back from it, with its last reason', () => {
    const t = tracker()
    const walk = (pool: PoolAnswer): void => {
      t.tracker.walked('r1', 'build', {
        entries: [linux],
        steps: [{ index: 0, entry: linux, nodes: [], answer: pool }],
      })
    }
    walk(answer({ pool: 'corona' }))
    walk(
      answer({
        pool: 'modelo',
        reason: 'Starting a modelo machine',
        skipped: [
          {
            pool: 'corona',
            reason:
              'The last corona machine failed its setup: connect EHOSTUNREACH',
          },
        ],
      }),
    )
    assert.equal(
      t.log('r1/build').at(-1),
      'Placement: Falling back from corona to modelo: The last corona machine failed its setup: connect EHOSTUNREACH',
    )
    // With the pool it left not asked this pass, its last reason seen.
    walk(answer({ pool: 'corona' }))
    assert.equal(
      t.log('r1/build').at(-1),
      'Placement: Falling back from modelo to corona: Starting a modelo machine',
    )
  })

  it('U5.6 a pool machine’s events reach only the stages and setup waiting on that pool', () => {
    const t = tracker()
    const on = (job: string, stage: string, pool: string): void => {
      t.tracker.walked(job, stage, {
        entries: [linux],
        steps: [
          { index: 0, entry: linux, nodes: [], answer: answer({ pool }) },
        ],
      })
    }
    on('r1', 'build', 'corona')
    on('r1', '@setup', 'corona')
    on('r2', 'test', 'modelo')
    t.tracker.walked('r3', 'lint', {
      entries: [linux],
      steps: [{ index: 0, entry: linux, nodes: [] }],
    })
    const before = t.all().length
    t.tracker.event({ pool: 'corona', machine: 4, text: 'first boot started' })
    assert.deepEqual(t.all().slice(before), [
      'r1/build Placement: corona machine 4: first boot started',
      'r1/@setup Placement: corona machine 4: first boot started',
    ])
  })

  it('rewrites a summary when a node changes state, not when a busy node’s stages or a hold’s stage change', () => {
    const t = tracker()
    const walk = (nodes: EntryStep['nodes']): void => {
      t.tracker.walked('r1', 'build', {
        entries: [linux],
        steps: [{ index: 0, entry: linux, nodes }],
      })
    }
    const busy = (stage: string): EntryStep['nodes'][number] => ({
      name: 'beer1',
      state: 'busy',
      with: [{ project: 'TeamStation', number: 7, stage }],
    })
    walk([busy('test'), { name: 'beer2', state: 'held', stage: 'a' }])
    const written = t.log('r1/build').length
    walk([busy('lint'), { name: 'beer2', state: 'held', stage: 'b' }])
    walk([busy('build'), { name: 'beer2', state: 'held' }])
    assert.equal(t.log('r1/build').length, written)
    walk([busy('build'), { name: 'beer2', state: 'offline' }])
    assert.equal(
      t.log('r1/build').at(-1),
      'Placement: Entry 1 (on-prem linux x64): no free node — beer1 busy with TeamStation #7 build; beer2 offline',
    )
  })

  it('stops relaying a pool’s events to a stage no longer waiting on it, and still falls back from it', () => {
    const t = tracker()
    const walk = (pool?: PoolAnswer): void => {
      t.tracker.walked('r1', 'build', {
        entries: [linux],
        steps: [
          {
            index: 0,
            entry: linux,
            nodes: [],
            ...(pool == null ? {} : { answer: pool }),
          },
        ],
      })
    }
    walk(answer({ pool: 'corona', reason: 'Starting a corona machine' }))
    walk()
    const before = t.all().length
    t.tracker.event({ pool: 'corona', machine: 4, text: 'first boot started' })
    assert.equal(t.all().length, before)
    walk(answer({ pool: 'modelo' }))
    assert.equal(
      t.log('r1/build').at(-1),
      'Placement: Falling back from corona to modelo: Starting a corona machine',
    )
    // A pool's own event names no machine.
    t.tracker.event({
      pool: 'modelo',
      text: 'backing off 5 min: No public address is free',
    })
    assert.equal(
      t.log('r1/build').at(-1),
      'Placement: modelo: backing off 5 min: No public address is free',
    )
  })

  it('says a wait for locks once, and a log that cannot be written changes nothing', () => {
    const t = tracker()
    t.tracker.walked('r1', 'deploy', {
      entries: [linux],
      steps: [],
      reason: 'Waiting for its locks: store',
    })
    assert.equal(
      t.log('r1/deploy').at(-1),
      'Placement: Waiting for its locks: store',
    )
    const failing = new PlacementTracker(() => {
      throw Object.assign(new Error('ENOSPC: no space left on device'), {
        code: 'ENOSPC',
      })
    })
    failing.walked('r1', 'build', { entries: [linux], steps: [] })
    failing.holding('r1', 'build', 'bern')
    failing.event({ pool: 'corona', machine: 1, text: 'created' })
    assert.deepEqual(failing.keys(), ['r1/build'])
  })

  it('U5.7 writes holds and their release', () => {
    const t = tracker()
    t.tracker.holding('r1', 'build/ios', 'bern')
    t.tracker.released('r1', 'build/ios', 'bern', 'Apple signing failed')
    assert.deepEqual(t.log('r1/build/ios'), [
      'Placement: Holding bern while Apple signing is prepared',
      'Placement: Released bern: Apple signing failed',
    ])
  })
})
