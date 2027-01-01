import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import net from 'node:net'
import { describe, it } from 'mocha'
import { Agent } from 'undici'
import { PUSH_TIMEOUTS } from '../master/push/endpoints.js'
import { allowSlowConnects, CONNECT_ATTEMPT_MS } from './slowConnect.js'

/**
 * A server that takes no connection for its first second: its queue of one is
 * filled, so the kernel drops what comes after and the client's system asks
 * again a second later, as on a full line.
 */
const SERVER = `
const http = require('node:http')
const server = http.createServer((req, res) => res.end('ok'))
server.listen({ port: 0, host: '0.0.0.0', backlog: 1 }, () => {
  require('node:fs').writeSync(1, server.address().port + '\\n')
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 900)
})`

async function slowly(): Promise<string> {
  const child = spawn(process.execPath, ['-e', SERVER], {
    stdio: ['ignore', 'pipe', 'inherit'],
  })
  const fillers: net.Socket[] = []
  const agent = new Agent({
    connect: {
      lookup: (_host, _options, done): void => {
        // The slow one, and one that fails at once, as an IPv6 address does
        // where the network has no route to it.
        done(null, [
          { address: '127.0.0.1', family: 4 },
          { address: '::1', family: 6 },
        ] as never)
      },
    },
  })
  try {
    const port = await new Promise<number>((resolve) =>
      child.stdout.once('data', (line: Buffer) => resolve(Number(line))),
    )
    for (let i = 0; i < 4; i++) {
      const filler = net.connect(port, '127.0.0.1')
      filler.on('error', () => undefined)
      fillers.push(filler)
    }
    await new Promise((resolve) => setTimeout(resolve, 100))
    const response = await fetch(`http://slow.test:${port}/`, {
      // @ts-expect-error undici's dispatcher option
      dispatcher: agent,
    })
    return await response.text()
  } finally {
    for (const filler of fillers) filler.destroy()
    child.kill('SIGKILL')
    await agent.destroy()
  }
}

describe('Slow connections', () => {
  it('a push has time for three addresses that do not answer before one that does', () => {
    assert(PUSH_TIMEOUTS.connect > 3 * CONNECT_ATTEMPT_MS)
    assert(PUSH_TIMEOUTS.answer > PUSH_TIMEOUTS.connect)
  })

  it('a server that takes a second to accept is reached; Node’s own 250 ms an address gives up on it', async function () {
    // Only Linux drops a connection's first packet for a full queue.
    if (process.platform !== 'linux') this.skip()
    const before = net.getDefaultAutoSelectFamilyAttemptTimeout()
    try {
      net.setDefaultAutoSelectFamilyAttemptTimeout(250)
      await assert.rejects(slowly(), /fetch failed/)
      allowSlowConnects()
      assert.equal(await slowly(), 'ok')
    } finally {
      net.setDefaultAutoSelectFamilyAttemptTimeout(before)
    }
  })
})
