import express, {
  Router,
  type ErrorRequestHandler,
  type Request,
  type Response,
} from 'express'
import { LinkError } from '../link/link.js'
import type { NodeManager } from '../shared/api/admin.js'
import { HandshakeRefused } from '../link/handshake.js'
import { parseAddress, PinMismatch } from '../link/network.js'
import { MasterKeys } from './keys.js'
import { cookie } from '../auth/routes.js'
import {
  checkCsrf,
  MASTER_SESSION_COOKIE,
  sessionActor,
  type MasterAuth,
} from './auth.js'
import type { MasterDatabase } from './database.js'
import {
  isAccountChange,
  isHostSessionRequest,
  type Forwarder,
} from './forward.js'
import {
  asAssignment,
  setsWorkerFields,
  type NodeAssignment,
  type NodeRegistry,
} from './nodes.js'
import {
  actorPermissions,
  allow,
  allowRole,
  can,
  permissionsOf,
} from './permissions.js'
import {
  permissionAreas,
  roles,
  type Permission,
  type Role,
} from '../shared/permissions.js'
import type { DeviceFarmView, KeyPermissions } from '../shared/api/settings.js'
import {
  MESH_PATH,
  type MeshRenamePreview,
  type MeshStatus,
} from '../shared/api/mesh.js'
import { BudgetRefusal } from './machines/spend.js'
import { MeshRefusal, testMachineOf } from './mesh.js'
import { asRole, Forbidden, type Actor } from './roles.js'
import { methodsOf } from './hostSettings.js'
import { isConditionerKey } from '../conditioner/pairingKey.js'
import {
  allowConditionerList,
  ConditionerRefusal,
  pairedAnswer,
  type ConditionerRegistry,
} from './conditioners.js'
import { Settings, UnknownArea } from './settings.js'
import { missingRoute } from '../shared/cliVersion.js'
import { version } from '../version.js'

export class NotFound extends Error {}
export class Conflict extends Error {}

/** Why a node is not removed from the Nodes page, by who removes it. */
const MANAGED_NODES: Record<NodeManager, string> = {
  master: 'The master’s own worker is part of the master and cannot be removed',
  pool: 'A cloud pool’s machine is removed by its pool when it retires it',
  cloud: 'A cloud node is removed under Cloud, which made it',
}
export class Unauthorized extends Error {
  constructor() {
    super('An API key is required')
  }
}

export interface ApiContext {
  /** The version a missing route names; this release's unless a test names another. */
  version?: string
  keys: MasterKeys
  /** Sessions and forwarded host identities, beside bearer keys. */
  credentials?: Credentials
  settings: Settings
  registry: NodeRegistry
  /** What the master knows about a node beyond its record: inventory and update state; `brief` without its software's log and package list, `history` with its last hour of load. */
  nodeDetails?: (
    fingerprint: string,
    options: { brief: boolean; history: boolean },
  ) => Record<string, unknown>
  /** Who removes a node, when not a person. */
  nodeManager?: (fingerprint: string) => NodeManager | undefined
  /**
   * Whether an actor may reach a test machine through the SSH relay (it is
   * live, and theirs or they manage every machine): pairing a node at
   * `machine:<id>` needs it, as an SSH session does. Without it, no
   * `machine:` address pairs.
   */
  relayReaches?: (actor: Actor, machine: string) => boolean
  /** Every node with its details and what it is doing: busy or idle, and its running stage. */
  nodes?: (options: { brief: boolean; history: boolean }) => unknown[]
  /** The UDM conditioners: `masonudm1:` keys pair here, and `/api/v2/conditioners`. */
  conditioners?: ConditionerRegistry
  /** The cluster mesh: its CA, members and revoked serials (`GET /api/v2/mesh`). */
  mesh?: () => MeshStatus
  /** A member's new mesh name: the preview, or with `confirm` the rename (`POST /api/v2/nodes/:fingerprint/mesh-name`). */
  meshRename?: (
    actor: Actor,
    fingerprint: string,
    meshName: unknown,
    confirm: boolean,
  ) => Promise<MeshRenamePreview>
  /** Device Farm's settings: the view, and a change of `cloud.deviceFarm` (`/api/v2/settings/cloud/deviceFarm`). */
  deviceFarm?: {
    view(actor: Actor): Promise<DeviceFarmView>
    change(actor: Actor, change: unknown): Promise<DeviceFarmView>
  }
  /** The master's Apple ID session for Xcode downloads. */
  apple?: {
    status(): unknown
    signIn(actor: Actor, appleId: unknown, password: unknown): Promise<unknown>
    code(actor: Actor, code: unknown): Promise<unknown>
    resend(actor: Actor): Promise<unknown>
  }
}

function conditionersOf(context: ApiContext): ConditionerRegistry {
  if (context.conditioners == null)
    throw new ConditionerRefusal(404, 'This master pairs no UDM conditioners')
  return context.conditioners
}

function conditionerId(text: unknown): number {
  const id = Number(text)
  if (!Number.isSafeInteger(id) || id < 1 || String(id) !== text)
    throw new NotFound(`No conditioner ${String(text).slice(0, 40)}`)
  return id
}

/** The test machine a node address is dialed through, if it names one. */
function relayedMachine(address: string): string | undefined {
  try {
    return testMachineOf(parseAddress(address))
  } catch {
    // The pairing itself reports an address that does not parse.
    return undefined
  }
}

/** The caller of an API request; set by `authenticate`. */
export function actorOf(res: Response): Actor {
  const actor = res.locals.actor as Actor | undefined
  if (actor == null) throw new Unauthorized()
  return actor
}

/** What `authenticate` checks requests against. */
export interface Credentials {
  keys: MasterKeys
  /** Master sessions; without it only bearer keys are accepted. */
  auth?: MasterAuth
  /** The API socket for requests the host forwards. */
  forwarder?: Forwarder
  database?: MasterDatabase
}

/**
 * The fields of a node's assignment a request sets: its name, type, labels
 * and slots, and a worker's workspace roots, each checked; anything else in
 * the body is refused, except the address and key a pairing names.
 */
function nodeAssignment(
  body: Record<string, unknown>,
  pairing: boolean,
): NodeAssignment {
  const fields = Object.fromEntries(
    Object.entries(body).filter(
      ([field]) => !pairing || (field !== 'address' && field !== 'key'),
    ),
  )
  for (const field of Object.keys(fields))
    if (!['name', 'type', 'labels', 'slots', 'workspaceRoots'].includes(field))
      throw new Error(`A node has no field ${field.slice(0, 40)}`)
  return asAssignment(fields)
}
/**
 * The actor a host session acts as, by the account and permission version
 * the host asserts: none once the account is disabled or removed, or its
 * permissions have changed since the session began.
 */
export function hostSessionActor(
  database: MasterDatabase,
  asserted: { accountId: number; permissionVersion: number },
): Actor | undefined {
  const row = database.db
    .prepare(
      'SELECT role,disabled,removed_at,permission_version FROM accounts WHERE id=?',
    )
    .get(asserted.accountId) as Record<string, unknown> | undefined
  if (
    row == null ||
    Number(row.disabled) !== 0 ||
    row.removed_at != null ||
    Number(row.permission_version) !== asserted.permissionVersion
  )
    return undefined
  return {
    role: asRole(row.role),
    accountId: asserted.accountId,
    label: `host:${asserted.accountId}`,
  }
}

/**
 * Bearer API keys, master sessions (with the CSRF proof on any request
 * that changes something), and, on the API socket only, a host session's
 * account for the run reads and actions, its own record and a `mason
 * login` approval: accepted while the account is enabled
 * and its permission version unchanged, audited as through the host.
 */
export function authenticate(
  credentials: Credentials | MasterKeys,
): express.RequestHandler {
  const { keys, auth, forwarder, database } =
    credentials instanceof MasterKeys ? { keys: credentials } : credentials
  return (req, res, next) => {
    const header = req.get('authorization')
    if (header != null) {
      const match = /^Bearer (\S+)$/.exec(header)
      const key = match == null ? undefined : keys.authenticate(match[1])
      if (key == null) {
        res.status(401).json({ error: 'An API key is required' })
        return
      }
      try {
        res.locals.actor = keys.actor(key)
      } catch (error) {
        res.status(403).json({ error: (error as Error).message })
        return
      }
      next()
      return
    }
    const asserted = forwarder?.asserted(req)
    if (asserted != null && database != null) {
      const actor = hostSessionActor(database, asserted)
      if (actor == null || !isHostSessionRequest(req.method, req.originalUrl)) {
        res.status(403).json({ error: 'The host session is not allowed this' })
        return
      }
      res.locals.actor = actor
      // Through the host a person changes only their own record (the route checks).
      if (isAccountChange(req.method, req.originalUrl))
        res.locals.hostAccount = asserted.accountId
      next()
      return
    }
    const session =
      forwarder?.forwarded(req) === true
        ? undefined
        : auth?.session(cookie(req, MASTER_SESSION_COOKIE))
    if (session == null) {
      res.status(401).json({ error: 'Sign in or use an API key' })
      return
    }
    if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method))
      try {
        checkCsrf(req, session)
      } catch (error) {
        res.status(403).json({ error: (error as Error).message })
        return
      }
    res.locals.actor = sessionActor(session)
    next()
  }
}

type Route = (req: Request, res: Response) => Promise<unknown> | unknown

/** Wraps a handler so its result is sent as JSON and its errors mapped. */
export const json =
  (route: Route): express.RequestHandler =>
  (req, res, next) => {
    Promise.resolve(route(req, res)).then((result) => {
      if (!res.headersSent) res.json(result ?? null)
    }, next)
  }

export const apiErrors: ErrorRequestHandler = (error, _req, res, _next) => {
  const message = error instanceof Error ? error.message : 'Request failed'
  const status =
    error instanceof BudgetRefusal || error instanceof ConditionerRefusal
      ? error.status
      : error instanceof Unauthorized
        ? 401
        : error instanceof Forbidden
          ? 403
          : error instanceof NotFound || error instanceof UnknownArea
            ? 404
            : error instanceof Conflict
              ? 409
              : error instanceof HandshakeRefused ||
                  error instanceof PinMismatch ||
                  error instanceof LinkError
                ? 502
                : (error as { type?: string }).type === 'entity.too.large'
                  ? 413
                  : 400
  res.status(status).json({ error: message })
}

/** `/api/v2`: the master's API. */
export function masterApi(context: ApiContext): Router {
  const router = Router()
  router.use(
    '/api/v2',
    express.json({ limit: '1mb' }),
    authenticate(context.credentials ?? context.keys),
  )

  router.get(
    '/api/v2/settings/:area',
    json((req, res) =>
      context.settings.get(actorOf(res), String(req.params.area)),
    ),
  )
  router.put(
    '/api/v2/settings/:area',
    json((req, res) =>
      context.settings.set(actorOf(res), String(req.params.area), req.body),
    ),
  )
  // Merge routes: a Settings card changes its part of an area, and the rest
  // is kept as stored, read at the moment of the save.
  const keepSecrets = (
    methods: Array<Record<string, unknown>>,
  ): Array<Record<string, unknown>> =>
    methods.map((method) => ({ ...method, clientSecret: { keep: true } }))
  router.put(
    '/api/v2/settings/signIn/methods/:id',
    json(async (req, res) => {
      allow(actorOf(res), 'signIn.change')
      const id = String(req.params.id)
      const stored = methodsOf(context.settings.value('signIn'))
      const others = keepSecrets(
        stored.filter((method) => method.id !== id) as unknown as Array<
          Record<string, unknown>
        >,
      )
      const at = stored.findIndex((entry) => entry.id === id)
      const body = { ...(req.body as Record<string, unknown>) }
      // The Add forms send create, so an existing method is not replaced by mistake.
      if (body.create != null && at >= 0)
        throw new Error(`A sign-in method named ${id} already exists`)
      delete body.create
      // Fields the card does not show (account switching) stay as stored, for the same type.
      const kept: Record<string, unknown> =
        at < 0 || stored[at]!.type !== body.type
          ? {}
          : { ...(stored[at] as unknown as Record<string, unknown>) }
      delete kept.clientSecret
      const method = { ...kept, ...body, id }
      const methods = [...others]
      methods.splice(at < 0 ? methods.length : at, 0, method)
      return await context.settings.set(actorOf(res), 'signIn', { methods })
    }),
  )
  router.delete(
    '/api/v2/settings/signIn/methods/:id',
    json(async (req, res) => {
      allow(actorOf(res), 'signIn.change')
      const id = String(req.params.id)
      const stored = methodsOf(context.settings.value('signIn'))
      if (!stored.some((method) => method.id === id))
        throw new NotFound(`No sign-in method ${id}`)
      return await context.settings.set(actorOf(res), 'signIn', {
        methods: keepSecrets(
          stored.filter((method) => method.id !== id) as unknown as Array<
            Record<string, unknown>
          >,
        ),
      })
    }),
  )
  // Node types: one type's card at a time. The validator takes licence
  // acceptance as a boolean and keeps the stored { by, at } only on true, so
  // every type that holds one is sent with true.
  const storedTypes = (): Record<string, Record<string, unknown>> => {
    const stored = (context.settings.value('nodeTypes') ?? {}) as Record<
      string,
      Record<string, unknown>
    >
    const out: Record<string, Record<string, unknown>> = {}
    for (const [name, value] of Object.entries(stored)) {
      const type: Record<string, unknown> = { ...value }
      delete type.androidLicensesAccepted
      if (value.androidLicensesAccepted != null)
        type.androidLicensesAccepted = true
      out[name] = type
    }
    return out
  }
  router.put(
    '/api/v2/settings/nodeTypes/:type',
    json(async (req, res) => {
      allow(actorOf(res), 'settings.change')
      const name = String(req.params.type)
      const types = storedTypes()
      const edited: Record<string, unknown> = {
        ...(req.body as Record<string, unknown>),
      }
      // The Add form sends create, so an existing type is not replaced by mistake.
      if (edited.create != null && types[name] != null)
        throw new Error(`A node type named ${name} already exists`)
      delete edited.create
      delete edited.name
      delete edited.androidLicensesAccepted
      if (types[name]?.androidLicensesAccepted === true)
        edited.androidLicensesAccepted = true
      types[name] = edited
      return await context.settings.set(actorOf(res), 'nodeTypes', types)
    }),
  )
  router.delete(
    '/api/v2/settings/nodeTypes/:type',
    json(async (req, res) => {
      allow(actorOf(res), 'settings.change')
      const name = String(req.params.type)
      const types = storedTypes()
      if (types[name] == null) throw new NotFound(`No node type ${name}`)
      delete types[name]
      return await context.settings.set(actorOf(res), 'nodeTypes', types)
    }),
  )
  router.put(
    '/api/v2/settings/cloud/budget',
    json(async (req, res) => {
      allow(actorOf(res), 'settings.change')
      const budget = (req.body as { monthlyBudget?: unknown } | undefined)
        ?.monthlyBudget
      if (typeof budget !== 'number' || !Number.isFinite(budget))
        throw new Error('monthlyBudget is a number of dollars')
      return await context.settings.set(actorOf(res), 'cloud', {
        ...(context.settings.value('cloud') ?? {}),
        monthlyBudget: budget,
      })
    }),
  )
  // Explicit: the generic area route takes one path segment.
  router.get(
    '/api/v2/settings/cloud/deviceFarm',
    json(async (_req, res): Promise<DeviceFarmView> => {
      allow(actorOf(res), 'settings.read')
      if (context.deviceFarm == null) throw new NotFound('No Device Farm here')
      return await context.deviceFarm.view(actorOf(res))
    }),
  )
  router.put(
    '/api/v2/settings/cloud/deviceFarm',
    json(async (req, res): Promise<DeviceFarmView> => {
      allow(actorOf(res), 'settings.change')
      if (context.deviceFarm == null) throw new NotFound('No Device Farm here')
      return await context.deviceFarm.change(actorOf(res), req.body)
    }),
  )

  router.get(
    '/api/v2/keys',
    json((_req, res) => {
      allow(actorOf(res), 'keys.read')
      return context.keys.list()
    }),
  )
  router.get(
    '/api/v2/keys/permissions',
    json((_req, res): KeyPermissions => {
      const actor = actorOf(res)
      allowRole(actor, 'keys.create')
      // The form offers only what the caller could grant.
      const own = actorPermissions(actor)
      return {
        roles: Object.fromEntries(
          roles.map((role) => [
            role,
            permissionsOf(role).filter((name) => own.includes(name)),
          ]),
        ) as Record<Role, Permission[]>,
        areas: permissionAreas,
      }
    }),
  )
  router.post(
    '/api/v2/keys',
    json((req, res) => {
      res.status(201)
      return context.keys.create(actorOf(res), req.body)
    }),
  )
  router.delete(
    '/api/v2/keys/:id',
    json((req, res) => {
      const id = String(req.params.id)
      allow(actorOf(res), 'keys.revoke')
      if (context.keys.get(id) == null) throw new NotFound('No such key')
      context.keys.revoke(actorOf(res), id)
      return null
    }),
  )

  router.get(
    '/api/v2/nodes',
    json((req, res) => {
      allow(actorOf(res), 'nodes.read')
      const asked = (name: 'brief' | 'history'): boolean => {
        const value = req.query[name]
        if (value != null && value !== '1')
          throw new Error(`${name} is 1 or absent`)
        return value === '1'
      }
      const options = { brief: asked('brief'), history: asked('history') }
      return (
        context.nodes?.(options) ??
        context.registry.list().map((node) => ({
          ...node,
          ...context.nodeDetails?.(node.fingerprint, options),
        }))
      )
    }),
  )
  const mesh = context.mesh
  if (mesh != null)
    router.get(
      MESH_PATH,
      json((_req, res) => {
        allow(actorOf(res), 'nodes.read')
        return mesh()
      }),
    )
  const meshRename = context.meshRename
  if (meshRename != null)
    router.post(
      '/api/v2/nodes/:fingerprint/mesh-name',
      json(async (req, res) => {
        const actor = actorOf(res)
        allow(actor, 'nodes.change')
        // It changes device ids cluster-wide: an administrator's.
        if (!can(actor, 'hosts.change'))
          throw new Forbidden(
            'Renaming a mesh name needs hosts.change (an administrator)',
          )
        const body = (req.body ?? {}) as {
          meshName?: unknown
          confirm?: unknown
        }
        try {
          return await meshRename(
            actor,
            String(req.params.fingerprint),
            body.meshName,
            body.confirm === true,
          )
        } catch (error) {
          if (error instanceof MeshRefusal && error.status === 404)
            throw new NotFound(error.message)
          if (error instanceof MeshRefusal && error.status === 409)
            throw new Conflict(error.message)
          throw error
        }
      }),
    )
  router.post(
    '/api/v2/nodes',
    json(async (req, res) => {
      allow(actorOf(res), 'nodes.change')
      const body = (req.body ?? {}) as Record<string, unknown>
      if (typeof body.address !== 'string' || typeof body.key !== 'string')
        throw new Error('Expected {address, key}')
      if (isConditionerKey(body.key)) {
        for (const field of Object.keys(body))
          if (field !== 'address' && field !== 'key')
            throw new Error(
              `A UDM conditioner pairs with {address, key} only; it has no field ${field.slice(0, 40)}`,
            )
        const view = await conditionersOf(context).pair(
          actorOf(res),
          body.address,
          body.key,
        )
        res.status(201)
        return pairedAnswer(view)
      }
      const assignment = nodeAssignment(body, true)
      // A node behind a test machine is dialed through that machine, so
      // pairing one needs the machine: refused, before any dial, like an
      // unknown machine.
      const machine = relayedMachine(body.address)
      if (
        machine != null &&
        context.relayReaches?.(actorOf(res), machine) !== true
      )
        throw new NotFound(`No test machine ${machine}`)
      // A host takes only a name, so a worker's fields pair only a worker.
      const workerOnly = setsWorkerFields(assignment)
      try {
        // Only an administrator pairs a host: a manager's pairing must be a worker's.
        const hosts = can(actorOf(res), 'hosts.change')
        const node = await context.registry.add(
          body.address,
          body.key,
          workerOnly || !hosts ? 'worker' : undefined,
        )
        res.status(201)
        // A worker left without a type or labels takes the defaults; a
        // dedicated node is paired with its labels, so it never carries `setup`.
        return await context.registry.assignPaired(node, assignment)
      } catch (error) {
        if (error instanceof Error && error.message === 'Wrong role') {
          if (!can(actorOf(res), 'hosts.change'))
            throw new Forbidden('Only an administrator pairs a host')
          throw new Error('A host takes only a name')
        }
        if (
          error instanceof Error &&
          error.message === 'This node is already paired'
        )
          throw new Conflict(error.message)
        throw error
      }
    }),
  )
  router.put(
    '/api/v2/nodes/:fingerprint',
    json(async (req, res) => {
      allow(actorOf(res), 'nodes.change')
      const fingerprint = String(req.params.fingerprint)
      if (context.registry.get(fingerprint) == null)
        throw new NotFound('No such node')
      return await context.registry.assign(
        fingerprint,
        nodeAssignment((req.body ?? {}) as Record<string, unknown>, false),
      )
    }),
  )
  router.delete(
    '/api/v2/nodes/:fingerprint',
    json((req, res) => {
      allow(actorOf(res), 'nodes.change')
      const fingerprint = String(req.params.fingerprint)
      const node = context.registry.get(fingerprint)
      if (node == null) throw new NotFound('No such node')
      if (node.role === 'host') allow(actorOf(res), 'hosts.change')
      const manager = context.nodeManager?.(fingerprint)
      if (manager != null) throw new Conflict(MANAGED_NODES[manager])
      context.registry.remove(fingerprint)
      return null
    }),
  )
  // UDM conditioners: listed for the Nodes page and for NodeEditor's
  // shaping picker, which a device manager opens; changed as nodes are.
  router.get(
    '/api/v2/conditioners',
    json((_req, res) => {
      allowConditionerList(actorOf(res))
      return conditionersOf(context).list()
    }),
  )
  router.patch(
    '/api/v2/conditioners/:id',
    json((req, res) => {
      allow(actorOf(res), 'nodes.change')
      const body = (req.body ?? {}) as Record<string, unknown>
      for (const field of Object.keys(body))
        if (field !== 'name')
          throw new Error(
            `A conditioner has no field ${field.slice(0, 40)} to change`,
          )
      return conditionersOf(context).rename(
        actorOf(res),
        conditionerId(req.params.id),
        body.name,
      )
    }),
  )
  router.delete(
    '/api/v2/conditioners/:id',
    json(async (req, res) => {
      allow(actorOf(res), 'nodes.change')
      await conditionersOf(context).remove(
        actorOf(res),
        conditionerId(req.params.id),
      )
      return null
    }),
  )
  // The Apple ID session: managers and administrators only. The password is
  // write-only and the session never leaves the master.
  const apple = context.apple
  if (apple != null) {
    router.get(
      '/api/v2/apple/session',
      json((_req, res) => {
        allow(actorOf(res), 'apple.change')
        return apple.status()
      }),
    )
    router.post(
      '/api/v2/apple/session',
      json(async (req, res) => {
        const body = (req.body ?? {}) as {
          appleId?: unknown
          password?: unknown
        }
        return await apple.signIn(actorOf(res), body.appleId, body.password)
      }),
    )
    router.post(
      '/api/v2/apple/session/resend',
      json(async (_req, res) => await apple.resend(actorOf(res))),
    )
    router.post(
      '/api/v2/apple/session/code',
      json(
        async (req, res) =>
          await apple.code(
            actorOf(res),
            (req.body as { code?: unknown } | null)?.code,
          ),
      ),
    )
  }

  router.use(
    '/api/v2',
    missingRoute({ role: 'master', version: context.version ?? version }),
  )
  router.use('/api/v2', apiErrors)
  return router
}
