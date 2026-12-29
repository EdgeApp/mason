// Holder sessions through every real piece at once: a master and a worker,
// each with the built mason-engine over mock devices, the built mason CLI and
// the built JavaScript client, under one API key. Skipped unless
// MASON_HOLDER_E2E=1; it needs `make engine-build`, `npm run build` in the
// root and in npm/mason, and MASON_ARTIFACTS, where each scenario writes the
// log that proves it. Run it compiled, from lib/:
//
//   MASON_HOLDER_E2E=1 MASON_ARTIFACTS=<dir> npx mocha \
//     --require=./lib/test/fixtureRoots.test.js --timeout 900000 \
//     lib/master/holderReap.e2e.test.js
import assert from 'node:assert/strict'
import { spawn, type ChildProcess } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  writeFileSync,
} from 'node:fs'
import { createServer, type AddressInfo } from 'node:net'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { after, before, describe, it } from 'mocha'
import { asHolderAnswer, type HolderView } from '../shared/api/holders.js'
import { cluster, type Cluster } from '../test/cluster.js'
import { HolderAgent, type AgentAnswer } from '../test/holderAgent.js'
import { TestCloud } from '../test/testerRig.js'
import type { Permission } from '../shared/permissions.js'
import { version } from '../version.js'
import type { PlatformCatalog } from './machines/providers.js'
import { localOperator } from './roles.js'

// Replies are read field by field.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any

const DEVICES = ['hr-1', 'hr-2', 'hr-3']
const PAIR = 'pair-1.example.com'

/** A port nothing listens on: both engines' mesh listeners are on this computer. */
async function freePort(): Promise<number> {
  const server = createServer()
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  await new Promise((resolve) => server.close(resolve))
  return port
}

/** The rig's DigitalOcean account, whose machines take an address pair. */
class PairCloud extends TestCloud {
  /** A machine whose destroy fails once, and from then on hangs until `free`. */
  stuck?: { id: string; asked: number; free: Promise<void> }

  override async destroy(id: string): Promise<void> {
    const { stuck } = this
    if (id === stuck?.id) {
      if (++stuck.asked === 1) throw new Error('the provider is busy')
      await stuck.free
    }
    await super.destroy(id)
  }

  override async platforms(): Promise<PlatformCatalog> {
    const catalog = await super.platforms()
    return {
      ...catalog,
      offers: catalog.offers.map((offer) => ({
        ...offer,
        capabilities: { ...offer.capabilities, addressPair: true },
      })),
    }
  }
}

/**
 * The JavaScript client's program: it leases hr-2, makes a test machine with
 * an address pair, prints both on one line, and then only stays alive.
 */
const CLIENT = `
const { Mason, MasonMaster } = await import(process.env.CLIENT_ENTRY)
const { MASON_URL: url, MASON_API_KEY: token, MASON_PIN: pin } = process.env
const mason = await Mason.connect({ url: url + '/api/v2/test-devices', token, pin })
const master = MasonMaster.connect({ url, token, pin })
const device = await mason.lease({ device: 'hr-2', attach: false })
const machine = await master.testMachines.create({
  platform: { os: 'ubuntu', version: '24.04' },
  ttlMinutes: 60,
  purpose: 'holder reap',
  addressPair: true,
})
console.log(JSON.stringify({ lease: device.lease.id, machine: machine.id }))
setInterval(() => {}, 1000)
`

describe('Holder sessions, full stack', function () {
  this.timeout(900_000)
  const enabled = process.env.MASON_HOLDER_E2E === '1'
  const bin = path.resolve('dist/engine/bin')
  const client = path.resolve('npm/mason/dist/esm/index.js')
  let artifacts: string
  let c: Cluster
  let cloud: PairCloud
  let env: NodeJS.ProcessEnv
  /** Where a scenario may write a file of its own. */
  let scratch: string
  /** The worker's name in the mesh, which its devices' ids end with. */
  let worker: string
  const agents: HolderAgent[] = []
  const children: ChildProcess[] = []

  before(async function () {
    if (!enabled) this.skip()
    for (const file of [
      path.join(bin, 'mason-engine'),
      path.join(bin, 'mason'),
      client,
    ])
      if (!existsSync(file)) throw new Error(`Not built: ${file}`)
    if (!process.env.MASON_ARTIFACTS)
      throw new Error('MASON_ARTIFACTS names no directory')
    artifacts = process.env.MASON_ARTIFACTS
    mkdirSync(artifacts, { recursive: true })

    const root = mkdtempSync(
      path.join(realpathSync(process.env.MASON_TEST_ROOT!), 'holder-reap-'),
    )
    scratch = root
    cloud = new PairCloud(root)
    cloud.addReservedIp('203.0.113.10', 'nyc3')
    cloud.domains_.add('example.com')
    cloud.addRecord('example.com', 'pair-1', '203.0.113.10')
    c = await cluster(path.join(root, 'cluster'), {
      workers: [{ name: 'bench', meshPort: await freePort() }],
      master: { meshPort: await freePort() },
      engine: {
        binary: path.join(bin, 'mason-engine'),
        env: {
          ...process.env,
          MASON_ENGINE_DISCOVERY: 'mock',
          MAESTRO_D_MOCK_DEVICES: DEVICES.join(','),
          MAESTRO_D_CODE_SIGN_CLONE_ROOT: path.join(root, 'clones'),
        },
      },
      masterOptions: {
        cloud: {
          provider: () => cloud,
          publicAddress: async () => '203.0.113.7',
          github: () => ({ repository: 'EdgeApp/mason', version }),
          releaseAssets: async () => [
            `mason-${version}-linux-x64.tar.gz`,
            'install.sh',
          ],
        },
      },
    })
    const master = c.master.master!
    await master.settings.set(localOperator, 'cloudAccounts', {
      accounts: [
        {
          id: 'do',
          name: 'do',
          provider: 'digitalocean',
          key: 'dop_v1_' + 'a'.repeat(64),
        },
      ],
    })
    await master.settings.set(localOperator, 'cloud', {
      monthlyBudget: 200,
      pools: [
        {
          name: 'testers',
          type: 'linux',
          account: 'do',
          region: 'nyc3',
          size: 's-1vcpu-2gb',
          image: 'ubuntu-24-04-x64',
          labels: ['tester'],
          maxNodes: 2,
          ttlMinutes: 60,
        },
      ],
    })
    await master.addressPairs.import(localOperator, { names: [PAIR] })

    // A remote caller is granted only a shared device: the worker shares all
    // three, the master's own engine none, so every lease lands on the worker.
    const bench = encodeURIComponent(c.fingerprint('bench'))
    await c.until(
      () =>
        master.nodeDevices.view(c.fingerprint('bench')).discovered.length ===
        DEVICES.length,
      30_000,
      'the worker’s devices',
    )
    for (const id of DEVICES) {
      const put = await c.api('PUT', `/api/v2/nodes/${bench}/devices/${id}`, {})
      assert.equal(put.status, 200, put.text)
    }
    worker = master.nodeDevices.view(c.fingerprint('bench')).node.meshName!
    await eventually(
      30,
      'the worker’s devices, and no other, in the master’s listing',
      async () =>
        (await get('/api/v2/test-devices/devices')).devices
          .map((device: Json) => device.id)
          .sort()
          .join() === DEVICES.map((id) => `${id}@${worker}`).join(),
    )

    const url = `https://127.0.0.1:${new URL(c.master.web!.url).port}`
    const pin = c.master.identity.pin
    const may = [
      'testDevices.read',
      'testDevices.lease',
      'testMachines.lease',
    ] as const
    const keyOf = (name: string, permissions: Permission[]): string =>
      master.keys.create(localOperator, { name, role: 'manager', permissions })
        .token
    const key = keyOf('agents', [...may])
    // A person's key that may end any lease.
    const boss = keyOf('boss', [...may, 'testDevices.manage'])
    // One home for every agent, as on one computer.
    const home = path.join(root, 'home')
    mkdirSync(path.join(home, '.mason'), { recursive: true, mode: 0o700 })
    writeFileSync(
      path.join(home, '.mason', 'config.json'),
      JSON.stringify({
        version: 1,
        defaults: {},
        targets: {
          hr: { url, pin, key, node: 'master' },
          boss: { url, pin, key: boss, node: 'master' },
        },
      }),
      { mode: 0o600 },
    )
    env = {
      ...Object.fromEntries(
        Object.entries(process.env).filter(
          ([name]) => !/^(MASON|MAESTRO)_/.test(name),
        ),
      ),
      HOME: home,
      PATH: `${bin}:${process.env.PATH}`,
      MASON_URL: url,
      MASON_API_KEY: key,
      MASON_PIN: pin,
    }
  })
  after(async () => {
    for (const agent of agents) await agent.kill()
    for (const child of children) child.kill('SIGKILL')
    await c?.close()
    await cloud?.close()
  })

  const get = async (route: string): Promise<Json> => {
    const reply = await c.api('GET', route)
    assert.equal(reply.status, 200, reply.text)
    return reply.json
  }
  /** The live lease on a device, as an administrator lists it. */
  const leaseOn = async (device: string): Promise<Json> =>
    (await get('/api/v2/test-devices/leases')).leases.find(
      (lease: Json) => lease.device === `${device}@${worker}`,
    )
  const session = async (id: string): Promise<HolderView> =>
    asHolderAnswer(await get(`/api/v2/holders/${id}`)).holder

  /** Waits until `check` holds, and answers the seconds it took. */
  const eventually = async (
    limitSec: number,
    label: string,
    check: () => Promise<boolean>,
    everyMs = 500,
  ): Promise<number> => {
    const from = Date.now()
    for (;;) {
      if (await check()) return (Date.now() - from) / 1000
      if (Date.now() - from > limitSec * 1000)
        throw new Error(`Not within ${limitSec} s: ${label}`)
      await delay(everyMs)
    }
  }

  /** A proving log: `$` lines and what they printed. It is written whether or not the scenario passes. */
  const logged = async (
    file: string,
    run: (note: (line: string) => void) => Promise<void>,
  ): Promise<void> => {
    const lines: string[] = []
    try {
      await run((line) => lines.push(line))
    } catch (error) {
      lines.push(`FAILED: ${(error as Error).message}`)
      throw error
    } finally {
      writeFileSync(path.join(artifacts, file), lines.join('\n') + '\n')
    }
  }

  /** Starts an agent; its answer runs a command line, noting it under `name`. */
  const start = (
    name: string,
    note: (line: string) => void,
  ): {
    agent: HolderAgent
    run: (command: string, code?: number) => Promise<AgentAnswer>
  } => {
    const agent = HolderAgent.start(env)
    agents.push(agent)
    return {
      agent,
      run: async (command, code = 0): Promise<AgentAnswer> => {
        const ran = await agent.run(command)
        note(`${name} $ ${command}`)
        for (const text of [ran.stdout, ran.stderr])
          if (text.trim() !== '') note(text.trimEnd())
        note(`(exit ${ran.code})`)
        assert.equal(ran.code, code, `${command}: ${ran.stdout}${ran.stderr}`)
        return ran
      },
    }
  }

  /** Starts the JavaScript client's program, and answers what it leased and made. */
  const startClient = async (
    note: (line: string) => void,
  ): Promise<{
    child: ChildProcess
    made: { lease: string; machine: string }
  }> => {
    note('$ node --input-type=module -e "$CLIENT"')
    const child = spawn(
      process.execPath,
      ['--input-type=module', '-e', CLIENT],
      {
        env: { ...env, CLIENT_ENTRY: pathToFileURL(client).href },
        stdio: ['ignore', 'pipe', 'inherit'],
      },
    )
    children.push(child)
    const line = await new Promise<string>((resolve, reject) => {
      createInterface({ input: child.stdout }).once('line', resolve)
      child.once('exit', (code) =>
        reject(new Error(`The client exited ${code} before it was ready`)),
      )
    })
    note(line)
    return {
      child,
      made: JSON.parse(line) as { lease: string; machine: string },
    }
  }

  it('E7a two agents under one key cannot use, renew or release each other’s lease', async () => {
    await logged('holder-scope-two-agents.log', async (note) => {
      const a = start('A', note)
      const b = start('B', note)
      const holderOf = async (agent: typeof a): Promise<string> =>
        JSON.parse((await agent.run('mason session start --json')).stdout)
          .holder as string
      const holderA = await holderOf(a)
      const holderB = await holderOf(b)
      assert.notEqual(holderA, holderB)

      await a.run('mason lease --device hr-1 --ttl 10m --target hr')
      const lease = await leaseOn('hr-1')
      assert.equal(lease.holderId, holderA)

      const none = await b.run('mason release --device hr-1 --target hr')
      assert.match(none.stdout + none.stderr, /No lease on file to release/)
      const renew = await b.run(
        `mason renew --lease ${lease.id} --target hr`,
        2,
      )
      assert.match(renew.stderr, /FORBIDDEN/)
      // The CLI never sends B another agent's lease; a request that does is refused.
      const use = (
        await b.run(
          `curl -sS -k --pinnedpubkey "$MASON_PIN" -w ' HTTP %{http_code}' -H "Authorization: Bearer $MASON_API_KEY" -H 'X-Mason-Holder: ${holderB}' -H 'X-Maestro-Lease: ${lease.id}' -H 'Content-Type: application/json' -d '"com.example.app"' "$MASON_URL/api/v2/test-devices/devices/hr-1@${worker}/commands/launchApp"`,
        )
      ).stdout
      assert.match(use, /FORBIDDEN/)
      assert.match(use, / HTTP 403$/)
      assert.equal((await leaseOn('hr-1')).id, lease.id)

      await a.run('mason device hr-1 launchApp com.example.app --target hr')
      const before = Date.parse((await leaseOn('hr-1')).expiresAt)
      await a.run(`mason renew --lease ${lease.id} --ttl 30m --target hr`)
      const renewed = Date.parse((await leaseOn('hr-1')).expiresAt)
      assert(renewed > before, `${renewed} is not after ${before}`)
      await a.run('mason release --device hr-1 --target hr')
      assert.equal(await leaseOn('hr-1'), undefined)

      // A reservation belongs to no session; from its start its lease is on
      // A's file, so the bare renew and release find it.
      await a.run(
        'mason reserve --device hr-1 --start-at 3s --ttl 10m --target hr',
      )
      await eventually(
        30,
        'the reservation starts',
        async () => (await leaseOn('hr-1'))?.state === 'active',
      )
      const started = Date.parse((await leaseOn('hr-1')).expiresAt)
      await delay(1100)
      await a.run('mason renew --ttl 20m --target hr')
      assert(Date.parse((await leaseOn('hr-1')).expiresAt) > started)
      await a.run('mason release --device hr-1 --target hr')
      assert.equal(await leaseOn('hr-1'), undefined)
      note('master: no lease or reservation on hr-1')

      for (const agent of [a, b]) await agent.run('mason session end')
    })
  })

  it('E7b a JavaScript client killed with kill -9 leaves no lease, test machine or address pair within 3 minutes', async () => {
    await logged('kill9-js-client-reaped.log', async (note) => {
      const { child, made } = await startClient(note)
      const machine = async (): Promise<Json> =>
        await get(`/api/v2/test-machines/${made.machine}`)
      const claim = (): Json =>
        c.master
          .master!.database.db.prepare(
            'SELECT name,state,release_via FROM address_assignments WHERE machine=?',
          )
          .get(made.machine)
      await eventually(
        60,
        'the machine is ready with its pair',
        async () =>
          (await machine()).state === 'ready' && claim()?.state === 'assigned',
      )
      const lease = await leaseOn('hr-2')
      assert.equal(lease.id, made.lease)
      const holder = lease.holderId as string
      assert.match(holder, /^hs_/)
      note(
        `master: hr-2 leased under ${holder}; ${made.machine} ready with ${PAIR}`,
      )

      child.kill('SIGKILL')
      note(`$ kill -9 ${child.pid}`)
      const from = Date.now()
      const seconds = (): string => ((Date.now() - from) / 1000).toFixed(0)
      let said = ''
      await eventually(
        180,
        'the lease, the machine and the pair are gone',
        async () => {
          const held = (await leaseOn('hr-2')) != null
          const { state } = await machine()
          const pair = claim()?.state as string
          const now = `hr-2 ${held ? 'leased' : 'free'}, ${made.machine} ${state}, ${PAIR} ${pair}`
          if (now !== said) note(`${seconds()} s: ${now}`)
          said = now
          return !held && state === 'destroyed' && pair === 'released'
        },
        5000,
      )
      const gone = await machine()
      assert.equal(gone.reason, 'holder gone')
      assert.equal((await session(holder)).endedVia, 'missed')
      note(
        `all gone ${seconds()} s after the kill; ${made.machine}: ${gone.reason}; session ended: missed`,
      )
    })
  })

  it('E7c a CLI agent killed with kill -9 frees its device within 15 seconds', async () => {
    await logged('kill9-cli-agent-reaped.log', async (note) => {
      const { agent, run } = start('agent', note)
      const started = JSON.parse(
        (await run('mason session start --json')).stdout,
      ) as { holder: string; pid: number }
      assert.equal(started.pid, agent.pid)
      await run('mason lease --device hr-3 --target hr')
      assert.equal((await leaseOn('hr-3')).holderId, started.holder)

      await agent.kill()
      note(`$ kill -9 ${agent.pid}`)
      const took = await eventually(
        15,
        'hr-3 is free and the session ended',
        async () =>
          (await leaseOn('hr-3')) == null &&
          (await session(started.holder)).endedVia === 'end',
      )
      note(
        `hr-3 free and the session ended ${took.toFixed(1)} s after the kill`,
      )
    })
  })

  it('E7e a client killed with kill -9 loses its device and machine within 3 minutes while another machine’s destroy hangs', async () => {
    await logged('kill9-while-a-destroy-hangs.log', async (note) => {
      const state = async (id: string): Promise<string> =>
        (await get(`/api/v2/test-machines/${id}`)).state
      const made = await c.api('POST', '/api/v2/test-machines', {
        platform: { os: 'ubuntu', version: '24.04' },
        ttlMinutes: 60,
        purpose: 'e7e stuck',
      })
      assert.equal(made.status, 201, made.text)
      const stuck = made.json.id as string
      await eventually(
        60,
        'the machine is ready',
        async () => (await state(stuck)) === 'ready',
      )
      let free!: () => void
      const hang = {
        id: stuck,
        asked: 0,
        free: new Promise<void>((resolve) => (free = resolve)),
      }
      cloud.stuck = hang
      try {
        const gone = await c.api('DELETE', `/api/v2/test-machines/${stuck}`)
        assert(gone.status < 300, gone.text)
        await eventually(
          60,
          'the reaper’s own destroy of it hangs',
          async () => await Promise.resolve(hang.asked > 1),
        )
        note(`master: ${stuck}'s destroy hangs in the reaper`)

        const { child, made } = await startClient(note)
        assert.equal((await leaseOn('hr-2')).id, made.lease)
        child.kill('SIGKILL')
        note(`$ kill -9 ${child.pid}`)
        const took = await eventually(
          180,
          'hr-2 is free and the client’s machine destroyed',
          async () =>
            (await leaseOn('hr-2')) == null &&
            (await state(made.machine)) === 'destroyed',
          2000,
        )
        assert.equal(hang.asked, 2)
        assert.equal(await state(stuck), 'destroying')
        note(
          `hr-2 free and ${made.machine} destroyed ${took.toFixed(0)} s after the kill; ${stuck} still destroying`,
        )
      } finally {
        free()
      }
      await eventually(
        60,
        'the stuck machine is destroyed',
        async () => (await state(stuck)) === 'destroyed',
      )
    })
  })

  it('E7f a manager’s release --all and --device leave the devices of agents that share the home', async () => {
    await logged('manager-release-leaves-agents-device.log', async (note) => {
      const a = start('agent', note)
      const person = start('person', note)
      await a.run('mason session start --json')
      await a.run('mason lease --device hr-1 --target hr')
      const { id } = await leaseOn('hr-1')
      // Another agent of that key, under no session.
      const b = start('agent without a session', note)
      await b.run('mason lease --device hr-3 --target hr')
      const other = (await leaseOn('hr-3')).id as string
      await person.run('mason lease --device hr-2 --target boss')
      for (const [which, left] of [
        ['--all', { 'hr-1': id, 'hr-3': other }],
        ['--device hr-1', { 'hr-1': id }],
        ['--device hr-3', { 'hr-3': other }],
      ] as Array<[string, Record<string, string>]>) {
        const { stdout, stderr } = await person.run(
          `mason release ${which} --target boss`,
          2,
        )
        for (const [device, lease] of Object.entries(left)) {
          assert.match(
            stderr,
            new RegExp(`${device}@.* skipped: lease ${lease}`),
          )
          assert(!stdout.includes(lease), stdout)
          assert.equal((await leaseOn(device)).id, lease)
        }
      }
      assert.equal(await leaseOn('hr-2'), undefined)
      await a.run('mason device hr-1 launchApp com.example.app --target hr')
      await b.run('mason device hr-3 launchApp com.example.app --target hr')
      note('master: hr-1 and hr-3 are still the agents’, and hr-2 is free')
      await b.run('mason release --device hr-3 --target hr')
      assert.equal(await leaseOn('hr-3'), undefined)
      // By its id a manager still ends it.
      await person.run(`mason release --lease ${id} --target boss`)
      assert.equal(await leaseOn('hr-1'), undefined)
      await a.run('mason session end')
    })
  })

  it('E7g a session started from an executable script outlives the script, and dies with the agent', async () => {
    await logged('session-from-a-script.log', async (note) => {
      const { agent, run } = start('agent', note)
      const script = path.join(scratch, 'setup.sh')
      const text =
        '#!/bin/sh\nmason session start --json && mason lease --device hr-3 --target hr >&2\n'
      writeFileSync(script, text)
      chmodSync(script, 0o755)
      note(`setup.sh:\n${text.trimEnd()}`)
      const { stdout, stderr } = await run(script)
      const started = JSON.parse(stdout) as { holder: string; pid: number }
      assert.equal(started.pid, agent.pid)
      // macOS does not tell a script from its shell.
      if (process.platform === 'linux')
        assert.match(
          stderr,
          /^Skipped setup\.sh \(pid (\d+)\), a shell script: .* --pid \1 watches it$/m,
        )
      // The beater looks at its process every 2 s.
      await delay(10_000)
      assert.equal((await session(started.holder)).endedAt, undefined)
      assert.equal((await leaseOn('hr-3')).holderId, started.holder)
      note('10 s after the script: the session is live and hr-3 leased')
      await agent.kill()
      note(`$ kill -9 ${agent.pid}`)
      const took = await eventually(
        15,
        'hr-3 is free',
        async () => (await leaseOn('hr-3')) == null,
      )
      note(`hr-3 free ${took.toFixed(1)} s after the kill`)
    })
  })

  it('E7d a session the master has ended leases nothing, and the agent is told to start another', async () => {
    await logged('ended-session-refused.log', async (note) => {
      const { agent, run } = start('agent', note)
      const begin = async (): Promise<string> =>
        JSON.parse((await run('mason session start --json')).stdout)
          .holder as string
      const holder = await begin()
      // <computer>/<pid>-<master>.json
      const holders = path.join(env.HOME!, '.mason', 'holders')
      const files = readdirSync(holders, { recursive: true })
        .map(String)
        .filter((name) => path.basename(name).startsWith(`${agent.pid}-`))
      const [name] = files
      assert(name && files.length === 1, 'one session, at one master')
      const file = path.join(holders, name)
      await run('mason lease --device hr-3 --target hr')

      // Not `mason session end`: the agent and its beater are not told.
      const key = `-H "Authorization: Bearer $MASON_API_KEY"`
      await run(
        `curl -sS -k --pinnedpubkey "$MASON_PIN" -o /dev/null -w 'HTTP %{http_code}' -X DELETE ${key} "$MASON_URL/api/v2/holders/${holder}"`,
      )
      assert.equal((await session(holder)).endedVia, 'end')
      assert.equal(await leaseOn('hr-3'), undefined)
      const refused = async (command: string): Promise<void> => {
        const { stderr } = await run(command, 5)
        assert.match(stderr, /HOLDER_ENDED/)
        assert.match(
          stderr,
          new RegExp(`${holder} has ended.*mason session start`),
        )
        assert.equal(await leaseOn('hr-3'), undefined)
      }
      await refused(
        `MASON_HOLDER=${holder} mason lease --device hr-3 --target hr`,
      )
      await refused(
        `MASON_HOLDER=${holder} mason machine create ubuntu@24.04 --ttl 60m --purpose e7d`,
      )
      // The beater hears of the end at its next beat, within 60 s; the
      // agent's commands stay under the ended session.
      await delay(65_000)
      note('65 s later, after the beater’s next beat')
      assert(existsSync(file))
      await refused('mason lease --device hr-3 --target hr')
      await refused('mason lease --platform mock --target hr')
      await refused('mason machine create ubuntu@24.04 --ttl 60m --purpose e7d')

      const next = await begin()
      assert.notEqual(next, holder)
      await run('mason lease --device hr-3 --target hr')
      assert.equal((await leaseOn('hr-3')).holderId, next)
      await agent.kill()
      note(`$ kill -9 ${agent.pid}`)
      const took = await eventually(
        15,
        'hr-3 is free, and the agent’s file is gone',
        async () => (await leaseOn('hr-3')) == null && !existsSync(file),
      )
      note(`hr-3 free and ${name} gone ${took.toFixed(1)} s later`)
    })
  })
})
