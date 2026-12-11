import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, it } from 'mocha'
import { Link } from '../link/link.js'
import { memoryPair } from '../link/wire.js'
import type { TartFacts } from '../shared/api/vmHosts.js'
import { FakeTart } from '../test/fakeTart.js'
import { VmHost } from '../vmhost/host.js'
import { WorkerRuntime } from './stage.js'

const root = (): string =>
  mkdtempSync(
    path.join(process.env.MASON_TEST_ROOT ?? os.tmpdir(), 'worker-vmhost-'),
  )

/** A worker with a VM host over FakeTart, its helper faked, linked to a master. */
function worker(
  options: { helper?: boolean; hosts?: boolean; installFails?: string } = {},
): {
  runtime: WorkerRuntime
  tart: FakeTart
  master: Link
  inventories: Array<{ vmHost?: TartFacts }>
  helperOps: string[]
} {
  const dir = root()
  const tart = new FakeTart()
  tart.installed = false
  const socket = path.join(dir, 'helper.sock')
  if (options.helper !== false) writeFileSync(socket, '')
  const helperOps: string[] = []
  const inventories: Array<{ vmHost?: TartFacts }> = []
  const [a, b] = memoryPair()
  const master = new Link(a, {
    localRole: 'master',
    peerRole: 'worker',
    dialer: true,
    methods: {
      events: {
        'node.inventory': (params): void => {
          inventories.push(
            (params as { inventory: { vmHost?: TartFacts } }).inventory,
          )
        },
      },
    },
  })
  // The worker's link to its master, once made.
  const held: { link?: Link } = {}
  const runtime: WorkerRuntime = new WorkerRuntime({
    dir,
    db: new DatabaseSync(path.join(dir, 'worker.sqlite')),
    version: '2.5.0',
    link: () => held.link,
    assignment: () => undefined,
    helperSocket: socket,
    helperWatchMs: 60_000,
    systemRun: async () => ({ code: 1, stdout: '', stderr: 'not here' }),
    helper: async (op): Promise<unknown> => {
      helperOps.push(op)
      if (op !== 'tart.install') return null
      if (options.installFails != null) throw new Error(options.installFails)
      tart.installed = true
      return {
        tartVersion: '2.43.0',
        homebrew: '7.0.20',
        homebrewInstalled: true,
        steps: ['Trusted openai/tools/softnet', 'Installed openai/tools/tart'],
      }
    },
    ...(options.hosts === false
      ? {}
      : {
          vmHost: new VmHost({
            dir: path.join(dir, 'vmhost'),
            tart: tart.cli(),
            resources: () => ({
              cores: 10,
              memoryMb: 65536,
              diskGb: 994,
              freeDiskGb: 290,
            }),
            sleep: async () => undefined,
          }),
        }),
  })
  held.link = new Link(b, {
    localRole: 'worker',
    peerRole: 'master',
    dialer: false,
    methods: runtime.methods(),
  })
  return { runtime, tart, master, inventories, helperOps }
}

async function until(check: () => boolean): Promise<void> {
  for (let tries = 0; !check(); tries++) {
    if (tries > 500) throw new Error('Timed out')
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

describe('a worker as a VM host', () => {
  it('U3.5 reports its VM host in its inventory, Tart missing until installed, and installs Tart through the helper', async () => {
    const { runtime, master, inventories, helperOps } = worker()
    await runtime.refreshSystem()
    assert.equal(runtime.inventory().vmHost?.tartVersion, null)
    await until(() => inventories.length > 0)
    assert.equal(inventories.at(-1)?.vmHost?.cores, 10)
    const result = (await master.request('vmhost.installTart', {})) as {
      ok: boolean
      log: string
      facts: TartFacts
    }
    assert.equal(result.ok, true)
    assert.equal(
      result.log,
      'Installed Homebrew 7.0.20\nTrusted openai/tools/softnet\nInstalled openai/tools/tart\nInstalled Tart 2.43.0\n',
    )
    assert.equal(result.facts.tartVersion, '2.43.0')
    assert.deepEqual(helperOps, ['tart.install'])
    assert.equal(runtime.inventory().vmHost?.tartVersion, '2.43.0')
    await until(() => inventories.at(-1)?.vmHost?.tartVersion === '2.43.0')
    // A VM made through the worker is in the facts the master is told of next.
    await master.request('vmhost.create', {
      name: 'mason-w-1',
      image: 'ubuntu',
      cpus: 2,
      memoryGb: 2,
      diskGb: 20,
    })
    await until(() => inventories.at(-1)?.vmHost?.vms.length === 1)
    assert.deepEqual(
      inventories.at(-1)?.vmHost?.vms.map((vm) => [vm.name, vm.cpus]),
      [['mason-w-1', 2]],
    )
    await runtime.stop()
  })

  it('U3.6 refuses to install Tart without the helper, reports a failed install, and a worker that hosts no VMs reports none', async () => {
    const bare = worker({ helper: false })
    const refused = (await bare.master.request('vmhost.installTart', {})) as {
      ok: boolean
      error: string
    }
    assert.deepEqual(
      [refused.ok, refused.error],
      [false, 'The helper is not installed: run sudo mason worker --install'],
    )
    assert.deepEqual(bare.helperOps, [])
    await bare.runtime.stop()
    const failing = worker({ installFails: 'brew: Error: no bottle' })
    const failed = (await failing.master.request('vmhost.installTart', {})) as {
      ok: boolean
      error: string
      facts: TartFacts
    }
    assert.deepEqual(
      [failed.ok, failed.error, failed.facts.tartVersion],
      [false, 'brew: Error: no bottle', null],
    )
    await failing.runtime.stop()
    const none = worker({ hosts: false })
    await none.runtime.refreshSystem()
    assert.equal(none.runtime.inventory().vmHost, undefined)
    await assert.rejects(
      none.master.request('vmhost.facts', {}),
      /does not host VMs/,
    )
    await none.runtime.stop()
  })
})
