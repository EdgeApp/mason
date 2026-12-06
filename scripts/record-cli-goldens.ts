// Records the goldens the Go mason CLI's ported commands are tested against
// (engine/pkg/mason/cmds/testdata): what lib/cli.js prints for each command,
// with the control-socket answer it read and the /api/v2 answers of the same
// request, all taken from one running master.
//
//   node scripts/record-cli-goldens.ts --cli <lib/cli.js> --data <master data dir> \
//     --url https://127.0.0.1:<port> --pin sha256//… --key-file <admin key> --out <dir> \
//     [--only <group>,…]
//
// Run it once against a scratch master with a paired host and one
// succeeded run, after `npm run build` (it imports lib/node/pinnedFetch.js).
// --cli names a lib/cli.js that still has the commands: masond keeps only
// the service lifecycle, so it is a build of the branch the Go CLI was
// ported from (paul/masonHubJ1), not this one's.
// It changes the master: it makes and revokes keys, makes and removes two
// projects, applies run retention, adds and removes cloud accounts, people
// and groups, labels the master's own worker and saves the host setting as
// it is. Tokens are replaced by a fixed fake of the same shape, and the
// recording computer's name by "worker", before anything is written.
// --only records just the cases whose names start with one of the groups
// (runs, keys, projects, builds, nodes, settings, people, groups, cloud,
// releases, apple, cluster, recover, host, backup).
//
// The answers no scratch master can give (a cloud provider's check, a
// cloud host made, reconciled or destroyed, a node paired or removed) are
// synthetic: the case holds the result and the API exchanges, and only
// lib/cli.js's output is recorded, from a fake control socket answering
// that result.
//
// Each case writes <name>.json (argv, the control request and result, the
// HTTP exchanges) and <name>.golden (lib/cli.js's stdout over the control
// socket). When the HTTPS answers differ from the control result (a new id,
// another slug), lib/cli.js is run once more against a fake control socket
// answering the last HTTPS answer, and its stdout is <name>.api.golden.
// builds.api.json holds the builds list and one build as the API answers
// them, for the Go builds commands, which lib/cli.js does not have.
import { spawn } from 'node:child_process'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { createConnection, createServer } from 'node:net'
import { hostname } from 'node:os'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { pinnedFetch } from '../lib/node/pinnedFetch.js'

const { values: options } = parseArgs({
  options: {
    cli: { type: 'string' },
    data: { type: 'string' },
    url: { type: 'string' },
    pin: { type: 'string' },
    'key-file': { type: 'string' },
    out: { type: 'string' },
    only: { type: 'string' },
  },
})
for (const name of ['cli', 'data', 'url', 'pin', 'key-file', 'out'] as const)
  if (options[name] == null) throw new Error(`--${name} is required`)
const cli = path.resolve(options.cli!)
const data = path.resolve(options.data!)
const origin = options.url!
const pin = options.pin!
const key = readFileSync(options['key-file']!, 'utf8').trim()
const out = path.resolve(options.out!)
mkdirSync(out, { recursive: true })
const only = options.only?.split(',')
/** Whether a case of this name is recorded (--only). */
const wanted = (name: string): boolean =>
  only == null || only.some((group) => name.startsWith(group))

interface Exchange {
  method: string
  path: string
  body?: unknown
}
interface Recorded extends Exchange {
  status: number
  answer: unknown
}
interface Case {
  name: string
  /** The command line over the control socket (lib/cli.js's own). */
  argv: string[]
  /** The command line over HTTPS, when it is another one (another id or slug). */
  apiArgv?: string[]
  /** The requests the Go command sends over HTTPS, in order; none for a control-only command. */
  api?: Exchange[]
  /** Files the command reads, written into its working directory. */
  files?: Record<string, string>
  apiFiles?: Record<string, string>
  /** What lib/cli.js reads on stdin. */
  stdin?: string
  /** The exit code lib/cli.js ends with: 0 unless given. */
  code?: number
  /** A result and exchanges to answer instead of the master's. */
  synthetic?: { result: unknown; api?: Recorded[] }
  /**
   * The HTTPS answer adds members the control result lacks, and the Go
   * command prints only the control result's: its HTTPS output is the
   * golden too, so no <name>.api.golden is written.
   */
  controlShape?: boolean
}

const FAKE_SECRET = '0'.repeat(43)
// The recording computer's name, which the run's stages show as their worker's.
const computer = hostname().split('.')[0]!
/** Replaces every token's secret and the computer's name: the goldens are committed. */
const redact = (text: string): string =>
  text
    .replace(/(mason_v1_[a-f0-9]{32}\.)[A-Za-z0-9_-]{43}/g, `$1${FAKE_SECRET}`)
    .replaceAll(`"${computer}"`, '"worker"')
/** The computer's name in lib/cli.js's text, as redact puts it in the answers. */
const redactText = (text: string): string =>
  text.replace(new RegExp(`(?<=^|\\s)${computer}(?=\\s|$)`, 'gm'), 'worker')

/** A Unix socket in a short directory, as a data directory's control socket. */
async function socket(
  answer: (line: string) => Promise<string>,
): Promise<{ dir: string; close: () => Promise<void> }> {
  const dir = mkdtempSync('/tmp/mason-golden-')
  const server = createServer((connection) => {
    let buffer = ''
    connection.setEncoding('utf8')
    connection.on('data', (chunk: string) => {
      buffer += chunk
      if (!buffer.includes('\n')) return
      void answer(buffer.trim()).then((reply) => connection.end(reply))
    })
  })
  await new Promise<void>((resolve) =>
    server.listen(path.join(dir, 'control.sock'), resolve),
  )
  return {
    dir,
    close: async () => {
      await new Promise((resolve) => server.close(resolve))
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

/** Forwards one request line to the master's control socket and returns its reply. */
async function forward(line: string): Promise<string> {
  return await new Promise((resolve, reject) => {
    const connection = createConnection(path.join(data, 'control.sock'))
    let buffer = ''
    connection.setEncoding('utf8')
    connection.on('connect', () => connection.write(line + '\n'))
    connection.on('data', (chunk: string) => (buffer += chunk))
    connection.on('end', () => resolve(buffer))
    connection.on('error', reject)
  })
}

/** Runs lib/cli.js with argv and --data dir in a fresh working directory holding files. */
async function runCli(
  argv: string[],
  dir: string,
  files: Record<string, string> = {},
  stdin?: string,
): Promise<{ stdout: string; code: number }> {
  const cwd = mkdtempSync('/tmp/mason-golden-cwd-')
  for (const [name, text] of Object.entries(files))
    writeFileSync(path.join(cwd, name), text)
  try {
    return await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [cli, ...argv, '--data', dir], {
        cwd,
        env: { ...process.env, HOME: cwd },
        stdio: [stdin == null ? 'ignore' : 'pipe', 'pipe', 'inherit'],
      })
      if (stdin != null) child.stdin!.end(stdin)
      let stdout = ''
      child.stdout.setEncoding('utf8')
      child.stdout.on('data', (chunk: string) => (stdout += chunk))
      child.on('error', reject)
      child.on('close', (code) => resolve({ stdout, code: code ?? 1 }))
    })
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
}

async function request(exchange: Exchange): Promise<Recorded> {
  const response = await pinnedFetch(
    origin + exchange.path,
    {
      method: exchange.method,
      headers: {
        Authorization: `Bearer ${key}`,
        ...(exchange.body === undefined
          ? {}
          : { 'Content-Type': 'application/json' }),
      },
      ...(exchange.body === undefined
        ? {}
        : { body: JSON.stringify(exchange.body) }),
    },
    pin,
  )
  const text = await response.text()
  if (!response.ok)
    throw new Error(
      `${exchange.method} ${exchange.path}: HTTP ${response.status} ${text}`,
    )
  return {
    ...exchange,
    status: response.status,
    answer: JSON.parse(redact(text)) as unknown,
  }
}

async function record(c: Case): Promise<{ control: unknown; api: unknown }> {
  if (!wanted(c.name)) return { control: undefined, api: undefined }
  let controlRequest: unknown
  let controlResult: unknown
  const proxy = await socket(async (line) => {
    controlRequest = JSON.parse(line)
    const reply =
      c.synthetic == null
        ? redact(await forward(line))
        : JSON.stringify({ ok: true, result: c.synthetic.result })
    controlResult = (JSON.parse(reply) as { result?: unknown }).result ?? null
    return reply
  })
  const control = await runCli(c.argv, proxy.dir, c.files, c.stdin).finally(
    proxy.close,
  )
  const code = c.code ?? 0
  if (control.code !== code)
    throw new Error(`${c.name}: lib/cli.js exited ${control.code}`)
  const api: Recorded[] = c.synthetic?.api ?? []
  if (c.synthetic == null)
    for (const exchange of c.api ?? []) api.push(await request(exchange))
  const doc: Record<string, unknown> = {
    argv: c.argv,
    ...(c.apiArgv == null ? {} : { apiArgv: c.apiArgv }),
    ...(c.files == null ? {} : { files: c.files }),
    ...(c.apiFiles == null ? {} : { apiFiles: c.apiFiles }),
    ...(c.stdin == null ? {} : { stdin: c.stdin }),
    ...(code === 0 ? {} : { exit: code }),
    ...(c.synthetic == null ? {} : { synthetic: true }),
    control: { request: controlRequest, result: controlResult },
    ...(api.length === 0 && c.api == null ? {} : { api }),
  }
  writeFileSync(
    path.join(out, `${c.name}.json`),
    JSON.stringify(doc, null, 2) + '\n',
  )
  const golden = redactText(control.stdout)
  writeFileSync(path.join(out, `${c.name}.golden`), golden)
  const last = api[api.length - 1]
  if (last != null && c.controlShape !== true) {
    // lib/cli.js's output for the HTTPS answer: the same formatter, fed it.
    const fake = await socket(async () =>
      JSON.stringify({ ok: true, result: last.answer }),
    )
    const viaApi = await runCli(
      c.apiArgv ?? c.argv,
      fake.dir,
      c.apiFiles ?? c.files,
      c.stdin,
    ).finally(fake.close)
    if (viaApi.code !== code)
      throw new Error(
        `${c.name}: lib/cli.js exited ${viaApi.code} on the API answer`,
      )
    if (redactText(viaApi.stdout) !== golden)
      writeFileSync(
        path.join(out, `${c.name}.api.golden`),
        redactText(viaApi.stdout),
      )
  }
  console.log(`recorded ${c.name}`)
  return { control: controlResult, api: last?.answer }
}

const get = (p: string): Exchange[] => [{ method: 'GET', path: p }]
const project = (slug: string, bundleId: string): string =>
  JSON.stringify({
    name: 'Golden',
    repository: `https://github.com/fixtures/${slug}.git`,
    enabled: false,
    rules: [{ pattern: 'master', mode: 'request' }],
    apps: [{ bundleId, name: 'Golden', platforms: ['android'] }],
  })

await record({
  name: 'runs-list',
  argv: ['runs', 'list'],
  api: get('/api/v2/runs'),
})
await record({
  name: 'runs-list-json',
  argv: ['runs', 'list', '--json'],
  api: get('/api/v2/runs'),
})
await record({
  name: 'runs-list-project',
  argv: ['runs', 'list', '--project', 'fixture'],
  api: get('/api/v2/runs?project=fixture'),
})
await record({
  name: 'runs-list-workflow',
  argv: ['runs', 'list', '--workflow', 'build-alpha', '--json'],
  api: get('/api/v2/runs?workflow=build-alpha'),
})
await record({
  name: 'runs-list-branch',
  argv: ['runs', 'list', '--branch', 'master'],
  api: get('/api/v2/runs?branch=master'),
})
await record({
  name: 'runs-list-status',
  argv: ['runs', 'list', '--status', 'failed'],
  api: get('/api/v2/runs?status=failed'),
})
await record({
  name: 'runs-list-all',
  argv: [
    'runs',
    'list',
    '--project',
    'fixture',
    '--workflow',
    'build-alpha',
    '--branch',
    'master',
    '--status',
    'succeeded',
    '--limit',
    '5',
  ],
  api: get(
    '/api/v2/runs?branch=master&limit=5&project=fixture&status=succeeded&workflow=build-alpha',
  ),
})
await record({
  name: 'keys-list',
  argv: ['keys', 'list'],
  api: get('/api/v2/keys'),
})
await record({
  name: 'keys-list-json',
  argv: ['keys', 'list', '--json'],
  api: get('/api/v2/keys'),
})
const createBody = {
  role: 'developer',
  name: 'golden',
  projects: ['fixture'],
  branches: ['master'],
}
const created = await record({
  name: 'keys-create',
  argv: [
    'keys',
    'create',
    '--role',
    'developer',
    '--name',
    'golden',
    '--project',
    'fixture',
    '--branch',
    'master',
    '--out',
    'g.key',
  ],
  api: [{ method: 'POST', path: '/api/v2/keys', body: createBody }],
})
const controlKey = (created.control as { id: string } | undefined)?.id ?? ''
const apiKey = (created.api as { id: string } | undefined)?.id ?? ''
await record({
  name: 'keys-revoke',
  argv: ['keys', 'revoke', controlKey],
  apiArgv: ['keys', 'revoke', apiKey],
  api: [{ method: 'DELETE', path: `/api/v2/keys/${apiKey}` }],
})
await record({
  name: 'projects-list',
  argv: ['projects', 'list'],
  api: get('/api/v2/projects'),
})
await record({
  name: 'projects-list-json',
  argv: ['projects', 'list', '--json'],
  api: get('/api/v2/projects'),
})
await record({
  name: 'projects-get',
  argv: ['projects', 'get', 'fixture'],
  api: get('/api/v2/projects/fixture'),
})
const apiProject = JSON.parse(project('golden-a', 'app.edge.goldena')) as {
  apps: unknown[]
  rules: unknown
}
const { apps, rules, ...fields } = apiProject
await record({
  name: 'projects-set',
  argv: ['projects', 'set', 'golden-c', '--file', 'project.json'],
  apiArgv: ['projects', 'set', 'golden-a', '--file', 'project.json'],
  files: { 'project.json': project('golden-c', 'app.edge.goldenc') },
  apiFiles: { 'project.json': project('golden-a', 'app.edge.goldena') },
  api: [
    { method: 'PUT', path: '/api/v2/projects/golden-a', body: fields },
    ...apps.map((app) => ({
      method: 'POST',
      path: '/api/v2/projects/golden-a/apps',
      body: app,
    })),
    { method: 'PUT', path: '/api/v2/projects/golden-a/rules', body: rules },
    { method: 'GET', path: '/api/v2/projects/golden-a' },
  ],
})
await record({
  name: 'projects-remove',
  argv: ['projects', 'remove', 'golden-c'],
  apiArgv: ['projects', 'remove', 'golden-a'],
  api: [{ method: 'DELETE', path: '/api/v2/projects/golden-a' }],
})
await record({ name: 'runs-cleanup', argv: ['runs', 'cleanup'] })

// The master's own answer to one control request.
async function control(command: string, args: unknown = {}): Promise<unknown> {
  const reply = JSON.parse(
    await forward(JSON.stringify({ command, args })),
  ) as {
    ok: boolean
    result?: unknown
    error?: string
  }
  if (!reply.ok) throw new Error(`${command}: ${reply.error}`)
  return reply.result
}
const answered = (
  method: string,
  p: string,
  answer: unknown,
  body?: unknown,
  status = 200,
): Recorded => ({
  method,
  path: p,
  ...(body === undefined ? {} : { body }),
  status,
  answer,
})

if (wanted('nodes')) {
  const paired = (await control('nodes.list')) as Array<{
    fingerprint: string
    role: string
  }>
  const worker = paired.find((node) => node.role === 'worker')
  if (worker == null) throw new Error('The master has no worker of its own')
  await record({
    name: 'nodes-list',
    argv: ['nodes', 'list'],
    api: get('/api/v2/nodes'),
  })
  await record({
    name: 'nodes-list-json',
    argv: ['nodes', 'list', '--json'],
    api: get('/api/v2/nodes'),
    controlShape: true,
  })
  await record({
    name: 'nodes-set',
    argv: [
      'nodes',
      'set',
      worker.fingerprint,
      '--label',
      'golden',
      '--label',
      'e2e',
      '--slots',
      '2',
      '--workspace-root',
      '/tmp/golden',
    ],
    api: [
      { method: 'GET', path: '/api/v2/nodes' },
      {
        method: 'PUT',
        path: `/api/v2/nodes/${worker.fingerprint}`,
        body: {
          labels: ['golden', 'e2e'],
          slots: 2,
          workspaceRoots: ['/tmp/golden'],
        },
      },
    ],
  })
  await record({
    name: 'nodes-set-json',
    argv: ['nodes', 'set', 'host', '--name', 'host', '--json'],
    api: [
      { method: 'GET', path: '/api/v2/nodes' },
      {
        method: 'PUT',
        path: `/api/v2/nodes/${paired.find((node) => node.role === 'host')!.fingerprint}`,
        body: { name: 'host' },
      },
    ],
  })
  const added = {
    fingerprint: 'mldsa65:goldenWorkerFingerprint0000000000000000000',
    role: 'worker',
    name: 'golden',
    host: '127.0.0.1',
    port: 19215,
    type: '',
    labels: [],
    slots: 1,
    connected: false,
  }
  await record({
    name: 'nodes-add',
    argv: [
      'nodes',
      'add',
      '--address',
      '127.0.0.1:19215',
      '--key',
      'golden-pairing-key',
    ],
    synthetic: {
      result: added,
      api: [
        answered(
          'POST',
          '/api/v2/nodes',
          added,
          { address: '127.0.0.1:19215', key: 'golden-pairing-key' },
          201,
        ),
      ],
    },
  })
  await record({
    name: 'nodes-remove',
    argv: ['nodes', 'remove', added.fingerprint],
    synthetic: {
      result: null,
      api: [answered('DELETE', `/api/v2/nodes/${added.fingerprint}`, null)],
    },
  })
  await record({
    name: 'nodes-list-none',
    argv: ['nodes', 'list'],
    synthetic: { result: [], api: [answered('GET', '/api/v2/nodes', [])] },
  })
}

if (wanted('settings')) {
  const host = await control('settings.get', { area: 'host' })
  await record({
    name: 'settings-get',
    argv: ['settings', 'get', 'host'],
    api: get('/api/v2/settings/host'),
  })
  await record({
    name: 'settings-set',
    argv: ['settings', 'set', 'host', '--file', 'host.json'],
    files: { 'host.json': JSON.stringify(host) },
    api: [{ method: 'PUT', path: '/api/v2/settings/host', body: host }],
  })
  await record({
    name: 'settings-get-backup',
    argv: ['settings', 'get', 'backup'],
    api: get('/api/v2/settings/backup'),
    controlShape: true,
  })
}

for (const kind of ['people', 'groups'] as const) {
  if (!wanted(kind)) continue
  const value = (suffix: string): string =>
    JSON.stringify(
      kind === 'people'
        ? { username: `golden-${suffix}`, name: `Golden ${suffix}` }
        : { name: `golden-${suffix}` },
    )
  const made = await record({
    name: `${kind}-add`,
    argv: [kind, 'add', '--file', 'value.json'],
    files: { 'value.json': value('c') },
    apiFiles: { 'value.json': value('a') },
    api: [
      {
        method: 'POST',
        path: `/api/v2/${kind}`,
        body: JSON.parse(value('a')) as unknown,
      },
    ],
  })
  const controlId = String((made.control as { id: number }).id)
  const apiId = String((made.api as { id: number }).id)
  await record({
    name: `${kind}-list`,
    argv: [kind, 'list'],
    api: get(`/api/v2/${kind}`),
  })
  await record({
    name: `${kind}-set`,
    argv: [kind, 'set', controlId, '--file', 'value.json'],
    apiArgv: [kind, 'set', apiId, '--file', 'value.json'],
    files: { 'value.json': value('c2') },
    apiFiles: { 'value.json': value('a2') },
    api: [
      {
        method: 'PUT',
        path: `/api/v2/${kind}/${apiId}`,
        body: JSON.parse(value('a2')) as unknown,
      },
    ],
  })
  await record({
    name: `${kind}-remove`,
    argv: [kind, 'remove', controlId],
    apiArgv: [kind, 'remove', apiId],
    api: [{ method: 'DELETE', path: `/api/v2/${kind}/${apiId}` }],
  })
}

if (wanted('cloud')) {
  // A fake key: the account is only stored, never checked.
  const key = `dop_v1_${'0'.repeat(64)}`
  const add = (id: string): string[] => [
    'cloud',
    'accounts',
    'add',
    '--provider',
    'digitalocean',
    '--name',
    'Golden',
    '--id',
    id,
    '--key-stdin',
  ]
  await record({
    name: 'cloud-accounts-add',
    argv: add('golden-c'),
    apiArgv: add('golden-a'),
    stdin: `${key}\n`,
    api: [
      {
        method: 'POST',
        path: '/api/v2/cloud/accounts',
        body: { provider: 'digitalocean', name: 'Golden', key, id: 'golden-a' },
      },
    ],
  })
  await record({
    name: 'cloud-accounts-list',
    argv: ['cloud', 'accounts', 'list'],
    api: get('/api/v2/cloud/accounts'),
  })
  await record({
    name: 'cloud-accounts-list-json',
    argv: ['cloud', 'accounts', 'list', '--json'],
    api: get('/api/v2/cloud/accounts'),
  })
  await record({
    name: 'cloud-accounts-remove',
    argv: ['cloud', 'accounts', 'remove', 'golden-c'],
    apiArgv: ['cloud', 'accounts', 'remove', 'golden-a'],
    api: [{ method: 'DELETE', path: '/api/v2/cloud/accounts/golden-a' }],
  })
  for (const group of ['hosts', 'nodes']) {
    await record({
      name: `cloud-${group}-list`,
      argv: ['cloud', group, 'list'],
      api: get(`/api/v2/cloud/${group}`),
    })
    await record({
      name: `cloud-${group}-list-json`,
      argv: ['cloud', group, 'list', '--json'],
      api: get(`/api/v2/cloud/${group}`),
    })
  }

  // What a provider answers, and machines being made: synthetic.
  const account = (id: string, check?: unknown): unknown => ({
    id,
    name: 'Golden',
    provider: id.startsWith('nomac') ? 'nomac' : 'digitalocean',
    key: { set: true },
    adminKeyed: true,
    ...(check == null ? {} : { check }),
  })
  const checkedAt = 1796000000000
  const digitalocean = account('golden-do', {
    state: 'ok',
    checkedAt,
    digitalocean: {
      email: 'ops@example.com',
      dropletLimit: 25,
      status: 'active',
    },
  })
  const nomac = account('nomac-golden', {
    state: 'ok',
    checkedAt,
    nomac: {
      credit: 12.345,
      spendableSeconds: 3600,
      concurrency: 2,
      spendingBlocked: false,
    },
  })
  const refused = account('golden-refused', {
    state: 'refused',
    checkedAt,
    message: 'The provider refused the key',
  })
  const timedOut = account('golden-timeout', { state: 'timeout', checkedAt })
  for (const [name, view, code] of [
    ['digitalocean', digitalocean, 0],
    ['nomac', nomac, 0],
    ['refused', refused, 1],
  ] as const) {
    const id = (view as { id: string }).id
    await record({
      name: `cloud-accounts-check-${name}`,
      argv: ['cloud', 'accounts', 'check', id],
      code,
      synthetic: {
        result: view,
        api: [answered('POST', `/api/v2/cloud/accounts/${id}/check`, view)],
      },
    })
  }
  const accounts = [
    account('golden-new'),
    digitalocean,
    nomac,
    refused,
    timedOut,
  ]
  await record({
    name: 'cloud-accounts-list-checked',
    argv: ['cloud', 'accounts', 'list'],
    synthetic: {
      result: accounts,
      api: [answered('GET', '/api/v2/cloud/accounts', accounts)],
    },
  })
  const machine = (
    name: string,
    role: 'host' | 'worker',
    state: string,
    address: string | null,
    error: string | null = null,
  ): Record<string, unknown> => ({
    name,
    account: 'golden-do',
    provider: 'digitalocean',
    region: 'sfo3',
    size: role === 'host' ? 's-2vcpu-4gb' : 's-4vcpu-8gb',
    image: 'ubuntu-24-04-x64',
    dns_domain: null,
    dns_name: null,
    provider_id: address == null ? null : '501234567',
    address,
    port: null,
    dns_record_id: null,
    dns_owned: 0,
    fingerprint: null,
    origin: null,
    state,
    error,
    version: null,
    certificate_at: null,
    space_bucket: null,
    space_region: null,
    space_key_id: null,
    space_owned: 0,
    space_key_owned: 0,
    space_pending: 0,
    role,
    node_type: role === 'worker' ? 'linux' : null,
    labels: role === 'worker' ? ['golden'] : [],
    created_at: checkedAt,
    pairing: state !== 'running',
    certificate: 'internal',
  })
  for (const [group, role] of [
    ['hosts', 'host'],
    ['nodes', 'worker'],
  ] as const) {
    const made = machine('golden', role, 'creating', null)
    const running = machine('golden', role, 'running', '203.0.113.7')
    const failed = machine(
      'golden-broken',
      role,
      'error',
      null,
      'The droplet did not start',
    )
    const input = {
      name: 'golden',
      account: 'golden-do',
      region: 'sfo3',
      size: made.size,
    }
    await record({
      name: `cloud-${group}-list-made`,
      argv: ['cloud', group, 'list'],
      synthetic: {
        result: [running, failed],
        api: [answered('GET', `/api/v2/cloud/${group}`, [running, failed])],
      },
    })
    await record({
      name: `cloud-${group}-add`,
      argv: ['cloud', group, 'add', '--file', 'machine.json'],
      files: { 'machine.json': JSON.stringify(input) },
      synthetic: {
        result: made,
        api: [answered('POST', `/api/v2/cloud/${group}`, made, input, 201)],
      },
    })
    await record({
      name: `cloud-${group}-reconcile`,
      argv: ['cloud', group, 'reconcile', 'golden'],
      synthetic: {
        result: running,
        api: [
          answered('POST', `/api/v2/cloud/${group}/golden/reconcile`, running),
        ],
      },
    })
    await record({
      name: `cloud-${group}-reconcile-error`,
      argv: ['cloud', group, 'reconcile', 'golden-broken'],
      code: 1,
      synthetic: {
        result: failed,
        api: [
          answered(
            'POST',
            `/api/v2/cloud/${group}/golden-broken/reconcile`,
            failed,
          ),
        ],
      },
    })
    await record({
      name: `cloud-${group}-remove`,
      argv: ['cloud', group, 'remove', 'golden'],
      synthetic: {
        result: null,
        api: [
          answered('DELETE', `/api/v2/cloud/${group}/golden`, null, {
            confirm: 'golden',
          }),
        ],
      },
    })
  }
}

// The operator commands (M7) run only over a control socket: no HTTPS
// exchanges. A scratch master has no stored release, Apple ID, quarantined
// worker, test host or backup to answer most of them, so those are synthetic.
if (wanted('releases')) {
  const stored = [
    {
      version: '1.2.2',
      platforms: ['darwin-arm64', 'linux-x64'],
      current: true,
    },
    { version: '1.2.1', platforms: ['linux-x64'], current: false },
  ]
  await record({ name: 'releases-list', argv: ['releases', 'list'] })
  await record({
    name: 'releases-list-json',
    argv: ['releases', 'list', '--json'],
  })
  await record({
    name: 'releases-list-stored',
    argv: ['releases', 'list'],
    synthetic: { result: stored },
  })
  await record({
    name: 'releases-list-stored-json',
    argv: ['releases', 'list', '--json'],
    synthetic: { result: stored },
  })
  await record({
    name: 'releases-add',
    argv: ['releases', 'add', '/tmp/golden-release'],
    synthetic: { result: '1.2.3' },
  })
  await record({
    name: 'releases-fetch',
    argv: ['releases', 'fetch', 'v1.2.3'],
    synthetic: { result: '1.2.3' },
  })
  await record({ name: 'releases-current', argv: ['releases', 'current'] })
  await record({
    name: 'releases-current-set',
    argv: ['releases', 'current', '1.2.2'],
    synthetic: { result: { current: '1.2.2' } },
  })
}
if (wanted('apple')) {
  await record({ name: 'apple-status', argv: ['apple', 'status'] })
  await record({
    name: 'apple-status-json',
    argv: ['apple', 'status', '--json'],
  })
  const signedIn = {
    appleId: 'golden@example.com',
    state: 'signedIn',
    notice: 'Apple asks for the two-factor code again on 2026-12-29',
  }
  await record({
    name: 'apple-status-signed-in',
    argv: ['apple', 'status'],
    synthetic: { result: signedIn },
  })
  await record({
    name: 'apple-status-signed-in-json',
    argv: ['apple', 'status', '--json'],
    synthetic: { result: signedIn },
  })
  await record({ name: 'apple-sign-out', argv: ['apple', 'sign-out'] })
}
if (wanted('cluster')) {
  const master = { version: '1.2.2', revision: 25 }
  const worker = {
    name: 'worker',
    role: 'worker',
    fingerprint: 'mldsa65:goldenWorkerFingerprint0000000000000000000',
    linked: true,
    version: '1.2.2',
    problems: [],
  }
  const red = {
    master,
    nodes: [
      worker,
      {
        name: 'host',
        role: 'host',
        fingerprint: 'mldsa65:goldenHostFingerprint00000000000000000000',
        linked: false,
        version: '1.2.1',
        cache: { revision: 20, lag: 5, outbox: 2, refused: 1 },
        problems: ['not linked', 'runs Mason 1.2.1, the master 1.2.2'],
      },
    ],
    green: false,
  }
  const updating = {
    master,
    nodes: [
      worker,
      {
        name: 'cloud-host',
        role: 'host',
        fingerprint: 'mldsa65:goldenCloudFingerprint0000000000000000000',
        linked: false,
        version: '1.2.1',
        updating: '1.2.2',
        problems: [],
      },
    ],
    green: false,
  }
  await record({
    name: 'cluster-check',
    argv: ['cluster', 'check'],
    code: 1,
    synthetic: { result: red },
  })
  await record({
    name: 'cluster-check-json',
    argv: ['cluster', 'check', '--json'],
    code: 1,
    synthetic: { result: red },
  })
  await record({
    name: 'cluster-check-updating',
    argv: ['cluster', 'check'],
    code: 1,
    synthetic: { result: updating },
  })
  await record({
    name: 'cluster-check-green',
    argv: ['cluster', 'check'],
    synthetic: { result: { master, nodes: [worker], green: true } },
  })
  await record({
    name: 'cluster-check-none',
    argv: ['cluster', 'check'],
    synthetic: { result: { master, nodes: [], green: true } },
  })
}
if (wanted('recover'))
  await record({
    name: 'recover',
    argv: ['recover'],
    synthetic: { result: null },
  })
if (wanted('host'))
  await record({
    name: 'host-trust-root',
    argv: ['host', 'trust-root', '--file', 'root.pem'],
    files: {
      'root.pem':
        '-----BEGIN CERTIFICATE-----\nMIIBgoldenTestProfileServiceRoot\n-----END CERTIFICATE-----\n',
    },
    synthetic: { result: null },
  })
if (wanted('backup')) {
  const lastSuccess = {
    at: 1795994651331,
    commit: '4f6c1c2b9d0a7e3f5b8c6d1e2a9f0b3c4d5e6f7a',
    kind: 'hourly',
    auth: 'deployKey',
  }
  await record({
    name: 'backup',
    argv: ['backup'],
    synthetic: { result: { configured: true, backedUp: true, lastSuccess } },
  })
  await record({
    name: 'backup-unchanged',
    argv: ['backup'],
    synthetic: {
      result: {
        configured: true,
        backedUp: true,
        lastSuccess,
        lastUnchanged: { at: 1795994951331, commit: lastSuccess.commit },
      },
    },
  })
  await record({
    name: 'backup-failed',
    argv: ['backup'],
    code: 1,
    synthetic: {
      result: {
        configured: true,
        backedUp: false,
        lastSuccess,
        lastFailure: { at: 1795995251331, error: 'git push was refused' },
      },
    },
  })
  await record({
    name: 'backup-failed-unknown',
    argv: ['backup'],
    code: 1,
    synthetic: { result: { configured: false, backedUp: false } },
  })
}

// builds has no lib/cli.js command: its answers are recorded alone, as the
// fixtures the Go builds commands are tested against.
if (wanted('builds')) await recordBuilds()
async function recordBuilds(): Promise<void> {
  const buildList = await request({ method: 'GET', path: '/api/v2/builds' })
  const first = (buildList.answer as Array<{ id: number }>)[0]
  if (first == null) throw new Error('The master has no build to record')
  const buildGet = await request({
    method: 'GET',
    path: `/api/v2/builds/${first.id}`,
  })
  writeFileSync(
    path.join(out, 'builds.api.json'),
    JSON.stringify({ list: buildList, get: buildGet }, null, 2) + '\n',
  )
  console.log('recorded builds')
}
