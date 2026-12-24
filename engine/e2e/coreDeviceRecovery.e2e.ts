// CoreDevice recovery end to end: a mason-engine's CoreDevice reset of the
// Mac it runs on, driven on real USB iPhones through REST on the engine's
// admin socket (owner-only, no token). Every scenario fakes the failure
// through the admin socket's fault route, so healthy phones prove it; the
// reset itself is real: it restarts this user's CoreDeviceService.
//
// Start the engine first, on its own home and sockets, with every local
// device shared (with no engine.wda team the phones are prepared without
// WebDriverAgent and are ready with no address; faults still spend):
//
//   head -c 32 /dev/urandom > <dir>/engine.key && chmod 600 <dir>/engine.key
//   mkdir -m 700 <dir>/sock   # the sockets' directory must be private
//   MAESTRO_D_CODE_SIGN_CLONE_ROOT=<dir>/no-clones \
//   dist/engine/bin/mason-engine serve --home <dir>/engine-home \
//     --admin-socket <dir>/sock/admin.sock --front-socket <dir>/sock/front.sock \
//     --principal-key-file <dir>/engine.key --name ios27wda --share-local \
//     > <dir>/engine.log 2>&1 &
//
// (MAESTRO_D_CODE_SIGN_CLONE_ROOT names a path that does not exist, so the
// engine leaves this Mac's browsers' code-sign copies alone.)
//
// No other engine may share, prepare or reset for the phones it names.
// Then, Node 22.18 or later (it strips the types; or `npx tsx`):
//
//   node engine/e2e/coreDeviceRecovery.e2e.ts --phase wedge \
//     --admin-socket <dir>/sock/admin.sock --engine-log <dir>/engine.log \
//     --devices <udid>,<udid>
//
// Phases:
//   wedge   Two iPhones, both ready, each fail one preparation on their
//           destination (an armed fault and a Retry). The machine is wedged:
//           coreDeviceReset.wedge names both with no USB attempt, the engine
//           restarts CoreDeviceService, and both are ready again with no
//           coreDeviceReset, within 3 minutes of the second failure.
//
// Each request is logged as `$ <METHOD> <path> <body>` with its answer,
// and the engine log's `prepare` lines since the start are appended at the
// end. The script releases every lease it took and exits 1 at the first
// failed check.
import assert from 'node:assert/strict'
import { readFileSync, statSync } from 'node:fs'
import http from 'node:http'
import './cloneRoot.mjs'

interface Args {
  phase: string
  adminSocket: string
  engineLog?: string
  devices: string[]
}

function parseArgs(argv: string[]): Args {
  const out: Record<string, string> = {}
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i]
    if (!key.startsWith('--')) throw new Error(`unexpected argument ${key}`)
    const value = argv[i + 1]
    if (value == null || value.startsWith('--')) throw new Error(`${key} needs a value`)
    out[key.slice(2)] = value
    i++
  }
  const phase = out.phase ?? ''
  if (!['wedge'].includes(phase)) throw new Error('--phase must be wedge')
  const adminSocket = out['admin-socket']
  if (adminSocket == null) throw new Error('--admin-socket is required')
  const devices = (out.devices ?? '').split(',').filter((d) => d !== '')
  if (phase === 'wedge' && devices.length !== 2) throw new Error('--devices takes two UDIDs for the wedge phase')
  return { phase, adminSocket, engineLog: out['engine-log'], devices }
}

const args = parseArgs(process.argv.slice(2))
const started = Date.now()
const logStart = args.engineLog != null ? statSync(args.engineLog).size : 0

function say(line: string): void {
  const seconds = ((Date.now() - started) / 1000).toFixed(1)
  console.log(`+${seconds.padStart(6)}s [${args.phase}] ${line}`)
}

interface Answer {
  status: number
  body: Record<string, unknown> & { devices?: Device[]; faults?: number }
}

/** One request on the admin socket, logged with its answer. */
async function call(method: string, path: string, body?: unknown, quiet = false): Promise<Answer> {
  const payload = body == null ? '' : JSON.stringify(body)
  if (!quiet) console.log(`$ ${method} ${path}${payload !== '' ? ' ' + payload : ''}`)
  const answer = await new Promise<Answer>((resolve, reject) => {
    const req = http.request(
      {
        socketPath: args.adminSocket,
        method,
        path,
        headers: payload !== '' ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {},
      },
      (res) => {
        let text = ''
        res.setEncoding('utf8')
        res.on('data', (chunk: string) => (text += chunk))
        res.on('end', () => {
          let parsed: Answer['body'] = { text }
          try {
            parsed = JSON.parse(text) as Answer['body']
          } catch {}
          resolve({ status: res.statusCode ?? 0, body: parsed })
        })
      },
    )
    req.on('error', reject)
    req.end(payload)
  })
  if (!quiet) console.log(`  ${answer.status} ${JSON.stringify(answer.body)}`)
  return answer
}

interface Device {
  id: string
  localId?: string
  available?: boolean
  prep?: {
    state: string
    step?: string
    reason?: string
    recovery?: {
      usbAttempts?: number
      coreDeviceReset?: { state: string; devices: string[]; wedge?: string[]; lastResetAt?: string }
    }
  }
}

async function devices(quiet = false): Promise<Map<string, Device>> {
  const res = await call('GET', '/v1/devices', undefined, quiet)
  assert.equal(res.status, 200)
  const list = res.body.devices ?? []
  // The engine lists <udid>@<engine name>; --devices names the UDIDs.
  return new Map(list.map((d) => [d.localId ?? d.id, d]))
}

function brief(d: Device | undefined): string {
  if (d == null) return 'not listed'
  const r = d.prep?.recovery
  return `${d.prep?.state ?? 'no prep'}${d.prep?.reason != null ? ` (${d.prep.reason})` : ''} available=${d.available} usbAttempts=${r?.usbAttempts ?? 0} coreDeviceReset=${JSON.stringify(r?.coreDeviceReset ?? null)}`
}

/** Polls the listing every 2 s until done says so, for up to limit ms. */
async function poll(what: string, limit: number, done: (listed: Map<string, Device>) => boolean): Promise<Map<string, Device>> {
  const deadline = Date.now() + limit
  let last = ''
  for (;;) {
    const listed = await devices(true)
    const line = args.devices.map((id) => `${id}: ${brief(listed.get(id))}`).join('; ')
    if (line !== last) {
      say(line)
      last = line
    }
    if (done(listed)) {
      say(`${what}: observed`)
      return listed
    }
    if (Date.now() > deadline) throw new Error(`${what}: not observed within ${limit / 1000} s`)
    await new Promise((resolve) => setTimeout(resolve, 2000))
  }
}

function engineLines(): string {
  if (args.engineLog == null) return ''
  return readFileSync(args.engineLog).subarray(logStart).toString('utf8')
}

async function wedge(): Promise<void> {
  const [a, b] = args.devices
  say(`wedge phase on ${a} and ${b}`)
  const before = await devices()
  for (const id of args.devices) {
    const d = before.get(id)
    assert.ok(d != null, `${id} is not listed`)
    assert.equal(d.prep?.state, 'ready', `${id} is not ready: ${brief(d)}`)
    assert.equal(d.prep?.recovery?.coreDeviceReset, undefined, `${id} already lists a reset`)
  }
  for (const id of args.devices) {
    const armed = await call('POST', `/v1/devices/${id}/prepare/fault`, { count: 1 })
    assert.equal(armed.status, 200)
    assert.equal(armed.body.faults, 1)
    const retry = await call('POST', `/v1/devices/${id}/prepare`)
    assert.equal(retry.status, 200)
  }
  const secondFailure = Date.now()
  await poll('both failed on the injected destination fault, the machine wedged', 30_000, (listed) =>
    args.devices.every((id) => {
      const d = listed.get(id)
      const reset = d?.prep?.recovery?.coreDeviceReset
      return (
        d?.prep?.state === 'failed' &&
        (d.prep.reason ?? '').includes('(injected test fault)') &&
        (d.prep.recovery?.usbAttempts ?? 0) === 0 &&
        reset != null &&
        [a, b].every((w) => reset.wedge?.includes(w))
      )
    }),
  ).catch(async (err) => {
    // The reset may already have run and healed them: the log says so.
    if (!/CoreDevice looks wedged/.test(engineLines())) throw err
    say('the wedge was not caught in a listing before the reset ran; the engine log shows it')
    return new Map<string, Device>()
  })
  await call('GET', '/v1/devices')
  const healed = await poll('CoreDeviceService restarted and both ready again', 180_000 - (Date.now() - secondFailure), (listed) =>
    args.devices.every((id) => {
      const d = listed.get(id)
      return d?.prep?.state === 'ready' && d.prep.recovery?.coreDeviceReset == null
    }) && /devicectl answers again|CoreDevice reset failed/.test(engineLines()),
  )
  await call('GET', '/v1/devices')
  const log = engineLines()
  assert.match(log, /prepare: this machine's CoreDevice looks wedged: .*failed on their destination within 10m0s/)
  assert.match(log, /prepare: CoreDevice reset for .*: restarting CoreDeviceService/)
  assert.match(log, /prepare: CoreDevice reset: devicectl answers again after/)
  assert.doesNotMatch(log, /re-enumerating USB after/)
  for (const id of args.devices) assert.equal(healed.get(id)?.prep?.state, 'ready')
  say(`healed ${((Date.now() - secondFailure) / 1000).toFixed(1)} s after the second failure`)
}

let code = 0
try {
  if (args.phase === 'wedge') await wedge()
  say('PASS')
} catch (err) {
  code = 1
  say(`FAIL: ${err instanceof Error ? err.message : String(err)}`)
} finally {
  const lines = engineLines()
    .split('\n')
    .filter((l) => / prepare[ :]/.test(l))
  if (lines.length > 0) {
    console.log('\n--- engine prepare lines since the start ---')
    console.log(lines.join('\n'))
  }
}
process.exit(code)
