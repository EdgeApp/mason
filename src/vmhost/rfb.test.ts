import assert from 'node:assert/strict'
import { duplexPair, type Duplex } from 'node:stream'
import { describe, it } from 'mocha'
import { bridgeVncAuth, desEncryptBlock, vncResponse } from './rfb.js'

/** Reads exactly `n` bytes, leaving the rest for the next read. */
async function readN(stream: Duplex, n: number): Promise<Buffer> {
  let buffer = Buffer.alloc(0)
  return await new Promise<Buffer>((resolve, reject) => {
    const onEnd = (): void => {
      reject(new Error('closed'))
    }
    const onData = (chunk: Buffer): void => {
      buffer = Buffer.concat([buffer, chunk])
      if (buffer.length >= n) {
        stream.removeListener('data', onData)
        stream.removeListener('end', onEnd)
        stream.removeListener('close', onEnd)
        stream.pause()
        const rest = buffer.subarray(n)
        if (rest.length > 0) stream.unshift(rest)
        resolve(buffer.subarray(0, n))
      }
    }
    stream.on('data', onData)
    stream.once('error', reject)
    stream.once('end', onEnd)
    stream.once('close', onEnd)
    stream.resume()
  })
}

const closed = async (stream: Duplex): Promise<void> => {
  if (stream.destroyed) return
  await new Promise((resolve) => stream.once('close', resolve))
}

/** A VNC server's side, run by `script` against the bridge's socket. */
function server(
  password: string,
  script: (socket: Duplex) => Promise<void>,
): Connect {
  return async () => {
    const [mine, theirs] = duplexPair()
    script(mine).catch(() => mine.destroy())
    return { socket: theirs, password }
  }
}

/** A VM console that authenticates the bridge, then says ServerInit. */
type Connect = () => Promise<{ socket: Duplex; password: string }>

const honest = (password: string): Connect =>
  server(password, async (socket) => {
    socket.write('RFB 003.008\n')
    await readN(socket, 12)
    socket.write(Buffer.from([1, 2]))
    assert.deepEqual([...(await readN(socket, 1))], [2])
    const challenge = Buffer.alloc(16, 7)
    socket.write(challenge)
    const ok = (await readN(socket, 16)).equals(
      vncResponse(challenge, password),
    )
    // The result and ServerInit in one write: the bridge passes the rest on.
    socket.write(
      Buffer.concat([Buffer.from([0, 0, 0, ok ? 0 : 1]), Buffer.from('INIT')]),
    )
    socket.on('data', (chunk: Buffer) => socket.write(chunk))
    socket.resume()
  })

/** The client's side of the handshake up to its answer, which can carry more. */
async function authenticate(
  client: Duplex,
  password: string,
  after = Buffer.alloc(0),
): Promise<Buffer> {
  assert.equal((await readN(client, 12)).toString(), 'RFB 003.008\n')
  client.write('RFB 003.008\n')
  assert.deepEqual([...(await readN(client, 2))], [1, 2])
  client.write(Buffer.from([2]))
  const challenge = await readN(client, 16)
  client.write(Buffer.concat([vncResponse(challenge, password), after]))
  return await readN(client, 4)
}

describe('VNC authentication', () => {
  it('R1 encrypts a DES block as the standard does', () => {
    assert.equal(
      desEncryptBlock(
        Buffer.from('133457799bbcdff1', 'hex'),
        Buffer.from('0123456789abcdef', 'hex'),
      ).toString('hex'),
      '85e813540f0ab405',
    )
    assert.equal(
      desEncryptBlock(Buffer.alloc(8), Buffer.alloc(8)).toString('hex'),
      '8ca64de9c1b123a7',
    )
  })

  it('R2 answers a challenge as VNC does: the password cut or padded to 8 bytes, its bits reversed', () => {
    const challenge = Buffer.from('00112233445566778899aabbccddeeff', 'hex')
    // OpenSSL's legacy DES with the bit-reversed key gives this answer.
    assert.equal(
      vncResponse(challenge, 'secret').toString('hex'),
      'f19b50471f60f42298e5c0147db50e1e',
    )
    assert.deepEqual(
      vncResponse(challenge, 'password'),
      vncResponse(challenge, 'password and more'),
    )
    assert.notDeepEqual(
      vncResponse(challenge, 'secret'),
      vncResponse(challenge, 'secreT'),
    )
  })

  it("R3 joins an authenticated client to the server with the server's own password", async () => {
    const [client, far] = duplexPair()
    let connects = 0
    const bridged = bridgeVncAuth(far, 'client-pw', async () => {
      connects++
      return await honest('server1')()
    })
    // ClientInit rides with the answer; ServerInit with the server's result.
    assert.deepEqual(
      [...(await authenticate(client, 'client-pw', Buffer.from([1])))],
      [0, 0, 0, 0],
    )
    await bridged
    assert.equal((await readN(client, 4)).toString(), 'INIT')
    assert.deepEqual([...(await readN(client, 1))], [1])
    client.write('ping')
    assert.equal((await readN(client, 4)).toString(), 'ping')
    assert.equal(connects, 1)
    client.destroy()
  })

  it('R4 refuses a wrong password with its reason, and opens no server', async () => {
    const [client, far] = duplexPair()
    let connects = 0
    const bridged = bridgeVncAuth(far, 'client-pw', async () => {
      connects++
      return await honest('server1')()
    })
    assert.deepEqual(
      [...(await authenticate(client, 'guess')).values()],
      [0, 0, 0, 1],
    )
    const length = (await readN(client, 4)).readUInt32BE(0)
    assert.equal(
      (await readN(client, length)).toString(),
      'The password is wrong',
    )
    await assert.rejects(bridged, /wrong password/)
    assert.equal(connects, 0)
  })

  it('R5 refuses a client that speaks another version or skips VNC authentication', async () => {
    {
      const [client, far] = duplexPair()
      const bridged = bridgeVncAuth(far, 'pw', honest('pw'))
      await readN(client, 12)
      client.write('RFB 003.003\n')
      await assert.rejects(bridged, /speaks "RFB 003.003\\n"/)
      await closed(far)
    }
    {
      const [client, far] = duplexPair()
      const bridged = bridgeVncAuth(far, 'pw', honest('pw'))
      await readN(client, 12)
      client.write('RFB 003.007\n')
      await readN(client, 2)
      client.write(Buffer.from([1]))
      await assert.rejects(bridged, /did not choose VNC authentication/)
      await closed(far)
    }
    {
      const [client, far] = duplexPair()
      const bridged = bridgeVncAuth(far, 'pw', honest('pw'))
      await readN(client, 12)
      client.end('RFB')
      await assert.rejects(
        bridged,
        /The client closed during the VNC handshake/,
      )
    }
  })

  it('R6 closes the client when the server cannot be opened or will not authenticate', async () => {
    const cases: Array<[Connect, RegExp]> = [
      [
        async (): Promise<never> => {
          throw new Error('vncproxy failed')
        },
        /vncproxy failed/,
      ],
      [
        server('pw', async (socket) => {
          socket.write('HTTP/1.1 400\n')
        }),
        /The VM console speaks "HTTP\/1.1 400"/,
      ],
      [
        server('pw', async (socket) => {
          socket.write('RFB 003.008\n')
          await readN(socket, 12)
          const reason = Buffer.from('Too many connections')
          const length = Buffer.alloc(4)
          length.writeUInt32BE(reason.length)
          socket.write(Buffer.concat([Buffer.from([0]), length, reason]))
        }),
        /The VM console refused: Too many connections/,
      ],
      [
        server('pw', async (socket) => {
          socket.write('RFB 003.008\n')
          await readN(socket, 12)
          socket.write(Buffer.from([2, 1, 19]))
        }),
        /offers no VNC authentication \(1, 19\)/,
      ],
      [honest('the-real-one'), /refused its own password/],
      [
        server('pw', async (socket) => {
          socket.write('RFB 003.008\n')
          await readN(socket, 12)
          socket.end()
        }),
        /The VM console closed during the VNC handshake/,
      ],
    ]
    for (const [connect, message] of cases) {
      const [client, far] = duplexPair()
      const bridged = bridgeVncAuth(far, 'pw', async () => {
        const opened = await connect()
        // The bridge answers with the password it was given, not the server's.
        return { socket: opened.socket, password: 'pw' }
      })
      await authenticate(client, 'pw').catch(() => undefined)
      await assert.rejects(bridged, message)
      await closed(far)
    }
  })
})
