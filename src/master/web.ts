import type express from 'express'
import { nodeWebApp, type WebAppContext } from '../node/webApp.js'
import { pushWorkerRoute } from '../node/webRoutes.js'
import { accountsApi } from './accountsApi.js'
import { authenticate, masterApi } from './api.js'
import { backupApi } from './backupApi.js'
import { buildsApi } from './buildsApi.js'
import { cloudApi } from './cloudApi.js'
import { cloudHostsApi } from './cloudHostsApi.js'
import { vmHostsApi } from './vmHostsApi.js'
import { vncApi } from './cloud/vnc.js'
import { storageApi } from './storageApi.js'
import { testStorageApi } from './testStorageApi.js'
import { testMachinesApi } from './testMachinesApi.js'
import { holderHeaderGate, holdersApi } from './holdersApi.js'
import { topologyApi } from './topologyApi.js'
import { addressesApi } from './addressesApi.js'
import { snapshotsApi } from './snapshotsApi.js'
import { appleApi } from '../apple/api.js'
import { masterPages } from './pages.js'
import { invitationRoutes } from './invitations.js'
import { pushApi } from './push/api.js'
import { projectsApi } from './projectsApi.js'
import { providerSignInRoutes } from './providerSignIn.js'
import { wizardApi } from './wizard.js'
import { runsApi } from './runsApi.js'
import type { Master } from './runtime.js'
import { nodeInfoRoutes, releaseInfo } from '../node/nodeInfo.js'
import type { NodeInfo } from '../shared/api/index.js'
import { version } from '../version.js'
import { engineInfo } from '../node/engine.js'
import { secretsApi } from './secretsApi.js'
import { adminApi } from './adminApi.js'
import { masterReader, nodeViews } from './reads.js'
import { readApi } from '../node/readApi.js'
import { masterCatalogApi, masterCatalogShell } from './catalogPages.js'
import { cookie } from '../auth/routes.js'
import { MASTER_SESSION_COOKIE } from './auth.js'
import { cliLoginRoutes } from './cliLogin.js'
import { cliVersionGate, oldestCliVersion } from '../shared/cliVersion.js'
import { testDevicesRoutes } from '../node/testDevices.js'
import { deviceTicketRoutes } from './deviceTickets.js'
import { logsApi } from './logs/api.js'
import { openSearchApi } from './logs/openSearchApi.js'
import { masterPrincipalsApi } from './principals.js'

export interface MasterWebContext extends WebAppContext {
  configured: () => boolean
  master: Master
  /** The code the master printed, until the first account exists. */
  setupCode?: () => string | undefined
  onConfigured?: () => void
  restore?: Parameters<typeof accountsApi>[1]['restore']
}

/** The master's `GET /api/v2/node`. */
export function masterNodeInfo(context: MasterWebContext): NodeInfo {
  const settings = context.master.settings
  const origin = (area: string): string | undefined => {
    const value = (settings.value(area) as { origin?: unknown } | undefined)
      ?.origin
    return typeof value === 'string' ? value : undefined
  }
  const masterOrigin = origin('master')
  const hostOrigin = origin('host')
  const running = context.version ?? version
  return {
    role: 'master',
    version: running,
    ...(masterOrigin == null ? {} : { masterOrigin }),
    ...(hostOrigin == null ? {} : { hostOrigin }),
    setupNeeded: !context.configured(),
    signIn: {
      password: true,
      providers: context.master.providerSignIn
        .offered()
        .map(({ id, name }) => ({ id, name })),
    },
    state: 'ok',
    testEndpoints: context.testEndpoints,
    ...releaseInfo(),
    cli: { oldest: oldestCliVersion(running) },
    ...engineInfo(context.engine?.()),
  }
}

/** The master's web listener: its UI and API. */
export function masterApp(context: MasterWebContext): express.Express {
  const app = nodeWebApp(context)
  const master = context.master
  app.use(nodeInfoRoutes(() => masterNodeInfo(context)))
  // Every other /api/ request from a CLI this master does not accept is 426,
  // also one the host forwarded (it carries the CLI's version).
  app.use(cliVersionGate('master', context.version ?? version))
  // The device engine's API, before any body parser: bodies stream through,
  // but for a lease, which waits here for a browser pool machine.
  app.use(
    testDevicesRoutes({
      engine: () => context.testDevices?.(),
      authenticate: authenticate(master),
      leases: master.browserPools.hook(),
      holderEnded: (actor, id) => master.holders.ended(actor, id),
    }),
  )
  // A malformed holder session id is refused on every route after it; the
  // engine's API above answers in its own shape.
  app.use('/api/v2', holderHeaderGate)
  // Device tickets for worker pages, outside the engine's API above.
  app.use(deviceTicketRoutes(master))
  // The pages' reads, which the host answers the same from its cache.
  app.use(readApi(masterReader(master, context)))
  app.use(adminApi(master))
  // Install apps and Devices, from the host over the link.
  app.use(
    masterCatalogApi(master, (req) =>
      master.auth.session(cookie(req, MASTER_SESSION_COOKIE)),
    ),
  )
  app.use(
    accountsApi(master, {
      setupCode: context.setupCode ?? ((): undefined => undefined),
      ...(context.onConfigured == null
        ? {}
        : { onConfigured: context.onConfigured }),
      ...(context.restore == null ? {} : { restore: context.restore }),
    }),
  )
  // Before masterApi, whose /api/v2 catch-all takes API keys and larger bodies.
  app.use(pushApi(master))
  app.use(pushWorkerRoute())
  app.use(backupApi(master))
  app.use(cloudHostsApi(master))
  app.use(vmHostsApi(master))
  app.use(vncApi(master))
  app.use(storageApi(master, master.spacesOptions))
  app.use(testStorageApi(master))
  app.use(cloudApi(master))
  // Before masterApi: its 8 MB body parser reads an init script first.
  app.use(testMachinesApi(master))
  // Before masterApi, whose /api/v2 catch-all answers 404.
  app.use(holdersApi(master))
  app.use(addressesApi(master))
  app.use(snapshotsApi(master))
  app.use(appleApi(master))
  // Before the wizard's and the projects' routes: its larger body limit parses first.
  app.use(secretsApi(master))
  app.use(wizardApi(master))
  app.use(projectsApi(master))
  app.use(runsApi(master))
  // Relayed to the host, which answers from its cache and storage.
  app.use(buildsApi(master))
  // `mason login`: its start and poll have no caller yet.
  app.use(cliLoginRoutes(master))
  // Before logsApi, whose /api/v2/logs prefix authenticates every request
  // under it: these routes authenticate once, on their own.
  app.use(openSearchApi(master))
  // The audit log, ahead of masterApi's /api/v2 catch-all.
  app.use(logsApi({ logs: master.logs, authenticate: authenticate(master) }))
  // Node device configuration and lease holders' names, before masterApi's
  // catch-all.
  app.use(master.nodeDevices.routes(master))
  app.use(master.wda.routes(master))
  app.use(masterPrincipalsApi(master, master.database.db))
  app.use(topologyApi(master, context.version ?? version))
  app.use(
    masterApi({
      ...(context.version == null ? {} : { version: context.version }),
      keys: master.keys,
      credentials: master,
      settings: master.settings,
      registry: master.registry,
      nodeDetails: (fingerprint, options) =>
        master.nodeDetails(fingerprint, options),
      nodeManager: (fingerprint) => master.nodeManager(fingerprint),
      relayReaches: (actor, machine) => master.relay.reaches(actor, machine),
      nodes: (options) => nodeViews(master, options),
      conditioners: master.conditioners,
      mesh: () => master.mesh.status(),
      meshRename: async (actor, fingerprint, meshName, confirm) =>
        await master.mesh.rename(actor, fingerprint, meshName, confirm),
      deviceFarm: {
        view: async (actor) => await master.deviceFarm.view(actor),
        change: async (actor, change) =>
          await master.changeDeviceFarm(actor, change),
      },
      apple: {
        status: () => master.apple.status(),
        signIn: async (actor, appleId, password) =>
          await master.appleSignIn(actor, appleId, password),
        code: async (actor, code) => await master.appleCode(actor, code),
        resend: async (actor) => await master.appleResend(actor),
      },
    }),
  )
  // After the provider routes, whose limiter covers every /auth request.
  app.use(providerSignInRoutes(master))
  app.use(invitationRoutes(master))
  // Install apps' and Devices' own addresses: the QR code, the completion
  // link and the grants' files; their pages are the web app's.
  app.use(
    masterCatalogShell(master, (req) =>
      master.auth.session(cookie(req, MASTER_SESSION_COOKIE)),
    ),
  )
  masterPages(app, master)
  return app
}
