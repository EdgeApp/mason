// Records the goldens the Go mason CLI's ported commands are tested against
// (engine/pkg/mason/cmds/testdata): what lib/cli.js prints for each command,
// with the control-socket answer it read and the /api/v2 answers of the same
// request, all taken from one running master.
//
//   node scripts/record-cli-goldens.ts --cli <lib/cli.js> --data <master data dir> \
//     --url https://127.0.0.1:<port> --pin sha256//… --key-file <admin key> --out <dir>
//
// Run it once against a scratch master with a paired host and one
// succeeded run, after `npm run build` (it imports lib/node/pinnedFetch.js).
// It changes the master: it makes and revokes keys, makes and removes two
// projects, and applies run retention. Tokens are replaced by a fixed fake
// of the same shape before anything is written.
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
}

const FAKE_SECRET = '0'.repeat(43)
// The recording computer's name, which the run's stages show as their worker's.
const computer = hostname().split('.')[0]!
/** Replaces every token's secret and the computer's name: the goldens are committed. */
const redact = (text: string): string =>
  text
    .replace(/(mason_v1_[a-f0-9]{32}\.)[A-Za-z0-9_-]{43}/g, `$1${FAKE_SECRET}`)
    .replaceAll(`"${computer}"`, '"worker"')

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
): Promise<{ stdout: string; code: number }> {
  const cwd = mkdtempSync('/tmp/mason-golden-cwd-')
  for (const [name, text] of Object.entries(files))
    writeFileSync(path.join(cwd, name), text)
  try {
    return await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [cli, ...argv, '--data', dir], {
        cwd,
        env: { ...process.env, HOME: cwd },
        stdio: ['ignore', 'pipe', 'inherit'],
      })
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
  let controlRequest: unknown
  let controlResult: unknown
  const proxy = await socket(async (line) => {
    controlRequest = JSON.parse(line)
    const reply = redact(await forward(line))
    controlResult = (JSON.parse(reply) as { result?: unknown }).result ?? null
    return reply
  })
  const control = await runCli(c.argv, proxy.dir, c.files).finally(proxy.close)
  if (control.code !== 0)
    throw new Error(`${c.name}: lib/cli.js exited ${control.code}`)
  const api: Recorded[] = []
  for (const exchange of c.api ?? []) api.push(await request(exchange))
  const doc: Record<string, unknown> = {
    argv: c.argv,
    ...(c.apiArgv == null ? {} : { apiArgv: c.apiArgv }),
    ...(c.files == null ? {} : { files: c.files }),
    ...(c.apiFiles == null ? {} : { apiFiles: c.apiFiles }),
    control: { request: controlRequest, result: controlResult },
    ...(c.api == null ? {} : { api }),
  }
  writeFileSync(
    path.join(out, `${c.name}.json`),
    JSON.stringify(doc, null, 2) + '\n',
  )
  writeFileSync(path.join(out, `${c.name}.golden`), control.stdout)
  const last = api[api.length - 1]
  if (last != null) {
    // lib/cli.js's output for the HTTPS answer: the same formatter, fed it.
    const fake = await socket(async () =>
      JSON.stringify({ ok: true, result: last.answer }),
    )
    const viaApi = await runCli(
      c.apiArgv ?? c.argv,
      fake.dir,
      c.apiFiles ?? c.files,
    ).finally(fake.close)
    if (viaApi.code !== 0)
      throw new Error(
        `${c.name}: lib/cli.js exited ${viaApi.code} on the API answer`,
      )
    if (viaApi.stdout !== control.stdout)
      writeFileSync(path.join(out, `${c.name}.api.golden`), viaApi.stdout)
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
const controlKey = (created.control as { id: string }).id
const apiKey = (created.api as { id: string }).id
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

// builds has no lib/cli.js command: its answers are recorded alone, as the
// fixtures the Go builds commands are tested against.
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
