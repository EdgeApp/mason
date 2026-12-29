// A holder session's beats, from a thread of their own, so they go on while
// the script's own thread is blocked: by execFileSync of a test run, say, or
// at a breakpoint.

import { Worker } from 'node:worker_threads'

import { MasonError } from './errors.js'
import type { WireTarget } from './transport.js'

/** Milliseconds between the thread's looks at the clock. */
const LOOK_MS = 5000

/** What the thread is given. */
export interface BeatsData {
  target: WireTarget
  intervalMs: number
  /** Milliseconds a beat may take at most. */
  limitMs: number
  /** Milliseconds before each retry of a beat whose link dropped. */
  retryDelays: number[]
}

// The thread runs this text and no file, so it starts from the npm package,
// in either of its module formats, and from a script bundled into one file.
// It uses nothing but Node's own modules. It looks at the wall clock every
// few seconds, as a timer stands still while the computer sleeps, and beats
// at once when one is overdue or the clock was set back.
const THREAD = `
'use strict'
const { createHash, X509Certificate } = require('node:crypto')
const http = require('node:http')
const net = require('node:net')
const tls = require('node:tls')
const { parentPort, workerData } = require('node:worker_threads')
const { target, limitMs, lookMs, retryDelays } = workerData
const { secure, host, port, path, headers, pin, ca } = target
let { intervalMs } = workerData
let began = Date.now()

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const pinOf = (der) =>
  'sha256//' +
  createHash('sha256')
    .update(new X509Certificate(der).publicKey.export({ type: 'spki', format: 'der' }))
    .digest('base64')

function connect() {
  if (!secure) return net.connect({ host, port })
  return tls.connect({
    host,
    port,
    ...(net.isIP(host) ? {} : { servername: host }),
    ...(pin ? { rejectUnauthorized: false } : ca ? { ca } : {}),
  })
}

function post() {
  return new Promise((resolve, reject) => {
    const sock = connect()
    const limit = Math.min(limitMs, Math.max(1000, intervalMs / 2))
    const timer = setTimeout(() => sock.destroy(), limit)
    sock.once('close', () => {
      clearTimeout(timer)
      reject(new Error('closed'))
    })
    // Every one is heard: a dropped socket can fail twice, and an error nobody
    // hears ends the thread.
    sock.on('error', reject)
    sock.once(secure ? 'secureConnect' : 'connect', () => {
      try {
        // Nothing is sent, the key least of all, to a server without the pin.
        if (pin && pinOf(sock.getPeerCertificate().raw) !== pin) {
          sock.destroy()
          return
        }
        const req = http.request(
          {
            createConnection: () => sock,
            host,
            port,
            defaultPort: secure ? 443 : 80,
            method: 'POST',
            path,
            headers: { ...headers, 'Content-Type': 'application/json', 'Content-Length': 2 },
          },
          (res) => {
            const chunks = []
            res.on('data', (chunk) => chunks.push(chunk))
            res.on('error', reject)
            res.on('end', () => {
              resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') })
              sock.destroy()
            })
          },
        )
        req.on('error', reject)
        req.end('{}')
      } catch (err) {
        sock.destroy()
        reject(err)
      }
    })
  })
}

/** One beat; true once the master has ended the session. */
async function beat() {
  began = Date.now()
  for (const delay of [...retryDelays, undefined]) {
    const sent = Date.now()
    const res = await post().catch(() => undefined)
    if (res && res.status === 410) return true
    if (res && res.status >= 200 && res.status < 300) {
      began = sent
      try {
        const { intervalSec } = JSON.parse(res.body).holder
        if (Number.isFinite(intervalSec)) intervalMs = Math.max(1, intervalSec) * 1000
      } catch {}
      return false
    }
    // Any other refusal, and a link that stays down, wait for the next beat.
    if (delay === undefined || (res && ![502, 503, 504].includes(res.status))) return false
    await sleep(delay)
  }
}

async function run() {
  for (;;) {
    const left = began + intervalMs - Date.now()
    if (left > 0 && left <= intervalMs) await sleep(Math.min(left, lookMs))
    else if (await beat()) break
  }
  parentPort.postMessage('ended')
}
void run()
`

/**
 * Beat until `stop`, or until the master answers that the session has ended:
 * then `ended` is called, once this thread is free. The beating thread never
 * keeps the process running, and dies with it. A process that may start no
 * thread is UNSUPPORTED.
 */
export function startBeats(data: BeatsData, ended: () => void): () => void {
  // No option or preload of the script's is the thread's: a loader, say.
  const env = { ...process.env }
  delete env.NODE_OPTIONS
  let worker: Worker
  try {
    worker = new Worker(THREAD, {
      eval: true,
      execArgv: [],
      env,
      workerData: { ...data, lookMs: LOOK_MS },
    })
  } catch (err) {
    throw MasonError.of(
      'UNSUPPORTED',
      `a holder session beats from a worker thread, which this process may not start (${(err as Error).message}); allow it, or connect with holderSession: false`,
    )
  }
  worker.on('message', ended)
  // Without the thread the beats stop, and the master ends the session: the
  // next lease or test machine hears of it. It is no reason to end the script.
  worker.on('error', () => {})
  // After the listeners: one for messages takes the hold again.
  worker.unref()
  return () => void worker.terminate()
}
