import assert from 'node:assert/strict'
import { describe, it } from 'mocha'
import { asEndpoint, ENDPOINT_MAX } from './endpoints.js'

describe('Push service addresses', () => {
  const refused = (value: unknown, why: RegExp): void => {
    assert.throws(
      () => asEndpoint(value),
      (error: Error) => {
        assert.match(error.message, why)
        // The path is what gives the right to send: no error repeats it.
        assert(!error.message.includes('secret-path'), error.message)
        return true
      },
      String(value).slice(0, 80),
    )
  }

  it('U13 takes every browser’s own push service, as the browser gave the address', () => {
    for (const endpoint of [
      'https://fcm.googleapis.com/fcm/send/abc:DEF_-',
      'https://updates.push.services.mozilla.com/wpush/v2/gAAAA',
      'https://web.push.apple.com/QGw-x',
      'https://a.b.push.apple.com/x',
      'https://wns2-by3p.notify.windows.com/w/?token=BQY%2f%3d',
    ])
      assert.equal(asEndpoint(endpoint), endpoint)
    const longest = 'https://fcm.googleapis.com/'.padEnd(ENDPOINT_MAX, 'a')
    assert.equal(asEndpoint(longest), longest)
    refused(longest + 'a', /at most 2048 characters/)
  })

  it('U13 refuses another scheme, a port, a user, a fragment and an address spelled another way', () => {
    for (const value of [
      'http://fcm.googleapis.com/secret-path',
      'https://fcm.googleapis.com:443/secret-path',
      'https://user@fcm.googleapis.com/secret-path',
      'https://user:pass@fcm.googleapis.com/secret-path',
      'https://fcm.googleapis.com@evil.example/secret-path',
      'https://fcm.googleapis.com\\@evil.example/secret-path',
      'https://fcm.googleapis.com/secret-path#part',
      'https://fcm.googleapis.com/secret-path#',
      'https://FCM.googleapis.com/secret-path',
      ' https://fcm.googleapis.com/secret-path',
      'https://fcm.googleapis.com/secret-path\n',
      'https://fcm.googleapis.com/secret path',
      'https:fcm.googleapis.com/secret-path',
      'https://fcm.googleapis.com',
      'secret-path',
      '',
    ])
      refused(value, /^A push address is a plain https:\/\/ address$/)
    refused('https://fcm.googleapis.com:8443/secret-path', /names no port/)
    refused('https://web.push.apple.com:8443/secret-path', /names no port/)
    for (const value of [undefined, null, 5, {}, ['https://x']])
      refused(value, /is text of at most/)
  })

  it('U13 refuses every other host, naming the host alone', () => {
    for (const host of [
      '127.0.0.1',
      '169.254.169.254',
      '10.0.0.5',
      '[::1]',
      'localhost',
      'fcm.googleapis.com.evil.example',
      'evilfcm.googleapis.com',
      'x.fcm.googleapis.com',
      'fcm.googleapis.com.',
      'evilpush.apple.com',
      'push.apple.com',
      '.push.apple.com',
      'a..push.apple.com',
      'web.push.apple.com.',
      'push.apple.com.evil.example',
      'notify.windows.com',
      'evilnotify.windows.com',
    ])
      assert.throws(
        () => asEndpoint(`https://${host}/secret-path`),
        {
          message: `Mason does not know this browser's push service (${host})`,
        },
        host,
      )
    // Another way to write 127.0.0.1 is not even spelled as its own address.
    refused('https://2130706433/secret-path', /plain https/)
  })

  it('U13 takes a test’s own service by its whole origin, and nothing else with it', () => {
    const options = { services: ['https://127.0.0.1:4433'] }
    const endpoint = 'https://127.0.0.1:4433/send/1'
    assert.equal(asEndpoint(endpoint, options), endpoint)
    for (const other of [
      'https://127.0.0.1/send/1',
      'https://127.0.0.1:4434/send/1',
      'http://127.0.0.1:4433/send/1',
      'https://u@127.0.0.1:4433/send/1',
    ])
      assert.throws(() => asEndpoint(other, options))
    assert.throws(() => asEndpoint(endpoint), /does not know/)
  })
})
