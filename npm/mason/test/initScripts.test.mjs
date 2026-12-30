// extra.initScripts in the client: files made absolute and uploaded, what a
// lease request and leases.json hold, and the copy each lease keeps to
// attach its device again after a hub restart. A stand-in hub (or plain
// daemon) in this process answers over TCP and over a unix socket.

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import * as fs from 'node:fs'
import * as http from 'node:http'
import * as os from 'node:os'
import * as path from 'node:path'
import { after, before, beforeEach, test } from 'node:test'
import * as v8 from 'node:v8'
import * as vm from 'node:vm'

import './cloneRoot.mjs'
import { testClientBin } from './clientBin.mjs'
import { Mason, isMasonError, upload } from '../dist/esm/index.js'
import { loadLeases, recordLease } from '../dist/esm/leasefile.js'

// A unix socket's path has to be short, whatever $TMPDIR is.
const tmp = fs.realpathSync(fs.mkdtempSync('/tmp/init-scripts-'))
const work = path.join(tmp, 'work')
const packs = path.join(tmp, 'packs')
const env = { ...process.env }

/** @type {http.Server[]} */ let servers = []
let port = 0
const socketPath = path.join(tmp, 'hub.sock')

// --- the stand-in -------------------------------------------------------------

let asHub = true
/** Each request that is no read: `POST /v1/leases`, and its body. */
let sent = []
let leases = new Map()
let nextLease = 1
/** The end of the window the next leases get, from now, in ms. */
let windowMs = 3600_000
let attached = new Set()
let expired = new Set()
let blobs = new Map()
let uploading = 0
let mostUploading = 0
let puts = 0
let failPuts = false

const sha = (data) => createHash('sha256').update(data).digest('hex')

/** What stands for an init script's text in `sent`, which must hold none. */
const digest = (text) => `${text.length} ${sha(text)}`

/** Puts a digest in place of each init script's source, and returns body. */
function withDigests(body) {
  const scripts = body?.extra?.initScripts ?? body?.attach?.extra?.initScripts
  for (const s of Array.isArray(scripts) ? scripts : [])
    if (s?.source !== undefined) s.source = digest(s.source)
  return body
}

function handler(req, res) {
  const chunks = []
  req.on('data', (c) => chunks.push(c))
  req.on('end', () => {
    const route = decodeURIComponent(new URL(req.url, 'http://x').pathname)
    const data = Buffer.concat(chunks)
    const answer = (status, payload) => {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: status === 200, exitCode: 0, ...payload }))
    }
    const refuse = (status, code, message, details) =>
      answer(status, { error: { code, message, details } })
    const blob = /\/blobs\/([0-9a-f]+)$/.exec(route)?.[1]
    if (blob !== undefined) {
      if (req.method === 'HEAD') {
        res.writeHead(blobs.has(blob) ? 200 : 404)
        return res.end()
      }
      puts++
      uploading++
      mostUploading = Math.max(mostUploading, uploading)
      setTimeout(() => {
        uploading--
        if (failPuts) return refuse(400, 'USAGE', 'no room')
        blobs.set(blob, data.toString())
        answer(200, { complete: true })
      }, 30)
      return
    }
    const body = data.length > 0 ? withDigests(JSON.parse(data)) : undefined
    if (req.method !== 'GET')
      sent.push({ route: `${req.method} ${route}`, body })
    if (route === '/v1/status')
      return answer(200, {
        daemon: { name: 'hub', pid: 1, ...(asHub ? { hub: 'lab' } : {}) },
        devices: [],
      })
    if (route === '/v1/hub') return answer(200, { hub: { name: 'lab' } })
    const info = (id, extra) => ({
      device: { id, platform: 'web', attached: attached.has(id), ...extra },
    })
    const open = (id) => {
      const attachReused = attached.has(id)
      attached.add(id)
      return info(id, { attachReused })
    }
    if (route === '/v1/leases') {
      const lease = {
        id: `lease-${nextLease++}`,
        device: body.device,
        state: 'active',
        ttlSec: 600,
        expiresAt: new Date(Date.now() + windowMs).toISOString(),
      }
      leases.set(lease.id, lease)
      return answer(200, {
        lease,
        ...(body.attach ? open(lease.device) : info(lease.device)),
      })
    }
    const lease = leases.get(/^\/v1\/leases\/([^/]+)$/.exec(route)?.[1])
    if (lease) {
      if (req.method === 'DELETE') attached.delete(lease.device)
      return answer(200, { lease })
    }
    const [, id, action] = /^\/v1\/devices\/([^/]+)(.*)$/.exec(route) ?? []
    if (id === undefined) return refuse(404, 'USAGE', `no route for ${route}`)
    if (expired.has(req.headers['x-maestro-lease']))
      return refuse(409, 'LEASE_EXPIRED', 'gone')
    if (action === '/attach') {
      // As the hub's checkRemoteAttachTo does.
      if (asHub && body.flowDir && req.socket.remoteAddress)
        return refuse(403, 'FORBIDDEN', 'flowDir', { field: 'flowDir' })
      return answer(200, open(id))
    }
    if (action === '/detach') {
      attached.delete(id)
      return answer(200, {})
    }
    if (action.startsWith('/commands/') && !attached.has(id))
      return refuse(409, 'DEVICE_NOT_ATTACHED', 'detached')
    return answer(200, action === '' ? info(id) : { step: 'tapOn' })
  })
}

const tcp = () => Mason.connect({ hub: `127.0.0.1:${port}` })
const unix = () => Mason.connect({ hubSocket: true })
const local = () => Mason.connect({ url: `http://127.0.0.1:${port}` })

const attaches = () =>
  sent.filter((r) => r.route.endsWith('/attach')).map((r) => r.body)
const leaseBodies = () =>
  sent.filter((r) => r.route === 'POST /v1/leases').map((r) => r.body)
const packRuns = () => fs.readFileSync(packs, 'utf8').split('\n').length - 1

function restartHub() {
  attached.clear()
  blobs.clear()
  sent = []
}

const file = (rel, text) => {
  const p = path.join(work, rel)
  fs.mkdirSync(path.dirname(p), { recursive: true })
  fs.writeFileSync(p, text)
  return p
}

/** The text an uploaded script's ref names. */
const uploaded = (script) =>
  blobs.get(/sha256:([0-9a-f]+)\//.exec(script.file ?? script)?.[1])

let cwd
before(async () => {
  fs.mkdirSync(work)
  const real = testClientBin(tmp)
  const bin = path.join(tmp, 'counted')
  fs.writeFileSync(
    bin,
    `#!/bin/sh
[ "$1" != pack ] || echo pack >> '${packs}'
case "$1 $LEASE_FILE_UPDATE" in
"lease-file-update fails") echo 'no room' >&2; exit 1 ;;
"lease-file-update echoes") # as some versions do with no attach on file
  sent=$(cat)
  kept=$(printf %s "$sent" | '${real}' "$@") || exit 1
  [ "$kept" = null ] || { echo "$kept"; exit; }
  printf %s "$sent" | '${process.execPath}' -p 'JSON.stringify(JSON.parse(fs.readFileSync(0)).attach ?? null)'
  exit ;;
esac
exec '${real}' "$@"
`,
    { mode: 0o755 },
  )
  for (const k of ['MAESTRO_D_HUB', 'MAESTRO_D_TOKEN', 'MAESTRO_D_CA'])
    delete process.env[k]
  delete process.env.MASON_DEVICE
  process.env.MASON_CLI_BIN = bin
  servers = [http.createServer(handler), http.createServer(handler)]
  await new Promise((resolve) => servers[0].listen(0, '127.0.0.1', resolve))
  port = servers[0].address().port
  await new Promise((resolve) => servers[1].listen(socketPath, resolve))
  cwd = process.cwd()
  process.chdir(work)
})

let homes = 0
beforeEach(() => {
  const home = path.join(tmp, `home-${homes++}`)
  process.env.MASON_DAEMON_HOME = process.env.MAESTRO_D_HOME = home
  fs.mkdirSync(path.join(home, 'hub', 'run'), { recursive: true })
  fs.writeFileSync(
    path.join(home, 'hub', 'run', 'daemon.json'),
    JSON.stringify({ name: 'hub', pid: process.pid, hub: 'lab', socketPath }),
  )
  fs.writeFileSync(packs, '')
  asHub = true
  windowMs = 3600_000
  leases = new Map()
  attached = new Set()
  expired = new Set()
  blobs = new Map()
  sent = []
  mostUploading = puts = 0
  failPuts = false
  delete process.env.LEASE_FILE_UPDATE
})

after(async () => {
  process.chdir(cwd)
  for (const s of servers) {
    s.closeAllConnections()
    await new Promise((resolve) => s.close(resolve))
  }
  process.env = env
  fs.rmSync(tmp, { recursive: true, force: true })
})

// --- the heap -------------------------------------------------------------------

v8.setFlagsFromString('--expose-gc')
const collectGarbage = vm.runInNewContext('gc')

async function collect() {
  for (let i = 0; i < 5; i++) {
    await new Promise((resolve) => setTimeout(resolve, 5))
    collectGarbage()
  }
}

/**
 * A script text of `size` bytes with a mark of its own. The mark is kept as
 * bytes, which a heap snapshot does not show, so only a text shows it.
 */
class Text {
  constructor(size = 2 << 20) {
    this.mark = Buffer.from(randomBytes(12).toString('hex'))
    this.size = size
  }
  get source() {
    return Buffer.concat([
      this.mark,
      Buffer.alloc(this.size - this.mark.length, 59),
    ]).toString('latin1')
  }
  get digest() {
    return digest(this.source)
  }
}

/** Which of the texts the heap holds after a collection. */
async function held(...texts) {
  await collect()
  const chunks = []
  for await (const c of v8.getHeapSnapshot()) chunks.push(Buffer.from(c))
  const heap = Buffer.concat(chunks)
  return texts.map((t) => heap.includes(t.mark))
}

const withScripts = (...initScripts) => ({
  platform: 'web',
  extra: { initScripts },
})
const leftOut = (name) => ({
  platform: 'web',
  extra: { initScripts: [{ name, sourceLeftOut: true }] },
})
const attachOnFile = (dev) =>
  loadLeases().find((r) => r.id === dev.lease.id)?.attach
const withoutText = (err) => {
  assert.ok(isMasonError(err, 'USAGE'), err)
  assert.match(err.message, /"marker".*from the program that has them/)
  return true
}

// --- A9: files -------------------------------------------------------------------

test('a relative script file starts from flowDir, else from the working directory', async (t) => {
  file('a.js', 'from cwd')
  file('flows/a.js', 'from flowDir')
  const flows = path.join(work, 'flows')
  const scripts = [
    { name: 'object', file: 'a.js', allFrames: true },
    'a.js',
    { source: 'kept' },
    'blob:sha256:aa/b.js',
  ]
  const paths = (dir) => [
    { name: 'object', file: path.join(dir, 'a.js'), allFrames: true },
    path.join(dir, 'a.js'),
  ]
  const check = (cfg, dir, onHub) => {
    const got = cfg.extra.initScripts
    if (onHub) {
      const text = dir === work ? 'from cwd' : 'from flowDir'
      assert.deepEqual([got[0].name, got[0].allFrames], ['object', true])
      assert.deepEqual([uploaded(got[0]), uploaded(got[1])], [text, text])
    } else assert.deepEqual(got.slice(0, 2), paths(dir))
    assert.deepEqual(got.slice(2), [{ source: digest('kept') }, scripts[3]])
  }
  for (const [name, flowDir, dir] of [
    ['without flowDir', undefined, work],
    ['an absolute flowDir', flows, flows],
    ['a relative flowDir', 'flows', flows],
  ]) {
    const attach = {
      ...withScripts(...scripts),
      ...(flowDir === undefined ? {} : { flowDir }),
    }
    const given = structuredClone(attach)
    await t.test(`${name}, on a local daemon`, async () => {
      asHub = false
      sent = []
      attached.clear()
      const md = await local()
      await md.attach({ device: 'web-1', ...attach })
      check(attaches()[0], dir, false)
      assert.equal(puts, 0)
      await md.close()
    })
    for (const [where, connect] of [
      ['a unix socket', unix],
      ...(flowDir === undefined ? [['TCP', tcp]] : []),
    ]) {
      await t.test(`${name}, on a hub over ${where}`, async () => {
        asHub = true
        const md = await connect()
        for (const how of ['lease', 'attach', 'claim']) {
          restartHub()
          let dev
          if (how === 'lease') dev = await md.lease({ device: 'web-1', attach })
          else {
            dev = await md.lease({ device: 'web-1', attach: false })
            dev =
              how === 'claim'
                ? await md.claim(dev.lease.id, { attach })
                : await md.attach({ device: 'web-1', ...attach })
          }
          assert.equal(leaseBodies()[0].attach, undefined)
          assert.equal(attaches().length, 1, how)
          check(attaches()[0], dir, true)
          assert.equal(attaches()[0].flowDir, flowDir)
          const saved = attachOnFile(dev).extra.initScripts
          assert.deepEqual(saved.slice(0, 3), [
            ...paths(dir),
            { sourceLeftOut: true },
          ])
          await dev.release()
        }
        await md.close()
      })
    }
    assert.deepEqual(attach, given, "the caller's object changed")
  }
})

test('a flowDir is refused over TCP before anything is leased, uploaded or attached', async () => {
  file('a.js', 'x')
  const md = await tcp()
  const lease = await md.lease({ device: 'web-1', attach: false })
  sent = []
  for (const attach of [
    { flowDir: work },
    { flowDir: work, ...withScripts('a.js') },
    { flowDir: work, ...withScripts({ source: 'x' }) },
  ]) {
    for (const call of [
      () => md.lease({ device: 'web-2', attach }),
      () => md.claim(lease.lease.id, { attach }),
      () => md.attach({ device: 'web-1', ...attach }),
    ])
      await assert.rejects(
        call,
        (err) =>
          isMasonError(err, 'FORBIDDEN') &&
          err.details.field === 'flowDir' &&
          /working directory/.test(err.message),
      )
  }
  assert.deepEqual([sent, puts], [[], 0])
  await md.close()
})

test('an attach with a source follows the lease; refs go in its request', async () => {
  const md = await tcp()
  const refs = withScripts('blob:sha256:aa/b.js')
  await md.lease({ device: 'web-1', attach: refs })
  assert.deepEqual(leaseBodies()[0].attach, refs)
  assert.equal(attaches().length, 0)
  const text = withScripts({ name: 'marker', source: 'x' })
  await md.lease({ device: 'web-2', attach: text })
  assert.equal(leaseBodies()[1].attach, undefined)
  assert.equal(attaches()[0].extra.initScripts[0].source, digest('x'))
  await md.close()
})

test('the files of an attach take one pack, one upload a content and four at a time', async () => {
  const md = await tcp()
  const scripts = Array.from({ length: 9 }, (_, i) =>
    file(`many/${i}.js`, `script ${i}`),
  )
  const same = file('many/same.js', 'script 0')
  const appFile = file('app.apk', 'the app')
  const attach = { appFile, ...withScripts(...scripts, same, scripts[1]) }
  await md.lease({ device: 'web-1', attach })
  const [cfg] = attaches()
  assert.equal(
    blobs.get(/sha256:([0-9a-f]+)\//.exec(cfg.appFile)[1]),
    'the app',
  )
  assert.deepEqual(cfg.extra.initScripts.map(uploaded), [
    ...scripts.map((_, i) => `script ${i}`),
    'script 0',
    'script 1',
  ])
  assert.ok(cfg.extra.initScripts[9].endsWith('/same.js'))
  assert.deepEqual([packRuns(), puts, mostUploading], [1, 10, 4])
  // One that fails stops the rest, and gives the lease back.
  restartHub()
  puts = 0
  failPuts = true
  await assert.rejects(md.lease({ device: 'web-2', attach }), /no room/)
  assert.equal(puts, 4)
  assert.deepEqual(attaches(), [])
  assert.match(sent.at(-1).route, /^DELETE \/v1\/leases\//)
  await md.close()
})

test("a named pipe is refused, packed or put in a packed file's place", async () => {
  const md = await tcp()
  const pipe = path.join(work, 'pipe.js')
  execFileSync('mkfifo', [pipe])
  const refused = (err) =>
    isMasonError(err, 'USAGE') && /pipe\.js is not a file/.test(err.message)
  await assert.rejects(
    md.lease({ device: 'web-1', attach: withScripts(pipe) }),
    refused,
  )
  assert.equal(puts, 0)
  const unit = { sha256: 'a'.repeat(64), file: pipe, size: 5 }
  await assert.rejects(upload(md.transport, '/v1/devices/web-1', unit), refused)
  fs.rmSync(pipe)
  await md.close()
})

test('an upload that ends early closes its file', async (t) => {
  const md = await tcp()
  const { open } = fs.promises
  t.after(() => (fs.promises.open = open))
  const ctl = new AbortController()
  let handle
  fs.promises.open = async (...args) => {
    handle = await open(...args)
    setImmediate(() => ctl.abort())
    return handle
  }
  const size = 64 << 20
  const large = path.join(work, 'large.js')
  fs.writeFileSync(large, '')
  fs.truncateSync(large, size)
  const unit = { sha256: 'b'.repeat(64), file: large, size }
  await assert.rejects(
    upload(md.transport, '/v1/devices/web-1', unit, ctl.signal),
  )
  for (let i = 0; i < 100 && handle.fd !== -1; i++)
    await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(handle.fd, -1)
  await md.close()
})

// --- A11: attaching again ---------------------------------------------------------

test('every handle attaches again with the full text, which leases.json never holds', async (t) => {
  const warnings = []
  const warned = (w) => warnings.push(w)
  process.on('warning', warned)
  t.after(() => process.off('warning', warned))
  const text = new Text()
  const md = await tcp()
  const attach = () => withScripts({ name: 'marker', source: text.source })
  const dev = await md.lease({ device: 'web-1', attach: attach() })
  const second = await md.attach({ device: 'web-1' })
  const other = await tcp()
  const stranger = await other.attach({ device: 'web-1' })
  assert.deepEqual(attachOnFile(dev), leftOut('marker'))
  const size = fs.statSync(
    path.join(process.env.MAESTRO_D_HOME, 'leases.json'),
  ).size
  assert.ok(size < 2000, `leases.json has ${size} bytes`)
  for (const handle of [dev, second]) {
    restartHub()
    await handle.tapOn('x')
    assert.deepEqual(attaches(), [
      withScripts({ name: 'marker', source: text.digest }),
    ])
  }
  restartHub()
  await assert.rejects(stranger.tapOn('x'), withoutText)
  assert.deepEqual(attaches(), [])
  assert.deepEqual(warnings, [])
  await Promise.all([md.close(), other.close()])
})

for (const [name, open] of [
  [
    'attach()',
    async (md, lease, cfg) => await md.attach({ device: lease.device, ...cfg }),
  ],
  [
    'claim()',
    async (md, lease, cfg) => {
      // A machine with no record of the lease.
      fs.rmSync(path.join(process.env.MAESTRO_D_HOME, 'leases.json'))
      return await md.claim(lease.id, { attach: cfg })
    },
  ],
]) {
  test(`a handle keeps the text it gave a device found attached, with no attach on file: ${name}`, async () => {
    const owner = await tcp()
    const { lease } = await owner.lease({ device: 'web-1', attach: false })
    const text = new Text()
    // An earlier try opened the driver, and its answer was lost.
    attached.add('web-1')
    const md = name === 'claim()' ? await tcp() : owner
    const dev = await open(
      md,
      lease,
      withScripts({ name: 'marker', source: text.source }),
    )
    assert.equal(dev.info.attachReused, true)
    assert.deepEqual(attachOnFile(dev), leftOut('marker'))
    // A second handle's own scripts were never run.
    const second = await md.attach({
      device: 'web-1',
      ...withScripts({ name: 'marker', source: 'other' }),
    })
    for (const handle of [dev, second]) {
      restartHub()
      await handle.tapOn('x')
      assert.deepEqual(attaches(), [
        withScripts({ name: 'marker', source: text.digest }),
      ])
    }
    await Promise.all([owner.close(), md.close()])
  })
}

// What a handle that found the device attached attaches again with: the attach
// that was on file before its own call, else its own.
for (const open of ['attach()', 'claim()']) {
  for (const update of ['works', 'echoes', 'fails']) {
    for (const [state, onFile] of [
      ['no record', false],
      ['a record without an attach', false],
      ['a record with an attach', true],
    ]) {
      test(`the text of a handle's own scripts: ${open}, ${state}, a lease file update that ${update}`, async () => {
        const owner = await tcp()
        const { lease } = await owner.lease({ device: 'web-1', attach: false })
        if (state === 'no record')
          fs.rmSync(path.join(process.env.MAESTRO_D_HOME, 'leases.json'))
        // Another program's: its text is not known here.
        if (onFile)
          await recordLease(owner.leaseKey, lease, leftOut('marker'), false)
        attached.add('web-1')
        process.env.LEASE_FILE_UPDATE = update
        const attach = withScripts({ name: 'marker', source: 'own' })
        const md = open === 'claim()' ? await tcp() : owner
        const dev =
          open === 'claim()'
            ? await md.claim(lease.id, { attach })
            : await md.attach({ device: 'web-1', ...attach })
        assert.equal(dev.info.attachReused, true)
        restartHub()
        if (onFile) {
          await assert.rejects(dev.tapOn('x'), withoutText)
          assert.deepEqual(attaches(), [])
        } else {
          await dev.tapOn('x')
          assert.deepEqual(attaches(), [
            withScripts({ name: 'marker', source: digest('own') }),
          ])
        }
        await Promise.all([owner.close(), md.close()])
      })
    }
  }
}

test('the copies of ended leases go, though their handles are in use', async () => {
  const md = await tcp()
  const names = ['renewed', 'live', 'released', 'expired', 'ranOut', 'alsoOut']
  const texts = Object.fromEntries(names.map((n) => [n, new Text()]))
  const devs = {}
  for (const name of names) {
    windowMs = ['renewed', 'ranOut', 'alsoOut'].includes(name)
      ? -120_000
      : 3600_000
    devs[name] = await md.lease({
      device: name,
      attach: withScripts({ name: 'marker', source: texts[name].source }),
    })
    if (name === 'renewed')
      // The CLI renewed it: only the file knows.
      await recordLease(
        md.leaseKey,
        {
          ...devs[name].lease,
          expiresAt: new Date(Date.now() + 3600_000).toISOString(),
        },
        undefined,
        false,
      )
  }
  await devs.released.release()
  expired.add(devs.expired.lease.id)
  await assert.rejects(devs.expired.tapOn('x'), (err) =>
    isMasonError(err, 'LEASE_EXPIRED'),
  )
  windowMs = 3600_000
  await md.lease({ device: 'last' })
  assert.deepEqual(
    await held(...names.map((n) => texts[n])),
    names.map((n) => n === 'renewed' || n === 'live'),
  )
  restartHub()
  await assert.rejects(devs.ranOut.tapOn('x'), withoutText)
  assert.deepEqual(attaches(), [])
  await devs.renewed.tapOn('x')
  assert.equal(attaches()[0].extra.initScripts[0].source, texts.renewed.digest)
  await md.close()
})

test('the copy of a lease only attached under goes with its last handle', async () => {
  const owner = await tcp()
  await owner.lease({ device: 'web-1', attach: false })
  const md = await tcp()
  const text = new Text()
  const attach = () =>
    md.attach({
      device: 'web-1',
      ...withScripts({ name: 'marker', source: text.source }),
    })
  const handles = [await attach()]
  handles.push(await md.attach({ device: 'web-1' }))
  assert.deepEqual(await held(text), [true])
  handles.shift()
  assert.deepEqual(await held(text), [true])
  handles.shift()
  assert.deepEqual(await held(text), [false])
  await md.close()
  await owner.close()
})

for (const [name, first, second] of [
  ['one without a source replaces a source', true, false],
  ['one with a source replaces a source', true, true],
  ['one with a source replaces none', false, true],
]) {
  test(`all handles attach again with the last attach that opened the driver: ${name}`, async () => {
    const md = await tcp()
    const texts = [new Text(), new Text()]
    const attach = (i, has) =>
      has
        ? withScripts({ name: 'marker', source: texts[i].source })
        : { platform: 'web', appId: `app ${i}` }
    const expected = (i, has) =>
      has
        ? withScripts({ name: 'marker', source: texts[i].digest })
        : attach(i, has)
    const onFile = (i, has) => (has ? leftOut('marker') : attach(i, has))
    const old = await md.lease({ device: 'web-1', attach: attach(0, first) })
    // One that finds the device attached changes nothing.
    const reused = await md.attach({
      device: 'web-1',
      ...attach(1, second),
    })
    assert.deepEqual(attachOnFile(old), onFile(0, first))
    for (const dev of [old, reused]) {
      restartHub()
      await dev.tapOn('x')
      assert.deepEqual(attaches(), [expected(0, first)])
    }
    await old.detach()
    const next = await md.attach({ device: 'web-1', ...attach(1, second) })
    assert.deepEqual(attachOnFile(old), onFile(1, second))
    for (const dev of [old, reused, next]) {
      restartHub()
      await dev.tapOn('x')
      assert.deepEqual(attaches(), [expected(1, second)])
    }
    assert.deepEqual(await held(...texts), [false, second])
    await md.close()
  })
}

test('a handle of attach: false attaches nothing again', async () => {
  const md = await tcp()
  const dev = await md.lease({ device: 'web-1', attach: false })
  await assert.rejects(dev.tapOn('x'), (err) =>
    isMasonError(err, 'DEVICE_NOT_ATTACHED'),
  )
  assert.deepEqual(attaches(), [])
  await md.close()
})
