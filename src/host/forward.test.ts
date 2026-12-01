import assert from 'node:assert/strict'
import type { Request } from 'express'
import { describe, it } from 'mocha'
import { sessionRequestProven } from './forward.js'

/** A request with these headers, as `req.get` reads them. */
const request = (headers: Record<string, string>): Request =>
  ({
    get: (name: string): string | undefined => headers[name.toLowerCase()],
  }) as unknown as Request

describe('a host session’s request proof', () => {
  const csrf = 'Z9pX2k4sQ0aTn1vB7cWm5yHj3uLr8eFd'
  const fromHost = { origin: 'https://host.example', host: 'host.example' }

  it('needs the host’s own origin and the session’s proof', () => {
    assert(sessionRequestProven(request(fromHost), csrf, csrf))
    assert(!sessionRequestProven(request(fromHost), csrf, 'x' + csrf))
    assert(!sessionRequestProven(request(fromHost), csrf, undefined))
    assert(!sessionRequestProven(request(fromHost), csrf, 42))
    assert(
      !sessionRequestProven(
        request({ ...fromHost, origin: 'https://elsewhere.example' }),
        csrf,
        csrf,
      ),
    )
    assert(!sessionRequestProven(request({ host: 'host.example' }), csrf, csrf))
    assert(
      !sessionRequestProven(
        request({ ...fromHost, origin: 'not a url' }),
        csrf,
        csrf,
      ),
    )
  })

  it('refuses a proof as long in characters but not in bytes, without throwing', () => {
    const wide = 'é' + csrf.slice(1)
    assert.equal(wide.length, csrf.length)
    assert.notEqual(Buffer.byteLength(wide), Buffer.byteLength(csrf))
    assert.equal(sessionRequestProven(request(fromHost), csrf, wide), false)
  })
})
