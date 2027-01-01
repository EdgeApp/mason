import { mkdirSync, mkdtempSync, realpathSync } from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { loadIdentity } from '../node/identity.js'
import { EngineSupervisor } from '../node/engine.js'
import { Master, type MasterOptions } from '../master/runtime.js'
import { localOperator } from '../master/roles.js'
import { monthStart } from '../master/machines/spend.js'
import { fakeEngineBinary, type FakeEngineSpec } from './fakeEngine.js'

/** AWS's documented example key id and secret, never a real one. */
export const DF_KEY_ID = 'AKIAIOSFODNN7EXAMPLE'
export const DF_SECRET = 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY'
export const DF2_KEY_ID = 'AKIAI44QH8DHBEXAMPLE'
export const DF2_SECRET = 'je7MtGbClwBF/2Zp9Utk/h3yCo8nvbEXAMPLEKEY'

const HALF_HOUR = 30 * 60_000

/** A master with its own fake engine, for Device Farm's tests: no web listener, no cluster. */
export interface DeviceFarmMaster {
  master: Master
  engine: EngineSupervisor
  /** The fake engine's home, where it records what it got. */
  home: string
  dir: string
  /** Moves the master's clock. */
  advance(ms: number): void
  now(): number
  lines: string[]
  close(): Promise<void>
}

/**
 * Starts a master on a fresh database with two `aws` accounts, `df` and
 * `df2`, and a DigitalOcean one, `do`, and its fake engine attached as
 * serve.ts attaches the master's own (Device Farm, then browser pools). Its
 * clock starts half an hour into a month at least, so a session a test dates
 * minutes back is of the month the test reads.
 */
export async function deviceFarmMaster(
  options: {
    spec?: FakeEngineSpec
    master?: MasterOptions
    /** Leave the engine unattached and stopped. */
    noEngine?: boolean
  } = {},
): Promise<DeviceFarmMaster> {
  const dir = mkdtempSync(
    path.join(realpathSync(process.env.MASON_TEST_ROOT!), 'devicefarm-'),
  )
  let offset = 0
  const now = (): number => Date.now() + offset
  const gone = now() - monthStart(now())
  if (gone < HALF_HOUR) offset += HALF_HOUR - gone
  const lines: string[] = []
  const db = new DatabaseSync(path.join(dir, 'master.sqlite'))
  const master = new Master(db, loadIdentity(dir), {
    dir,
    scratch: dir,
    now,
    log: (line): void => {
      lines.push(line)
    },
    cloud: {
      tickMs: 3_600_000,
      publicAddress: async (): Promise<undefined> => undefined,
      log: (line): void => {
        lines.push(line)
      },
    },
    deviceFarm: { debounceMs: 30, retryMs: 200, reconcileMs: 3_600_000 },
    ...options.master,
  })
  await master.settings.set(localOperator, 'cloudAccounts', {
    accounts: [
      {
        id: 'df',
        name: 'Device Farm',
        provider: 'aws',
        key: DF_SECRET,
        accessKeyId: DF_KEY_ID,
        deviceFarmProject: 'mason-test',
      },
      {
        id: 'df2',
        name: 'Second farm',
        provider: 'aws',
        key: DF2_SECRET,
        accessKeyId: DF2_KEY_ID,
      },
      {
        id: 'do',
        name: 'Droplets',
        provider: 'digitalocean',
        key: 'dop_v1_' + 'a'.repeat(64),
      },
    ],
  })
  const home = path.join(dir, 'engine-home')
  mkdirSync(home, { recursive: true })
  const engine = new EngineSupervisor(
    path.join(dir, 'node'),
    {
      binary: fakeEngineBinary(path.join(dir, 'bin'), options.spec),
      home,
      name: 'master-node',
      onReady: (): void => master.deviceFarm.ready(),
    },
    (line) => lines.push(line),
  )
  if (options.noEngine !== true) {
    master.deviceFarm.attach(engine)
    master.browserPools.attach(engine)
    engine.start()
  }
  return {
    master,
    engine,
    home,
    dir,
    advance: (ms) => (offset += ms),
    now,
    lines,
    close: async (): Promise<void> => {
      await master.stop()
      await engine.stop()
      db.close()
    },
  }
}

/** Waits for a check to hold. */
export async function until<T>(
  check: () => T | undefined | false,
  ms = 10_000,
  label = 'condition',
): Promise<T> {
  const deadline = Date.now() + ms
  for (;;) {
    const value = check()
    if (value !== undefined && value !== false) return value
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}
