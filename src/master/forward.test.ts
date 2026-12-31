import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync } from 'node:fs'
import path from 'node:path'
import express from 'express'
import { describe, it } from 'mocha'
import type { Stream } from '../link/link.js'
import { asForwardRequest, Forwarder } from './forward.js'
import { holderHeaderGate } from './holdersApi.js'

const HOLDER = `hs_${'a'.repeat(26)}`

/** Collects what a forwarded request streams back. */
class Sink {
  text = ''
  aborted: string | undefined
  async write(chunk: Buffer): Promise<void> {
    this.text += chunk.toString()
    await Promise.resolve()
  }
  end(): void {}
  abort(reason: string): void {
    this.aborted = reason
  }
}

describe('A forwarded request’s holder session', () => {
  it('reaches the master’s own routes as X-Mason-Holder, and a malformed one is their 400', async () => {
    const app = express()
    app.use(holderHeaderGate)
    app.post('/api/v2/test-machines', (req, res) => {
      res.json({ holder: req.get('x-mason-holder') ?? null })
    })
    const forwarder = new Forwarder()
    await forwarder.listen(
      app,
      mkdtempSync(path.join(realpathSync(process.env.MASON_TEST_ROOT!), 'fw-')),
    )
    try {
      const send = async (
        extra: Record<string, unknown>,
      ): Promise<{ status: number; body: Record<string, unknown> }> => {
        const sink = new Sink()
        await forwarder.forward(
          {
            method: 'POST',
            path: '/api/v2/test-machines',
            authorization: 'Bearer k',
            ...extra,
          },
          sink as unknown as Stream,
        )
        assert.equal(sink.aborted, undefined)
        const [head, body] = sink.text.split('\n')
        return {
          status: (JSON.parse(head!) as { status: number }).status,
          body: JSON.parse(body!) as Record<string, unknown>,
        }
      }
      assert.deepEqual(await send({ holder: HOLDER }), {
        status: 200,
        body: { holder: HOLDER },
      })
      assert.deepEqual(await send({}), { status: 200, body: { holder: null } })
      const refused = await send({ holder: 'hs_BROKEN' })
      assert.equal(refused.status, 400)
      assert.equal(refused.body.code, 'USAGE')
    } finally {
      await forwarder.close()
    }
  })

  it('is refused when it could not be a header', () => {
    const request = { method: 'GET', path: '/api/v2/holders' }
    assert.equal(
      asForwardRequest({ ...request, holder: HOLDER }).holder,
      HOLDER,
    )
    assert.equal('holder' in asForwardRequest(request), false)
    for (const bad of [`${HOLDER}\r\nx: y`, 'h'.repeat(101), 7])
      assert.throws(
        () => asForwardRequest({ ...request, holder: bad }),
        /Invalid holder/,
      )
  })
})
