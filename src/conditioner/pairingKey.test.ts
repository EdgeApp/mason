import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { describe, it } from 'mocha'
import { isConditionerKey, parseConditionerKey } from './pairingKey.js'

const vectors = JSON.parse(
  readFileSync(
    new URL('../../udm-conditioner/tests/vectors.json', import.meta.url),
    'utf8',
  ),
) as { pairing: { key: string; certHash: string; secret: string } }

describe('conditioner pairing key', () => {
  it('parses masonudm1:<certHash>.<secret>', () => {
    const { key, certHash, secret } = vectors.pairing
    assert.deepEqual(parseConditionerKey(key), { certHash, secret })
    assert.deepEqual(parseConditionerKey(`  ${key}\n`), { certHash, secret })
    assert(isConditionerKey(key))
    assert(isConditionerKey(' masonudm1:short'))
    assert(!isConditionerKey('mason1:abc'))
    assert(!isConditionerKey(7))
  })

  it('refuses a malformed key with the format', () => {
    const { certHash, secret } = vectors.pairing
    for (const bad of [
      undefined,
      42,
      '',
      `mason1:${certHash}.${secret}`,
      `masonudm1:${certHash}${secret}`,
      `masonudm1:${certHash}.${secret.slice(1)}`,
      `masonudm1:${certHash}.${secret}x`,
      `masonudm1:${certHash.replace(/^./, '+')}.${secret}`,
      `masonudm1:${certHash}.${secret}.extra`,
    ])
      assert.throws(
        () => parseConditionerKey(bad),
        /Expected a UDM conditioner pairing key like masonudm1:<certHash>\.<secret>/,
      )
  })
})
