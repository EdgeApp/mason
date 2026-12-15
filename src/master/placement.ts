// A waiting stage's placement log: each step of its walk over its `on` list,
// the pools it asks and their machines' events, written to its own log as
// `Placement: ` lines, and setup's to `@setup`'s.
import type { NodeSelector } from '../../types/mason/index.js'
import type { PoolAnswer, PoolEvent } from './cloud/pools.js'

/** Why a node that matches an entry did not take the stage. */
export type NodeState = { name: string } & (
  | {
      state: 'busy'
      /**
       * The stages it runs of the waiting stage's own project:
       * `<project> #<number> <stage>`.
       */
      with: Array<{ project: string; number: number; stage: string }>
      /**
       * How many stages of other projects it runs, not named: a stage's
       * readers may not see those projects.
       */
      others?: number
    }
  /** Held for a stage of the same project, named; for another project's, not. */
  | { state: 'held'; stage?: string }
  | { state: 'disabled' }
  | { state: 'quarantined'; why: string }
  | { state: 'draining' }
  | { state: 'offline' }
  /**
   * Free, but it cannot run the stage, or (`blocked`) must wait for a
   * manual step first; the step is not named, as its title can carry an
   * account the stage's readers may not see.
   */
  | { state: 'unfit'; blocked?: true }
)

/** One entry of the `on` list the walk passed: no free node took it. */
export interface EntryStep {
  /** Its index in the list, from 0. */
  index: number
  entry: NodeSelector | undefined
  /** The nodes that match it and why each is not free. */
  nodes: NodeState[]
  /** What its pools answered, when it has any. */
  answer?: PoolAnswer
}

/** Where a stage was placed: the node and the entry that took it. */
export interface Placed {
  node: string
  type: string
  os: string
  arch: string
  /** The entry's index, from 0. */
  entry: number
}

/** One pass's walk for a stage, as the tracker logs it. */
export interface WalkReport {
  /** The whole `on` list; one `undefined` entry for any node. */
  entries: Array<NodeSelector | undefined>
  /** The entries passed, in order. */
  steps: EntryStep[]
  /** Where it went, when a node took it. */
  placed?: Placed
  /** Why it waits when no pool says: setup with no node to run it. */
  reason?: string
}

/** An `on` entry as the log names it: `on-prem linux x64 [builder]`. */
export function entryText(entry: NodeSelector | undefined): string {
  if (entry == null) return 'any node'
  if (typeof entry === 'string') return entry
  const words = [entry.type, entry.os, entry.arch].filter(
    (word): word is string => word != null,
  )
  if (entry.labels != null && entry.labels.length > 0)
    words.push(`[${entry.labels.join(', ')}]`)
  return words.length === 0 ? 'any node' : words.join(' ')
}

/** A node that did not take the stage, and why. */
export function nodeText(node: NodeState): string {
  switch (node.state) {
    case 'busy': {
      const named = node.with.map(
        (run) => `${run.project} #${run.number} ${run.stage}`,
      )
      const others = node.others ?? 0
      const other =
        others === 0
          ? undefined
          : others === 1
            ? '1 stage of another project'
            : `${others} stages of other projects`
      if (named.length === 0)
        return `${node.name} busy${other == null ? '' : ` (${other})`}`
      return `${node.name} busy with ${named.join(', ')}${other == null ? '' : `, and ${other}`}`
    }
    case 'held':
      return `${node.name} held for ${node.stage ?? 'another run'}`
    case 'quarantined':
      return `${node.name} quarantined: ${node.why}`
    case 'unfit':
      return node.blocked === true
        ? `${node.name} waits for a manual step on the Nodes or Settings page`
        : `${node.name} cannot run it`
    default:
      return `${node.name} ${node.state}`
  }
}

/**
 * A node's state as a pass compares it: its category only, so a busy
 * node's changing stages, or a hold moving between stages, rewrite no
 * waiting stage's summary.
 */
function nodeKey(node: NodeState): string {
  return node.state === 'busy' || node.state === 'held'
    ? `${node.name} ${node.state}`
    : nodeText(node)
}

/** A pool's answer as lines: those passed over, then the one waited on. */
function answerLines(answer: PoolAnswer): string[] {
  const lines = answer.skipped.map(
    (skipped) => `Skipping pool ${skipped.pool}: ${skipped.reason}`,
  )
  if (!answer.serving)
    lines.push(`Skipping pool ${answer.pool}: ${answer.reason}`)
  else if (answer.starting != null)
    lines.push(`Starting a ${answer.pool} machine (${answer.starting})`)
  else lines.push(`Waiting for ${answer.pool}: ${answer.reason}`)
  return lines
}

/** A stage waiting for a node, as the tracker last logged it. */
interface Waiting {
  job: string
  stage: string
  /** The last walk written, by each node's state category. */
  summary: string
  /** The pool it waits on now, whose machines' events it hears. */
  pool?: string
  /** The last pool it waited on. */
  last?: string
}

/**
 * Logs each waiting stage's placement, and setup's, to its own log. It
 * keeps the last summary of each stage waiting now and the pool it waits
 * on, writes only when a pass's summary differs, relays the events of a
 * pool's machines to the stages waiting on that pool, and forgets a stage
 * once it is placed, finishes or is cancelled, or its run ends.
 */
export class PlacementTracker {
  private readonly waiting = new Map<string, Waiting>()

  constructor(
    private readonly append: (job: string, stage: string, text: string) => void,
  ) {}

  /** The stages waiting now, as `<job>/<stage>`. */
  keys(): string[] {
    return [...this.waiting.keys()]
  }

  /**
   * Best effort: a log that cannot be written (a full disk, a permission)
   * changes no placement.
   */
  private write(job: string, stage: string, lines: string[]): void {
    if (lines.length === 0) return
    try {
      this.append(
        job,
        stage,
        lines.map((line) => `Placement: ${line}\n`).join(''),
      )
    } catch {
      // The line is dropped.
    }
  }

  /**
   * One pass's walk for a stage: `Looking for a node` when it became
   * ready, the entries passed and the pools asked when they changed, a
   * fallback from a pool that refused to another (or a move back to one
   * that serves again), and where it went.
   */
  walked(job: string, stage: string, report: WalkReport): void {
    const key = `${job}/${stage}`
    let waiting = this.waiting.get(key)
    const lines: string[] = []
    if (waiting == null) {
      waiting = { job, stage, summary: '' }
      this.waiting.set(key, waiting)
      lines.push(
        `Looking for a node: ${report.entries.map(entryText).join(' | ')}`,
      )
    }
    const summary: string[] = []
    // The same lines with each node's state category only, compared.
    const keys: string[] = []
    let pool: PoolAnswer | undefined
    const reasons = new Map<string, string>()
    for (const step of report.steps) {
      const entry = `Entry ${step.index + 1} (${entryText(step.entry)}): no free node — `
      if (step.nodes.length === 0) {
        summary.push(`Entry ${step.index + 1}: no node matches`)
        keys.push(summary.at(-1)!)
      } else {
        summary.push(entry + step.nodes.map(nodeText).join('; '))
        keys.push(entry + step.nodes.map(nodeKey).join('; '))
      }
      if (step.answer == null) continue
      const answer = answerLines(step.answer)
      summary.push(...answer)
      keys.push(...answer)
      for (const skipped of step.answer.skipped)
        reasons.set(skipped.pool, skipped.reason)
      reasons.set(step.answer.pool, step.answer.reason)
      if (step.answer.serving) pool = step.answer
    }
    if (report.placed == null && pool == null && report.reason != null) {
      // `Waiting for its locks: …` says it already.
      summary.push(
        /^Waiting\b/.test(report.reason)
          ? report.reason
          : `Waiting: ${report.reason}`,
      )
      keys.push(summary.at(-1)!)
    }
    const text = keys.join('\n')
    if (text !== waiting.summary) {
      lines.push(...summary)
      waiting.summary = text
    }
    if (pool != null) {
      const left = waiting.last
      // A fallback only from a pool that refused this pass; a pool not
      // asked was passed over for an earlier one that serves again.
      if (left != null && left !== pool.pool) {
        const why = reasons.get(left)
        lines.push(
          why == null
            ? `Now waiting for ${pool.pool}, not ${left}`
            : `Falling back from ${left} to ${pool.pool}: ${why}`,
        )
      }
      waiting.pool = waiting.last = pool.pool
    } else delete waiting.pool
    const placed = report.placed
    if (placed != null) {
      lines.push(
        `Placed on ${placed.node} (${[placed.type, placed.os, placed.arch].filter((part) => part !== '').join(' ')}), entry ${placed.entry + 1} of ${report.entries.length}`,
      )
      this.waiting.delete(key)
    }
    this.write(job, stage, lines)
  }

  /** A node held for the stage while its Apple signing is prepared. */
  holding(job: string, stage: string, node: string): void {
    this.write(job, stage, [`Holding ${node} while Apple signing is prepared`])
  }

  /** The stage's hold on a node released, and why. */
  released(job: string, stage: string, node: string, why: string): void {
    this.write(job, stage, [`Released ${node}: ${why}`])
  }

  /** Forgets a run's stage, or every stage of the run. */
  drop(job: string, stage?: string): void {
    for (const [key, waiting] of this.waiting)
      if (waiting.job === job && (stage == null || waiting.stage === stage))
        this.waiting.delete(key)
  }

  /** A pool machine's event, to every stage and setup waiting on its pool. */
  event(event: PoolEvent): void {
    for (const waiting of this.waiting.values())
      if (waiting.pool === event.pool)
        this.write(waiting.job, waiting.stage, [
          `${event.pool}${event.machine == null ? '' : ` machine ${event.machine}`}: ${event.text}`,
        ])
  }
}
