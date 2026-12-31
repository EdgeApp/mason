import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readSync,
  rmSync,
} from 'node:fs'
import path from 'node:path'
import { compareSemver } from '../release/install.js'
import {
  ownHome,
  requestingRole,
  UPDATE_REQUEST,
  type ServiceSystem,
} from './service.js'
import { writePrivate } from './dataDir.js'

/**
 * Updates over the link. The master asks a node for a version; the node, which
 * never runs as root, only writes the version in its data directory, and the
 * updater `--install` set up (the root unit `mason-<role>-update.path`, or on
 * macOS a host's launchd job `app.mason.host-update-<uid>`) runs
 * `masond update --request` with it.
 */

const releaseVersion = /^\d+\.\d+\.\d+(-[0-9A-Za-z.]+)?$/

/** A release version as `install.sh --version` takes it, or an error. */
export function asReleaseVersion(value: unknown): string {
  if (typeof value !== 'string' || !releaseVersion.test(value))
    throw new Error('An update names a release version such as 0.2.1')
  return value
}

/** More than any request is: a version and a time. */
const REQUEST_MAX_BYTES = 4096

/** A request's text, only from a regular file of its size; a link is not followed. */
function readRequest(file: string): string | undefined {
  // Non-blocking: only a regular file is waited for.
  const fd = openSync(
    file,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  )
  try {
    if (!fstatSync(fd).isFile()) return undefined
    const bytes = Buffer.alloc(REQUEST_MAX_BYTES + 1)
    const size = readSync(fd, bytes)
    return size > REQUEST_MAX_BYTES
      ? undefined
      : bytes.toString('utf8', 0, size)
  } finally {
    closeSync(fd)
  }
}

/**
 * Reads and removes an update request: the version to install, or undefined
 * when this is that version already or a later one, which another master's
 * worker or another account installed here. The request is gone before anything
 * else happens, so the path unit cannot start the updater again with it.
 */
export function takeUpdateRequest(
  file: string,
  running: string,
): string | undefined {
  let text: string | undefined
  try {
    text = readRequest(file)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT')
      throw new Error(`No update request at ${file}`)
  }
  // A link goes itself, not the file it names.
  try {
    rmSync(file, { force: true })
  } catch (error) {
    if (text != null) throw error
  }
  if (text == null)
    throw new Error(
      `The update request at ${file} is not a regular file, or is too long`,
    )
  let version: string
  try {
    version = asReleaseVersion(
      (JSON.parse(text) as { version?: unknown }).version,
    )
  } catch {
    throw new Error('The update request is not a release version')
  }
  return compareSemver(version, running) > 0 ? version : undefined
}

/**
 * Whether `--install` set up an updater that takes this node's requests:
 * one for another data directory, or another account's, is another node's.
 */
export function hasUpdater(
  data: string,
  role: string,
  system: Pick<ServiceSystem, 'platform' | 'readFile'> = {
    platform: process.platform as ServiceSystem['platform'],
  },
  user: { uid: number; home: string } = {
    uid: process.getuid?.() ?? 0,
    home: ownHome(),
  },
): boolean {
  return (
    requestingRole(
      path.join(path.resolve(data), UPDATE_REQUEST),
      system,
      user,
    ) === role
  )
}

/**
 * The node's answer to the master's `node.update`: the request written for
 * the updater, or why this node cannot update itself, with the command that
 * gives it an updater (`reinstallCommand`), or why none does.
 */
export function requestUpdate(
  data: string,
  role: string,
  value: unknown,
  options: {
    /** Why no updater can update this node, whether or not it has one. */
    unable?: () => string | undefined
    /** What a person runs on this node to give it an updater. */
    command: () => string
    /** Why that command would give it none, if it would not. */
    obstacle?: () => string | undefined
    now?: () => number
    /** Whether this node has an updater; `hasUpdater` when absent. */
    updater?: () => boolean
  },
): { requested: string } {
  const version = asReleaseVersion(value)
  const unable = options.unable?.()
  if (unable != null) throw new Error(unable)
  if (!(options.updater?.() ?? hasUpdater(data, role))) {
    const obstacle = options.obstacle?.()
    throw new Error(
      `This node updates only by hand: its service has no updater${
        obstacle == null
          ? `. Run this on it once: ${options.command()}`
          : ` (${obstacle})`
      }`,
    )
  }
  writePrivate(
    path.join(data, UPDATE_REQUEST),
    JSON.stringify({ version, at: (options.now ?? Date.now)() }) + '\n',
  )
  return { requested: version }
}
