import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import type { AddressInfo } from 'node:net'
import express, { type Request } from 'express'
import { describe, it } from 'mocha'
import { Link } from '../link/link.js'
import { memoryPair } from '../link/wire.js'
import {
  isHostSessionRequest,
  isLogRead,
  isRunRead,
} from '../master/forward.js'
import { forwardRoutes, sessionRequestProven } from './forward.js'
import type { HostRuntime } from './runtime.js'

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

describe('a call the master does not have, asked through a host', () => {
  it('U7 names the master’s version for a bare Not found, and leaves every other answer', async () => {
    const [a, b] = memoryPair()
    let answer = { status: 404, body: '{"error":"Not found"}' }
    const master = new Link(a, {
      localRole: 'master',
      peerRole: 'host',
      dialer: false,
      methods: {
        streams: {
          'api.forward': async (stream): Promise<void> => {
            const { status, body } = answer
            await stream.write(
              Buffer.from(
                JSON.stringify({ status, type: 'application/json' }) + '\n',
              ),
            )
            // The body comes in parts.
            await stream.write(Buffer.from(body.slice(0, 7)))
            await stream.write(Buffer.from(body.slice(7)))
            stream.end()
          },
        },
      },
    })
    const link = new Link(b, {
      localRole: 'host',
      peerRole: 'master',
      dialer: true,
      methods: {},
    })
    Object.assign(link, { peer: { fingerprint: 'm', version: '2.17.0' } })
    const app = express()
    app.use(
      forwardRoutes({
        options: { link: () => link },
        online: () => true,
      } as unknown as HostRuntime),
    )
    const server = app.listen(0, '127.0.0.1')
    await new Promise((resolve) => server.once('listening', resolve))
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v2/example`
    const ask = async (cli?: string): Promise<[number, string]> => {
      const reply = await fetch(url, {
        headers: {
          authorization: 'Bearer k',
          ...(cli == null ? {} : { 'x-mason-cli-version': cli }),
        },
      })
      return [reply.status, await reply.text()]
    }
    try {
      assert.deepEqual(await ask('2.18.0'), [
        404,
        '{"error":"Not found (this master runs Mason 2.17.0; mason is 2.18.0)"}',
      ])
      for (const cli of [undefined, 'not semver'])
        assert.deepEqual(await ask(cli), [404, '{"error":"Not found"}'])
      for (const other of [
        { status: 404, body: '{"error":"No run r1"}' },
        { status: 200, body: '{"error":"Not found"}' },
        { status: 200, body: '[1,2,3,4,5,6,7,8]' },
      ]) {
        answer = other
        assert.deepEqual(await ask('2.18.0'), [other.status, other.body])
      }
    } finally {
      server.close()
      link.close()
      master.close()
    }
  })
})

describe('a forwarded request’s holder session', () => {
  it('goes to the master with the request, and a malformed one is refused here', async () => {
    const sent: Array<Record<string, unknown>> = []
    const link = {
      closed: false,
      openStream: (
        _name: string,
        params: Record<string, unknown>,
      ): EventEmitter => {
        sent.push(params)
        const stream = Object.assign(new EventEmitter(), {
          end: (): void => undefined,
        })
        setImmediate(() => {
          const head = { status: 201, contentType: 'application/json' }
          stream.emit('data', Buffer.from(`${JSON.stringify(head)}\n{}`))
          stream.emit('end')
        })
        return stream
      },
    }
    const app = express()
    app.use(
      forwardRoutes({
        options: { link: () => link },
        online: () => true,
      } as unknown as HostRuntime),
    )
    const server = app.listen(0, '127.0.0.1')
    await new Promise((resolve) => server.once('listening', resolve))
    try {
      const create = async (holder?: string): Promise<globalThis.Response> =>
        await fetch(
          `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v2/test-machines`,
          {
            method: 'POST',
            headers: {
              Authorization: 'Bearer k',
              ...(holder == null ? {} : { 'X-Mason-Holder': holder }),
            },
            body: '{}',
          },
        )
      const holder = `hs_${'a'.repeat(26)}`
      assert.equal((await create(holder)).status, 201)
      assert.equal(sent[0]!.holder, holder)
      assert.equal((await create()).status, 201)
      assert.equal('holder' in sent[1]!, false)
      const refused = await create('hs_BROKEN')
      assert.equal(refused.status, 400)
      const body = (await refused.json()) as { error: string; code: string }
      assert.match(body.error, /^X-Mason-Holder is/)
      assert.equal(body.code, 'USAGE')
      assert.equal(sent.length, 2)
    } finally {
      server.closeAllConnections()
      server.close()
    }
  })
})
