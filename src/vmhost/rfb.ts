import { randomBytes, timingSafeEqual } from 'node:crypto'
import type { Duplex } from 'node:stream'

/*
 * VNC authentication (RFB security type 2) answers a 16-byte challenge with
 * DES. Node's OpenSSL leaves DES to its legacy provider, so the cipher is
 * here, encryption only, as RFC 6143 §7.2.2 uses it.
 */

const PC1 = [
  57, 49, 41, 33, 25, 17, 9, 1, 58, 50, 42, 34, 26, 18, 10, 2, 59, 51, 43, 35,
  27, 19, 11, 3, 60, 52, 44, 36, 63, 55, 47, 39, 31, 23, 15, 7, 62, 54, 46, 38,
  30, 22, 14, 6, 61, 53, 45, 37, 29, 21, 13, 5, 28, 20, 12, 4,
]
const PC2 = [
  14, 17, 11, 24, 1, 5, 3, 28, 15, 6, 21, 10, 23, 19, 12, 4, 26, 8, 16, 7, 27,
  20, 13, 2, 41, 52, 31, 37, 47, 55, 30, 40, 51, 45, 33, 48, 44, 49, 39, 56, 34,
  53, 46, 42, 50, 36, 29, 32,
]
const SHIFTS = [1, 1, 2, 2, 2, 2, 2, 2, 1, 2, 2, 2, 2, 2, 2, 1]
const IP = [
  58, 50, 42, 34, 26, 18, 10, 2, 60, 52, 44, 36, 28, 20, 12, 4, 62, 54, 46, 38,
  30, 22, 14, 6, 64, 56, 48, 40, 32, 24, 16, 8, 57, 49, 41, 33, 25, 17, 9, 1,
  59, 51, 43, 35, 27, 19, 11, 3, 61, 53, 45, 37, 29, 21, 13, 5, 63, 55, 47, 39,
  31, 23, 15, 7,
]
const FP = [
  40, 8, 48, 16, 56, 24, 64, 32, 39, 7, 47, 15, 55, 23, 63, 31, 38, 6, 46, 14,
  54, 22, 62, 30, 37, 5, 45, 13, 53, 21, 61, 29, 36, 4, 44, 12, 52, 20, 60, 28,
  35, 3, 43, 11, 51, 19, 59, 27, 34, 2, 42, 10, 50, 18, 58, 26, 33, 1, 41, 9,
  49, 17, 57, 25,
]
const E = [
  32, 1, 2, 3, 4, 5, 4, 5, 6, 7, 8, 9, 8, 9, 10, 11, 12, 13, 12, 13, 14, 15, 16,
  17, 16, 17, 18, 19, 20, 21, 20, 21, 22, 23, 24, 25, 24, 25, 26, 27, 28, 29,
  28, 29, 30, 31, 32, 1,
]
const P = [
  16, 7, 20, 21, 29, 12, 28, 17, 1, 15, 23, 26, 5, 18, 31, 10, 2, 8, 24, 14, 32,
  27, 3, 9, 19, 13, 30, 6, 22, 11, 4, 25,
]
const S = [
  [
    14, 4, 13, 1, 2, 15, 11, 8, 3, 10, 6, 12, 5, 9, 0, 7, 0, 15, 7, 4, 14, 2,
    13, 1, 10, 6, 12, 11, 9, 5, 3, 8, 4, 1, 14, 8, 13, 6, 2, 11, 15, 12, 9, 7,
    3, 10, 5, 0, 15, 12, 8, 2, 4, 9, 1, 7, 5, 11, 3, 14, 10, 0, 6, 13,
  ],
  [
    15, 1, 8, 14, 6, 11, 3, 4, 9, 7, 2, 13, 12, 0, 5, 10, 3, 13, 4, 7, 15, 2, 8,
    14, 12, 0, 1, 10, 6, 9, 11, 5, 0, 14, 7, 11, 10, 4, 13, 1, 5, 8, 12, 6, 9,
    3, 2, 15, 13, 8, 10, 1, 3, 15, 4, 2, 11, 6, 7, 12, 0, 5, 14, 9,
  ],
  [
    10, 0, 9, 14, 6, 3, 15, 5, 1, 13, 12, 7, 11, 4, 2, 8, 13, 7, 0, 9, 3, 4, 6,
    10, 2, 8, 5, 14, 12, 11, 15, 1, 13, 6, 4, 9, 8, 15, 3, 0, 11, 1, 2, 12, 5,
    10, 14, 7, 1, 10, 13, 0, 6, 9, 8, 7, 4, 15, 14, 3, 11, 5, 2, 12,
  ],
  [
    7, 13, 14, 3, 0, 6, 9, 10, 1, 2, 8, 5, 11, 12, 4, 15, 13, 8, 11, 5, 6, 15,
    0, 3, 4, 7, 2, 12, 1, 10, 14, 9, 10, 6, 9, 0, 12, 11, 7, 13, 15, 1, 3, 14,
    5, 2, 8, 4, 3, 15, 0, 6, 10, 1, 13, 8, 9, 4, 5, 11, 12, 7, 2, 14,
  ],
  [
    2, 12, 4, 1, 7, 10, 11, 6, 8, 5, 3, 15, 13, 0, 14, 9, 14, 11, 2, 12, 4, 7,
    13, 1, 5, 0, 15, 10, 3, 9, 8, 6, 4, 2, 1, 11, 10, 13, 7, 8, 15, 9, 12, 5, 6,
    3, 0, 14, 11, 8, 12, 7, 1, 14, 2, 13, 6, 15, 0, 9, 10, 4, 5, 3,
  ],
  [
    12, 1, 10, 15, 9, 2, 6, 8, 0, 13, 3, 4, 14, 7, 5, 11, 10, 15, 4, 2, 7, 12,
    9, 5, 6, 1, 13, 14, 0, 11, 3, 8, 9, 14, 15, 5, 2, 8, 12, 3, 7, 0, 4, 10, 1,
    13, 11, 6, 4, 3, 2, 12, 9, 5, 15, 10, 11, 14, 1, 7, 6, 0, 8, 13,
  ],
  [
    4, 11, 2, 14, 15, 0, 8, 13, 3, 12, 9, 7, 5, 10, 6, 1, 13, 0, 11, 7, 4, 9, 1,
    10, 14, 3, 5, 12, 2, 15, 8, 6, 1, 4, 11, 13, 12, 3, 7, 14, 10, 15, 6, 8, 0,
    5, 9, 2, 6, 11, 13, 8, 1, 4, 10, 7, 9, 5, 0, 15, 14, 2, 3, 12,
  ],
  [
    13, 2, 8, 4, 6, 15, 11, 1, 10, 9, 3, 14, 5, 0, 12, 7, 1, 15, 13, 8, 10, 3,
    7, 4, 12, 5, 6, 11, 0, 14, 9, 2, 7, 11, 4, 1, 9, 12, 14, 2, 0, 6, 10, 13,
    15, 3, 5, 8, 2, 1, 14, 7, 4, 10, 8, 13, 15, 12, 9, 0, 3, 5, 6, 11,
  ],
]

/** Bit `n` (1-based, most significant first) of a big-endian bit array. */
const bitsOf = (bytes: Uint8Array): number[] => {
  const out: number[] = []
  for (const byte of bytes)
    for (let i = 7; i >= 0; i--) out.push((byte >> i) & 1)
  return out
}
const permute = (bits: number[], table: number[]): number[] =>
  table.map((n) => bits[n - 1]!)

/** DES-encrypts one 8-byte block with an 8-byte key (parity bits ignored). */
export function desEncryptBlock(key: Uint8Array, block: Uint8Array): Buffer {
  const keyBits = permute(bitsOf(key), PC1)
  let c = keyBits.slice(0, 28)
  let d = keyBits.slice(28)
  const subkeys: number[][] = []
  for (const shift of SHIFTS) {
    c = [...c.slice(shift), ...c.slice(0, shift)]
    d = [...d.slice(shift), ...d.slice(0, shift)]
    subkeys.push(permute([...c, ...d], PC2))
  }
  const bits = permute(bitsOf(block), IP)
  let l = bits.slice(0, 32)
  let r = bits.slice(32)
  for (const subkey of subkeys) {
    const x = permute(r, E).map((bit, i) => bit ^ subkey[i]!)
    const f: number[] = []
    for (let box = 0; box < 8; box++) {
      const six = x.slice(box * 6, box * 6 + 6)
      const row = (six[0]! << 1) | six[5]!
      const col = (six[1]! << 3) | (six[2]! << 2) | (six[3]! << 1) | six[4]!
      const value = S[box]![row * 16 + col]!
      for (let i = 3; i >= 0; i--) f.push((value >> i) & 1)
    }
    const next = permute(f, P).map((bit, i) => bit ^ l[i]!)
    l = r
    r = next
  }
  const out = permute([...r, ...l], FP)
  const bytes = Buffer.alloc(8)
  for (let i = 0; i < 64; i++)
    bytes[i >> 3] = bytes[i >> 3]! | (out[i]! << (7 - (i & 7)))
  return bytes
}

/** The key VNC authentication makes of a password: its first 8 bytes, each bit-reversed. */
function vncKey(password: string): Buffer {
  const key = Buffer.alloc(8)
  Buffer.from(password, 'latin1').copy(key, 0, 0, 8)
  for (let i = 0; i < 8; i++) {
    let b = key[i]!
    let r = 0
    for (let bit = 0; bit < 8; bit++) {
      r = (r << 1) | (b & 1)
      b >>= 1
    }
    key[i] = r
  }
  return key
}

/** A client's answer to a VNC authentication challenge. */
export function vncResponse(challenge: Uint8Array, password: string): Buffer {
  const key = vncKey(password)
  return Buffer.concat([
    desEncryptBlock(key, challenge.subarray(0, 8)),
    desEncryptBlock(key, challenge.subarray(8, 16)),
  ])
}

/** Reads exact byte counts from a stream; leftovers stay for the pipe. */
class Reader {
  private buffer = Buffer.alloc(0)
  private waiting?: {
    n: number
    resolve: (b: Buffer) => void
    reject: (e: Error) => void
  }
  private ended?: Error
  constructor(
    private readonly stream: Duplex,
    private readonly what: string,
  ) {
    stream.on('data', this.onData)
    stream.once('end', this.onEnd)
    stream.once('close', this.onEnd)
    stream.once('error', this.onError)
  }
  private readonly onData = (chunk: Buffer): void => {
    this.buffer = Buffer.concat([this.buffer, chunk])
    this.pump()
  }
  private readonly onEnd = (): void => {
    this.fail(new Error(`The ${this.what} closed during the VNC handshake`))
  }
  private readonly onError = (error: Error): void => {
    this.fail(error)
  }
  private fail(error: Error): void {
    this.ended ??= error
    const waiting = this.waiting
    this.waiting = undefined
    waiting?.reject(this.ended)
  }
  private pump(): void {
    const waiting = this.waiting
    if (waiting == null || this.buffer.length < waiting.n) return
    this.waiting = undefined
    const out = this.buffer.subarray(0, waiting.n)
    this.buffer = this.buffer.subarray(waiting.n)
    waiting.resolve(Buffer.from(out))
  }
  async read(n: number): Promise<Buffer> {
    return await new Promise<Buffer>((resolve, reject) => {
      this.waiting = { n, resolve, reject }
      if (this.ended != null && this.buffer.length < n) this.fail(this.ended)
      else this.pump()
    })
  }
  /** Stops reading and hands back what was read past the handshake. */
  release(): Buffer {
    this.stream.pause()
    this.stream.removeListener('data', this.onData)
    this.stream.removeListener('end', this.onEnd)
    this.stream.removeListener('close', this.onEnd)
    this.stream.removeListener('error', this.onError)
    return this.buffer
  }
}

const VERSION = Buffer.from('RFB 003.008\n')

/**
 * Speaks VNC authentication with `client` against `clientPassword`, then
 * opens the server (`connect`, which also gives that server's password) and
 * authenticates to it, and joins the two from ClientInit on. The client
 * keeps one password while the server's may be new for every connection,
 * as a Proxmox `vncproxy` port's is.
 */
export async function bridgeVncAuth(
  client: Duplex,
  clientPassword: string,
  connect: () => Promise<{ socket: Duplex; password: string }>,
): Promise<void> {
  const fromClient = new Reader(client, 'client')
  client.write(VERSION)
  const version = (await fromClient.read(12)).toString('latin1')
  if (!/^RFB 003\.00[78]\n$/.test(version)) {
    client.destroy()
    throw new Error(
      `The VNC client speaks ${JSON.stringify(version)}, not RFB 3.7 or 3.8`,
    )
  }
  client.write(Buffer.from([1, 2]))
  const chosen = (await fromClient.read(1))[0]
  if (chosen !== 2) {
    client.destroy()
    throw new Error('The VNC client did not choose VNC authentication')
  }
  const challenge = randomBytes(16)
  client.write(challenge)
  const answer = await fromClient.read(16)
  if (!timingSafeEqual(answer, vncResponse(challenge, clientPassword))) {
    const reason = Buffer.from('The password is wrong')
    const length = Buffer.alloc(4)
    length.writeUInt32BE(reason.length)
    client.end(Buffer.concat([Buffer.from([0, 0, 0, 1]), length, reason]))
    throw new Error('The VNC client gave a wrong password')
  }
  let server: { socket: Duplex; password: string }
  try {
    server = await connect()
  } catch (error) {
    client.destroy()
    throw error
  }
  const socket = server.socket
  const fromServer = new Reader(socket, 'VM console')
  try {
    const serverVersion = (await fromServer.read(12)).toString('latin1')
    if (!serverVersion.startsWith('RFB 003.'))
      throw new Error(`The VM console speaks ${JSON.stringify(serverVersion)}`)
    socket.write(VERSION)
    const count = (await fromServer.read(1))[0]!
    if (count === 0) {
      const length = (await fromServer.read(4)).readUInt32BE(0)
      throw new Error(
        `The VM console refused: ${(await fromServer.read(length)).toString()}`,
      )
    }
    const types = [...(await fromServer.read(count))]
    if (!types.includes(2))
      throw new Error(
        `The VM console offers no VNC authentication (${types.join(', ')})`,
      )
    socket.write(Buffer.from([2]))
    socket.write(vncResponse(await fromServer.read(16), server.password))
    const result = (await fromServer.read(4)).readUInt32BE(0)
    if (result !== 0) throw new Error('The VM console refused its own password')
  } catch (error) {
    socket.destroy()
    client.destroy()
    throw error
  }
  // Both sides are past security: the client hears the server's OK and the
  // rest (ClientInit onwards) passes through untouched.
  client.write(Buffer.from([0, 0, 0, 0]))
  const clientRest = fromClient.release()
  const serverRest = fromServer.release()
  if (serverRest.length > 0) client.write(serverRest)
  if (clientRest.length > 0) socket.write(clientRest)
  client.on('error', () => socket.destroy())
  socket.on('error', () => client.destroy())
  client.pipe(socket)
  socket.pipe(client)
  client.resume()
  socket.resume()
}
