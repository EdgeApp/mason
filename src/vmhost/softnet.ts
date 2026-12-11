import { lstatSync } from 'node:fs'
import path from 'node:path'

/**
 * Softnet, Tart's network filter: each VM on its own subnet, reaching the
 * internet and the Mac but no other VM. It runs as root, so Mason's helper
 * installs this pinned release itself, checked by its SHA-256, set-user-ID
 * root in root's own directory; Homebrew's copy belongs to the worker's
 * user, who could swap it. Tart supports the release it was built with: a
 * Tart upgrade that needs a newer one needs a new pin here.
 */
export const SOFTNET = {
  version: '0.26.0',
  url: 'https://github.com/openai/softnet/releases/download/0.26.0/softnet.tar.gz',
  tarballSha256:
    '8469759f9cdfaaba52a150b629877985129308461702bc074c3ad7727837db82',
  binarySha256:
    '2ea5572268f814317bc3944d1352032f1f4dafe00bfe453eefc64e9dc32627a3',
}

/** Root's own directory for softnet, first on Tart's path. */
export const SOFTNET_DIR = '/Library/Application Support/Mason/softnet'

/** Whether no one but `owner` can change `stat`'s file or directory. */
export const ownedBy = (
  stat: { uid: number; mode: number; isSymbolicLink: () => boolean },
  owner: number,
): boolean =>
  !stat.isSymbolicLink() && stat.uid === owner && (stat.mode & 0o022) === 0

/**
 * Whether the helper's softnet is in place: the program root's own and
 * set-user-ID, in a directory, and its parent, only root can change.
 */
export function softnetReady(dir = SOFTNET_DIR, owner = 0): boolean {
  try {
    for (const each of [path.dirname(dir), dir]) {
      const stat = lstatSync(each)
      if (!stat.isDirectory() || !ownedBy(stat, owner)) return false
    }
    const program = lstatSync(path.join(dir, 'softnet'))
    return (
      program.isFile() &&
      ownedBy(program, owner) &&
      (program.mode & 0o4000) !== 0
    )
  } catch {
    return false
  }
}
