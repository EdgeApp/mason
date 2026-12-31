import type { SetupTeam } from './apple/accountSetup.js'
import type { NodeRecord } from './nodes.js'
import { reservedBuildNumber } from './buildNumbers.js'
import { NotFound, authenticate, actorOf } from './api.js'
import { can } from './permissions.js'
import type { Actor } from './roles.js'
import type { Master } from './runtime.js'
import { projectDetails, pushBranches } from './projectDetails.js'
import { ProjectNotFound } from './projects.js'
import { masonfiles } from './pushes.js'
import { requesterName } from './requesters.js'
import { managerOf } from './nodes.js'
import { masonfileTooLarge, type NodeInventoryFacts } from './scheduler.js'
import type { NodeReader, ProjectRecord } from '../node/readApi.js'
import type {
  AccountInfo,
  AppleSigning,
  Banner,
  ClusterStatus,
  MasonfileCommit,
  MasonfileText,
  NodeView,
  StatusInfo,
  WorkerNode,
} from '../shared/api/index.js'
import { newestCommits } from './pageData/artifacts.js'
import { graphFromJson, type RunGraph } from './pageData/run.js'
import type { ViewerRole } from './pageData/viewer.js'

/** Worker capacity and health for the top bar, and the workers for the dashboard. */
export function cluster(master: Master): {
  status: ClusterStatus
  nodes: WorkerNode[]
} {
  const workers = master.registry
    .list()
    .filter((node) => node.role === 'worker')
  const nodes = workers.map((node): WorkerNode => {
    const inventory = master.scheduler.inventoryOf(node.fingerprint)
    const stage = runningStage(master, node.fingerprint)
    return {
      name: master.nodeLabel(node.fingerprint) ?? node.name,
      status: workerStatus(master, node),
      ...(stage == null ? {} : { run: stage.split(' ')[0]! }),
      detail: [
        node.type,
        inventory == null ? undefined : `${inventory.os} ${inventory.arch}`,
        node.slots === 0
          ? 'disabled'
          : `${node.slots} slot${node.slots === 1 ? '' : 's'}`,
      ]
        .filter((part) => part != null && part !== '')
        .join(' · '),
    }
  })
  return {
    status: {
      idle: nodes.filter((node) => node.status === 'idle').length,
      total: nodes.length,
      healthy: nodes.every((node) => node.status !== 'offline'),
    },
    nodes,
  }
}

/** A worker's state: offline, busy running a stage, or idle; a host is idle while connected. */
export function workerStatus(
  master: Master,
  node: Pick<NodeRecord, 'role' | 'connected' | 'fingerprint'>,
): 'idle' | 'busy' | 'offline' {
  if (!node.connected) return 'offline'
  if (node.role === 'host') return 'idle'
  return master.scheduler.busy(node.fingerprint) ? 'busy' : 'idle'
}

/** The stage a node runs now, as `<run id> <stage>`. */
export function runningStage(
  master: Master,
  fingerprint: string,
): string | undefined {
  return (
    master.database.db
      .prepare(
        "SELECT job_id||' '||name AS name FROM job_stages WHERE worker=? AND status='running' LIMIT 1",
      )
      .get(fingerprint) as { name: string } | undefined
  )?.name
}

/**
 * `GET /api/v2/nodes`: each node's record and details, with what it is doing;
 * `brief` leaves out its software's log and package list, which can be long,
 * and `history` adds its last hour of load.
 */
export function nodeViews(
  master: Master,
  options: { brief?: boolean; history?: boolean } = {},
): NodeView[] {
  const facts = nodeFacts(master, options)
  return master.registry.list().map((node) => {
    const { fingerprint } = node
    const stage = facts.stages.running.get(fingerprint)
    return {
      ...node,
      checklist: [],
      ...master.nodeDetails(fingerprint, options, {
        node,
        inventory: facts.inventories.get(fingerprint),
        managedBy: managerOf(node, facts),
        releases: facts.releases,
      }),
      status: !node.connected
        ? 'offline'
        : node.role === 'worker' && facts.stages.busy.has(fingerprint)
          ? 'busy'
          : 'idle',
      ...(stage == null ? {} : { stage }),
      sharedDevices: facts.shared.get(fingerprint) ?? 0,
    } as NodeView
  })
}

/** What every paired node's view asks of the database, read for all of them at once. */
export interface NodeFacts {
  /** The nodes with a stage running or preparing, and each one's running stage. */
  stages: ReturnType<Master['scheduler']['nodeStages']>
  inventories: Map<string, NodeInventoryFacts>
  /** The nodes that are a pool's machines, and those Cloud made. */
  pooled: ReadonlySet<string>
  cloud: ReadonlySet<string>
  /** How many devices each node shares; a node with none is absent. */
  shared: ReadonlyMap<string, number>
  /** The release nodes update to. */
  releases: { current: string | undefined }
}

/** The facts of all paired nodes, in as many reads whatever their number. */
export function nodeFacts(
  master: Master,
  { brief = false }: { brief?: boolean } = {},
): NodeFacts {
  return {
    stages: master.scheduler.nodeStages(),
    inventories: master.scheduler.nodeInventories(brief),
    pooled: master.pools.nodes(),
    cloud: master.cloudHosts.nodes(),
    shared: master.nodeDevices.sharedCounts(),
    releases: { current: master.updates.current() },
  }
}

/**
 * The backup reminder, for those who may configure backups; an
 * administrator who skipped confirming the key is reminded of it too.
 */
export function backupNotice(master: Master, actor: Actor): string | undefined {
  if (!master.configured() || !can(actor, 'settings.read')) return undefined
  return (
    master.backups.notice() ??
    (can(actor, 'backups.key') &&
    actor.accountId != null &&
    master.backups.needsConfirmation(actor.accountId)
      ? 'The backup key is not confirmed as stored'
      : undefined)
  )
}

/** Why the Apple ID needs a sign-in, for the administrators who can see to it; managers have it in their notifications. */
function appleNotice(master: Master, actor: Actor): string | undefined {
  return actor.role === 'admin' && can(actor, 'apple.change')
    ? master.appleWarning()
    : undefined
}

/** The master's shell status for a caller: its workers, the banners that apply, and the Apple ID's warning. */
export function masterStatus(
  master: Master,
  actor: Actor,
  testEndpoints: boolean,
): StatusInfo {
  const notice = backupNotice(master, actor)
  const banners: Banner[] = [
    ...(testEndpoints
      ? [
          {
            kind: 'testEndpoints' as const,
            text: 'Test endpoints are enabled on this Mason node.',
          },
        ]
      : []),
    ...(notice == null
      ? []
      : [{ kind: 'backup' as const, text: notice, href: '/backups' }]),
  ]
  // For those who read the budget; the dollars stay out, as they change on every pass.
  const budget = can(actor, 'settings.read')
  const cloudBudget = budget ? master.pools.budgetLevel() : undefined
  const apple = appleNotice(master, actor)
  return {
    node: 'master',
    cluster: cluster(master).status,
    banners,
    ...(cloudBudget == null ? {} : { cloudBudget }),
    ...(budget && cloudBudget == null && master.pools.budgetPending()
      ? { cloudBudgetPending: true as const }
      : {}),
    ...(apple == null ? {} : { appleNotice: apple }),
  }
}

/** Whether a caller may see an app ID: developers and up every one, testers (and tester keys) their groups'. */
export function appVisibleTo(
  master: Master,
  actor: Pick<Actor, 'role' | 'accountId' | 'creator'>,
): (appId: number) => boolean {
  if (actor.role !== 'tester') return () => true
  const account = actor.accountId ?? actor.creator
  if (account == null) return () => false
  const admitted = master.database.db
    .prepare('SELECT open_admission FROM accounts WHERE id=?')
    .get(account) as { open_admission?: number } | undefined
  if (admitted?.open_admission === 1) return () => true
  const allowed = new Set(
    (
      master.database.db
        .prepare(
          'SELECT ga.app_id FROM group_apps ga JOIN group_members gm ON gm.group_id=ga.group_id WHERE gm.account_id=?',
        )
        .all(account) as Array<{ app_id: number }>
    ).map((row) => row.app_id),
  )
  return (appId) => allowed.has(appId)
}

/**
 * The commits a project's Masonfile tab offers: each commit's newest run
 * first, 30 at most; with `keep`, each commit's newest run on a branch it
 * passes.
 */
export function masonfileCommits(
  master: Master,
  projectId: number,
  keep?: (branch: string) => boolean,
): MasonfileCommit[] {
  const db = master.database.db
  if (keep == null)
    return db
      .prepare(
        'SELECT commit_sha AS sha,branch FROM (SELECT commit_sha,branch,ROW_NUMBER() OVER (PARTITION BY commit_sha ORDER BY created DESC) AS place,created FROM jobs WHERE project_id=? AND commit_sha IS NOT NULL) WHERE place=1 ORDER BY created DESC LIMIT 30',
      )
      .all(projectId) as unknown as MasonfileCommit[]
  return newestCommits(
    db
      .prepare(
        'SELECT commit_sha AS sha,branch FROM jobs WHERE project_id=? AND commit_sha IS NOT NULL ORDER BY created DESC',
      )
      .iterate(projectId) as Iterable<MasonfileCommit>,
    keep,
  )
}

/** Settings → Apple: the Apple ID, its teams and their certificates, failures and teams being set up. */
export async function appleSigning(master: Master): Promise<AppleSigning> {
  const apple = master.apple.status()
  const configured = Object.entries(master.storedAppleTeams()).map(
    ([id, key]) => {
      const certificate = master.appleSigning.certificates.current(
        id,
        'distribution',
      )
      return {
        id,
        name: key.name ?? id,
        keyId: key.keyId,
        ...(certificate == null
          ? {}
          : {
              certificate: {
                name: certificate.name,
                expiresAt: certificate.expiresAt,
              },
            }),
      }
    },
  )
  // While a team is set up, the page reads again every few seconds: the
  // teams as read within 15 s serve it, so Apple's queue is the setup's.
  const teams = async (): Promise<SetupTeam[]> =>
    master.appleTeamsInSetup().length > 0
      ? await master.appleSetup.recentTeams(15_000)
      : await master.appleSetup.teams()
  const setup =
    apple.state !== 'signedIn'
      ? undefined
      : await teams().then(
          (teams) => ({
            keyName: master.appleSetup.keyName,
            teams,
            configured,
          }),
          (error: unknown) => ({
            keyName: master.appleSetup.keyName,
            teams: [],
            configured,
            error: (error as Error).message,
          }),
        )
  const disconnected = master.appleSigning.disconnected()
  return {
    signedIn: apple.state === 'signedIn',
    needsCode: apple.state === 'needsCode',
    ...(apple.appleId == null ? {} : { appleId: apple.appleId }),
    ...(apple.notice == null ? {} : { notice: apple.notice }),
    ...(setup == null ? {} : { setup }),
    failures: master.appleSigning.setupFailures(),
    settingUp: master.appleTeamsInSetup(),
    disconnected,
    ...(disconnected.length === 0
      ? {}
      : {
          disconnectedLabels: Object.fromEntries(
            disconnected.map((team) => [
              team,
              master.appleSigning.teamLabel(team),
            ]),
          ),
        }),
  }
}

/** The master's reads for the shared read routes, over its database. */
export function masterReader(
  master: Master,
  context: { testEndpoints: boolean },
): NodeReader {
  const db = master.database.db
  // A disabled project is hidden, as on the host and in every list.
  const record = (slug: string): ProjectRecord | undefined => {
    let project
    try {
      project = master.projects.get(slug)
    } catch (error) {
      if (error instanceof ProjectNotFound) return undefined
      throw error
    }
    if (!project.enabled) return undefined
    return {
      id: project.id,
      slug: project.slug,
      name: project.name,
      details: projectDetails(project, master.buildNumbers, master.pushes),
      appNames: project.apps.map((app) => ({
        bundleId: app.bundleId,
        name: app.name,
      })),
    }
  }
  return {
    node: 'master',
    db,
    now: () => master.database.now(),
    authenticate: authenticate(master),
    caller: actorOf,
    appVisible: (actor) => appVisibleTo(master, actor),
    artifactBase: () =>
      ((master.settings.value('host') ?? {}) as { origin?: string }).origin ??
      '',
    status: (actor) => masterStatus(master, actor, context.testEndpoints),
    approvalRoles: (job, stage) =>
      master.scheduler.approvalRoles(job, stage) as ViewerRole[] | undefined,
    notices: () => master.notices(),
    dashboard: () => ({
      nodes: cluster(master).nodes,
      repositories: new Map(
        (
          db
            .prepare(
              'SELECT id,repository,webhook_secret IS NOT NULL AS webhook FROM projects',
            )
            .all() as Array<{ id: number; repository: string; webhook: number }>
        ).map((row) => [
          row.id,
          { repository: row.repository, webhook: row.webhook === 1 },
        ]),
      ),
      pinned: new Map(
        master.projects
          .list()
          .map((project) => [project.id, pushBranches(project, master.pushes)]),
      ),
    }),
    project: record,
    reserved: (run) => reservedBuildNumber(db, run),
    graphOf: (job): RunGraph | undefined => {
      const row = db
        .prepare(
          'SELECT j.workflow,g.graph FROM jobs j LEFT JOIN graphs g ON g.key=j.graph_key WHERE j.id=?',
        )
        .get(job) as { workflow: string; graph: string | null } | undefined
      return row == null ? undefined : graphFromJson(row.graph, row.workflow)
    },
    runOptions: () => ({
      repository: (project) =>
        (
          db
            .prepare('SELECT repository FROM projects WHERE id=?')
            .get(project) as { repository: string } | undefined
        )?.repository,
      nodeName: (fingerprint) => master.nodeLabel(fingerprint),
      requester: (label) => requesterName(db, label),
      buildNumber: (job) => reservedBuildNumber(db, job),
    }),
    masonfileCommits: (projectId, keep) =>
      masonfileCommits(master, projectId, keep),
    // The copy kept when a run pinned the commit, else the mirror; a
    // Masonfile too large to copy is read from the mirror. With no copy (a
    // restored master has none) the commit is asked for each name Mason
    // loads a Masonfile from.
    masonfile: async (project, commit): Promise<MasonfileText> => {
      const kept = db
        .prepare('SELECT file,text FROM masonfiles WHERE key=?')
        .get(`${project.id}:${commit}`) as
        | { file: string; text: string }
        | undefined
      if (kept != null && kept.text !== masonfileTooLarge(kept.file))
        return { commit, file: kept.file, text: kept.text }
      const files =
        kept == null
          ? masonfiles(master.projects.get(project.slug))
          : [kept.file]
      for (const file of files) {
        const text = await master.mirrors
          .show(project.slug, project.details.repository, commit, file)
          .catch((error: unknown) => {
            throw new NotFound((error as Error).message)
          })
        if (text != null) return { commit, file, text }
      }
      throw new NotFound(
        files.length === 1
          ? `${files[0]} is not in that commit.`
          : `Neither ${files.join(' nor ')} is in that commit.`,
      )
    },
    account: (actor): AccountInfo => {
      const person = master.people.get(actor, actor.accountId!)
      return {
        id: person.id,
        name: person.name,
        role: person.role,
        ...(person.username == null ? {} : { username: person.username }),
        password: person.password,
        emails: person.emails,
        editable: true,
        passwordHere: true,
      }
    },
    canSeed: (actor) => can(actor, 'buildNumbers.seed'),
  }
}
