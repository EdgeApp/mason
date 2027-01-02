import { existsSync, mkdtempSync, readFileSync, realpathSync } from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { NodeSelector } from '../../types/mason/index.js'
import type { PoolAnswer } from '../master/cloud/pools.js'
import { MasterDatabase } from '../master/database.js'
import type { NodeRecord, NodeRegistry } from '../master/nodes.js'
import type { Project } from '../master/projects.js'
import { Scheduler, type SchedulerOptions } from '../master/scheduler.js'
import type { Graph, GraphStage } from '../pipeline/graph.js'
import type { RunReport } from '../pipeline/assignment.js'
import type { FullInventory } from '../worker/inventory.js'
import type { Link } from '../link/link.js'

/** A selector's type: a string names one. */
const typeOf = (entry: NodeSelector): string =>
  typeof entry === 'string' ? entry : (entry.type ?? '')

/** A worker for the harness: its node record and the inventory it reports. */
export interface HarnessWorker {
  name: string
  type?: string
  os?: 'linux' | 'macos' | 'windows'
  arch?: 'x64' | 'arm64'
  labels?: string[]
  slots?: number
  connected?: boolean
  /** `IN_PROCESS` for the master's own worker. */
  host?: string
  inventory?: Partial<FullInventory>
}

/** A stage for the harness: a name and whatever of a graph stage it sets. */
export type HarnessStage = Partial<GraphStage> & { name: string }

const tools = {
  node: [],
  rust: [],
  java: [],
  python: [],
  go: [],
  ruby: [],
  android: [],
  cocoapods: [],
}

/**
 * A scheduler over an in-memory master database, with fake workers (node
 * records, inventories and links that accept every assignment), a fake
 * cloud whose pools answer by type, and runs written straight into the
 * database: for placement tests that need no real nodes.
 */
export class SchedulerHarness {
  readonly db = new DatabaseSync(':memory:')
  /** An inventory's tools with none installed. */
  readonly emptyTools = tools
  readonly master: MasterDatabase
  readonly scheduler: Scheduler
  readonly nodes: NodeRecord[] = []
  readonly links = new Map<string, Link>()
  /** What each worker was sent, by name. */
  readonly sent: Array<{ worker: string; method: string; params: unknown }> = []
  /** The pool answers by type (the pool named for it unless `pool` says); a type missing has no pool. */
  readonly pools: Record<
    string,
    | (Omit<PoolAnswer, 'pool' | 'skipped'> &
        Partial<Pick<PoolAnswer, 'pool' | 'skipped'>>)
    | undefined
  > = {}
  /** Types that make Macs, or not; a type missing is unknown. */
  readonly macs: Record<string, boolean> = {}
  /** The types each pool was asked for, in order. */
  readonly asked: string[] = []
  /** The master's clock, in ms; tests move it. */
  clock = 1_000_000
  private readonly project: Project
  private readonly listeners = new Map<
    string,
    Array<(...args: unknown[]) => void>
  >()
  private runs = 0

  constructor(
    options: Partial<Omit<SchedulerOptions, 'cloud'>> & {
      /** No cloud, or a cloud of its own instead of the fake by type. */
      cloud?: false | SchedulerOptions['cloud']
      /** The project's fields that differ from the plain one (no app IDs, no rules). */
      project?: Partial<Project>
      /** Parts of the master that need its database, instead of the stubs. */
      parts?: (master: MasterDatabase) => Partial<SchedulerOptions>
    } = {},
  ) {
    this.master = new MasterDatabase(this.db, () => this.clock)
    this.db
      .prepare(
        "INSERT INTO projects(id,slug,name,repository,format,timeout_seconds,created_at) VALUES(1,'app','App','https://example.test/app.git','pipeline',3600,0)",
      )
      .run()
    this.project = {
      id: 1,
      slug: 'app',
      name: 'App',
      repository: 'https://example.test/app.git',
      format: 'pipeline',
      timeoutSeconds: 3600,
      enabled: true,
      position: 0,
      defaultBranch: 'master',
      script: {},
      webhookSecret: { set: false },
      apps: [],
      rules: [],
      secrets: [],
      repositories: [],
      tagPushes: false,
      ...options.project,
    }
    const registry = {
      list: () => this.nodes,
      get: (fingerprint: string) =>
        this.nodes.find((node) => node.fingerprint === fingerprint),
      link: (fingerprint: string) => this.links.get(fingerprint),
      on: (event: string, listener: (...args: unknown[]) => void) => {
        this.listeners.set(event, [
          ...(this.listeners.get(event) ?? []),
          listener,
        ])
      },
    } as unknown as NodeRegistry
    const { cloud, parts, ...rest } = options
    delete (rest as { project?: unknown }).project
    this.scheduler = new Scheduler({
      master: this.master,
      projects: {
        master: this.master,
        list: () => [],
        get: () => this.project,
      } as never,
      jobs: {} as never,
      buildNumbers: {} as never,
      registry,
      mirrors: {
        ensure: async () => 'c0ffee',
        file: async () => undefined,
      } as never,
      stashes: { list: () => [] } as never,
      logs: mkdtempSync(
        path.join(realpathSync(process.env.MASON_TEST_ROOT!), 'harness-'),
      ),
      ...(cloud === false
        ? {}
        : {
            cloud: cloud ?? {
              demand: (entry: NodeSelector): PoolAnswer | undefined => {
                const type = typeOf(entry)
                this.asked.push(type)
                const answer = this.pools[type]
                return answer == null
                  ? undefined
                  : { pool: type, skipped: [], ...answer }
              },
              makesMacs: (entry: NodeSelector): boolean | undefined =>
                this.macs[typeOf(entry)],
              draining: (): boolean => false,
            },
          }),
      ...rest,
      ...parts?.(this.master),
    })
  }

  /** Adds a connected worker (unless `connected: false`); answers its fingerprint. */
  worker(spec: HarnessWorker): string {
    const fingerprint = `fp-${spec.name}`
    const os = spec.os ?? 'linux'
    this.nodes.push({
      id: this.nodes.length + 1,
      fingerprint,
      role: 'worker',
      host: spec.host ?? '127.0.0.1',
      port: 7000 + this.nodes.length,
      name: spec.name,
      type: spec.type ?? os,
      labels: spec.labels ?? ['setup'],
      slots: spec.slots ?? 1,
      workspaceRoots: [],
      version: '2.8.0',
      addedAt: 0,
      connected: spec.connected !== false,
      meshName: null,
      meshPort: null,
    })
    if (spec.connected !== false)
      this.links.set(fingerprint, {
        request: async (method: string, params: unknown) => {
          this.sent.push({ worker: spec.name, method, params })
          // An install runs on: the stage stays preparing.
          if (method === 'tools.install')
            return await new Promise<never>(() => undefined)
          return {}
        },
      } as unknown as Link)
    this.scheduler.storeInventory(fingerprint, {
      name: spec.name,
      type: spec.type ?? os,
      labels: spec.labels ?? ['setup'],
      os,
      osVersion: os === 'macos' ? '15.5' : '24.04',
      arch: spec.arch ?? (os === 'macos' ? 'arm64' : 'x64'),
      hostname: spec.name,
      freeDisk: 100 * 1024 ** 3,
      slots: spec.slots ?? 1,
      version: '2.8.0',
      xcodes: [],
      tools,
      ...(os === 'linux'
        ? { system: { apt: [], runtimes: [] } as never }
        : os === 'macos'
          ? { system: { runtimes: [], brew: { formulae: [] } } as never }
          : {}),
      ...spec.inventory,
    } as FullInventory)
    return fingerprint
  }

  /**
   * Writes a running run whose graph holds these stages, each queued, or as
   * `states` says (a running one on `workers`' worker); answers its id.
   */
  run(
    stages: HarnessStage[],
    {
      states = {},
      workers = {},
    }: {
      states?: Record<string, string>
      workers?: Record<string, string>
    } = {},
  ): string {
    this.runs += 1
    const id = `run-${this.runs}`
    const graph: Graph = {
      apiVersion: 1,
      format: 'pipeline',
      buildNumbers: {},
      warnings: [],
      workflows: [
        {
          name: 'build',
          triggers: [{ request: {} } as never],
          params: {},
          env: {},
          timeout: 3600,
          concurrency: { group: id, cancelPrevious: false },
          keep: { stashes: 10 },
          failFast: false,
          post: [],
          stages: stages.map((stage) => this.stage(stage)),
        },
      ],
    }
    this.db
      .prepare(
        'INSERT INTO graphs(key,project_id,branch,commit_sha,workflow,graph,created) VALUES(?,1,?,?,?,?,0)',
      )
      .run(id, 'master', 'c0ffee', 'build', JSON.stringify(graph))
    this.db
      .prepare(
        "INSERT INTO jobs(id,project_id,workflow,number,branch,commit_sha,trigger,status,created,request,graph_key) VALUES(?,1,'build',?,'master','c0ffee','request','running',?,'{}',?)",
      )
      .run(id, this.runs, this.runs, id)
    for (const [position, stage] of stages.entries()) {
      const status = states[stage.name] ?? 'queued'
      const worker = workers[stage.name]
      this.db
        .prepare(
          'INSERT INTO job_stages(job_id,name,position,kind,status,worker,deadline) VALUES(?,?,?,?,?,?,?)',
        )
        .run(
          id,
          stage.name,
          position,
          'stage',
          status,
          worker == null ? null : `fp-${worker}`,
          status === 'running' ? 10 ** 12 : null,
        )
    }
    return id
  }

  /** A queued run whose setup is next: its commit is pinned and its Masonfile read. */
  setupRun({
    branch = 'master',
    workflow = 'build',
    commit = 'c0ffee',
  }: { branch?: string; workflow?: string; commit?: string } = {}): string {
    this.runs += 1
    const id = `run-${this.runs}`
    this.db
      .prepare(
        "INSERT INTO jobs(id,project_id,workflow,number,branch,commit_sha,trigger,status,created,request) VALUES(?,1,?,?,?,?,'request','queued',?,'{}')",
      )
      .run(id, workflow, this.runs, branch, commit, this.runs)
    return id
  }

  /** A worker's report for a run's running setup, as `stage.result` applies it. */
  setupDone(job: string, report: RunReport): void {
    this.stageDone(job, '@setup', report)
  }

  /** A worker's report for a running stage, as `stage.result` applies it. */
  stageDone(job: string, name: string, report: RunReport): void {
    const row = this.db
      .prepare('SELECT attempt FROM job_stages WHERE job_id=? AND name=?')
      .get(job, name) as { attempt: number }
    ;(
      this.scheduler as unknown as {
        stageDone: (
          job: string,
          name: string,
          attempt: number,
          report: RunReport,
        ) => void
      }
    ).stageDone(job, name, Number(row.attempt), report)
  }

  /** Keeps a worker busy with a running stage of its own run, one per call. */
  occupy(worker: string): void {
    this.run([{ name: `busy-${this.runs + 1}` }], {
      states: { [`busy-${this.runs + 1}`]: 'running' },
      workers: { [`busy-${this.runs + 1}`]: worker },
    })
  }

  /** A full graph stage from the fields a test sets. */
  stage(stage: HarnessStage): GraphStage {
    return {
      kind: 'stage',
      needs: [],
      secrets: [],
      configs: [],
      env: {},
      timeout: 600,
      retry: { attempts: 0, on: [] },
      lock: [],
      publishes: [],
      buildNumbers: [],
      checkout: { enabled: true, submodules: false, lfs: false },
      workspace: { mode: 'clean' },
      cache: [],
      continueOnError: false,
      requireSuccess: false,
      failFast: false,
      matrix: {},
      ...stage,
    }
  }

  /** The stage's row: its status, the name of the worker it went to, and why it waits. */
  row(
    job: string,
    name: string,
  ): { status: string; worker?: string; reason?: string } {
    const row = this.db
      .prepare(
        'SELECT status,worker,reason FROM job_stages WHERE job_id=? AND name=?',
      )
      .get(job, name) as Record<string, unknown>
    const worker = this.nodes.find((node) => node.fingerprint === row.worker)
    return {
      status: String(row.status),
      ...(worker == null ? {} : { worker: worker.name }),
      ...(row.reason == null ? {} : { reason: String(row.reason) }),
    }
  }

  /** A stage's log, line by line. */
  log(job: string, name: string): string[] {
    return existsSync(this.scheduler.logFile(job, name))
      ? readFileSync(this.scheduler.logFile(job, name), 'utf8')
          .split('\n')
          .slice(0, -1)
      : []
  }

  /** A stage's placement lines, without their prefix. */
  placement(job: string, name: string): string[] {
    return this.log(job, name)
      .filter((line) => line.startsWith('Placement: '))
      .map((line) => line.slice('Placement: '.length))
  }

  /** A worker's link closes, and a new one is up at once. */
  linkClosed(name: string): void {
    for (const listener of this.listeners.get('disconnected') ?? [])
      listener(`fp-${name}`)
  }

  /** One scheduling pass. */
  async pass(): Promise<void> {
    await this.scheduler.tick()
  }

  /** Whether a selector entry matches a worker by name. */
  matches(on: NodeSelector | undefined, name: string): boolean {
    const node = this.nodes.find((entry) => entry.name === name)!
    return this.scheduler.matchesEntry(
      on,
      node,
      this.scheduler.inventoryOf(node.fingerprint)!,
    )
  }
}
