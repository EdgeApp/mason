import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { createServer } from 'node:https'
import { createServer as createNetServer, type AddressInfo } from 'node:net'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { after, before, describe, it } from 'mocha'
import { fetch } from 'undici'
import { certificateHash, createCertificate } from '../node/certificate.js'
import {
  conditionerAgent,
  conditionerCall,
  conditionerRequest,
  conditionerUrl,
  ConditionerError,
  pairConditioner,
} from './client.js'
import {
  nodeKey,
  pairingMac,
  pairingProof,
  randomNonce,
  requestSignature,
  rootKey,
} from './sign.js'

const packageDir = fileURLToPath(
  new URL('../../udm-conditioner', import.meta.url),
)
const good = createCertificate(['127.0.0.1'])
const other = createCertificate(['127.0.0.1'])
const goodHash = certificateHash(good.cert)
const secret = randomNonce(32)
const key = `masonudm1:${goodHash}.${secret}`

type Mode = 'pair' | 'refuse' | 'badProof' | 'noNonce' | 'text'

/** A conditioner stand-in: pairs as the Python service does and checks signatures. */
async function fakeConditioner(): Promise<{
  address: string
  mode: { value: Mode }
  requests: number
  applicationBytes: () => number
  root: () => Buffer | undefined
  close: () => void
}> {
  const mode = { value: 'pair' as Mode }
  let root: Buffer | undefined
  let applicationBytes = 0
  const state = { requests: 0 }
  const server = createServer(
    { cert: good.cert, key: good.key },
    (req: IncomingMessage, res: ServerResponse) => {
      state.requests++
      const chunks: Buffer[] = []
      req.on('data', (c: Buffer) => chunks.push(c))
      req.on('end', () => {
        const raw = Buffer.concat(chunks)
        const reply = (status: number, body: unknown): void => {
          res.writeHead(status, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify(body))
        }
        if (req.url === '/v1/pair') {
          const { masterId, masterNonce } = JSON.parse(raw.toString()) as {
            masterId: string
            masterNonce: string
          }
          const s = Buffer.from(secret, 'base64url')
          if (
            mode.value === 'refuse' ||
            req.headers['x-mason-pairing'] !==
              pairingMac(s, masterId, masterNonce)
          )
            return reply(401, {
              ok: false,
              error: 'Pairing MAC does not match',
            })
          if (mode.value === 'text') {
            res.writeHead(200)
            return res.end('not json')
          }
          const conditionerNonce = randomNonce(32)
          root = rootKey(s, masterNonce, conditionerNonce)
          return reply(200, {
            ok: true,
            conditionerNonce:
              mode.value === 'noNonce' ? undefined : conditionerNonce,
            proof:
              mode.value === 'badProof'
                ? pairingProof(Buffer.alloc(32), masterNonce, conditionerNonce)
                : pairingProof(root, masterNonce, conditionerNonce),
            ...(mode.value === 'badProof'
              ? {}
              : { version: '2.0.0', interfaces: [{ name: 'br5' }] }),
          })
        }
        const h = req.headers
        const keyId = String(h['x-mason-key'])
        const signingKey =
          root == null
            ? undefined
            : keyId === 'master'
              ? root
              : nodeKey(root, keyId)
        if (
          signingKey == null ||
          h['x-mason-signature'] !==
            requestSignature(
              signingKey,
              req.method!,
              req.url!,
              String(h['x-mason-time']),
              String(h['x-mason-nonce']),
              raw,
            )
        )
          return reply(401, { ok: false, error: 'Signature does not match' })
        if (req.url === '/v1/text') {
          res.writeHead(200)
          return res.end('plain')
        }
        reply(200, {
          keyId,
          body: raw.toString(),
          type: h['content-type'] ?? null,
        })
      })
    },
  ).listen(0, '127.0.0.1')
  await once(server, 'listening')
  server.on('secureConnection', (socket) =>
    socket.on('data', (chunk: Buffer) => (applicationBytes += chunk.length)),
  )
  return {
    address: `127.0.0.1:${(server.address() as AddressInfo).port}`,
    mode,
    get requests(): number {
      return state.requests
    },
    applicationBytes: () => applicationBytes,
    root: () => root,
    close: () => server.close(),
  }
}

describe('conditioner client', () => {
  let fake: Awaited<ReturnType<typeof fakeConditioner>>
  before(async () => (fake = await fakeConditioner()))
  after(() => fake.close())

  it('refuses a pin mismatch before any request byte is written', async () => {
    assert.equal(conditionerAgent(goodHash), conditionerAgent(goodHash))
    const bytes = fake.applicationBytes()
    const requests = fake.requests
    await assert.rejects(
      conditionerRequest({
        address: fake.address,
        certHash: certificateHash(other.cert),
        method: 'GET',
        path: '/v1/health',
      }),
      (error: Error) => {
        assert.match(
          String((error.cause as Error | undefined)?.message ?? error.message),
          /does not match the pairing key/,
        )
        return true
      },
    )
    assert.equal(fake.applicationBytes(), bytes)
    assert.equal(fake.requests, requests)
    await assert.rejects(
      conditionerRequest({
        address: '127.0.0.1:1',
        certHash: goodHash,
        method: 'GET',
        path: '/v1/health',
      }),
      /fetch failed/,
    )
  })

  it('pairs on a matching pin and verifies the proof', async () => {
    fake.mode.value = 'refuse'
    await assert.rejects(
      pairConditioner({ address: fake.address, key, masterId: 'm' }),
      (error: ConditionerError) =>
        error.status === 401 &&
        /refused to pair: Pairing MAC does not match/.test(error.message),
    )
    fake.mode.value = 'text'
    await assert.rejects(
      pairConditioner({ address: fake.address, key, masterId: 'm' }),
      /no conditionerNonce/,
    )
    fake.mode.value = 'noNonce'
    await assert.rejects(
      pairConditioner({ address: fake.address, key, masterId: 'm' }),
      /no conditionerNonce/,
    )
    fake.mode.value = 'badProof'
    await assert.rejects(
      pairConditioner({ address: fake.address, key, masterId: 'm' }),
      /pairing proof does not match/,
    )
    await assert.rejects(
      pairConditioner({
        address: fake.address,
        key: 'mason1:x',
        masterId: 'm',
      }),
      /Expected a UDM conditioner pairing key/,
    )
    fake.mode.value = 'pair'
    const paired = await pairConditioner({
      address: fake.address,
      key,
      masterId: 'master-x',
    })
    assert.equal(paired.certHash, goodHash)
    assert.deepEqual(paired.rootKey, fake.root())
    assert.equal(paired.version, '2.0.0')
    assert.deepEqual(paired.interfaces, [{ name: 'br5' }])
  })

  it('reports a refused pairing without an error body by its status', async () => {
    const server = createServer(
      { cert: good.cert, key: good.key },
      (_q, res) => {
        res.writeHead(503)
        res.end()
      },
    ).listen(0, '127.0.0.1')
    await once(server, 'listening')
    try {
      await assert.rejects(
        pairConditioner({
          address: `127.0.0.1:${(server.address() as AddressInfo).port}`,
          key,
          masterId: 'm',
        }),
        (error: ConditionerError) =>
          error.status === 503 &&
          /refused to pair: HTTP 503/.test(error.message),
      )
    } finally {
      server.close()
    }
  })

  it('signs requests with the master key or a node key', async () => {
    const root = fake.root()!
    const base = { address: fake.address, certHash: goodHash }
    const r = await conditionerRequest({
      ...base,
      method: 'POST',
      path: '/v1/shape?x=1',
      body: { shapes: [] },
      key: root,
    })
    assert.equal(r.status, 200)
    assert.deepEqual(r.body, {
      keyId: 'master',
      body: '{"shapes":[]}',
      type: 'application/json',
    })
    assert.equal(r.sent['X-Mason-Key'], 'master')
    const replayed = await conditionerRequest({
      ...base,
      method: 'POST',
      path: '/v1/shape?x=1',
      body: '{"shapes":[]}',
      headers: r.sent,
    })
    assert.equal(replayed.status, 200) // the stand-in keeps no nonces
    assert.deepEqual(
      await conditionerCall({
        ...base,
        method: 'GET',
        path: '/v1/shape',
        key: nodeKey(root, 'node-a'),
        keyId: 'node-a',
      }),
      { keyId: 'node-a', body: '', type: null },
    )
    assert.equal(
      await conditionerCall({
        ...base,
        method: 'GET',
        path: '/v1/text',
        key: root,
      }),
      'plain',
    )
    await assert.rejects(
      conditionerCall({ ...base, method: 'GET', path: '/v1/shape' }),
      (error: ConditionerError) =>
        error.status === 401 &&
        error.message === 'GET /v1/shape: Signature does not match',
    )
    await assert.rejects(
      conditionerCall({
        ...base,
        method: 'GET',
        path: '/v1/shape',
        key: nodeKey(root, 'node-a'),
        keyId: 'node-b',
      }),
      /Signature does not match/,
    )
  })

  it('abandons a connect that does not finish within the timeout', async () => {
    // A TCP listener that never answers the TLS handshake.
    const silent = createNetServer(() => {})
    silent.listen(0, '127.0.0.1')
    await once(silent, 'listening')
    const port = (silent.address() as AddressInfo).port
    try {
      await assert.rejects(
        fetch(`https://127.0.0.1:${port}/v1/health`, {
          dispatcher: conditionerAgent(goodHash, 50),
        }),
        (error: Error) =>
          /Timed out connecting to the conditioner at 127\.0\.0\.1:\d+/.test(
            String((error.cause as Error)?.message),
          ),
      )
    } finally {
      silent.close()
    }
  })

  it('builds URLs from host:port only', () => {
    assert.equal(
      conditionerUrl('10.10.7.1:10443', '/v1/health'),
      'https://10.10.7.1:10443/v1/health',
    )
    assert.equal(
      conditionerUrl('[::1]:10443', '/v1/x'),
      'https://[::1]:10443/v1/x',
    )
    assert.throws(() => conditionerUrl('h:1/path', '/v1/x'), /host:port/)
    assert.throws(() => conditionerUrl('u@h:1', '/v1/x'), /host:port/)
  })
})

const python =
  spawnSync('python3', ['-c', 'import sys; assert sys.version_info >= (3, 9)'])
    .status === 0

describe('conditioner client against the Python service', function () {
  this.timeout(30_000)
  let dir: string
  let service: ReturnType<typeof spawn>
  let serviceKey: string
  let address: string

  before(async function () {
    if (!python) this.skip()
    dir = mkdtempSync(path.join(process.env.MASON_TEST_ROOT!, 'udm-'))
    writeFileSync(path.join(dir, 'cert.pem'), good.cert)
    writeFileSync(path.join(dir, 'key.pem'), good.key)
    service = spawn(
      'python3',
      [
        '-m',
        'tests.serve_fake',
        path.join(dir, 'cert.pem'),
        path.join(dir, 'key.pem'),
        path.join(dir, 'state'),
      ],
      {
        cwd: packageDir,
        env: { ...process.env, PYTHONPATH: `${packageDir}/src:${packageDir}` },
        stdio: ['pipe', 'pipe', 'inherit'],
      },
    )
    const lines = createInterface({ input: service.stdout! })[
      Symbol.asyncIterator
    ]()
    serviceKey = String((await lines.next()).value)
    address = `127.0.0.1:${String((await lines.next()).value)}`
  })

  after(() => {
    service?.stdin?.end()
    if (dir != null) rmSync(dir, { recursive: true, force: true })
  })

  it('pairs, and a signed GET /v1/shape gets 200', async () => {
    assert.match(serviceKey, /^masonudm1:[\w-]{43}\.[\w-]{43}$/)
    assert(serviceKey.startsWith(`masonudm1:${goodHash}.`))
    const paired = await pairConditioner({
      address,
      key: serviceKey,
      masterId: 'master-ts',
    })
    assert.equal(paired.interfaces.length, 1)
    const base = { address, certHash: paired.certHash }
    assert.equal(
      (await conditionerRequest({ ...base, method: 'GET', path: '/v1/shape' }))
        .status,
      401,
    )
    const r = await conditionerRequest({
      ...base,
      method: 'GET',
      path: '/v1/shape',
      key: paired.rootKey,
    })
    assert.deepEqual([r.status, r.body], [200, { shapes: [] }])
    const again = await conditionerRequest({
      ...base,
      method: 'GET',
      path: '/v1/shape',
      headers: r.sent,
    })
    assert.equal(again.status, 401)
    await conditionerCall({
      ...base,
      method: 'PUT',
      path: '/v1/keys',
      body: { keyIds: ['node-a'] },
      key: paired.rootKey,
    })
    const shaped = (await conditionerCall({
      ...base,
      method: 'POST',
      path: '/v1/shape',
      body: { merge: true, shapes: [{ ip: '192.0.2.10', latencyMs: 50 }] },
      key: nodeKey(paired.rootKey, 'node-a'),
      keyId: 'node-a',
    })) as { applied: Array<{ ip: string }> }
    assert.deepEqual(
      shaped.applied.map((a) => a.ip),
      ['192.0.2.10'],
    )
    await assert.rejects(
      pairConditioner({ address, key: serviceKey, masterId: 'again' }),
      (error: ConditionerError) => error.status === 409,
    )
  })
})
