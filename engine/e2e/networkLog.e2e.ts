// The browser's network log end to end: a maestro-d daemon of this script's
// own, a headless Chromium on a page served here, and the log read through
// this repository's JavaScript client (npm/maestro-d), REST, the command
// line and a YAML flow.
//
// The script stands alone, as the other scripts here do: Node strips its
// types (Node 22.18 or later runs a .ts file as is). Build the binary and
// the client first:
//
//   make engine-build && (cd engine/npm/maestro-d && npm install && npm run build)
//   cd engine && MAESTRO_D_BIN=$PWD/../dist/engine/bin/maestro-d \
//     [MAESTRO_D_SCRATCH=<scratch directory, default a new one in $TMPDIR>] \
//     [MAESTRO_D_PORT=<a free port, default 7523>] \
//     node e2e/networkLog.e2e.ts [--only N1,N3,…]
//
//   N1  JavaScript: mark, tap Send, and only then read the POST and its 201
//   N2  REST: the same entries; clearNetworkLog
//   N3  the command line, and a flow that marks, taps, waits and asserts
//   N4  extra.networkLog: bodies, a small log, a refused value; a new
//       session's log starts empty
//   N5  a device with no network log answers UNSUPPORTED
//   N6  a crashed tab: the waits fail at once, and openLink revives it
//
// The daemon runs under the scratch directory as its home, which borrows
// this user's downloaded browsers. Every action is printed as a `$ ` line
// followed by what it returned. The script exits 1 at the end when any
// scenario failed.
import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { homedir, tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import './cloneRoot.mjs'

type Client = typeof import('../npm/maestro-d/dist/types/index.js')

const engineRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const bin = process.env.MAESTRO_D_BIN ?? ''
if (bin === '') throw new Error('MAESTRO_D_BIN is required')
const port = Number(process.env.MAESTRO_D_PORT ?? '7523')
const onlyArg = process.argv.indexOf('--only')
const only = onlyArg > 0 ? new Set(process.argv[onlyArg + 1].split(',')) : null
const daemon = 'networkLog-e2e'
const token = randomBytes(16).toString('hex') // never printed
const api = `http://127.0.0.1:${port}`

const scratch =
  process.env.MAESTRO_D_SCRATCH ??
  (await mkdtemp(path.join(tmpdir(), 'networkLog-e2e-')))
const home = path.join(scratch, 'home')
const env = {
  ...process.env,
  HOME: home,
  MAESTRO_D_HOME: path.join(home, '.maestro-d'),
}

const show = (line: string): void => console.log(`$ ${line}`)
function print(value: unknown): void {
  const text = typeof value === 'string' ? value : JSON.stringify(value)
  console.log(text.length > 1500 ? `${text.slice(0, 1500)}…` : text)
}

const page = `<!doctype html><title>items</title><body>
<button onclick="fetch('/api/items', {method: 'POST', body: JSON.stringify({name: 'milk'})}).then(r => r.json()).then(j => { document.querySelector('p').textContent = 'Saved ' + j.id })">Send</button>
<button onclick="for (let i = 0; i < 30; i++) fetch('/poll?' + i)">Burst</button>
<p>Ready</p>`
const site = createServer((req, res) => {
  req.resume()
  req.on('end', () => {
    if (req.url === '/api/items') {
      res.writeHead(201, { 'content-type': 'application/json' })
      res.end('{"id":7}')
    } else if (req.url?.startsWith('/poll')) {
      res.end('ok')
    } else {
      res.writeHead(200, { 'content-type': 'text/html' })
      res.end(page)
    }
  })
})
await new Promise<void>((resolve) => site.listen(0, '127.0.0.1', resolve))
const url = `http://127.0.0.1:${(site.address() as AddressInfo).port}/`

interface Ran {
  code: number
  stdout: string
}
async function cli(...args: string[]): Promise<Ran> {
  show(`maestro-d ${args.join(' ')} --daemon ${daemon}`)
  return await new Promise((resolve) => {
    const options = { env, timeout: 90_000, maxBuffer: 64 << 20 }
    execFile(
      bin,
      [...args, '--daemon', daemon],
      options,
      (err, out, stderr) => {
        const code =
          err == null ? 0 : typeof err.code === 'number' ? err.code : -1
        print(`${out}${stderr}`.trim())
        console.log(`[exit ${code}]`)
        resolve({ code, stdout: out })
      },
    )
  })
}

async function rest(step: string, body: object): Promise<any> {
  show(
    `curl -X POST ${api}/v1/devices/web/commands/${step} -d '${JSON.stringify(body)}'`,
  )
  const res = await fetch(`${api}/v1/devices/web/commands/${step}`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify(body),
  })
  const answer = await res.json()
  print(answer)
  assert.equal(res.status, 200)
  return answer.data
}

async function call<T>(label: string, fn: () => Promise<T>): Promise<T> {
  show(label)
  const value = await fn()
  print((value as { data?: unknown } | undefined)?.data ?? 'ok')
  return value
}

const clientRoot = path.join(engineRoot, 'npm', 'maestro-d')
const client: Client = await import(
  pathToFileURL(path.join(clientRoot, 'dist', 'esm', 'index.js')).href
)

async function refused(
  label: string,
  code: string,
  fn: () => Promise<unknown>,
): Promise<any> {
  show(label)
  try {
    await fn()
  } catch (err) {
    const e = err as { code?: string; message: string; details?: unknown }
    print(`rejected ${e.code}: ${e.message} ${JSON.stringify(e.details ?? {})}`)
    assert.equal(e.code, code)
    return e
  }
  assert.fail(`${label} resolved, want ${code}`)
}

let failures = 0
async function scenario(
  id: string,
  what: string,
  fn: () => Promise<void>,
): Promise<void> {
  if (only != null && !only.has(id)) return
  console.log(`\n=== ${id} ${what}`)
  try {
    await fn()
    console.log(`PASS ${id}`)
  } catch (err) {
    failures++
    console.log(
      `FAIL ${id}: ${err instanceof Error ? err.message : String(err)}`,
    )
  }
}

await mkdir(path.join(home, '.maestro-d'), { recursive: true })
await symlink(
  path.join(homedir(), '.maestro-d', 'browsers'),
  path.join(home, '.maestro-d', 'browsers'),
).catch(() => {}) // left by an earlier run in the same scratch directory
show(`maestro-d serve --daemon ${daemon} --http 127.0.0.1:${port} --token … &`)
const served = spawn(
  bin,
  [
    'serve',
    '--daemon',
    daemon,
    '--http',
    `127.0.0.1:${port}`,
    '--token',
    token,
  ],
  {
    env: { ...env, MAESTRO_D_MOCK_DEVICES: 'mock-1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  },
)
let daemonOutput = ''
for (const stream of [served.stdout, served.stderr]) {
  stream.on('data', (chunk: Buffer) => {
    daemonOutput = (daemonOutput + chunk.toString()).slice(-4000)
  })
}

try {
  for (let tries = 0; ; tries++) {
    const up = await fetch(`${api}/v1/health`).then(
      (r) => r.status < 500,
      () => false,
    )
    if (up) break
    if (tries > 100 || served.exitCode != null)
      throw new Error(`the daemon did not start: ${daemonOutput}`)
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  const md = await client.MaestroD.connect({ url: api, token })
  const web = { device: 'web', platform: 'web', appId: url } as const
  let dev = await call(
    `attach({device: 'web', platform: 'web', appId: '${url}'})`,
    async () => await md.attach(web),
  )
  let mark = 0

  await scenario(
    'N1',
    'JavaScript reads a finished POST after the tap',
    async () => {
      await call('clearNetworkLog()', async () => await dev.clearNetworkLog())
      mark = (
        await call(
          'getNetworkLog({ entries: false })',
          async () => await dev.getNetworkLog({ entries: false }),
        )
      ).data.nextSeq
      await call("tapOn('Send')", async () => await dev.tapOn('Send'))
      await new Promise((resolve) => setTimeout(resolve, 1000))
      const end = (await dev.getNetworkLog({ entries: false })).data.nextSeq
      const { entries } = (
        await call(
          `getNetworkLog({ since: ${mark}, url: '*/api/items' })`,
          async () =>
            await dev.getNetworkLog({ since: mark, url: '*/api/items' }),
        )
      ).data
      assert.equal(entries.length, 2)
      const [request, response] = entries
      assert.ok(request.type === 'request' && response.type === 'response')
      assert.equal(request.method, 'POST')
      assert.equal(request.postData, '{"name":"milk"}')
      assert.equal(response.status, 201)
      const { responseMs = NaN, finishedMs = NaN } = response.timing ?? {}
      assert.ok(responseMs <= finishedMs, 'the headers come before the end')
      assert.ok(
        request.seq >= mark && response.seq < end,
        'logged before the read',
      )
      const t0 = Date.now()
      const pair = (
        await call(
          `waitForResponse({ since: ${mark}, url: '*/api/items', method: 'POST' })`,
          async () =>
            await dev.waitForResponse({
              since: mark,
              url: '*/api/items',
              method: 'POST',
            }),
        )
      ).data
      assert.deepEqual(pair, { request, response })
      assert.ok(Date.now() - t0 < 2000, 'it did not wait')
      assert.equal(
        (
          await call(
            `waitForRequest({ since: ${mark}, url: '*/api/items' })`,
            async () =>
              await dev.waitForRequest({ since: mark, url: '*/api/items' }),
          )
        ).data,
        '{"name":"milk"}',
      )
    },
  )

  await scenario('N2', 'REST answers the same', async () => {
    const viaClient = (await dev.getNetworkLog({ since: mark })).data
    assert.deepEqual(await rest('getNetworkLog', { since: mark }), viaClient)
    const { nextSeq } = await rest('clearNetworkLog', {})
    assert.deepEqual(await rest('getNetworkLog', {}), {
      entries: [],
      nextSeq,
      dropped: 0,
    })
  })

  await scenario('N3', 'the command line and a flow', async () => {
    await call("tapOn('Send')", async () => await dev.tapOn('Send'))
    assert.equal((await cli('waitForNetworkIdle')).code, 0)
    const read = await cli('getNetworkLog', '--json')
    assert.equal(read.code, 0)
    assert.ok(read.stdout.includes('/api/items'))
    const flow = (status: number): string => `appId: ${url}
---
- getNetworkLog:
    entries: false
    output: MARK
- tapOn: Send
- waitForResponse:
    since: \${json(MARK).nextSeq}
    url: '*/api/items'
    output: SAVED
- waitForNetworkIdle
- assertTrue: \${json(SAVED).response.status === ${status}}
`
    for (const [status, ok] of [
      [201, true],
      [500, false],
    ] as const) {
      const file = path.join(scratch, `status${status}.yaml`)
      await writeFile(file, flow(status))
      show(`cat ${path.basename(file)}`)
      print(flow(status))
      assert.equal((await cli('run', file)).code === 0, ok)
    }
  })

  await scenario('N4', 'extra.networkLog, and a log per session', async () => {
    await call('detach()', async () => await dev.detach())
    const refusal = await refused(
      'attach({…, extra: {networkLog: {maxEntries: 0}}})',
      'USAGE',
      async () =>
        await md.attach({ ...web, extra: { networkLog: { maxEntries: 0 } } }),
    )
    assert.equal(refusal.details?.field, 'extra.networkLog.maxEntries')
    const extra = { networkLog: { bodies: true, maxEntries: 20 } }
    dev = await call(
      `attach({…, extra: ${JSON.stringify(extra)}})`,
      async () => await md.attach({ ...web, extra }),
    )
    await call("tapOn('Send')", async () => await dev.tapOn('Send'))
    const { response } = (
      await call(
        "waitForResponse({ url: '*/api/items', since: 1, body: true })",
        async () =>
          await dev.waitForResponse({
            url: '*/api/items',
            since: 1,
            body: true,
          }),
      )
    ).data
    assert.equal(response?.body, '{"id":7}')
    await call("tapOn('Burst')", async () => await dev.tapOn('Burst'))
    await call(
      'waitForNetworkIdle()',
      async () => await dev.waitForNetworkIdle(),
    )
    const full = (
      await call(
        'getNetworkLog({ since: 1 })',
        async () => await dev.getNetworkLog({ since: 1 }),
      )
    ).data
    assert.ok(
      full.dropped > 0 && full.entries.length === 20,
      `${full.dropped} dropped, ${full.entries.length} kept`,
    )
    await call('detach()', async () => await dev.detach())
    dev = await call('attach({…})', async () => await md.attach(web))
    const fresh = (
      await call('getNetworkLog()', async () => await dev.getNetworkLog())
    ).data
    assert.equal(fresh.entries[0].seq, 1)
    assert.ok(
      !fresh.entries.some(
        (e) => e.url.includes('/api/items') || e.url.includes('/poll'),
      ),
    )
    await refused(
      "waitForResponse({ url: '*', body: true })",
      'USAGE',
      async () => await dev.waitForResponse({ url: '*', body: true }),
    )
  })

  await scenario('N5', 'a device with no network log', async () => {
    const mock = await call(
      "attach({device: 'mock-1'})",
      async () => await md.attach({ device: 'mock-1', platform: 'mock' }),
    )
    await refused(
      'getNetworkLog()',
      'UNSUPPORTED',
      async () => await mock.getNetworkLog(),
    )
    await refused(
      'clearNetworkLog()',
      'UNSUPPORTED',
      async () => await mock.clearNetworkLog(),
    )
    await refused(
      "waitForResponse({ url: '*' })",
      'UNSUPPORTED',
      async () => await mock.waitForResponse({ url: '*' }),
    )
    await refused(
      'waitForNetworkIdle()',
      'UNSUPPORTED',
      async () => await mock.waitForNetworkIdle(),
    )
    await mock.detach()
  })

  await scenario('N6', 'a tab that crashed', async () => {
    await refused(
      "openLink('chrome://crash')",
      'COMMAND_FAILED',
      async () => await dev.openLink('chrome://crash'),
    )
    // Chrome can tell of the crash seconds late: the first wait ends with it.
    let start = Date.now()
    const waits: Record<string, () => Promise<unknown>> = {
      "waitForRequest({ url: '*/none', since: 1 })": async () =>
        await dev.waitForRequest({ url: '*/none', since: 1 }),
      'waitForNetworkIdle()': async () => await dev.waitForNetworkIdle(),
      "waitForResponse({ url: '*/none', since: 1 })": async () =>
        await dev.waitForResponse({ url: '*/none', since: 1 }),
    }
    for (const [i, [label, wait]] of Object.entries(waits).entries()) {
      const e = await refused(label, 'COMMAND_FAILED', wait)
      assert.match(e.message, /the tab crashed/)
      if (i === 0) start = Date.now()
    }
    const took = Date.now() - start
    print(`the two waits on the crashed tab took ${took} ms`)
    assert.ok(took < 5000)
    await call('openLink(<the page>)', async () => await dev.openLink(url))
    await call(
      'waitForNetworkIdle()',
      async () => await dev.waitForNetworkIdle(),
    )
    await call(
      "assertVisible('Ready')",
      async () => await dev.assertVisible('Ready'),
    )
  })

  await dev.detach()
  md.close()
} catch (err) {
  failures++
  console.log(
    `FAIL: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`,
  )
} finally {
  const gone = new Promise((resolve) => served.once('exit', resolve))
  if (served.exitCode == null && served.kill('SIGTERM')) await gone
  site.close()
  if (process.env.MAESTRO_D_SCRATCH == null)
    await rm(scratch, { recursive: true, force: true })
}
console.log(failures === 0 ? '\nall scenarios passed' : `\n${failures} failed`)
process.exit(failures === 0 ? 0 : 1)
