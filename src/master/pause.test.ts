import assert from 'node:assert/strict'
import { describe, it } from 'mocha'
import { pause } from './pause.js'

describe('pause', () => {
  it('waits with the injected sleep, and with a timer without one', async () => {
    const asked: number[] = []
    await pause(7, {
      sleep: async (ms) => {
        asked.push(ms)
        await Promise.resolve()
      },
    })
    assert.deepEqual(asked, [7])
    const started = Date.now()
    await pause(20)
    assert(Date.now() - started >= 15)
  })

  it('wakes early when the signal aborts, at once when it already has, and drops its listener', async () => {
    const controller = new AbortController()
    let removed = 0
    const remove = controller.signal.removeEventListener.bind(controller.signal)
    controller.signal.removeEventListener = (
      ...args: Parameters<AbortSignal['removeEventListener']>
    ): void => {
      removed++
      remove(...args)
    }
    const never = new Promise<void>(() => {})
    const waiting = pause(60_000, {
      signal: controller.signal,
      sleep: async () => await never,
    })
    controller.abort()
    await waiting
    assert.equal(removed, 1)
    const started = Date.now()
    await pause(60_000, { signal: controller.signal })
    assert(Date.now() - started < 1000)
    // A timer that the abort ended is cleared: nothing keeps the loop alive.
    const other = new AbortController()
    const timed = pause(60_000, { signal: other.signal })
    other.abort()
    await timed
  })
})
