import type { Stream } from './link.js'

/**
 * Joins two link streams, as the master joins a node's stream to the
 * host's: what either end sends the other receives, in order. A sender gets
 * credit for a chunk only once the other side has taken it, so a slow side
 * paces the fast one and at most a window waits here each way. Resolves once
 * both directions have ended; an abort on either side aborts the other.
 */
export async function bridge(a: Stream, b: Stream): Promise<void> {
  const pipe = async (from: Stream, to: Stream): Promise<void> => {
    from.holdCredit()
    await new Promise<void>((resolve, reject) => {
      let chain = Promise.resolve()
      const fail = (reason: string): void => {
        // The end whose link is up hears that it is the other one's that closed.
        const told = reason === 'Link closed' ? 'The next link closed' : reason
        from.abort(told)
        to.abort(told)
        reject(new Error(reason))
      }
      from.on('data', (chunk: Buffer) => {
        chain = chain
          .then(async () => {
            await to.write(chunk)
            from.grant(chunk.length)
          })
          .catch((error: unknown) => {
            fail((error as Error).message)
          })
      })
      from.once('end', () => {
        void chain.then(() => {
          to.end()
          resolve()
        })
      })
      from.once('abort', (reason: string) => {
        fail(reason)
      })
    })
  }
  await Promise.all([pipe(a, b), pipe(b, a)])
}
