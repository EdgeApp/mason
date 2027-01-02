import { withoutTypedText } from '../shared/typedText.js'
import { systemClock, type EngineClock, type EngineState } from './engine.js'
import type { LogOutbox, OutboxEntry } from './logOutbox.js'

/** What the pump needs of the node's engine: `EngineSupervisor` is one. */
export interface AuditEngine {
  status(): { state: EngineState }
  admin(
    method: string,
    requestPath: string,
    options?: { body?: unknown; timeoutMs?: number },
  ): Promise<{ status: number; body: string }>
}

/** How long one read waits on the engine for a record. */
export const AUDIT_WAIT_S = 25
/** How long masond waits for that answer. */
export const AUDIT_TIMEOUT_MS = 30_000
/** The wait after failed poll `n` (1 for the first): 1, 2, 4, 8, 16, then 30 s. */
export function pumpDelay(failures: number): number {
  return Math.min(30_000, 1000 * 2 ** Math.max(0, failures - 1))
}
/** A run of failures is logged at its start, then at most this often. */
export const PUMP_LOG_EVERY_MS = 60_000
/** How often a pump held at the send queue's bound looks again. */
export const HOLD_POLL_MS = 1000
/** What `poll` answers while held: not a failure. */
const HELD = '\u0000held'

/** A read's answer: the records as the engine spooled them, the last seq it holds, and its spool's id. */
interface AuditRead {
  records: Array<Record<string, unknown>>
  last: number
  spool?: string
}

function asAuditRead(body: string): AuditRead {
  const parsed = JSON.parse(body) as {
    records?: unknown
    last?: unknown
    spool?: unknown
  }
  if (
    !Array.isArray(parsed.records) ||
    typeof parsed.last !== 'number' ||
    (parsed.spool !== undefined && typeof parsed.spool !== 'string')
  )
    throw new Error('the engine answered without records')
  for (const record of parsed.records)
    if (
      record == null ||
      typeof record !== 'object' ||
      typeof (record as { seq?: unknown }).seq !== 'number' ||
      typeof (record as { id?: unknown }).id !== 'string'
    )
      throw new Error('the engine answered a record without seq or id')
  return parsed as AuditRead
}

/**
 * Moves the engine's audit records into the node's outbox: it long-polls
 * `GET /v1/audit` on the admin socket after the stored mark, writes the
 * records and the new mark in one transaction, then acknowledges them so
 * the engine lets its spool go. The mark counts within one spool: an
 * answer from a spool other than the stored one (`engineSpoolId`) sets the
 * mark back to 0 and reads that spool from its start, and an ack names
 * the spool it was read from. A failed poll (no engine, a refusal, an
 * error status, a timeout) waits 1, 2, 4 … 30 s before the next; the pump
 * never throws into the node.
 */
export class AuditPump {
  private readonly clock: EngineClock
  private stopped = false
  private running: Promise<void> | undefined
  private failures = 0
  private loggedAt: number | undefined
  /** A mark read and stored whose ack the engine has not taken yet, and its spool. */
  private unacked: { seq: number; spool: string | undefined } | undefined
  private sleeping: { timer: unknown; done: () => void } | undefined
  /** Polls made, for tests. */
  polls = 0

  constructor(
    private readonly options: {
      engine: AuditEngine
      outbox: LogOutbox
      log: (line: string) => void
      clock?: EngineClock
      waitS?: number
      /** On the master, while the send queue is at its bound: read no records until it is not. */
      hold?: () => boolean
    },
  ) {
    this.clock = options.clock ?? systemClock
  }

  start(): void {
    if (this.running != null || this.stopped) return
    this.running = this.loop()
  }

  /** The engine is ready: the next poll goes at once, from the first step of the backoff. */
  wake(): void {
    this.failures = 0
    this.endSleep()
  }

  /** Ends the wait at once; a read still in flight is left to end and writes nothing. */
  stop(): void {
    this.stopped = true
    this.endSleep()
  }

  private async loop(): Promise<void> {
    while (!this.stopped) {
      let failure: string | undefined
      try {
        failure = await this.poll()
      } catch (error) {
        failure = (error as Error).message
      }
      if (this.stopped) return
      // Held at the send queue's bound: no failure, a short wait.
      if (failure === HELD) {
        await this.sleep(HOLD_POLL_MS)
        continue
      }
      if (failure === undefined) {
        if (this.failures > 0) this.options.log('audit pump: reading again')
        this.failures = 0
        this.loggedAt = undefined
        continue
      }
      this.failures++
      const delay = pumpDelay(this.failures)
      // A stopped or starting engine is not news: its own lines say so.
      if (failure !== '') {
        const now = this.clock.now()
        if (this.loggedAt == null || now - this.loggedAt >= PUMP_LOG_EVERY_MS) {
          this.loggedAt = now
          this.options.log(
            `audit pump: ${failure}, retrying in ${delay / 1000} s`,
          )
        }
      }
      await this.sleep(delay)
    }
  }

  /** One read, its write and its ack; the failure's text, `''` for an engine not running, or undefined. */
  private async poll(): Promise<string | undefined> {
    const { engine, outbox } = this.options
    if (engine.status().state !== 'running') return ''
    await this.ack()
    if (this.stopped) return undefined
    // The records stay in the engine's spool until the queue has room.
    if (this.options.hold?.() === true) return HELD
    const after = Number(outbox.meta('engineAckedSeq') ?? 0)
    this.polls++
    const answer = await engine.admin(
      'GET',
      `/v1/audit?after=${after}&wait=${this.options.waitS ?? AUDIT_WAIT_S}`,
      { timeoutMs: AUDIT_TIMEOUT_MS },
    )
    if (this.stopped) return undefined
    if (answer.status !== 200) return `status ${answer.status}`
    const read = asAuditRead(answer.body)
    if (
      read.spool !== undefined &&
      read.spool !== outbox.meta('engineSpoolId')
    ) {
      // Another spool (the audit directory was replaced): its seqs start
      // over, so it is read from its start, at once unless this read was.
      outbox.transaction(() => {
        outbox.setMeta('engineSpoolId', read.spool!)
        outbox.setMeta('engineAckedSeq', 0)
      })
      this.unacked = undefined
      if (after !== 0) return undefined
    }
    if (read.records.length === 0) {
      // A spool behind the mark is a new one (its directory was emptied):
      // read it from its start.
      if (read.last < after) outbox.setMeta('engineAckedSeq', 0)
      return undefined
    }
    let mark = after
    const entries: OutboxEntry[] = read.records.map((record) => {
      const { seq, ...rest } = record as {
        seq: number
        id: string
        at?: unknown
      }
      mark = Math.max(mark, seq)
      const at = typeof rest.at === 'string' ? Date.parse(rest.at) : NaN
      return {
        stream: 'device_command',
        id: rest.id,
        at: Number.isFinite(at) ? at : this.clock.now(),
        // An older engine's record is brought to this version's form.
        data: JSON.stringify(withoutTypedText(rest)),
      }
    })
    outbox.transaction(() => {
      outbox.enqueue(entries)
      outbox.setMeta('engineAckedSeq', mark)
    })
    this.unacked = { seq: mark, spool: read.spool }
    await this.ack()
    return undefined
  }

  /**
   * Acknowledges the stored mark; a failure leaves it for the next poll.
   * One the engine refuses as a bad request (its spool is not the one
   * read) never will be taken, and is dropped.
   */
  private async ack(): Promise<void> {
    const unacked = this.unacked
    if (unacked == null) return
    try {
      const answer = await this.options.engine.admin('POST', '/v1/audit/ack', {
        body:
          unacked.spool === undefined
            ? { seq: unacked.seq }
            : { seq: unacked.seq, spool: unacked.spool },
      })
      if (
        (answer.status === 200 || answer.status === 400) &&
        this.unacked === unacked
      )
        this.unacked = undefined
    } catch {
      // Retried at the next poll; the records are in the outbox by id.
    }
  }

  private async sleep(ms: number): Promise<void> {
    await new Promise<void>((resolve) => {
      const done = (): void => {
        this.sleeping = undefined
        resolve()
      }
      const timer = this.clock.setTimeout(done, ms)
      this.sleeping = { timer, done }
    })
  }

  private endSleep(): void {
    const sleeping = this.sleeping
    if (sleeping == null) return
    this.clock.clearTimeout(sleeping.timer)
    sleeping.done()
  }
}
