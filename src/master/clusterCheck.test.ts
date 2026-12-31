import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync } from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { after, before, describe, it } from 'mocha'
import { controlRequest } from '../node/control.js'
import type { RunningNode } from '../node/serve.js'
import { cluster, type Cluster } from '../test/cluster.js'
import { version } from '../version.js'
import { Changes } from './changes.js'
import {
  clusterCheck,
  formatCheck,
  type ClusterReport,
} from './clusterCheck.js'
import { MasterDatabase } from './database.js'
import type { Master } from './runtime.js'
import { UPDATE_WAIT_MS, Updates, type UpdateState } from './updates.js'

describe('Cluster check', function () {
  this.timeout(120_000)
  let c: Cluster
  let host: RunningNode
  before(async () => {
    const root = mkdtempSync(
      path.join(realpathSync(process.env.MASON_TEST_ROOT!), 'check-'),
    )
    c = await cluster(path.join(root, 'cluster'), { workers: [{ name: 'w' }] })
    host = await c.startHost('host')
  })
  after(async () => {
    await c?.close()
  })

  it('U19.1 is green when every node is linked, current and caught up, and names what is not', async () => {
    const master = c.master.master!
    let report: ClusterReport | undefined
    for (let tries = 0; tries < 100; tries++) {
      report = (await controlRequest(
        c.master.dir,
        'cluster.check',
      )) as ClusterReport
      if (report.green) break
      await new Promise((resolve) => setTimeout(resolve, 200))
    }
    assert(report!.green, formatCheck(report!))
    assert.deepEqual(
      report!.nodes.map((node) => [node.role, node.name]).sort(),
      [
        ['host', 'host'],
        ['worker', 'w'],
      ],
    )
    const hostCheck = report!.nodes.find((node) => node.role === 'host')!
    assert.deepEqual(hostCheck.cache, {
      revision: report!.master.revision,
      lag: 0,
      outbox: 0,
      refused: 0,
    })
    assert.equal(hostCheck.version, version)
    assert.match(formatCheck(report!), /All green\./)
    // A quarantined worker and a waiting outbox message are named.
    const worker = master.registry.list().find((node) => node.name === 'w')!
    master.database.db
      .prepare('UPDATE worker_inventory SET quarantine=? WHERE fingerprint=?')
      .run('a process outlived its stage', worker.fingerprint)
    host.host!.outbox.enqueue('prepare', { build: 1, device: 1 })
    // The cluster check names the problem and fails while something needs a person.
    const failing = await clusterCheck(master)
    const report2 = (await controlRequest(
      c.master.dir,
      'cluster.check',
    )) as ClusterReport
    assert.equal(report2.green, false)
    assert.match(formatCheck(report2), /is quarantined/)
    assert(!failing.green)
    assert.deepEqual(
      failing.nodes.find((node) => node.name === 'w')!.problems,
      ['is quarantined: a process outlived its stage'],
    )
    const text = formatCheck(failing)
    assert.match(text, /✗ worker w/)
    assert.match(text, /Something needs a person\./)
  })

  it('U19.1 names a host that has not finished its opening sync, unless it is updating or too old to say', async () => {
    const status = (online?: boolean): unknown => ({
      request: async (): Promise<unknown> => ({
        revision: online === false ? 10 : 18,
        outbox: 0,
        refused: 0,
        version,
        ...(online == null ? {} : { online }),
      }),
    })
    const links = new Map<string, unknown>([
      ['syncing', status(false)],
      ['synced', status(true)],
      ['earlier', status()],
      ['updating', status(false)],
      ['asked', status(true)],
      ['settling', status(false)],
      ['settled', status(true)],
      ['stuck', status(false)],
    ])
    const update = (state: UpdateState['status'], ago = 0): UpdateState => ({
      version,
      status: state,
      at: Date.now() - ago,
    })
    // A host the master upgraded is back on the release: its row says so.
    const updates: Record<string, UpdateState> = {
      asked: update('sending'),
      settling: update('installed'),
      settled: update('installed'),
      stuck: update('installed', UPDATE_WAIT_MS),
    }
    const fake = {
      changes: {
        revision: () => 18,
        behind: (from: number, to: number) => to - from,
      },
      updates: {
        current: () => undefined,
        state: (name: string) => updates[name],
      },
      registry: {
        list: () =>
          [...links.keys()].map((name) => ({
            name,
            role: 'host',
            fingerprint: name,
            host: '192.0.2.1',
            version,
          })),
        link: (fingerprint: string) => links.get(fingerprint),
      },
      cloudHosts: {
        list: () => [
          { fingerprint: 'updating', state: 'updating', version: '99.0.0' },
        ],
      },
    } as unknown as Master
    const report = await clusterCheck(fake, 50)
    assert.deepEqual(
      Object.fromEntries(
        report.nodes.map((entry) => [entry.name, entry.problems]),
      ),
      {
        syncing: [
          'has not finished its opening sync with the master',
          'is 8 changes behind',
        ],
        synced: [],
        earlier: [],
        updating: [],
        asked: [],
        settling: [],
        settled: [],
        stuck: [
          'has not finished its opening sync with the master',
          'is 8 changes behind',
        ],
      },
    )
    assert.deepEqual(
      report.nodes
        .filter((entry) => entry.updating != null)
        .map((entry) => entry.name),
      ['updating', 'asked', 'settling'],
    )
    assert(!report.green)
  })

  it('U19.1 counts the changes a host lacks on a restored master, whose log starts far above the host', async () => {
    const database = new MasterDatabase(new DatabaseSync(':memory:'))
    // What a restore leaves: one row, at the time of the restore.
    const restoredAt = Date.UTC(2026, 11, 24)
    database.db.exec('DELETE FROM change_log')
    database.db
      .prepare(
        "INSERT INTO change_log(revision,entity,key,operation,at) VALUES(?,'restore','*','put',?)",
      )
      .run(restoredAt, restoredAt)
    database.change('account', 1)
    database.change('account', 1)
    const revisions = new Map([
      ['new', 0],
      ['old', 5000],
      ['one behind', restoredAt + 1],
      ['synced', restoredAt + 2],
    ])
    const fake = {
      changes: new Changes(database, (_area, value) => value),
      registry: {
        list: () =>
          [...revisions.keys()].map((name) => ({
            name,
            role: 'host',
            fingerprint: name,
            host: '192.0.2.1',
            version,
          })),
        link: (name: string) => ({
          request: async (): Promise<unknown> => {
            // A change made while the host answers is not one it lacks.
            database.change('account', 1)
            return {
              revision: revisions.get(name),
              outbox: 0,
              refused: 0,
              version,
            }
          },
        }),
      },
    } as unknown as Master
    const report = await clusterCheck(fake, 50)
    assert.deepEqual(
      report.nodes.map((node) => [node.name, node.cache!.lag, node.problems]),
      [
        ['new', 3, ['is 3 changes behind']],
        ['old', 3, ['is 3 changes behind']],
        ['one behind', 1, ['is 1 changes behind']],
        ['synced', 0, []],
      ],
    )
    database.db.close()
  })

  it('U12 shows a worker or host the master is upgrading as updating, for 20 minutes, and why one could not', async () => {
    const [x] = version.split('.')
    const next = `${x}.999.0`
    const now = Date.now()
    const states: Record<string, UpdateState | undefined> = {
      sending: { version: next, status: 'sending', at: now },
      stopping: { version: next, status: 'sending', at: now },
      restarting: { version: next, status: 'installed', at: now },
      late: {
        version: next,
        status: 'installed',
        at: now - UPDATE_WAIT_MS - 1,
      },
      silent: { version: next, status: 'sending', at: now - UPDATE_WAIT_MS },
      failed: { version: next, status: 'failed', reason: 'No disk', at: now },
      // On the release, or a later one, its state says nothing more.
      back: { version, status: 'installed', at: now },
      busy: undefined,
      waiting: undefined,
      pooled: undefined,
    }
    const older = '0.0.1'
    for (const role of ['worker', 'host'] as const) {
      const report = await clusterCheck(
        {
          // An updating host is a change behind, or does not answer.
          changes: {
            revision: () => 1,
            behind: (from: number, to: number) => to - from,
          },
          registry: {
            list: () =>
              Object.keys(states).map((name) => ({
                name,
                role,
                fingerprint: name,
                host: '192.0.2.1',
                version: name === 'back' ? version : older,
              })),
            // One that restarts is not linked for a while.
            link: (name: string) =>
              name === 'restarting'
                ? undefined
                : {
                    request: async (): Promise<unknown> => {
                      if (name === 'stopping') throw new Error('Link closed')
                      return {
                        revision: name === 'sending' ? 0 : 1,
                        outbox: 0,
                        refused: 0,
                        version: name === 'back' ? version : older,
                      }
                    },
                  },
          },
          updates: {
            current: () => next,
            state: (name: string) => states[name],
            waitsFor: (name: string) =>
              name === 'waiting' ? 'builder' : undefined,
          },
          database: {
            db: {
              prepare: (): unknown => ({
                get: (): unknown => ({ quarantine: null, updated: 0 }),
              }),
            },
          },
        } as unknown as Master,
        50,
      )
      const behind = `runs Mason ${older}, the master ${version}`
      assert.deepEqual(
        Object.fromEntries(
          report.nodes.map((node) => [
            node.name,
            [node.updating, ...node.problems],
          ]),
        ),
        {
          sending: [next],
          stopping: [next],
          restarting: [next],
          late: [undefined, behind],
          silent: [undefined, behind],
          failed: [undefined, `could not update to ${next}: No disk`, behind],
          back: [undefined],
          busy: [undefined, behind],
          waiting: [
            undefined,
            `${behind}; waits to update until builder is idle`,
          ],
          pooled: [undefined, behind],
        },
        role,
      )
      assert(!report.green)
      const text = formatCheck(report)
      assert.match(
        text,
        new RegExp(`… ${role.padEnd(6)} sending .*updating to ${next}`),
      )
      assert.match(text, /failed could not update to \S+: No disk/)
    }
  })

  it('U16 names a worker whose files are not root’s, unless the master is sending the release again', async () => {
    const problem = 'root runs Mason only from …. Run sudo mason update on it'
    const check = async (
      state: UpdateState | undefined,
      files: string | null,
    ): Promise<unknown[]> => {
      const db = new DatabaseSync(':memory:')
      db.exec(
        'CREATE TABLE worker_inventory(fingerprint,inventory,quarantine,updated)',
      )
      db.prepare('INSERT INTO worker_inventory VALUES(?,?,NULL,0)').run(
        'w',
        JSON.stringify(
          files == null ? {} : { files: { problem: files, renewable: true } },
        ),
      )
      const { nodes } = await clusterCheck({
        changes: { revision: () => 1 },
        registry: {
          list: () => [
            { name: 'w', role: 'worker', fingerprint: 'w', host: 'h', version },
          ],
          link: () => ({}),
        },
        updates: { current: () => version, state: () => state },
        database: { db },
      } as unknown as Master)
      db.close()
      return [nodes[0]!.updating, ...nodes[0]!.problems]
    }
    assert.deepEqual(await check(undefined, null), [undefined])
    assert.deepEqual(await check(undefined, problem), [
      undefined,
      `has files that are not root’s: ${problem}`,
    ])
    assert.deepEqual(
      await check({ version, status: 'sending', at: Date.now() }, problem),
      [version],
    )
  })

  it('U12 reads the nodes once, and a tick the current release once, however many nodes are behind', async () => {
    const counts = async (each: number): Promise<number[]> => {
      let lists = 0
      let currents = 0
      const older = '0.0.1'
      const nodes = (['host', 'worker'] as const).flatMap((role) =>
        Array.from({ length: each }, (_, i) => ({
          name: `${role}${i}`,
          role,
          fingerprint: `${role}${i}`,
          host: '192.0.2.1',
          version: older,
        })),
      )
      const registry = {
        list: (): unknown => {
          lists++
          return nodes
        },
        hostname: (): string => 'one',
        link: (): unknown => ({
          peer: { version: older },
          request: async (): Promise<unknown> => ({
            revision: 1,
            outbox: 0,
            refused: 0,
            version: older,
          }),
        }),
      }
      const updates = new Updates(
        registry as never,
        {
          current: () => {
            currents++
            return '0.0.2'
          },
        } as never,
        () => undefined,
        () => true,
      )
      await updates.tick()
      const tick = [lists, currents]
      lists = 0
      currents = 0
      const report = await clusterCheck(
        {
          changes: { revision: () => 1, behind: () => 0 },
          registry,
          updates,
          database: {
            db: {
              prepare: (): unknown => ({
                get: (): unknown => ({ quarantine: null, updated: 0 }),
              }),
            },
          },
        } as unknown as Master,
        50,
      )
      assert.equal(
        report.nodes.filter((node) =>
          node.problems.some((line) => line.includes('waits to update')),
        ).length,
        each,
      )
      return [...tick, lists, currents]
    }
    assert.deepEqual(await counts(1), [1, 1, 1, 1])
    assert.deepEqual(await counts(20), [1, 1, 1, 1])
  })

  it('U19.1 reports lag, outbox depth, refused messages, versions, unlinked nodes and hosts that do not answer', async () => {
    const node = (
      name: string,
      role: 'worker' | 'host',
      extra: Record<string, unknown> = {},
    ): Record<string, unknown> => ({
      name,
      role,
      fingerprint: name,
      host: '192.0.2.1',
      ...extra,
    })
    const links = new Map<string, unknown>([
      [
        'lagging',
        {
          request: async (): Promise<unknown> => ({
            revision: 7,
            outbox: 2,
            refused: 1,
            version: '0.0.1',
          }),
        },
      ],
      [
        'silent',
        {
          request: async (): Promise<never> => {
            throw new Error('host.status timed out')
          },
        },
      ],
      ['worker', {}],
    ])
    const fake = {
      changes: {
        revision: () => 10,
        behind: (from: number, to: number) => to - from,
      },
      registry: {
        list: () => [
          node('lagging', 'host'),
          node('silent', 'host', { version }),
          node('worker', 'worker', { version: '0.0.2' }),
          node('gone', 'worker'),
          node('local', 'worker', { host: 'in-process', version }),
        ],
        link: (fingerprint: string) => links.get(fingerprint),
      },
      database: {
        db: {
          prepare: (): { get: (fingerprint: string) => unknown } => ({
            get: (fingerprint: string): unknown =>
              fingerprint === 'local'
                ? { quarantine: null, updated: 1000 }
                : undefined,
          }),
        },
      },
    } as unknown as Master
    const report = await clusterCheck(fake, 50)
    const problems = Object.fromEntries(
      report.nodes.map((entry) => [entry.name, entry.problems]),
    )
    assert.deepEqual(problems, {
      lagging: [
        `runs Mason 0.0.1, the master ${version}`,
        'is 3 changes behind',
        'has 2 outbox messages waiting',
        'has 1 refused outbox messages',
      ],
      silent: ['did not answer: host.status timed out'],
      worker: [
        `runs Mason 0.0.2, the master ${version}`,
        'has sent no inventory',
      ],
      gone: ['not linked', 'has sent no inventory'],
      local: [],
    })
    assert(!report.green)
    const text = formatCheck(report, 6000)
    assert.match(text, /NOT LINKED/)
    assert.match(text, /cache 7 \(3 behind\), outbox 2, refused 1/)
    assert.match(text, /inventory 5s ago/)
    assert.match(
      formatCheck({ master: { version, revision: 0 }, nodes: [], green: true }),
      /No nodes are paired\.\nAll green\./,
    )
  })
})
