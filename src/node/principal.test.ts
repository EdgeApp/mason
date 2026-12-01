import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { describe, it } from 'mocha'
import { signPrincipal, type Principal } from './principal.js'

describe('signPrincipal', () => {
  it('reproduces the Go verifier’s golden header', () => {
    const golden = JSON.parse(
      readFileSync('engine/pkg/masonengine/testdata/principal.json', 'utf8'),
    ) as { key: string; payload: Principal; header: string }
    assert.equal(
      signPrincipal(Buffer.from(golden.key, 'hex'), golden.payload),
      golden.header,
    )
    // The field order is the verifier's, whatever order the caller gives.
    const { exp, iat, node, perms, role, sub } = golden.payload
    assert.deepEqual(perms, ['testDevices.read', 'testDevices.lease'])
    assert.equal(
      signPrincipal(Buffer.from(golden.key, 'hex'), {
        exp,
        iat,
        node,
        perms,
        role,
        sub,
      }),
      golden.header,
    )
  })
})
