import { connect, createServer, type AddressInfo, type Socket } from 'node:net'

/**
 * The way to a machine that is deleted once it has answered: a proxy to
 * `port` that passes every byte on but, when a client closes its side, never
 * closes its own.
 */
export class SilentPeer {
  port = 0
  private readonly sockets = new Set<Socket>()
  private readonly releases: Array<Promise<void>> = []
  private readonly server

  constructor(port: number) {
    this.server = createServer({ allowHalfOpen: true }, (socket) => {
      const up = connect({ port, host: '127.0.0.1', allowHalfOpen: true })
      for (const side of [socket, up]) {
        this.sockets.add(side)
        side.on('error', () => undefined)
      }
      socket.on('data', (data) => up.write(data))
      up.on('data', (data) => socket.write(data))
      this.releases.push(
        new Promise((resolve) => socket.once('close', () => resolve())),
      )
      // A client that only closed its side still takes bytes; one that let
      // go of the socket resets the connection, which closes it here.
      socket.once('end', () => {
        const probe = setInterval(() => socket.write('\n'), 20)
        socket.once('close', () => clearInterval(probe))
      })
    })
  }

  async listen(): Promise<void> {
    await new Promise<void>((resolve) =>
      this.server.listen(0, '127.0.0.1', resolve),
    )
    this.port = (this.server.address() as AddressInfo).port
  }

  /** How many connections were made. */
  get connections(): number {
    return this.releases.length
  }

  /**
   * Once every client has let go of its socket, not only closed its side;
   * rejects after 5 s.
   */
  async released(): Promise<void> {
    let timer: NodeJS.Timeout | undefined
    const late = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(
        () => reject(new Error('A client still holds its socket after 5 s')),
        5000,
      )
    })
    try {
      await Promise.race([Promise.all(this.releases), late])
    } finally {
      clearTimeout(timer)
    }
  }

  close(): void {
    for (const socket of this.sockets) socket.destroy()
    this.server.close()
  }
}
