import type { Request, RequestHandler } from 'express'

/** The header the `mason` CLI sends its version in, on every request. */
export const CLI_VERSION_HEADER = 'X-Mason-Cli-Version'

/** The longest CLI version a node reads, and the most a refusal repeats; the host forwards no more. */
export const CLI_VERSION_MAX = 64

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
 * The oldest CLI a node of `version` accepts: `<major>.0.0`. Only a major
 * version may break a CLI, so every minor of the node's major is served.
 */
export function oldestCliVersion(version: string): string {
  const core = semverCore(version)
  if (core == null) throw new Error(`${version} is not a semver version`)
  return `${core[0]}.0.0`
}

/** What a node answers a CLI it refuses, with 426. */
export interface CliVersionRefusal {
  error: string
  oldest: string
  version: string
}

/**
 * Why a node of `version` refuses a CLI that sent `cli`, or undefined when
 * it accepts it: one of the node's major version or a newer one, whatever
 * its minor and patch.
 */
export function cliVersionRefusal(
  cli: string,
  role: 'master' | 'host' | 'worker',
  version: string,
): CliVersionRefusal | undefined {
  const oldest = oldestCliVersion(version)
  const shown =
    cli.length > CLI_VERSION_MAX ? `${cli.slice(0, CLI_VERSION_MAX)}…` : cli
  const refuse = (error: string): CliVersionRefusal => ({
    error,
    oldest,
    version,
  })
  const core = cli.length > CLI_VERSION_MAX ? undefined : semverCore(cli)
  if (core == null)
    return refuse(
      `This mason CLI sent the version ${JSON.stringify(shown)}, which is not a semver version; this ${role} runs ${version}. Run \`mason update\`.`,
    )
  return core[0] < semverCore(oldest)![0]
    ? refuse(
        `This mason CLI (${shown}) speaks Mason ${core[0]}; this ${role} runs ${version}. Run \`mason update\`.`,
      )
    : undefined
}

/**
 * Refuses, with 426, an `/api/` request from a CLI this node does not
 * accept. A request without the header (a browser, curl, an older client)
 * is not a CLI's and passes unchanged. Mounted after `GET /api/v2/node`, so
 * a CLI can always read which versions the node accepts.
 */
export function cliVersionGate(
  role: 'master' | 'host' | 'worker',
  version: string,
): RequestHandler {
  // A version the rule cannot read fails here, at startup.
  oldestCliVersion(version)
  return (req, res, next) => {
    const cli = req.get(CLI_VERSION_HEADER)
    if (cli == null || !/^\/api\//.test(req.path)) {
      next()
      return
    }
    const refusal = cliVersionRefusal(cli, role, version)
    if (refusal == null) next()
    else res.status(426).json(refusal)
  }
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
 * names none that reads.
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
 * both versions, and which of the two to update. A worker lacks most calls
 * at every version, so its sentence names the nodes that have them.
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
    node.role === 'worker'
      ? ' A worker serves only calls about itself; ask a master or a host.'
      : newer < 0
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
