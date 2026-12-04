import { LinkError, type Link } from '../../link/link.js'
import {
  decodeTailCursor,
  type SystemLogTail,
  type SystemLogTailPage,
  type SystemLogTailQuery,
} from '../../node/systemLog.js'
import {
  LogReadError,
  type Page,
  type SystemLogQuery,
  type SystemLogSource,
} from './store.js'
import { LOGS_TAIL, type SystemLogLine } from './types.js'

/** How long a node has to answer `logs.tail`. */
export const TAIL_TIMEOUT_MS = 15_000

/** A member of the mesh as the source needs it: `GET /api/v2/mesh`'s view is one. */
export interface SystemLogMember {
  name: string
  role: 'master' | 'worker' | 'host'
  fingerprint: string
  connected: boolean
}

/**
 * System-log reads from the node itself: a worker's or host's over its
 * link (`logs.tail`), the master's own in process. The node is named by
 * its mesh name; a name no member has is 404, and a node that is not
 * connected is 503.
 */
export class LinkSystemLogSource implements SystemLogSource {
  readonly kind = 'link' as const

  constructor(
    private readonly options: {
      /** The mesh's members, the master first. */
      members: () => SystemLogMember[]
      /** A paired node's link, by fingerprint. */
      link: (fingerprint: string) => Link | undefined
      /** The master's own system log. */
      local?: SystemLogTail
      timeoutMs?: number
    },
  ) {}

  async lines(query: SystemLogQuery): Promise<Page<SystemLogLine>> {
    // The link source's cursor is a tail's; anything else is refused before any node is asked.
    if (query.before != null) decodeTailCursor(query.before)
    const { node, ...rest } = query
    const tail: SystemLogTailQuery = rest
    const member = this.options
      .members()
      .find((candidate) => candidate.name === node)
    const local = this.options.local
    if (
      local != null &&
      ((member != null && member.role === 'master') ||
        (member == null && local.name() === node))
    )
      return pageOf(await local.lines(tail))
    if (member == null || member.role === 'master')
      throw new LogReadError(404, `unknown node ${node}`)
    const link = member.connected
      ? this.options.link(member.fingerprint)
      : undefined
    if (link == null || link.closed)
      throw new LogReadError(503, `node ${node} is not connected`)
    let answer: SystemLogTailPage
    try {
      answer = (await link.request(
        LOGS_TAIL,
        tail,
        this.options.timeoutMs ?? TAIL_TIMEOUT_MS,
      )) as SystemLogTailPage
    } catch (error) {
      if (
        error instanceof LinkError &&
        (error.code === 'closed' || error.code === 'timeout')
      )
        throw new LogReadError(503, `node ${node} is not connected`)
      throw new LogReadError(
        503,
        `node ${node} could not read its system log: ${(error as Error).message}`,
      )
    }
    if (answer == null || !Array.isArray(answer.lines))
      throw new LogReadError(
        503,
        `node ${node} could not read its system log: a malformed answer`,
      )
    return pageOf(answer)
  }
}

const pageOf = (page: SystemLogTailPage): Page<SystemLogLine> => ({
  records: page.lines,
  ...(typeof page.next === 'string' ? { next: page.next } : {}),
})
