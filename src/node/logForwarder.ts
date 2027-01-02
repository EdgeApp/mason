import { LinkError, type Link, type MethodTable } from '../link/link.js'
import { rowWithoutTypedText } from '../shared/typedText.js'
import type { LocalTail } from './localTail.js'
import {
  BATCH_BYTES,
  LOGS_CONFIGURE,
  LOGS_DELIVER,
  LOGS_TAIL,
  type LogsConfigure,
  type LogsDelivered,
} from '../master/logs/types.js'
import { systemClock, type EngineClock } from './engine.js'
import type { LogOutbox } from './logOutbox.js'
import {
  asTailQuery,
  type SystemLogCapture,
  type SystemLogTail,
  type SystemLogTailPage,
} from './systemLog.js'

/** How often a node with pending rows sends a batch. */
export const FORWARD_TICK_MS = 1000
/** How long it waits for the master's ack. */
export const FORWARD_TIMEOUT_MS = 30_000
/**
 * The most a row's `data` may take in a link message: a batch's bytes, so
 * a batch always fits one (1 MiB). A larger row could never be sent.
 */
export const FORWARD_ROW_MAX_BYTES = BATCH_BYTES

/**
 * A worker's or host's outbox to its master: `logs.deliver` batches in
 * `seq` order, every second while rows are pending, at once when the link
 * comes up, and again after each acknowledged batch while more are pending.
 * A row goes only once the master acknowledged it; a failed or timed-out
 * batch is sent again by the next tick. A row too large for a link message
 * (over `FORWARD_ROW_MAX_BYTES`) is dropped, counted and logged instead, so
 * it cannot hold back every row behind it.
 */
export class LogForwarder {
  private readonly clock: EngineClock
  private timer: unknown
  private sending: Promise<void> | undefined
  private stopped = false
  /** The master refused this node (it was removed): nothing is sent until a new link. */
  private refused = false
  /** Batches the master acknowledged, for tests. */
  delivered = 0
  /** Rows too large to send, dropped. */
  dropped = 0

  constructor(
    private readonly options: {
      outbox: LogOutbox
      link: () => Link | undefined
      log: (line: string) => void
      clock?: EngineClock
      tickMs?: number
      timeoutMs?: number
    },
  ) {
    this.clock = options.clock ?? systemClock
  }

  start(): void {
    this.schedule()
  }

  /** The link is up: send now. */
  connected(): void {
    this.refused = false
    void this.send()
  }

  stop(): void {
    this.stopped = true
    this.clock.clearTimeout(this.timer)
  }

  /** Sends what is pending; resolves when this turn is over. */
  async send(): Promise<void> {
    if (this.sending != null) return await this.sending
    this.sending = this.turn().finally(() => {
      this.sending = undefined
    })
    return await this.sending
  }

  private schedule(): void {
    if (this.stopped) return
    this.timer = this.clock.setTimeout(() => {
      void this.send().finally(() => this.schedule())
    }, this.options.tickMs ?? FORWARD_TICK_MS)
  }

  private async turn(): Promise<void> {
    const { outbox } = this.options
    while (!this.stopped && !this.refused) {
      const link = this.options.link()
      if (link == null) return
      // Rows an older version left here are brought to this version's form.
      const rows = outbox.batch().map(rowWithoutTypedText)
      if (rows.length === 0) return
      const tooLarge = rows.filter(
        (row) =>
          Buffer.byteLength(JSON.stringify(row.data)) > FORWARD_ROW_MAX_BYTES,
      )
      if (tooLarge.length > 0) {
        outbox.remove(tooLarge.map((row) => row.seq))
        this.dropped += tooLarge.length
        for (const row of tooLarge)
          this.options.log(
            `log forwarding: dropped the ${row.stream} row ${row.id}, ${Buffer.byteLength(row.data)} bytes, too large for a link message`,
          )
        continue
      }
      let answer: LogsDelivered
      try {
        answer = (await link.request(
          LOGS_DELIVER,
          { rows },
          this.options.timeoutMs ?? FORWARD_TIMEOUT_MS,
        )) as LogsDelivered
      } catch (error) {
        // A master that refuses this node (removed), or has no such method.
        if (
          error instanceof LinkError &&
          (error.code === 'refused' || error.code === 'not_allowed')
        ) {
          this.refused = true
          this.options.log(
            `log forwarding stopped: the master refused it (${error.message})`,
          )
        }
        return
      }
      if (this.stopped) return
      const acked = Number(answer?.acked)
      if (!Number.isSafeInteger(acked)) return
      outbox.acknowledge(acked)
      this.delivered++
      // An ack short of the batch: the rest waits for the next tick.
      if (acked < rows[rows.length - 1]!.seq) return
    }
  }
}

/**
 * The log methods a worker or host accepts from its master, spread last
 * into its method table: `logs.configure` turns system-log shipping on or
 * off, and `logs.tail` answers a page of the node's own system log.
 */
export function logNodeMethods(options: {
  capture?: SystemLogCapture
  tail?: SystemLogTail
  /** The short local tail kept while logs are shipped (P8). */
  localTail?: Pick<LocalTail, 'apply'>
}): MethodTable {
  return {
    requests: {
      [LOGS_TAIL]: async (params): Promise<SystemLogTailPage> => {
        if (options.tail == null)
          throw new LinkError('This node keeps no system log', 'refused')
        return await options.tail.lines(asTailQuery(params))
      },
    },
    events: {
      [LOGS_CONFIGURE]: (params): void => {
        const { system, tailMb } = (params ?? {}) as Partial<LogsConfigure>
        options.capture?.setEnabled(system === true)
        // The tail follows the flags; with shipping off its size does not
        // matter, so a master that sends none still stops a node's trimming.
        if (typeof tailMb === 'number')
          options.localTail?.apply({ system: system === true, tailMb })
        else if (system !== true)
          options.localTail?.apply({ system: false, tailMb: 0 })
      },
    },
  }
}
