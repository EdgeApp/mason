import type { Request, RequestHandler } from 'express'

/** The header the `mason` CLI sends its version in, on every request. */
export const CLI_VERSION_HEADER = 'X-Mason-Cli-Version'

/** The longest CLI version a node reads; the host forwards no more. */
export const CLI_VERSION_MAX = 64

/**
 * What every node names as `cli.oldest`: a node serves a CLI of any
 * version. Released CLIs take a node without `cli` for one that predates
 * `mason login`, so the field stays.
 */
export const OLDEST_CLI = '0.0.0'

/** A semver version's numbers: `x.y.z`, with an optional prerelease and build. */
const SEMVER =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/

/** `x.y.z` of a semver version, or undefined for anything else. */
export function semverCore(
  value: string,
): [number, number, number] | undefined {
  const match = SEMVER.exec(value)
  if (match == null) return undefined
  return [Number(match[1]), Number(match[2]), Number(match[3])]
}

/**
 * A `mason` client's version as it sent it, or undefined for anything that
 * is not semver or is longer than `CLI_VERSION_MAX`.
 */
export function asCliVersion(value: unknown): string | undefined {
  return typeof value === 'string' &&
    value.length <= CLI_VERSION_MAX &&
    semverCore(value) != null
    ? value
    : undefined
}

/**
 * The version of the `mason` CLI that sent `req`, or undefined when it
 * names none that reads. No version refuses a request.
 */
export function cliVersionOf(req: Pick<Request, 'get'>): string | undefined {
  return asCliVersion(req.get(CLI_VERSION_HEADER))
}

/** The role and Mason version of the node that answers. */
export interface AnsweringNode {
  role: 'master' | 'worker' | 'host'
  version: string
}

/** The longest path a missing route's sentence quotes. */
const MISSING_PATH_MAX = 200

/**
 * Tells a `mason` CLI that `node` does not have the route it asked for:
 * both versions, and which of the two to update.
 */
export function missingRouteSentence(
  node: AnsweringNode,
  method: string,
  url: string,
  cli: string,
): string {
  const path = url.split('?')[0]!.slice(0, MISSING_PATH_MAX)
  const own = semverCore(node.version)
  const asked = semverCore(cli)
  let newer = 0
  if (own != null && asked != null)
    for (let i = 0; i < 3 && newer === 0; i++) newer = asked[i]! - own[i]!
  const remedy =
    newer < 0
      ? ' Run `mason update`.'
      : newer > 0
        ? ` Update this ${node.role}.`
        : ''
  return `This ${node.role} runs Mason ${node.version} and has no ${method} ${path}, which mason ${cli} asked for.${remedy}`
}

/**
 * The 404 of a route this node does not have. A `mason` CLI reads both
 * versions; any other client reads `Not found`.
 */
export function missingRoute(node: AnsweringNode): RequestHandler {
  return (req, res) => {
    const cli = cliVersionOf(req)
    res.status(404).json(
      cli == null
        ? { error: 'Not found' }
        : {
            error: missingRouteSentence(node, req.method, req.originalUrl, cli),
            version: node.version,
          },
    )
  }
}
