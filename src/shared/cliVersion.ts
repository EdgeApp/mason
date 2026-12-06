import type { RequestHandler } from 'express'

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
 * The oldest CLI a node of `version` accepts: `<major>.<minor − 1>.0`, or
 * `<major>.0.0` at minor 0. Minor versions interoperate for one release in
 * each direction.
 */
export function oldestCliVersion(version: string): string {
  const core = semverCore(version)
  if (core == null) throw new Error(`${version} is not a semver version`)
  const [major, minor] = core
  return minor === 0 ? `${major}.0.0` : `${major}.${minor - 1}.0`
}

/** What a node answers a CLI it refuses, with 426. */
export interface CliVersionRefusal {
  error: string
  oldest: string
  version: string
}

/**
 * Why a node of `version` refuses a CLI that sent `cli`, or undefined when
 * it accepts it: one of the same major, no older than the oldest. The
 * comparison is of `x.y.z` only, so a prerelease of the oldest version is
 * accepted.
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
  const floor = semverCore(oldest)!
  if (core[0] !== floor[0])
    return refuse(
      `This mason CLI (${shown}) speaks Mason ${core[0]}; this ${role} runs ${version}. Run \`mason update\`.`,
    )
  const older =
    core[1] < floor[1] || (core[1] === floor[1] && core[2] < floor[2])
  return older
    ? refuse(
        `This mason CLI (${shown}) is older than the oldest ${role} ${version} accepts (${oldest}). Run \`mason update\`.`,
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
