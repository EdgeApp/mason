// The Settings page under test: each area's answers, and the app opened at
// /settings on the master for a role, with helpers to hold a reply (to see a
// busy state), record what was sent, and wait for a request.
import { screen } from '@testing-library/react'
import type {
  AppleSigning,
  CloudBudget,
  NodeView,
} from '../../shared/api/admin.js'
import type {
  CloudAccountView,
  DeviceFarmCatalog,
} from '../../shared/api/cloud.js'
import type {
  OpenSearchStatus,
  ProvisionedCluster,
} from '../../shared/api/logShipping.js'
import type {
  ApiKey,
  ClusterSetting,
  DeviceFarmView,
  GithubSetting,
  HostSetting,
  KeyPermissions,
  NodeType,
  SignInMethod,
  StorageLocation,
} from '../../shared/api/settings.js'
import {
  nodeBrowsersPath,
  type BrowserProbe,
  type NodeBrowsersView,
} from '../../shared/api/testDevices.js'
import {
  permissionAreas,
  roles,
  type Permission,
  type Role,
} from '../../shared/permissions.js'
import {
  nodeInfo,
  permissionsOf,
  renderApp,
  sessionFor,
  shellReplies,
  until,
  type Reply,
} from './render.js'

export const NOW = Date.now()
const DAY = 86_400_000

export const SIGNING = '/api/v2/apple/signing'
export const KEYS = '/api/v2/keys'
export const KEY_PERMISSIONS = '/api/v2/keys/permissions'
export const GITHUB = '/api/v2/settings/github'
export const HOST = '/api/v2/settings/host'
export const CLUSTER = '/api/v2/settings/cluster'
export const MASTER = '/api/v2/settings/master'
export const SIGN_IN = '/api/v2/settings/signIn'
export const NODE_TYPES = '/api/v2/settings/nodeTypes'
export const CLOUD = '/api/v2/settings/cloud'
export const STORAGE = '/api/v2/storage'
export const ACCOUNTS = '/api/v2/cloud/accounts'
export const DEVICE_FARM = '/api/v2/settings/cloud/deviceFarm'
export const BUDGET = '/api/v2/cloud/budget'
export const DF_CATALOG = '/api/v2/cloud/accounts/df/catalog'
export const LOG_SHIPPING = '/api/v2/settings/logShipping'
export const LOGS_STATUS = '/api/v2/logs/opensearch'
export const TEST_DEVICES = '/api/v2/settings/testDevices'
export const TEST_SECRETS = '/api/v2/settings/testSecrets'
export const NODES = '/api/v2/nodes'
export const MASTER_DEVICES = '/api/v2/nodes/master/devices'
/** The master's own browsers, by the `master` alias. */
export const MASTER_BROWSERS = nodeBrowsersPath('master')
/** The paired worker's and host's browsers. */
export const WORKER_BROWSERS = nodeBrowsersPath('fp-studio')
export const HOST_BROWSERS = nodeBrowsersPath('fp-linux')

/** The Apple ID signed in, with one team set up and one failed. */
export const signingFixture = (
  fields: Partial<AppleSigning> = {},
): AppleSigning => ({
  signedIn: true,
  appleId: 'builds@teamstation.app',
  needsCode: false,
  setup: {
    keyName: 'Mason',
    teams: [
      { id: 'V4AK4X7A2V', name: 'TeamStation Inc' },
      { id: 'G5LQ7MERPK', name: 'Edge Labs' },
      { id: 'ABCDE12345', name: 'Side Project' },
      { id: 'ZZZZZ99999', name: 'New Team' },
    ],
    configured: [
      {
        id: 'V4AK4X7A2V',
        name: 'TeamStation Inc',
        keyId: 'ABC123',
        certificate: {
          name: 'Apple Distribution: TeamStation Inc',
          // Years off, so the page writes its year whenever a test runs.
          expiresAt: Date.UTC(2099, 0, 1, 12),
        },
      },
      { id: 'OLDTEAM000', name: 'Old Team', keyId: 'OLD999' },
    ],
  },
  failures: {
    G5LQ7MERPK:
      'Apple refused the certificate request: the team has reached its limit of distribution certificates.',
  },
  settingUp: ['ABCDE12345'],
  disconnected: [],
  ...fields,
})

/** The Apple ID signed out. */
export const signedOut = (
  fields: Partial<AppleSigning> = {},
): AppleSigning => ({
  signedIn: false,
  needsCode: false,
  failures: {},
  settingUp: [],
  disconnected: [],
  ...fields,
})

export const apiKey = (fields: Partial<ApiKey> = {}): ApiKey => ({
  id: 'ab12cd34ef56ab12cd34ef56ab12cd34',
  name: 'ci-uploads',
  role: 'developer',
  projects: [],
  branches: [],
  createdAt: NOW - 11 * DAY,
  revoked: false,
  format: 'v1',
  ...fields,
})

export const keysFixture = (): ApiKey[] => [
  apiKey(),
  apiKey({
    id: '9f0e2aaaaaaaaaaaaaaaaaaaaaaaaaaa',
    name: 'eddy-agent',
    role: 'tester',
    revoked: true,
  }),
  apiKey({
    id: 'builderbuilderbuilderbuilderbuil',
    name: 'old-builder',
    role: 'manager',
    format: 'builder',
  }),
]

/** What GET /api/v2/keys/permissions answers a viewer: each role's permissions cut to the viewer's own. */
export const keyPermissionsFor = (viewer: Role): KeyPermissions => {
  const own = permissionsOf(viewer)
  return {
    roles: Object.fromEntries(
      roles.map((role) => [
        role,
        permissionsOf(role).filter((name) => own.includes(name)),
      ]),
    ) as Record<Role, Permission[]>,
    areas: permissionAreas,
  }
}

export const githubApp: GithubSetting = {
  kind: 'app',
  appId: 1048213,
  installationId: 58212397,
}

export const hostFixture: HostSetting = {
  origin: 'https://builds.example.com',
}

export const clusterFixture: ClusterSetting = { offlineGraceHours: 72 }

export const methodFixture = (
  fields: Partial<SignInMethod> = {},
): SignInMethod => ({
  id: 'teamstation',
  type: 'oidc',
  name: 'TeamStation',
  issuer: 'https://auth.teamstation.app',
  clientId: 'mason-prod',
  enabled: true,
  admitTesters: true,
  authentication: 'post',
  signingAlgorithm: 'RS256',
  ...fields,
})

export const githubMethod = (): SignInMethod =>
  methodFixture({
    id: 'github',
    type: 'oauth2',
    name: 'GitHub',
    issuer: 'https://github.com',
    clientId: 'Iv1.abc',
    enabled: false,
    admitTesters: false,
    signingAlgorithm: undefined,
    authorizationEndpoint: 'https://github.com/login/oauth/authorize',
    tokenEndpoint: 'https://github.com/login/oauth/access_token',
    userinfoEndpoint: 'https://api.github.com/user',
    scopes: ['read:user', 'user:email'],
    claims: { subject: 'id', name: 'name', email: 'email' },
  })

export const nodeType = (fields: Partial<NodeType> = {}): NodeType => ({
  software: {
    xcode: ['26.1', '16.4'],
    xcodeDefault: '26.1',
    allowBeta: false,
    simulators: ['iOS 26.1'],
    commandLineTools: true,
    rosetta: true,
    brew: { formulae: ['cocoapods', 'fastlane', 'jq'], casks: [] },
    apt: [],
    dnf: [],
    docker: false,
    node: '24',
    android: [],
  },
  settings: { noSleep: true, devToolsSecurity: true, automationMode: true },
  diskThresholdGb: 40,
  ...fields,
})

export const linuxType = (): NodeType =>
  nodeType({
    software: {
      xcode: [],
      allowBeta: false,
      simulators: [],
      commandLineTools: false,
      rosetta: false,
      brew: { formulae: [], casks: [] },
      apt: ['jq'],
      dnf: ['zip', 'git'],
      docker: true,
      java: '21',
      rust: 'stable',
      python: '3.12',
      go: '1.23',
      ruby: '3.3',
      android: ['platforms;android-35'],
    },
    settings: {
      noSleep: false,
      devToolsSecurity: false,
      automationMode: false,
    },
    diskThresholdGb: 60,
    // Long ago, so the page writes its year whenever a test runs.
    androidLicensesAccepted: { by: 'Ada', at: Date.UTC(2020, 9, 1, 12) },
  })

export const diskLocation = (
  fields: Partial<StorageLocation> = {},
): StorageLocation => ({
  id: 'disk',
  kind: 'disk',
  active: false,
  usage: { files: 312, bytes: 100_400_000_000 },
  ...fields,
})

export const spaceLocation = (
  fields: Partial<StorageLocation> = {},
): StorageLocation => ({
  id: 'sp1',
  kind: 'space',
  active: true,
  bucket: 'mason-builds',
  region: 'sfo3',
  origin: 'made',
  bucketOwned: true,
  usage: { files: 1284, bytes: 212_400_000_000 },
  ...fields,
})

export const storageFixture = (): unknown => ({
  driver: 's3',
  locations: [
    spaceLocation(),
    diskLocation(),
    spaceLocation({
      id: 'sp2',
      active: false,
      bucket: 'old-builds',
      region: 'nyc3',
      origin: 'added',
      bucketOwned: false,
      usage: undefined,
    }),
    spaceLocation({
      id: 'sp3',
      active: false,
      bucket: 'host-builds',
      region: undefined,
      origin: 'host',
      host: 'builds.example.com',
      bucketOwned: true,
      usage: { files: 1, bytes: 512 },
    }),
  ],
})

export const accountsFixture = (): CloudAccountView[] => [
  {
    id: 'do-main',
    name: 'DigitalOcean',
    provider: 'digitalocean',
    key: { set: true },
    adminKeyed: true,
  },
  {
    id: 'nomac',
    name: 'NoMac',
    provider: 'nomac',
    key: { set: true },
    adminKeyed: true,
  },
]

/** Device Farm on `df`, with its own limits and cap, and `df2` on the defaults. */
export const deviceFarmFixture = (
  fields: Partial<DeviceFarmView> = {},
): DeviceFarmView => {
  const own = {
    maxDevices: 3,
    idleReleaseMinutes: 5,
    sessionMinutes: 30,
    pricePerMinute: 0.17,
    monthlyBudget: 50,
  }
  const defaults = {
    maxDevices: 2,
    idleReleaseMinutes: 10,
    sessionMinutes: 150,
    pricePerMinute: 0.17,
    monthlyBudget: null,
  }
  return {
    setting: { account: 'df', limits: { df: own } },
    accounts: [
      {
        id: 'df',
        name: 'Device Farm',
        active: true,
        limits: own,
        defaults: false,
        month: { dollars: 2.04, minutes: 12, sessions: 2, running: 1 },
      },
      {
        id: 'df2',
        name: 'Second farm',
        active: false,
        limits: defaults,
        defaults: true,
        month: { dollars: 0, minutes: 0, sessions: 0, running: 0 },
      },
    ],
    engine: {
      configured: true,
      accessKeyId: 'MPLE',
      project: 'mason',
      maxDevices: 3,
      held: 1,
      budget: { open: true },
    },
    month: { dollars: 2.04, minutes: 12, sessions: 2, running: 1 },
    ...fields,
  }
}

/** The Device Farm models the active account can launch. */
export const deviceFarmCatalog = (): DeviceFarmCatalog => ({
  models: [
    ['android', 'Google Pixel 8', '14'],
    ['android', 'Samsung Galaxy S24', '14'],
    ['ios', 'Apple iPhone 15', '17.4'],
  ].map(([platform, name, osVersion]) => ({
    id: `df:${platform}:${name}:${osVersion}`,
    arn: `arn:aws:devicefarm:us-west-2::device:${name}`,
    platform: platform!,
    name: name!,
    osVersion: osVersion!,
    available: true,
  })),
})

/** This month's spend, Device Farm's share inside it. */
export const budgetFixture = (): CloudBudget => ({
  monthly: 200,
  spent: 14.5,
  deviceFarm: {
    dollars: 2.04,
    minutes: 12,
    sessions: 2,
    running: 1,
    byAccount: {
      df: {
        dollars: 2.04,
        minutes: 12,
        sessions: 2,
        running: 1,
        monthlyBudget: 50,
      },
    },
  },
})

/** The log store's status: the local store, an empty queue. */
export const logsStatus = (
  fields: Partial<OpenSearchStatus> = {},
): OpenSearchStatus => ({
  store: 'local',
  queue: { rows: 0, bytes: 0, boundBytes: 1_073_741_824, droppedSystem: 0 },
  rejected: 0,
  retentionDays: 30,
  retention: 'master',
  systemSource: 'link',
  ...fields,
})

/** A cluster Mason created on DigitalOcean. */
export const provisionedCluster = (
  fields: Partial<ProvisionedCluster> = {},
): ProvisionedCluster => ({
  account: 'do-main',
  databaseId: '9cc10173-e9ea-4176-9dbc-a4cee4c4ff30',
  name: 'mason-logs-master00',
  region: 'nyc3',
  size: 'db-s-1vcpu-2gb',
  version: '2',
  state: 'online',
  createdAt: NOW - 5 * 60_000,
  ...fields,
})

/** A paired node as `/api/v2/nodes` lists it. */
const pairedNode = (fields: Partial<NodeView>): NodeView => ({
  id: 1,
  fingerprint: 'fp-studio',
  role: 'worker',
  host: '127.0.0.1',
  port: 9411,
  name: 'studio',
  type: 'macos-arm64',
  labels: [],
  slots: 1,
  workspaceRoots: [],
  version: '2.3.2',
  addedAt: NOW - DAY,
  connected: true,
  status: 'idle',
  checklist: [],
  ...fields,
})

/**
 * The cluster whose browsers the node editors set: the master's in-process co-worker
 * (the master's own fingerprint, left out), a Mac worker and a Linux host.
 */
export const browserNodes = (): NodeView[] => [
  pairedNode({ id: 3, fingerprint: 'fp-linux', role: 'host', name: 'linux' }),
  pairedNode({
    id: 1,
    fingerprint: 'fp-master',
    name: 'mini',
    host: 'in-process',
  }),
  pairedNode({ id: 2 }),
]

/** A Mac's probe: Chrome stable with all three capabilities. */
export const macProbe = (fields: Partial<BrowserProbe> = {}): BrowserProbe => ({
  state: 'ok',
  source: 'chrome',
  browser: 'Chrome/131.0.6778.86',
  renderer:
    'ANGLE (Apple, ANGLE Metal Renderer: Apple M2, Unspecified Version)',
  gpu: true,
  videoDecode: true,
  hevc: true,
  // Five minutes before each call, so "Checked 5m ago" holds however long
  // the suite has run.
  checkedAt: new Date(Date.now() - 5 * 60_000).toISOString(),
  ...fields,
})

/** A Linux node without a GPU: the downloaded Chromium, SwiftShader, nothing detected. */
export const linuxProbe = (fields: Partial<BrowserProbe> = {}): BrowserProbe =>
  macProbe({
    source: 'chromium',
    browser: 'Chrome/158.0.7300.0',
    renderer: 'ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device), SwiftShader)',
    gpu: false,
    videoDecode: false,
    hevc: false,
    ...fields,
  })

/** A node's browsers view: the Mac worker's, every set at 0 (off), unless fields say otherwise. */
export const browsersView = (
  fields: Partial<NodeBrowsersView> = {},
): NodeBrowsersView => ({
  node: {
    fingerprint: 'fp-studio',
    name: 'studio',
    meshName: 'studio',
    role: 'worker',
    connected: true,
  },
  probe: macProbe(),
  sets: { generic: 0, gpu: 0, videoDecode: 0, hevc: 0 },
  supported: ['generic', 'gpu', 'videoDecode', 'hevc'],
  withdrawn: [],
  total: 0,
  applied: { revision: 1, at: NOW - 60_000 },
  pending: false,
  ...fields,
})

/** The nodes' browsers: the node list, the master's devices view (its name), each node's browsers view. */
export const browsersReplies = (): Record<string, Reply> => ({
  [NODES]: browserNodes(),
  [MASTER_DEVICES]: {
    node: {
      fingerprint: 'fp-master',
      name: 'mini',
      role: 'master',
      connected: true,
    },
    shared: [],
    discovered: [],
    engine: {},
    applied: null,
    pending: false,
    browsers: 2,
  },
  [MASTER_BROWSERS]: browsersView({
    node: {
      fingerprint: 'fp-master',
      name: 'mini',
      role: 'master',
      connected: true,
    },
    sets: { generic: 2, gpu: 0, videoDecode: 0, hevc: 0 },
    total: 2,
  }),
  [WORKER_BROWSERS]: browsersView({
    sets: { generic: 0, gpu: 2, videoDecode: 1, hevc: 1 },
    total: 4,
  }),
  [HOST_BROWSERS]: browsersView({
    node: {
      fingerprint: 'fp-linux',
      name: 'linux',
      role: 'host',
      connected: true,
    },
    probe: linuxProbe(),
    supported: ['generic'],
  }),
})

/** Every area's answer. */
export const settingsReplies = (): Record<string, Reply> => ({
  [SIGNING]: signingFixture(),
  [KEYS]: keysFixture(),
  [GITHUB]: githubApp,
  [HOST]: hostFixture,
  [CLUSTER]: clusterFixture,
  [MASTER]: { origin: 'https://mason-admin.example.com:9300' },
  [SIGN_IN]: { methods: [methodFixture(), githubMethod()] },
  [NODE_TYPES]: { 'macos-arm64': nodeType(), 'linux-x64': linuxType() },
  [CLOUD]: { monthlyBudget: 200, pools: [] },
  [STORAGE]: storageFixture(),
  [ACCOUNTS]: accountsFixture(),
  [DEVICE_FARM]: deviceFarmFixture(),
  [DF_CATALOG]: deviceFarmCatalog(),
  [BUDGET]: budgetFixture(),
  [LOG_SHIPPING]: {
    store: 'local',
    password: { set: false },
    indexPrefix: 'mason',
    retentionDays: 30,
    tailMb: 4,
    queueMb: 1024,
  },
  [LOGS_STATUS]: logsStatus(),
  [TEST_DEVICES]: {
    leaseMaxMinutes: 480,
    reservationLeadHours: 24,
    aiChecks: false,
    installAppHosts: [],
  },
  [TEST_SECRETS]: { screens: {}, shaping: {}, ai: {} },
  ...browsersReplies(),
})

/** A role's session without some of its permissions. */
export const sessionWithout = (
  role: Role,
  without: Permission[],
): ReturnType<typeof sessionFor> => {
  const session = sessionFor(role)
  return {
    ...session,
    permissions: session.permissions.filter(
      (permission) => !without.includes(permission),
    ),
  }
}

/** The app on the master at an address, for a role, with these answers over the fixtures. */
export const openSettings = (
  extra: Record<string, Reply> = {},
  role: Role = 'admin',
  path = '/settings',
): ReturnType<typeof renderApp> =>
  renderApp({
    node: nodeInfo('master'),
    path,
    replies: shellReplies(role, 'master', {
      ...settingsReplies(),
      [KEY_PERMISSIONS]: keyPermissionsFor(role),
      ...extra,
    }),
  })

/** A card by its title, once it is drawn. */
export const card = async (name: string | RegExp): Promise<HTMLElement> =>
  await screen.findByRole('region', { name })

/** An element's text without its icons' glyphs. */
export const text = (node: Element | null): string =>
  (node?.textContent ?? '').replace(/[-]/g, '')

/** A reply that records each body it is sent and answers from a function of it. */
export const recorder = (
  answer: (body: unknown, count: number) => { status: number; body: unknown },
): {
  bodies: unknown[]
  reply: (url: string, init: RequestInit) => Response
} => {
  const bodies: unknown[] = []
  return {
    bodies,
    reply: (_url, init): Response => {
      const body: unknown = JSON.parse(String(init.body ?? 'null'))
      bodies.push(body)
      const out = answer(body, bodies.length)
      return new Response(JSON.stringify(out.body), { status: out.status })
    },
  }
}

/** A reply that waits until released, to see a busy state. */
export const held = (
  status: number,
  body: unknown,
): {
  reply: (url: string, init: RequestInit) => Promise<Response>
  bodies: unknown[]
  release: () => void
} => {
  let release = (): void => undefined
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const bodies: unknown[] = []
  return {
    bodies,
    reply: async (_url, init): Promise<Response> => {
      bodies.push(JSON.parse(String(init.body ?? 'null')))
      await gate
      return new Response(JSON.stringify(body), { status })
    },
    release: () => release(),
  }
}

/** Waits until a request was made. */
export const requested = async (
  app: ReturnType<typeof renderApp>,
  key: string,
): Promise<void> => {
  await until(() => app.node.requests.includes(key), key)
}

/** Waits for a toast's words. */
export const toasted = async (words: string | RegExp): Promise<void> => {
  await screen.findByText(words, { selector: '.m-toast__text' })
}
