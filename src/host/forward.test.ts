import assert from 'node:assert/strict'
import type { Request } from 'express'
import { describe, it } from 'mocha'
import {
  isHostSessionRequest,
  isLogRead,
  isRunRead,
} from '../master/forward.js'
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

describe('the audit-log reads a host session may forward', () => {
  it('isLogRead matches a GET of the four /api/v2/logs routes, with or without a query, and nothing else', () => {
    for (const route of [
      'device-commands',
      'ssh-sessions',
      'system',
      'status',
    ]) {
      assert(isLogRead('GET', `/api/v2/logs/${route}`), route)
      assert(isLogRead('GET', `/api/v2/logs/${route}?limit=5&before=x`), route)
      assert(isHostSessionRequest('GET', `/api/v2/logs/${route}`), route)
      for (const method of ['POST', 'PUT', 'DELETE', 'HEAD'])
        assert(!isLogRead(method, `/api/v2/logs/${route}`), method)
      assert(!isHostSessionRequest('POST', `/api/v2/logs/${route}`), route)
    }
    for (const other of [
      '/api/v2/logs',
      '/api/v2/logs/',
      '/api/v2/logs/other',
      '/api/v2/logs/status/x',
      '/api/v2/logs/device-commands/1',
      '/api/v2/logsx/status',
      '/api/v2/runs/1/logs',
      '/api/v2/keys?/api/v2/logs/status',
    ])
      assert(!isLogRead('GET', other), other)
    // The run-log read is unchanged beside it.
    assert(isRunRead('GET', '/api/v2/runs/r1/logs'))
    assert(!isLogRead('GET', '/api/v2/runs/r1/logs'))
  })
})

describe('the branch list a host session may forward', () => {
  it('isRunRead matches a GET of a project’s branches, with or without a query, and nothing else', () => {
    for (const route of [
      '/api/v2/projects/fixture/branches',
      '/api/v2/projects/fixture/branches?app=com.example.alpha&workflow=build',
    ]) {
      assert(isRunRead('GET', route), route)
      assert(isHostSessionRequest('GET', route), route)
      for (const method of ['POST', 'PUT', 'DELETE'])
        assert(!isRunRead(method, route), `${method} ${route}`)
    }
    for (const other of [
      '/api/v2/projects/fixture',
      '/api/v2/projects/branches',
      '/api/v2/projects/fixture/branches/x',
      '/api/v2/projects/a/b/branches',
      '/api/v2/keys?/api/v2/projects/fixture/branches',
    ])
      assert(!isRunRead('GET', other), other)
  })
})
