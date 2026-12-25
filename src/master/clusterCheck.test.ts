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
        revision: 10,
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
    ])
    const fake = {
      changes: {
        revision: () => 10,
        behind: (from: number, to: number) => to - from,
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
        syncing: ['has not finished its opening sync with the master'],
        synced: [],
        earlier: [],
        updating: [],
      },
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
