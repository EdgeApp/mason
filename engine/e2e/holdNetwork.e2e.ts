// holdNetwork, waitForHeldRequest and releaseNetwork end to end: a page's POST
// is held while its pending state is checked, and is then continued, failed or
// fulfilled, on a headless browser, through this repository's JavaScript client
// (npm/mason), REST, the CLI and flows, on a daemon of the script's own.
//
// The script stands alone, as the other scripts here do: Node strips its
// types (Node 22.18 or later runs a .ts file as is). Build the binaries and
// the client first:
//
//   make engine-build && (cd npm/mason && npm install && npm run build)
//   cd engine && MASON_CLI_BIN=$PWD/../dist/engine/bin/mason \
//     [MASON_E2E_SCRATCH=<scratch directory, default $TMPDIR/mason-hold-network-e2e>] \
//     [MASON_E2E_HTTP_PORT=<a free port, default 7525>] \
//     node e2e/holdNetwork.e2e.ts [--only H1,H2,…]
//
// The page has a Save button that POSTs and shows "Saving…", then "Saved" or
// "Could not save". The server that serves it notes every POST as it arrives.
//
// H1 holds the POST through the client, sees "Saving…" while the server has
// nothing, continues it and sees "Saved". hold-pending.png and hold-settled.png
// are left in the scratch directory.
// H2 fails the POST, then fulfills another with a 503. The page says "Could not
// save" both times, and the server gets neither. It leaves hold-failed.png.
// H3 does H1 and the failure by REST, then checks the refusals.
// H4 does H1 and H2 in flows, and one more flow that expects the wrong text
// must fail. Then the steps run as commands of the CLI.
// H5 lets a hold run out, then detaches while a POST is held for 10 minutes.
// H6 holds a POST of a cross-site iframe and one of a worker, and checks that
// the mock device has none of the steps.
//
// With --leased, L1 to L4 run instead, on a browser leased through a Mason
// master whose node is another computer. They need a node that offers two
// generic browsers, and this computer's address as the node reaches it, where
// the page is served. The client records its leases through MASON_CLI_BIN:
//
//   cd engine && MASON_CLI_BIN=$PWD/../dist/engine/bin/mason \
//     MASON_E2E_MASTER=https://<master>:9300 MASON_E2E_TOKEN=<API key> \
//     MASON_E2E_PIN=<the pin of masond status> MASON_E2E_HOST=<this computer> \
//     node e2e/holdNetwork.e2e.ts --leased [--only L1,L2,…]
//
// L1 does H1 and H2 through the client and REST, and holds a POST of a
// sandboxed cross-origin iframe, which has a session of its own there.
// L2 releases one lease and lets another run out, each with a POST held for 10
// minutes: the server never gets it, and the next lease has no hold.
// L3 kills a process that holds a POST for 5 s: the server gets it on time.
// L4 kills one that holds a POST for 10 minutes: the master ends its session
// within 3 minutes, and the server never gets the POST.
//
// Every action is printed as a `$ ` line followed by what it returned, so
// the output is the scenario's log; the addresses are printed as <page>,
// <frame>, <daemon> and <master>. The script exits 1 at the end when any
// scenario failed.
import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdir, rm, stat, writeFile } from 'node:fs/promises'
import { createServer, type RequestListener, type Server } from 'node:http'
import { homedir, tmpdir } from 'node:os'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'

import './cloneRoot.mjs'

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
)
const DAEMON = 'holdNetwork'
const device = 'web-1'

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`)
  return i > 0 ? process.argv[i + 1] : undefined
}
const leased = process.argv.includes('--leased')
/** Reads a variable that this way of running the script needs. */
function env(name: string, needed: boolean): string {
  const value = process.env[name] ?? ''
  if (needed && value === '') throw new Error(`${name} is required`)
  return value
}
const masonBin = env('MASON_CLI_BIN', true)
const pin = env('MASON_E2E_PIN', leased)
/** The address the page is served at. */
const host = leased ? env('MASON_E2E_HOST', true) : '127.0.0.1'
const scratch =
  process.env.MASON_E2E_SCRATCH ?? path.join(tmpdir(), 'mason-hold-network-e2e')
const restAddress = `127.0.0.1:${process.env.MASON_E2E_HTTP_PORT ?? '7525'}`
const only = arg('only')
  ?.split(',')
  .map((s) => s.trim())

const started = Date.now()
const token = leased
  ? env('MASON_E2E_TOKEN', true)
  : randomBytes(24).toString('hex')
const sites = { page: '', frame: '', master: env('MASON_E2E_MASTER', leased) }
function redact(line: string): string {
  let out = line.split(token).join('<token>').split(scratch).join('<scratch>')
  const origins = { ...sites, daemon: `http://${restAddress}` }
  for (const [name, origin] of Object.entries(origins))
    if (origin !== '')
      // A Host header has the address alone.
      for (const text of [origin, new URL(origin).host])
        out = out.split(text).join(`<${name}>`)
  return out.split(homedir()).join('~')
}
function say(line: string): void {
  const at = ((Date.now() - started) / 1000).toFixed(1).padStart(6)
  console.log(redact(`+${at}s ${line}`))
}
function show(cmd: string): void {
  console.log(redact(`$ ${cmd}`))
}
function print(value: unknown): void {
  console.log(redact(JSON.stringify(value)))
}

// --- the page ----------------------------------------------------------------

const servers: Server[] = []
/** The POSTs that reached the server since the page was last opened. */
let posts: { url: string; at: number; body: string }[] = []

const saveHeaders = { 'Content-Type': 'application/json', 'X-Save': 'first' }
/** A page whose Save button POSTs to url with headers. */
const savePage = (
  url: string,
  more = '',
  headers = {},
): string => `<!doctype html>
<html><head><meta charset="utf-8"><title>Items</title>
<style>body { font: 24px/1.5 sans-serif; margin: 24px } button { font: inherit }</style>
<script>
const put = (id, text) => { document.getElementById(id).textContent = text }
async function save() {
  put('state', 'Saving…')
  try {
    const res = await fetch('${url}', {
      method: 'POST',
      headers: ${JSON.stringify(headers)},
      body: JSON.stringify({ name: 'milk' }),
    })
    put('answer', res.status + ' ' + (await res.text()))
    put('state', res.ok ? 'Saved' : 'Could not save')
  } catch {
    put('state', 'Could not save')
  }
}
</script></head>
<body><button id="save" onclick="save()">Save</button>
<p id="state">Ready</p><p id="answer"></p>${more}</body></html>`

const workerScript = `onmessage = async () => {
  const res = await fetch('/api/worker', { method: 'POST', body: 'from the worker' })
  postMessage(res.ok ? 'The worker is done' : 'The worker failed')
}`

async function servePage(): Promise<void> {
  const html = 'text/html'
  const files: Record<string, () => [type: string, body: string]> = {
    '/': () => [html, savePage('/api/items', '', saveHeaders)],
    '/frame': () => [html, savePage('/api/frame')],
    '/worker.js': () => ['text/javascript', workerScript],
    '/sources': () => [
      html,
      savePage(
        '/api/items',
        `<button id="work" onclick="put('work-state', 'The worker is busy'); worker.postMessage('')">Work</button>
<p id="work-state"></p>
<iframe sandbox="allow-scripts" width="500" height="240" src="${sites.frame}/frame"></iframe>
<script>
const worker = new Worker('/worker.js')
worker.onmessage = (event) => put('work-state', event.data)
</script>`,
      ),
    ],
  }
  const serve: RequestListener = (req, res) => {
    const url = req.url ?? '/'
    // The sandboxed frame has an origin of its own, so its POST is cross-origin,
    // and, without headers of its own, sent with no preflight.
    res.setHeader('Access-Control-Allow-Origin', '*')
    if (req.method === 'POST') {
      const post = { url, at: Date.now(), body: '' }
      posts.push(post)
      req.setEncoding('utf8')
      req.on('data', (chunk: string) => (post.body += chunk))
      req.on('end', () => {
        res.writeHead(201, { 'Content-Type': 'application/json' })
        res.end('{"id":7}')
      })
      return
    }
    const file = files[url]?.()
    res.writeHead(file === undefined ? 404 : 200, {
      'Content-Type': file?.[0] ?? 'text/plain',
    })
    res.end(file?.[1])
  }
  const listen = async (name: string): Promise<string> => {
    const server = createServer(serve)
    servers.push(server)
    await new Promise<void>((resolve) => {
      server.listen(0, host, resolve)
    })
    const addr = server.address()
    return `http://${name}:${typeof addr === 'object' && addr ? addr.port : 0}`
  }
  // Another site than the page's, and for a leased browser another origin.
  sites.frame = await listen(leased ? host : 'localhost')
  sites.page = await listen(host)
}

/** Checks which POSTs reached the server, after time for a stray one. */
async function arrived(...want: string[]): Promise<void> {
  await sleep(500)
  const got = posts.map((p) => p.url)
  console.log(`# the server received ${got.join(', ') || 'nothing'}`)
  assert.deepEqual(got, want, 'the POSTs that reached the server')
}

// --- the ways to run a step --------------------------------------------------

/* eslint-disable @typescript-eslint/no-explicit-any */
let mason: any
let dev: any

/** Runs one step, prints it, and answers its data or throws a StepError. */
type Run = (name: string, params: unknown) => Promise<any>
/* eslint-enable @typescript-eslint/no-explicit-any */
type StepError = Error & { code?: string; status?: number }

async function attach(
  options: Record<string, unknown> = { device, platform: 'web' },
): Promise<void> {
  show(`mason.attach(${JSON.stringify(options)})`)
  dev = await mason.attach(options)
}

async function detach(): Promise<void> {
  show('dev.detach()')
  await dev.detach()
  dev = undefined
}

/** Leases a browser through the master, attached, and answers its id. */
async function lease(
  what: Record<string, unknown> = { select: { platform: 'web' } },
  ttlSec = 1800,
): Promise<string> {
  const options = { ...what, ttlSec }
  show(`mason.lease(${JSON.stringify(options)})`)
  dev = await mason.lease(options)
  console.log(`  got ${dev.id}`)
  return dev.id
}

async function release(): Promise<void> {
  show('dev.release()')
  await dev.release()
  dev = undefined
}

/** Leases the browser id once it is free again, within a minute. */
async function leaseAgain(id: string): Promise<void> {
  for (const end = Date.now() + 60_000; ; await sleep(2000))
    try {
      await lease({ device: id })
      return
    } catch (error) {
      console.log(`  ${(error as StepError).code}`)
      if (Date.now() > end) throw error
    }
}

/** Whether the master lists the lease. */
async function listed(leaseId: string): Promise<boolean> {
  const leases: { id: string }[] = await mason.leases()
  return leases.some((l) => l.id === leaseId)
}

/** Waits until the master no longer lists the lease, and answers the ms. */
async function ended(leaseId: string, withinMs: number): Promise<number> {
  const t0 = Date.now()
  assert.ok(await listed(leaseId), 'the lease is listed before it ends')
  while (await listed(leaseId)) {
    if (Date.now() - t0 > withinMs)
      throw new Error(`the lease still stood after ${withinMs} ms`)
    await sleep(1000)
  }
  const took = Date.now() - t0
  console.log(`# the lease ended ${took} ms later`)
  return took
}

const js: Run = async (name, params) => {
  show(`dev.${name}(${JSON.stringify(params)})`)
  const { data } = await dev[name](params)
  if (data !== undefined) print(data)
  return data
}

interface Answer {
  data?: unknown
  error?: { code: string; message: string }
}

/** Sends one request with curl, which reads the token from its input. */
async function curl(
  method: string,
  url: string,
  params: unknown,
): Promise<{ status: number; answer: Answer }> {
  const body = JSON.stringify(params)
  show(
    `curl -X ${method} -H 'Authorization: Bearer <token>' ${url} -d '${body}'`,
  )
  const config = [
    `header = "Authorization: Bearer ${token}"`,
    // The pin takes the place of the certificate's chain.
    ...(leased
      ? [
          'insecure',
          `pinnedpubkey = "${pin}"`,
          `header = "X-Maestro-Lease: ${dev.lease.id}"`,
          `header = "X-Mason-Holder: ${mason.holderSession}"`,
        ]
      : []),
    'header = "Content-Type: application/json"',
    `data-binary = ${JSON.stringify(body)}`,
  ].join('\n')
  const args = ['-sS', '-X', method, '-K', '-', '-w', '\n%{http_code}', url]
  const out = await new Promise<string>((resolve, reject) => {
    const child = execFile('curl', args, (err, stdout, stderr) => {
      if (err === null) resolve(stdout)
      else reject(new Error(`curl: ${stderr.trim()}`))
    })
    child.stdin?.end(config)
  })
  const end = out.lastIndexOf('\n')
  const status = Number(out.slice(end + 1))
  console.log(`  HTTP ${status}`)
  return { status, answer: JSON.parse(out.slice(0, end)) as Answer }
}

const rest: Run = async (name, params) => {
  const base = leased
    ? `${sites.master}/api/v2/test-devices/devices/${encodeURIComponent(dev.id)}`
    : `http://${restAddress}/v1/devices/${device}`
  const url = `${base}/commands/${name}`
  const { status, answer } = await curl('POST', url, params)
  const { data, error } = answer
  if (data !== undefined) print(data)
  if (status === 200) return data
  throw Object.assign(new Error(error?.message), { code: error?.code, status })
}

/** Runs one command of the mason CLI on the browser, which may fail. */
async function cli(
  ...args: string[]
): Promise<{ code: unknown; stdout: string }> {
  const argv = ['device', device, ...args]
  const quoted = argv.map((a) => (/[^\w./:=-]/.test(a) ? `'${a}'` : a))
  show(`mason ${quoted.join(' ')}`)
  return await new Promise((resolve) => {
    const env = { ...process.env, MASON_DAEMON: DAEMON }
    execFile(masonBin, argv, { cwd: scratch, env }, (err, stdout, stderr) => {
      const code = err === null ? 0 : err.code
      const output = `${stdout}${stderr}`.trim()
      if (output !== '') console.log(redact(output))
      console.log(`[exit ${code}]`)
      resolve({ code, stdout })
    })
  })
}

/** The data of one command of the CLI that must succeed. */
async function cliData(...args: string[]): Promise<unknown> {
  const { code, stdout } = await cli(...args, '--json')
  assert.equal(code, 0)
  return (JSON.parse(stdout) as { data?: unknown }).data
}

/** Runs one step that fails with code, its message matching message. */
async function fails(
  run: Run,
  name: string,
  params: unknown,
  code: string,
  message: RegExp,
): Promise<StepError> {
  const error = await run(name, params).then(
    () => undefined,
    (e: StepError) => e,
  )
  print({ code: error?.code, message: error?.message })
  assert.ok(error !== undefined, `${name} did not fail`)
  assert.equal(error.code, code)
  assert.match(error.message, message)
  return error
}

// --- a held POST -------------------------------------------------------------

/** The hold of the page's POST. */
const saveHold = { name: 'save', url: '*/api/items', method: 'POST' }

async function open(run: Run, route = '/'): Promise<void> {
  await run('openLink', `${sites.page}${route}`)
  posts = []
}

/** The log's position, to read from later. */
async function mark(run: Run): Promise<number> {
  return (await run('getNetworkLog', { entries: false })).nextSeq
}

/** Checks the log's one request to url since the mark, its hold included. */
async function logged(
  run: Run,
  since: number,
  url: string,
  want: { state: string; mocked?: true; blocked?: true; source?: string },
): Promise<void> {
  const filter = { since, url: `*${url}`, types: ['request'] }
  const { entries } = await run('getNetworkLog', filter)
  assert.equal(entries.length, 1, `the requests to ${url} in the log`)
  const { hold, mocked, blocked, source } = entries[0]
  assert.equal(hold?.state, want.state)
  const heldMs = want.state === 'held' ? 'undefined' : 'number'
  assert.equal(typeof hold.heldMs, heldMs, 'the type of heldMs')
  assert.deepEqual([mocked, blocked], [want.mocked, want.blocked])
  if (want.source !== undefined) assert.equal(source, want.source)
}

/**
 * Opens the page, holds its POST and taps Save. Checks the request the hold
 * has, the page's pending state, and that the server has nothing. Answers the
 * log's mark from before the tap.
 */
async function holdSave(run: Run): Promise<number> {
  await open(run)
  const since = await mark(run)
  await run('holdNetwork', saveHold)
  await run('tapOn', { id: 'save' })
  const held = await run('waitForHeldRequest', 'save')
  assert.equal(held.url, `${sites.page}/api/items`)
  assert.equal(held.method, 'POST')
  assert.equal(held.postData, '{"name":"milk"}')
  assert.ok(!held.postDataTruncated, 'the body was cut')
  const headers = Object.fromEntries(
    Object.entries(held.headers).map(([k, v]) => [k.toLowerCase(), v]),
  )
  assert.equal(headers['x-save'], 'first')
  assert.equal(headers['content-type'], 'application/json')
  await run('assertVisible', 'Saving…')
  await logged(run, since, '/api/items', { state: 'held' })
  await arrived()
  return since
}

/** Takes a screenshot of the page through the client, into scratch. */
async function shoot(name: string): Promise<void> {
  const file = path.join(scratch, name)
  await rm(`${file}.png`, { force: true })
  show(`dev.takeScreenshot('${file}')`)
  await dev.takeScreenshot(file) // its data, the picture, is not printed
  assert.ok((await stat(`${file}.png`)).size > 0)
}
const noShot = async (): Promise<void> => {}

async function continueHeld(
  run: Run,
  shot: typeof shoot = noShot,
): Promise<void> {
  const since = await holdSave(run)
  await shot('hold-pending')
  assert.deepEqual(await run('releaseNetwork', 'save'), { released: 1 })
  await run('assertVisible', 'Saved')
  await shot('hold-settled')
  await arrived('/api/items')
  assert.equal(posts[0]?.body, '{"name":"milk"}')
  await logged(run, since, '/api/items', { state: 'continued' })
}

async function failHeld(run: Run, shot: typeof shoot = noShot): Promise<void> {
  const since = await holdSave(run)
  const refuse = { name: 'save', action: 'fail', reason: 'ConnectionRefused' }
  assert.deepEqual(await run('releaseNetwork', refuse), { released: 1 })
  await run('assertVisible', 'Could not save')
  await shot('hold-failed')
  await arrived()
  await logged(run, since, '/api/items', { state: 'failed', blocked: true })
  const { failed } = await run('waitForResponse', {
    since,
    url: '*/api/items',
    outcome: 'failed',
  })
  assert.equal(failed.errorText, 'net::ERR_CONNECTION_REFUSED')
}

async function fulfillHeld(run: Run): Promise<void> {
  const since = await holdSave(run)
  const released = await run('releaseNetwork', {
    name: 'save',
    action: 'fulfill',
    response: {
      status: 503,
      headers: { 'Content-Type': 'application/json' },
      body: '{"error":"busy"}',
    },
  })
  assert.deepEqual(released, { released: 1 })
  await run('assertVisible', 'Could not save')
  const script = "return document.getElementById('answer').textContent"
  assert.equal(
    await run('evalBrowserScript', { script }),
    '503 {"error":"busy"}',
  )
  await arrived()
  await logged(run, since, '/api/items', { state: 'fulfilled', mocked: true })
}

/** Holds and continues the POST of the page's iframe, which is another site. */
async function continueFrame(run: Run): Promise<void> {
  await open(run, '/sources')
  const since = await mark(run)
  await run('holdNetwork', { name: 'frame', url: '*/api/frame' })
  await run('switchFrame', { url: `${sites.frame}/frame` })
  await run('tapOn', { id: 'save' })
  const held = await run('waitForHeldRequest', 'frame')
  assert.equal(held.url, `${sites.frame}/api/frame`)
  assert.equal(held.method, 'POST')
  await run('assertVisible', 'Saving…')
  await arrived()
  assert.deepEqual(await run('releaseNetwork', 'frame'), { released: 1 })
  await run('assertVisible', 'Saved')
  await arrived('/api/frame')
  await logged(run, since, '/api/frame', { state: 'continued' })
  await run('switchFrame', { top: true })
}

/** Opens the page, holds its POST for up to holdTimeoutMs and taps Save. */
async function holdFor(
  run: Run,
  holdTimeoutMs: number,
): Promise<{ since: number; tapped: number }> {
  await open(run)
  const since = await mark(run)
  await run('holdNetwork', { ...saveHold, holdTimeoutMs })
  const tapped = Date.now()
  await run('tapOn', { id: 'save' })
  await run('waitForHeldRequest', 'save')
  return { since, tapped }
}

/** Saves on a fresh page, to show that the browser has no hold. */
async function saveFreely(run: Run): Promise<void> {
  await open(run)
  await run('tapOn', { id: 'save' })
  await run('assertVisible', 'Saved')
  await arrived('/api/items')
}

/** Writes a flow that holds the POST, taps Save and ends with steps. */
async function writeFlow(name: string, steps: string): Promise<string> {
  const file = path.join(scratch, `${name}.yaml`)
  const flow = `url: ${sites.page}/
---
- openLink: ${sites.page}/
- holdNetwork:
    name: save
    url: '*/api/items'
    method: POST
- tapOn:
    id: save
- waitForHeldRequest:
    name: save
    output: HELD
- assertTrue: \${json(HELD).method === 'POST'}
- assertVisible: Saving…
${steps}`
  await writeFile(file, flow)
  show(`cat ${file}`)
  console.log(redact(flow.trimEnd()))
  return file
}

// --- a caller that is lost ----------------------------------------------------

interface Lost {
  device: string
  lease: string
  tapped: number
  held: number
}

/** The lost caller: leases a browser, holds a POST and stays. */
async function holdAndStay(holdTimeoutMs: number): Promise<never> {
  sites.page = env('MASON_E2E_PAGE', true)
  await lease()
  const { tapped } = await holdFor(js, holdTimeoutMs)
  const lost: Lost = {
    device: dev.id,
    lease: dev.lease.id,
    tapped,
    held: Date.now(),
  }
  console.log(`HELD ${JSON.stringify(lost)}`)
  for (;;) await sleep(60_000)
}

/** Runs this script as a caller that holds a POST, and kills it then. */
async function loseCaller(holdTimeoutMs: number): Promise<Lost> {
  posts = []
  const argv = ['--leased', '--hold', String(holdTimeoutMs)]
  show(`node e2e/holdNetwork.e2e.ts ${argv.join(' ')} &`)
  const child = spawn(
    process.execPath,
    [fileURLToPath(import.meta.url), ...argv],
    {
      env: { ...process.env, MASON_E2E_PAGE: sites.page },
      stdio: ['ignore', 'pipe', 'inherit'],
    },
  )
  try {
    for await (const line of createInterface({ input: child.stdout })) {
      console.log(redact(`  | ${line}`))
      if (line.startsWith('HELD ')) return JSON.parse(line.slice(5)) as Lost
    }
    throw new Error('the caller ended before it held a POST')
  } finally {
    show('kill -9 <the caller>')
    child.kill('SIGKILL')
  }
}

// --- the scenarios -----------------------------------------------------------

const scenarios: Record<string, () => Promise<void>> = {
  H1: async () => {
    await attach()
    await continueHeld(js, shoot)
  },

  H2: async () => {
    await attach()
    await failHeld(js, shoot)
    await fulfillHeld(js)
  },

  H3: async () => {
    await attach()
    await continueHeld(rest)
    await failHeld(rest)

    const refused = async (
      name: string,
      params: unknown,
      [code, status]: readonly [string, number],
      message: RegExp,
    ): Promise<void> => {
      const error = await fails(rest, name, params, code, message)
      assert.equal(error.status, status)
    }
    const usage = ['USAGE', 400] as const
    const failed = ['COMMAND_FAILED', 422] as const
    const socket = { name: 'socket', url: 'ws://example.com/live' }
    await refused('holdNetwork', socket, usage, /WebSocket/i)
    const reason = { name: 'save', action: 'continue', reason: 'Failed' }
    await refused('releaseNetwork', reason, usage, /reason/)
    const t0 = Date.now()
    await refused('waitForHeldRequest', 'nobody', failed, /nobody/)
    await refused('releaseNetwork', 'nobody', failed, /nobody/)
    const took = Date.now() - t0
    assert.ok(took < 10_000, `the unknown name was refused after ${took} ms`)
  },

  H4: async () => {
    await attach()
    const fail = `- releaseNetwork:
    name: save
    action: fail
    reason: ConnectionRefused
`
    const fulfill = `- releaseNetwork:
    name: save
    action: fulfill
    response:
      status: 503
      body: busy
`
    const shows = (text: string): string => `- assertVisible:
    text: ${text}
    timeout: 5000
`
    const flows = [
      ['continue', `- releaseNetwork: save\n${shows('Saved')}`, 0, 1],
      ['fail', fail + shows('Could not save'), 0, 0],
      ['fulfill', fulfill + shows('Could not save'), 0, 0],
      ['wrong', fail + shows('Saved'), 1, 0],
    ] as const
    for (const [name, steps, code, reached] of flows) {
      const file = await writeFlow(name, steps)
      posts = []
      assert.equal((await cli('run', file)).code, code, `the flow ${name}`)
      await arrived(...Array<string>(reached).fill('/api/items'))
    }
    // The last flow failed at its last step, not before.
    await js('assertVisible', 'Could not save')

    await open(js)
    const { name, url, method } = saveHold
    const hold = ['--name', name, '--url', url, '--method', method]
    assert.equal((await cli('holdNetwork', ...hold)).code, 0)
    assert.equal((await cli('tapOn', '--id', 'save')).code, 0)
    const held = await cliData('waitForHeldRequest', 'save')
    assert.equal((held as { method?: string }).method, 'POST')
    assert.equal((await cli('assertVisible', 'Saving…')).code, 0)
    await arrived()
    assert.deepEqual(await cliData('releaseNetwork', 'save'), { released: 1 })
    assert.equal((await cli('assertVisible', 'Saved')).code, 0)
    await arrived('/api/items')
    const again = await cli('releaseNetwork', 'save')
    assert.equal(again.code, 1, 'a second release has nothing to settle')
  },

  H5: async () => {
    await attach()
    const { since, tapped } = await holdFor(js, 2000)
    await js('assertVisible', { text: 'Saved', timeout: 15_000 })
    await arrived('/api/items')
    const waited = (posts[0]?.at ?? 0) - tapped
    console.log(`# the POST arrived ${waited} ms after the tap began`)
    assert.ok(waited >= 2000, `the hold of 2000 ms ended after ${waited} ms`)
    await logged(js, since, '/api/items', { state: 'timedOut' })
    await fails(
      js,
      'releaseNetwork',
      'save',
      'COMMAND_FAILED',
      /its timeout let the request go/,
    )

    const long = await holdFor(js, 600_000)
    await logged(js, long.since, '/api/items', { state: 'held' })
    const t0 = Date.now()
    await detach()
    const took = Date.now() - t0
    console.log(`# the detach took ${took} ms`)
    assert.ok(took < 15_000, `the detach took ${took} ms`)
    await sleep(1000)
    await arrived()

    // The next session has no hold.
    await attach()
    await saveFreely(js)
  },

  H6: async () => {
    await attach()
    await continueFrame(js)

    posts = []
    const since = await mark(js)
    await js('holdNetwork', { name: 'worker', url: '*/api/worker' })
    await js('tapOn', { id: 'work' })
    const worked = await js('waitForHeldRequest', 'worker')
    assert.equal(worked.postData, 'from the worker')
    await js('assertVisible', 'The worker is busy')
    await arrived()
    assert.deepEqual(await js('releaseNetwork', 'worker'), { released: 1 })
    await js('assertVisible', 'The worker is done')
    await arrived('/api/worker')
    const want = { state: 'continued', source: 'worker' }
    await logged(js, since, '/api/worker', want)
    await detach()

    await attach({ device: 'mock-1', platform: 'mock' })
    for (const [name, params] of [
      ['holdNetwork', saveHold],
      ['waitForHeldRequest', 'save'],
      ['releaseNetwork', 'save'],
    ] as const)
      await fails(js, name, params, 'UNSUPPORTED', /browser/)
  },

  L1: async () => {
    await lease()
    for (const run of [js, rest]) {
      await continueHeld(run)
      await failHeld(run)
      await fulfillHeld(run)
    }
    await continueFrame(js)
    await release()
  },

  L2: async () => {
    const id = await lease()
    await holdFor(js, 600_000)
    await release()
    await sleep(1000)
    await arrived()
    await leaseAgain(id)
    await saveFreely(js)
    await release()

    await lease({ device: id }, 60)
    await holdFor(js, 600_000)
    await ended(dev.lease.id, 90_000)
    dev = undefined
    await arrived()
    await leaseAgain(id)
    await arrived()
    await saveFreely(js)
    await release()
  },

  L3: async () => {
    const { tapped, held } = await loseCaller(5000)
    const killed = Date.now()
    while (posts.length === 0 && Date.now() < held + 15_000) await sleep(100)
    await arrived('/api/items')
    const at = posts[0]?.at ?? 0
    console.log(`# the POST arrived ${at - tapped} ms after the tap began`)
    assert.ok(at > killed, 'the POST arrived before the caller was killed')
    // The browser paused it between the two times.
    assert.ok(at >= tapped + 5000, 'the POST arrived before its timeout')
    assert.ok(at <= held + 7000, 'the POST arrived late')
  },

  L4: async () => {
    const lost = await loseCaller(600_000)
    await ended(lost.lease, 180_000)
    await arrived()
    await leaseAgain(lost.device)
    await arrived()
    await saveFreely(js)
    await release()
  },
}

async function main(): Promise<void> {
  const ids = Object.keys(scenarios).filter(
    (id) => id.startsWith('L') === leased,
  )
  for (const id of only ?? [])
    if (!ids.includes(id))
      throw new Error(
        `no scenario ${id} ${leased ? 'with' : 'without'} --leased`,
      )
  await mkdir(scratch, { recursive: true, mode: 0o700 })
  const client = await import(
    pathToFileURL(
      path.join(repoRoot, 'npm', 'mason', 'dist', 'esm', 'index.js'),
    ).href
  )
  const where = leased
    ? { url: `${sites.master}/api/v2/test-devices`, token, pin }
    : { hub: false, name: DAEMON, http: restAddress, token }
  const holdMs = arg('hold')
  if (holdMs !== undefined) {
    mason = await client.Mason.connect(where)
    await holdAndStay(Number(holdMs))
  }
  await servePage()
  let failures = 0
  try {
    show(`Mason.connect(${JSON.stringify(where)})`)
    mason = await client.Mason.connect(where)
    if (!leased && !mason.started)
      throw new Error(`a daemon named ${DAEMON} is already running; stop it`)
    for (const id of ids) {
      const body = scenarios[id]
      if (body === undefined || only?.includes(id) === false) continue
      console.log(`\n=== ${id}`)
      const t0 = Date.now()
      try {
        await body()
        say(`PASS ${id} (${Date.now() - t0} ms)`)
      } catch (error) {
        failures++
        say(
          `FAIL ${id}: ${error instanceof Error ? error.message : String(error)}`,
        )
      }
      await (leased ? dev?.release() : dev?.detach())?.catch(() => undefined)
      dev = undefined
    }
  } catch (error) {
    failures++
    say(`FAIL setup: ${error instanceof Error ? error.message : String(error)}`)
  } finally {
    if (leased) await mason?.close().catch(() => undefined)
    else if (mason?.started === true)
      await mason.shutdown().catch(() => undefined)
    for (const server of servers) server.close()
  }
  say(
    failures === 0 ? 'all scenarios passed' : `${failures} scenario(s) failed`,
  )
  process.exit(failures === 0 ? 0 : 1)
}

await main()
