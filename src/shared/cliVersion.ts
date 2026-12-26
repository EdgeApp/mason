import type { Request } from 'express'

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
 * The version of the `mason` CLI that sent `req`, or undefined when it
 * names none, or one that is not semver or is longer than
 * `CLI_VERSION_MAX`. No version refuses a request.
 */
export function cliVersionOf(req: Pick<Request, 'get'>): string | undefined {
  const cli = req.get(CLI_VERSION_HEADER)
  return cli != null && cli.length <= CLI_VERSION_MAX && semverCore(cli) != null
    ? cli
    : undefined
}
