import { execFileSync } from 'node:child_process'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { clientPasswordHash } from '../auth/passwordKdf.js'
import {
  clientParameters,
  DEFAULT_PASSWORD_COSTS,
} from '../auth/passwordProtocol.js'
import { baseEnvironment } from '../builder/config.js'
import type { MasterOptions } from '../master/runtime.js'
import { startNode, type NodeOptions, type RunningNode } from '../node/serve.js'
import type { EngineOptions } from '../node/engine.js'
import { pinnedFetch } from '../node/pinnedFetch.js'
import { createFirstAdmin } from '../setup/setup.js'
import { listHeads } from '../master/github.js'
import { quietMac } from './fakeMac.js'
import { canonical } from '../worker/gitProxy.js'
import { SETUP_LABEL } from '../pipeline/graph.js'

const quiet = (): void => undefined

/** A local stand-in for a GitHub repository: a work tree and the bare repository the master fetches. */
export class FakeRepo {
  readonly work: string
  readonly bare: string
  /** An LFS endpoint the master's mirror uses for this repository. */
  lfs?: { url: string; headers: Record<string, string> }
  constructor(
    root: string,
    readonly name: string,
  ) {
    this.work = path.join(root, 'repos', name.replace('/', '__'), 'work')
    this.bare = path.join(root, 'repos', name.replace('/', '__'), 'repo.git')
    mkdirSync(this.work, { recursive: true })
    this.git('init', '-q', '-b', 'master')
    execFileSync('git', ['init', '-q', '--bare', this.bare], {
      env: this.env(),
    })
  }
  private env(): NodeJS.ProcessEnv {
    return {
      ...baseEnvironment(),
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_AUTHOR_NAME: 'Fixture',
      GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
      GIT_COMMITTER_NAME: 'Fixture',
      GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
    }
  }
  git(...args: string[]): string {
    return this.gitWith({}, ...args)
  }
  private gitWith(extra: NodeJS.ProcessEnv, ...args: string[]): string {
    return execFileSync('git', args, {
      cwd: this.work,
      env: { ...this.env(), ...extra },
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim()
  }
  /** `https://github.com/<name>.git`, as a project names it. */
  get url(): string {
    return canonical(`https://github.com/${this.name}.git`)
  }
  /**
   * Writes files (null deletes), commits them on a branch and pushes it.
   * `date` sets the commit's author and committer date; without it, now.
   */
  commit(
    files: Record<string, string | null>,
    branch = 'master',
    message = 'Change',
    date?: Date,
  ): string {
    const current = this.git('symbolic-ref', '--short', 'HEAD')
    if (current !== branch)
      try {
        this.git('checkout', '-q', branch)
      } catch {
        this.git('checkout', '-q', '-b', branch)
      }
    for (const [file, contents] of Object.entries(files)) {
      const target = path.join(this.work, file)
      if (contents == null) rmSync(target, { force: true })
      else {
        mkdirSync(path.dirname(target), { recursive: true })
        writeFileSync(target, contents)
      }
    }
    this.git('add', '-A')
    const when = date?.toISOString()
    this.gitWith(
      when == null ? {} : { GIT_AUTHOR_DATE: when, GIT_COMMITTER_DATE: when },
      'commit',
      '-q',
      '--allow-empty',
      '-m',
      message,
    )
    this.git('push', '-q', '--force', this.bare, `${branch}:${branch}`)
    return this.git('rev-parse', 'HEAD')
  }
}

/**
 * A test node's engine environment: `env` (the process's by default) with
 * `MAESTRO_D_HOME` at `<root>/<name>-maestro-d`, which does not exist, so
 * the node's first-boot seed never reads the test machine's own maestro-d
 * hub, its home or its LaunchAgent plist (a non-default home's label is
 * suffixed).
 */
export function isolatedEngineEnv(
  root: string,
  name: string,
  env: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  return { ...env, MAESTRO_D_HOME: path.join(root, `${name}-maestro-d`) }
}

export interface WorkerSpec {
  name: string
  /** Where the worker finds Xcodes and downloads tools. */
  workerOptions?: NodeOptions['workerOptions']
  type?: string
  labels?: string[]
  /** Whether it runs setup, as a node does by default (the setup label). */
  setup?: boolean
  /** `--vm-host`: it hosts VMs and runs no stages. */
  vmHostOnly?: boolean
  slots?: number
  workspaceRoots?: string[]
  /** The public origin it reports for device tickets (`--web-origin`). */
  webOrigin?: string
  /** Its engine's mesh port, for real engines that link: `defaultPorts.mesh`, which one engine on a computer can hold, unless given. */
  meshPort?: number
  /** The `mason-engine` it runs in place of the cluster's `engine.binary`. */
  engineBinary?: string
  /** How it reads how busy its computer is. */
  monitor?: NodeOptions['monitor']
}

/** A reply's headers, read by name. */
export interface ReplyHeaders {
  get(name: string): string | null
}

export interface Cluster {
  root: string
  master: RunningNode
  admin: string
  workers: Map<string, RunningNode>
  fingerprints: Map<string, string>
  repos: Map<string, FakeRepo>
  repo(name: string): FakeRepo
  startWorker(spec: WorkerSpec): Promise<RunningNode>
  /** Starts a host, pairs it and waits for its first sync. */
  startHost(
    name: string,
    options?: {
      hostOptions?: NodeOptions['hostOptions']
      testEndpoints?: boolean
      monitor?: NodeOptions['monitor']
      /** The web listener's certificate and key files, instead of the node's own. */
      web?: { cert: string; key: string }
      /** Whether it has the updater `--install` writes; the real check by default. */
      updaterExists?: NodeOptions['updaterExists']
    },
  ): Promise<RunningNode>
  hosts: Map<string, RunningNode>
  stopWorker(name: string): Promise<void>
  /** Closes the master and starts it again; `during` runs while it is down. */
  restartMaster(during?: () => Promise<void> | void): Promise<void>
  /** Closes a worker's link and keeps the master from redialing it for `ms`; resolves once it is back. */
  drop(name: string, ms: number, during?: () => Promise<void>): Promise<void>
  fingerprint(name: string): string
  api(
    method: string,
    route: string,
    body?: unknown,
    key?: string,
    // API responses are read field by field in assertions.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ): Promise<{ status: number; json: any; text: string; headers: ReplyHeaders }>
  until<T>(
    check: () => T | undefined | false,
    ms?: number,
    label?: string,
  ): Promise<T>
  close(): Promise<void>
}

/**
 * A master with paired workers over real links, all in this process, and
 * repositories the master fetches from local bare repositories.
 */
export async function cluster(
  root: string,
  options: {
    workers?: WorkerSpec[]
    coWorker?: boolean
    master?: Partial<NodeOptions>
    masterOptions?: NodeOptions['masterOptions']
    /** The master node's printer, which its own lines go through; quiet by default. */
    print?: (line: string) => void
    /**
     * Runs a device engine on the master, every worker and every host, each
     * with its own daemon home `<root>/<name>-daemon` and maestro-d home
     * `<root>/<name>-maestro-d` (absent); off by default.
     */
    engine?: Omit<EngineOptions, 'home'>
  } = {},
): Promise<Cluster> {
  const engineFor = (
    name: string,
    binary?: string,
  ): Pick<NodeOptions, 'engine'> =>
    options.engine == null
      ? {}
      : {
          engine: {
            ...options.engine,
            ...(binary == null ? {} : { binary }),
            home: path.join(root, `${name}-daemon`),
            // The seed never reads this machine's own maestro-d hub.
            env: isolatedEngineEnv(root, name, options.engine.env),
          },
        }
  const repos = new Map<string, FakeRepo>()
  const remote: MasterOptions['remote'] = async (repository) => {
    const repo = [...repos.values()].find(
      (entry) => entry.url === canonical(repository),
    )
    if (repo == null) throw new Error(`No fixture repository ${repository}`)
    return {
      url: repo.bare,
      env: { ...baseEnvironment(), GIT_CONFIG_NOSYSTEM: '1' },
      ...(repo.lfs == null ? {} : { lfs: repo.lfs }),
    }
  }
  const masterOptions: NodeOptions = {
    role: 'master',
    data: path.join(root, 'master'),
    port: 0,
    listen: '127.0.0.1',
    heartbeatMs: 0,
    redialBaseMs: 50,
    pollMs: 3600000,
    ...(options.coWorker
      ? {
          coWorker: true,
          workerOptions: { systemRun: quietMac(), vmHost: null },
        }
      : {}),
    ...engineFor('master'),
    ...options.master,
    masterOptions: {
      remote,
      headLister: async (project, signal) => {
        const repo = [...repos.values()].find(
          (entry) => entry.url === canonical(project.repository),
        )
        if (repo == null) throw new Error('No fixture repository')
        return await listHeads(repo.bare, baseEnvironment(), signal)
      },
      tickMs: 100,
      graceMs: 1000,
      ...options.masterOptions,
      // A suite with a NoMac account and no fake never asks the real one.
      cloud: {
        ...options.masterOptions?.cloud,
        nomac: {
          api: 'https://127.0.0.1:9/api/v1',
          ...options.masterOptions?.cloud?.nomac,
        },
      },
      // A machine's readiness passes 100 ms apart and its retries every
      // 200 ms, so a suite's bring-up fits its waits; a suite's own
      // timings win key by key.
      testMachines: {
        ...options.masterOptions?.testMachines,
        timings: {
          readyGapMs: 100,
          retryMs: 200,
          ...options.masterOptions?.testMachines?.timings,
        },
      },
    },
  }
  const masterPrint = options.print ?? quiet
  let master = await startNode(masterOptions, masterPrint)
  const parameters = clientParameters('0f'.repeat(16), DEFAULT_PASSWORD_COSTS)
  const setup = await createFirstAdmin(
    master.master!.database,
    master.master!.keys,
    {
      username: 'paul',
      clientHash: await clientPasswordHash('Correct-Horse-9', parameters),
      clientParameters: parameters,
      apiKey: true,
    },
  )
  const workers = new Map<string, RunningNode>()
  const fingerprints = new Map<string, string>()
  const until = async <T>(
    check: () => T | undefined | false,
    ms = 30000,
    label = 'condition',
  ): Promise<T> => {
    const deadline = Date.now() + ms
    for (;;) {
      const value = check()
      if (value !== undefined && value !== false) return value
      if (Date.now() > deadline)
        throw new Error(`Timed out waiting for ${label}`)
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
  }
  const specs = new Map<string, WorkerSpec>()
  const startWorker = async (spec: WorkerSpec): Promise<RunningNode> => {
    specs.set(spec.name, spec)
    const node = await startNode(
      {
        role: 'worker',
        data: path.join(root, spec.name),
        port: 0,
        linkPort: 0,
        listen: '127.0.0.1',
        heartbeatMs: 0,
        ...engineFor(spec.name, spec.engineBinary),
        ...(spec.slots == null ? {} : { slots: spec.slots }),
        ...(spec.vmHostOnly === true ? { vmHostOnly: true } : {}),
        ...(spec.webOrigin == null ? {} : { webOrigin: spec.webOrigin }),
        ...(spec.meshPort == null ? {} : { meshPort: spec.meshPort }),
        ...(spec.monitor == null ? {} : { monitor: spec.monitor }),
        // System commands go to a fake Mac unless a test brings its own.
        workerOptions: {
          flushMs: 50,
          systemRun: quietMac(),
          // Tests host no VMs on the computer running them.
          vmHost: null,
          ...spec.workerOptions,
        },
      },
      quiet,
    )
    workers.set(spec.name, node)
    let fingerprint = fingerprints.get(spec.name)
    if (fingerprint == null) {
      const record = await master.master!.registry.add(
        `127.0.0.1:${node.link!.port}`,
        node.pairing!.key()!,
      )
      fingerprint = record.fingerprint
      fingerprints.set(spec.name, fingerprint)
    } else {
      // A restarted worker listens on a new port; point the master at it.
      master
        .master!.database.db.prepare(
          'UPDATE nodes SET port=? WHERE fingerprint=?',
        )
        .run(node.link!.port, fingerprint)
      master.master!.registry.start()
    }
    await master.master!.registry.assign(fingerprint, {
      name: spec.name,
      type: spec.type ?? '',
      labels: [
        ...(spec.setup === false ? [] : [SETUP_LABEL]),
        ...(spec.labels ?? []),
      ],
      slots: spec.slots ?? 1,
      ...(spec.workspaceRoots == null
        ? {}
        : { workspaceRoots: spec.workspaceRoots }),
    })
    // The master learns the worker's inventory once the worker reports its assignment.
    await master.master!.scheduler.connected(
      fingerprint,
      master.master!.registry.link(fingerprint)!,
    )
    await until(
      () =>
        master
          .master!.database.db.prepare(
            'SELECT 1 FROM worker_inventory WHERE fingerprint=?',
          )
          .get(fingerprint),
      10000,
      `${spec.name}'s inventory`,
    )
    return node
  }
  for (const spec of options.workers ?? []) await startWorker(spec)
  const hosts = new Map<string, RunningNode>()
  const startHost: Cluster['startHost'] = async (name, hostSpec = {}) => {
    const node = await startNode(
      {
        role: 'host',
        data: path.join(root, name),
        port: 0,
        linkPort: 0,
        listen: '127.0.0.1',
        heartbeatMs: 0,
        ...engineFor(name),
        ...(hostSpec.testEndpoints ? { testEndpoints: true } : {}),
        ...(hostSpec.monitor == null ? {} : { monitor: hostSpec.monitor }),
        ...(hostSpec.web == null
          ? {}
          : { webCert: hostSpec.web.cert, webKey: hostSpec.web.key }),
        ...(hostSpec.hostOptions == null
          ? {}
          : { hostOptions: hostSpec.hostOptions }),
        ...(hostSpec.updaterExists == null
          ? {}
          : { updaterExists: hostSpec.updaterExists }),
      },
      quiet,
    )
    hosts.set(name, node)
    let fingerprint = fingerprints.get(name)
    if (fingerprint == null) {
      const record = await master.master!.registry.add(
        `127.0.0.1:${node.link!.port}`,
        node.pairing!.key()!,
      )
      fingerprint = record.fingerprint
      fingerprints.set(name, fingerprint)
      await master.master!.registry.assign(fingerprint, {
        name,
        type: '',
        labels: [],
      })
    } else {
      master
        .master!.database.db.prepare(
          'UPDATE nodes SET port=? WHERE fingerprint=?',
        )
        .run(node.link!.port, fingerprint)
      await master.master!.registry.dial(fingerprint)
    }
    await until(
      () => node.status().sync?.online ?? false,
      10000,
      `${name}'s first sync`,
    )
    return node
  }
  const cluster: Cluster = {
    root,
    get master() {
      return master
    },
    admin: setup.token!,
    workers,
    fingerprints,
    repos,
    repo(name) {
      let repo = repos.get(name)
      if (repo == null) {
        repo = new FakeRepo(root, name)
        repos.set(name, repo)
      }
      return repo
    },
    startWorker,
    startHost,
    hosts,
    async stopWorker(name) {
      await workers.get(name)?.close()
      workers.delete(name)
    },
    fingerprint(name) {
      return fingerprints.get(name)!
    },
    async drop(name, ms, during) {
      const fingerprint = fingerprints.get(name)!
      const port = (workers.get(name) ?? hosts.get(name))!.link!.port
      const db = master.master!.database.db
      db.prepare('UPDATE nodes SET port=1 WHERE fingerprint=?').run(fingerprint)
      master.master!.registry.link(fingerprint)?.close()
      await until(
        () => master.master!.registry.link(fingerprint) == null,
        5000,
        `${name} to drop`,
      )
      await new Promise((resolve) => setTimeout(resolve, ms))
      await during?.()
      db.prepare('UPDATE nodes SET port=? WHERE fingerprint=?').run(
        port,
        fingerprint,
      )
      await master.master!.registry.dial(fingerprint)
      await until(
        () => master.master!.registry.link(fingerprint),
        10000,
        `${name} to relink`,
      )
    },
    async restartMaster(during) {
      await master.close()
      await during?.()
      master = await startNode(masterOptions, masterPrint)
      for (const name of workers.keys())
        await until(
          () => master.master!.registry.link(fingerprints.get(name)!),
          20000,
          `${name} to relink`,
        )
    },
    async api(method, route, body, key) {
      const response = await pinnedFetch(
        master.web!.url.replace(/\/\/[^:]+:/, '//127.0.0.1:') + route,
        {
          method,
          headers: {
            Authorization: `Bearer ${key ?? setup.token!}`,
            ...(body === undefined
              ? {}
              : { 'Content-Type': 'application/json' }),
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        },
        master.identity.pin,
      )
      const text = await response.text()
      let json: unknown
      try {
        json = JSON.parse(text)
      } catch {
        json = undefined
      }
      return {
        status: response.status,
        json,
        text,
        headers: response.headers,
      }
    },
    until,
    async close() {
      for (const node of workers.values()) await node.close()
      for (const node of hosts.values()) await node.close()
      await master.close()
    },
  }
  return cluster
}
