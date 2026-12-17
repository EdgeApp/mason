import express, { Router } from 'express'
import {
  actorOf,
  apiErrors,
  authenticate,
  Conflict,
  json,
  NotFound,
} from './api.js'
import { ProjectConflict, ProjectNotFound } from './projects.js'
import { allow, allowRole, can, covers } from './permissions.js'
import type { Master } from './runtime.js'
import { MirrorUnavailable } from './mirrors.js'
import { builtBranches } from './pageData/artifacts.js'
import { ruleFor } from './rules.js'
import {
  BRANCHES_LIMIT,
  type ProjectBranch,
  type ProjectBranches,
} from '../shared/api/projects.js'

/** A workflow's branch map for one app ID: the branches it checked, those that build the app ID, and when. */
function branchMap(
  master: Master,
  project: number,
  workflow: string,
  app: string,
): { checked: Set<string>; allowed: Set<string>; at: number } | undefined {
  const row = master.database.db
    .prepare(
      'SELECT checked,allowed,created FROM app_branches WHERE project_id=? AND workflow=?',
    )
    .get(project, workflow)
  if (row == null) return undefined
  const allowed = JSON.parse(String(row.allowed)) as Record<string, string[]>
  return {
    checked: new Set(JSON.parse(String(row.checked)) as string[]),
    allowed: new Set(Object.hasOwn(allowed, app) ? allowed[app] : []),
    at: Number(row.created),
  }
}

/** Maps project and job errors onto the API's status codes. */
const errors: express.ErrorRequestHandler = (error, req, res, next) => {
  if (error instanceof ProjectNotFound)
    return apiErrors(new NotFound(error.message), req, res, next)
  if (error instanceof ProjectConflict)
    return apiErrors(new Conflict(error.message), req, res, next)
  if (error instanceof MirrorUnavailable)
    return void res.status(503).json({ error: error.message })
  apiErrors(error, req, res, next)
}

/** `/api/v2/projects` and build-number seeding. */
export function projectsApi(master: Master): Router {
  const router = Router()
  const auth = authenticate(master)
  const body = express.json({ limit: '1mb' })
  router.use('/api/v2/projects', body, auth)
  router.get(
    '/api/v2/projects',
    json((_req, res) => {
      const actor = actorOf(res)
      allowRole(actor, 'projects.read')
      return master.projects
        .list()
        .filter((project) => covers(actor, { project: project.slug }))
    }),
  )
  router.get(
    '/api/v2/projects/:slug',
    json((req, res) => {
      const slug = String(req.params.slug)
      allowRole(actorOf(res), 'projects.read')
      allow(actorOf(res), 'projects.read', { project: slug })
      return master.projects.get(slug)
    }),
  )
  router.put(
    '/api/v2/projects/:slug',
    json((req, res) => {
      const out = master.projects.save(
        actorOf(res),
        String(req.params.slug),
        req.body,
      )
      res.status(out.created ? 201 : 200)
      return out.project
    }),
  )
  router.delete(
    '/api/v2/projects/:slug',
    json((req, res) => {
      master.projects.remove(actorOf(res), String(req.params.slug))
      return null
    }),
  )
  router.post(
    '/api/v2/projects/:slug/apps',
    json((req, res) => {
      res.status(201)
      return master.projects.addApp(
        actorOf(res),
        String(req.params.slug),
        req.body,
      )
    }),
  )
  router.delete(
    '/api/v2/projects/:slug/apps/:bundleId',
    json((req, res) => {
      master.projects.removeApp(
        actorOf(res),
        String(req.params.slug),
        String(req.params.bundleId),
      )
      return null
    }),
  )
  router.get(
    '/api/v2/projects/:slug/branches',
    json(async (req, res): Promise<ProjectBranches> => {
      const slug = String(req.params.slug)
      const actor = actorOf(res)
      allowRole(actor, 'projects.read')
      allow(actor, 'projects.read', { project: slug })
      const project = master.projects.get(slug)
      const app = typeof req.query.app === 'string' ? req.query.app : undefined
      if (app != null && !project.apps.some((entry) => entry.bundleId === app))
        throw new NotFound(`${app} is not an app ID of ${slug}`)
      // Only branches a rule allows and this actor may request: an actor
      // who may not request any gets none, and never touches the mirror.
      if (!can(actor, 'runs.request'))
        return { branches: [], excluded: [], more: false }
      const listed = await master.mirrors.branches(slug, project.repository)
      const allowed = listed.filter(
        (branch) =>
          ruleFor(project.rules, branch.name) != null &&
          covers(actor, { project: slug, branch: branch.name }),
      )
      const built =
        app == null
          ? new Map<string, number>()
          : builtBranches(master.database.db, slug, app)
      // The workflow's branch map, when a setup recorded one: a branch it
      // checked and found not to build the app ID would fail the setup check.
      const workflow =
        typeof req.query.workflow === 'string' && req.query.workflow !== ''
          ? req.query.workflow
          : 'build'
      const map =
        app == null ? undefined : branchMap(master, project.id, workflow, app)
      const excluded = allowed.filter(
        (branch) =>
          map != null &&
          map.checked.has(branch.name) &&
          !map.allowed.has(branch.name),
      )
      const left = new Set(excluded)
      const kept = allowed.filter((branch) => !left.has(branch))
      const grouped: ProjectBranch[] = [
        ...kept
          .filter((branch) => built.has(branch.name))
          .map((branch) => ({ ...branch, group: 'built' as const })),
        ...kept
          .filter(
            (branch) =>
              !built.has(branch.name) &&
              (map == null || map.checked.has(branch.name)),
          )
          .map((branch) => ({ ...branch, group: 'other' as const })),
        ...kept
          .filter(
            (branch) =>
              !built.has(branch.name) &&
              map != null &&
              !map.checked.has(branch.name),
          )
          .map((branch) => ({ ...branch, group: 'unchecked' as const })),
      ]
      return {
        branches: grouped.slice(0, BRANCHES_LIMIT),
        excluded: excluded
          .slice(0, BRANCHES_LIMIT)
          .map((branch) => branch.name),
        ...(map == null ? {} : { mapAt: map.at }),
        more:
          grouped.length > BRANCHES_LIMIT || excluded.length > BRANCHES_LIMIT,
      }
    }),
  )
  router.put(
    '/api/v2/projects/:slug/rules',
    json((req, res) =>
      master.projects.setRules(actorOf(res), String(req.params.slug), req.body),
    ),
  )
  router.use('/api/v2/projects', errors)

  router.post(
    '/api/v2/build-numbers/seed',
    body,
    auth,
    json((req, res) => {
      const input = (req.body ?? {}) as {
        project?: unknown
        key?: unknown
        branch?: unknown
        last?: unknown
      }
      allowRole(actorOf(res), 'buildNumbers.seed')
      allow(actorOf(res), 'buildNumbers.seed', {
        project: String(input.project ?? ''),
      })
      return master.seed(
        String(input.project ?? ''),
        String(input.key ?? ''),
        { branch: input.branch, last: input.last },
        actorOf(res),
      )
    }),
  )
  router.use('/api/v2/build-numbers', errors)

  return router
}
