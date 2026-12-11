import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { describe, it } from 'mocha'
import {
  canonicalRequest,
  hkdf,
  nodeKey,
  pairingMac,
  pairingProof,
  proofMatches,
  randomNonce,
  requestSignature,
  rootKey,
  signRequest,
} from './sign.js'

interface Vectors {
  hkdf: Array<{
    comment: string
    ikm: string
    salt: string
    info: string
    length: number
    okm: string
  }>
  pairing: {
    secret: string
    masterId: string
    masterNonce: string
    conditionerNonce: string
    pairingMac: string
    rootKey: string
    proof: string
  }
  nodeKeys: Array<{ keyId: string; key: string }>
  requests: Array<{
    keyId: string
    key: string
    method: string
    path: string
    time: string
    nonce: string
    body: string
    canonical: string
    signature: string
  }>
}

const vectors = JSON.parse(
  readFileSync(
    new URL('../../udm-conditioner/tests/vectors.json', import.meta.url),
    'utf8',
  ),
) as Vectors
const b = (text: string): Buffer => Buffer.from(text, 'base64url')

describe('conditioner signing', () => {
  it('matches the HKDF vectors', () => {
    for (const v of vectors.hkdf)
      assert.equal(
        hkdf(b(v.ikm), b(v.salt), b(v.info), v.length).toString('base64url'),
        v.okm,
        v.comment,
      )
  })

  it('matches the pairing MAC, root key and proof vectors', () => {
    const p = vectors.pairing
    const secret = b(p.secret)
    assert.equal(pairingMac(secret, p.masterId, p.masterNonce), p.pairingMac)
    const root = rootKey(secret, p.masterNonce, p.conditionerNonce)
    assert.equal(root.toString('base64url'), p.rootKey)
    assert.equal(pairingProof(root, p.masterNonce, p.conditionerNonce), p.proof)
    assert(proofMatches(p.proof, root, p.masterNonce, p.conditionerNonce))
    assert(!proofMatches(p.pairingMac, root, p.masterNonce, p.conditionerNonce))
    assert(!proofMatches('short', root, p.masterNonce, p.conditionerNonce))
    assert(!proofMatches(undefined, root, p.masterNonce, p.conditionerNonce))
  })

  it('matches the node key vectors', () => {
    const root = b(vectors.pairing.rootKey)
    for (const v of vectors.nodeKeys)
      assert.equal(nodeKey(root, v.keyId).toString('base64url'), v.key)
  })

  it('matches the request signature vectors', () => {
    for (const v of vectors.requests) {
      assert.equal(
        canonicalRequest(v.method, v.path, v.time, v.nonce, v.body),
        v.canonical,
      )
      assert.equal(
        requestSignature(b(v.key), v.method, v.path, v.time, v.nonce, v.body),
        v.signature,
      )
      assert.deepEqual(
        signRequest({
          key: b(v.key),
          keyId: v.keyId,
          method: v.method,
          path: v.path,
          body: Buffer.from(v.body),
          time: Number(v.time),
          nonce: v.nonce,
        }),
        {
          'X-Mason-Key': v.keyId,
          'X-Mason-Time': v.time,
          'X-Mason-Nonce': v.nonce,
          'X-Mason-Signature': v.signature,
        },
      )
    }
  })

  it('signs now with a fresh nonce by default', () => {
    const before = Date.now()
    const headers = signRequest({
      key: Buffer.alloc(32),
      keyId: 'master',
      method: 'GET',
      path: '/v1/shape',
    })
    const time = Number(headers['X-Mason-Time'])
    assert(time >= before && time <= Date.now())
    assert.match(headers['X-Mason-Nonce']!, /^[A-Za-z0-9_-]{22}$/)
    assert.notEqual(randomNonce(16), randomNonce(16))
    assert.equal(
      headers['X-Mason-Signature'],
      requestSignature(
        Buffer.alloc(32),
        'GET',
        '/v1/shape',
        headers['X-Mason-Time']!,
        headers['X-Mason-Nonce']!,
        '',
      ),
    )
  })
})
