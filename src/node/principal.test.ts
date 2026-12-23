import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { describe, it } from 'mocha'
import { isHolderId } from '../shared/api/holders.js'
import { clientLabel, signPrincipal, type Principal } from './principal.js'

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

describe('a holder session’s id', () => {
  it('is hs_ and 26 lowercase letters or digits, signed last as hid', () => {
    const id = 'hs_0123456789abcdefghijklmnop'
    assert.equal(isHolderId(id), true)
    for (const bad of [
      '',
      'hs_',
      id + 'x',
      id.slice(0, -1),
      id.toUpperCase(),
      ` ${id}`,
      `${id}\n`,
      `${id}, ${id}`,
    ])
      assert.equal(isHolderId(bad), false, JSON.stringify(bad))
    const principal: Principal = {
      sub: 'key:7',
      role: 'developer',
      perms: [],
      node: 'n',
      iat: 1,
      exp: 2,
      label: 'e1',
      hid: id,
    }
    const payload = (p: Principal): string =>
      Buffer.from(
        signPrincipal(Buffer.alloc(32), p).split('.')[1]!,
        'base64url',
      ).toString()
    assert(payload(principal).endsWith(`"exp":2,"label":"e1","hid":"${id}"}`))
    assert(!payload({ ...principal, hid: '' }).includes('hid'))
  })
})

describe('clientLabel', () => {
  it('cleans a label as the engine’s daemon.LeaseLabel does, on the shared table', () => {
    const table = JSON.parse(
      readFileSync('engine/pkg/masonengine/testdata/clientlabels.json', 'utf8'),
    ) as { labels: Array<{ in: string; out: string }> }
    assert(table.labels.length >= 10)
    for (const pair of table.labels)
      assert.equal(
        clientLabel(pair.in),
        pair.out === '' ? undefined : pair.out,
        JSON.stringify(pair.in),
      )
    assert.equal(clientLabel(undefined), undefined)
  })

  it('signs addr and label after the other fields, and leaves out empty ones', () => {
    const golden = JSON.parse(
      readFileSync('engine/pkg/masonengine/testdata/principal.json', 'utf8'),
    ) as { key: string; payload: Principal; header: string }
    const key = Buffer.from(golden.key, 'hex')
    const payloadOf = (header: string): Record<string, unknown> =>
      JSON.parse(
        Buffer.from(header.split('.')[1]!, 'base64url').toString(),
      ) as Record<string, unknown>
    const signed = signPrincipal(key, {
      ...golden.payload,
      label: 'e1',
      addr: '192.0.2.10',
    })
    assert.deepEqual(Object.keys(payloadOf(signed)), [
      'sub',
      'role',
      'perms',
      'node',
      'iat',
      'exp',
      'addr',
      'label',
    ])
    assert.equal(
      signPrincipal(key, { ...golden.payload, addr: '', label: '' }),
      golden.header,
    )
  })
})
