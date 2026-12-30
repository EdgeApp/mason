import assert from 'node:assert/strict'
import { createECDH, generateKeyPairSync } from 'node:crypto'
import { describe, it } from 'mocha'
import {
  checkPushToken,
  decryptPush,
  FakePushService,
} from '../../test/fakePushService.js'
import { authorization, encryptMessage, TEXT_MAX } from './message.js'

describe('Push messages', () => {
  const browser = new FakePushService().subscribe()

  it('U14 encrypts RFC 8291’s own example, byte for byte', () => {
    // Section 5 and Appendix A.
    const sender = createECDH('prime256v1')
    sender.setPrivateKey(
      'yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw',
      'base64url',
    )
    assert.equal(
      sender.getPublicKey('base64url'),
      'BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8',
    )
    const body = encryptMessage(
      'When I grow up, I want to be a watermelon',
      {
        p256dh:
          'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
        auth: 'BTBZMqHH6r4Tts7J_aSIgg',
      },
      Buffer.from('DGv6ra1nlYgDCS1FRnbzlw', 'base64url'),
      sender,
    )
    assert.equal(
      body.toString('base64url'),
      'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27ml' +
        'mlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPT' +
        'pK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN',
    )
  })

  it('U14 has a new salt and a new key for each message', () => {
    const bodies = [1, 2, 3].map(() => encryptMessage('One text', browser.keys))
    assert.equal(
      new Set(bodies.map((body) => body.toString('hex', 0, 16))).size,
      3,
    )
    assert.equal(
      new Set(bodies.map((body) => body.toString('hex', 21, 86))).size,
      3,
    )
    for (const body of bodies)
      assert.equal(decryptPush(body, browser), 'One text')
  })

  it('U14 takes 3993 bytes and refuses 3994, counted in UTF-8', () => {
    assert.equal(TEXT_MAX, 3993)
    const fits = '’'.repeat(1331)
    const body = encryptMessage(fits, browser.keys)
    assert.equal(body.length, 4096)
    assert.equal(decryptPush(body, browser), fits)
    assert.throws(
      () => encryptMessage(fits + 'a', browser.keys),
      /at most 3993 bytes/,
    )
  })

  it('U14 refuses a point off the curve', () => {
    const point = Buffer.from(browser.keys.p256dh, 'base64url')
    point[64]! ^= 1
    assert.throws(() =>
      encryptMessage('One text', {
        ...browser.keys,
        p256dh: point.toString('base64url'),
      }),
    )
  })

  it('U14 signs a token for one origin that lasts at most 12 hours and names no master', () => {
    const { x, y, d } = generateKeyPairSync('ec', {
      namedCurve: 'P-256',
    }).privateKey.export({ format: 'jwk' })
    const publicKey = Buffer.concat([
      Buffer.from([4]),
      Buffer.from(x!, 'base64url'),
      Buffer.from(y!, 'base64url'),
    ]).toString('base64url')
    const now = Date.UTC(2026, 11, 2, 12)
    const origin = 'https://web.push.apple.com'
    const header = authorization(origin, { publicKey, privateKey: d! }, now)
    assert.deepEqual(checkPushToken(header, origin, now), {
      aud: origin,
      exp: (now + 12 * 60 * 60 * 1000) / 1000,
      sub: 'https://github.com/EdgeApp/mason',
      key: publicKey,
    })
    assert(!header.includes(d!))
    // The check itself tells another key's signature.
    const other = new FakePushService().subscribe().keys.p256dh
    assert.throws(
      () => checkPushToken(header.replace(publicKey, other), origin, now),
      /does not match/,
    )
  })
})
