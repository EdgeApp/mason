import { lstatSync, readdirSync, readlinkSync, realpathSync } from 'node:fs'
import path from 'node:path'

/** What a check reads of a file; undefined when there is none. */
export type FileOwner = (file: string) =>
  | {
      uid: number
      mode: number
      isDirectory(): boolean
      isSymbolicLink(): boolean
    }
  | undefined

/** A file that an account other than root can change: whose it is, or which others can write. */
export interface Changeable {
  file: string
  uid: number
}

const onDisk: FileOwner = (file) => lstatSync(file, { throwIfNoEntry: false })

/**
 * The first file that an account other than root can change, or undefined
 * when there is none: on the way to each path, links followed, and, for a
 * directory, in all of it. Each must belong to root and be writable by no
 * one else, as sshd asks of the files it trusts.
 */
export function changeableByOthers(
  paths: string[],
  owner: FileOwner = onDisk,
): Changeable | undefined {
  let found: Changeable | undefined
  const bad = (file: string): boolean => {
    const stat = owner(file)
    if (stat == null) return false
    // A link's own mode means nothing: who owns it and its directory do.
    if (stat.uid === 0 && (stat.isSymbolicLink() || (stat.mode & 0o022) === 0))
      return false
    found = { file, uid: stat.uid }
    return true
  }
  /** Checks each step from `/` to a file; its path without links, or undefined. */
  const reach = (file: string): string | undefined => {
    let at = '/'
    if (bad(at)) return undefined
    const steps = path.resolve(file).split(path.sep).filter(Boolean)
    for (let links = 0; steps.length > 0; ) {
      const next = path.join(at, steps.shift()!)
      if (bad(next)) return undefined
      if (owner(next)?.isSymbolicLink() !== true) {
        at = next
        continue
      }
      if (++links > 40) throw new Error(`Too many links on the way to ${file}`)
      const target = path.resolve(at, readlinkSync(next))
      steps.unshift(...target.split(path.sep).filter(Boolean))
      at = '/'
    }
    return at
  }
  const seen = new Set<string>()
  const clean = (file: string): boolean => {
    const real = reach(file)
    return real != null && whole(real)
  }
  const whole = (file: string): boolean => {
    if (seen.has(file)) return true
    seen.add(file)
    if (owner(file)?.isDirectory() !== true) return true
    return readdirSync(file).every((name) => {
      const entry = path.join(file, name)
      if (bad(entry)) return false
      return owner(entry)?.isSymbolicLink() === true
        ? clean(entry)
        : whole(entry)
    })
  }
  paths.every(clean)
  return found
}

/**
 * The first file of a program that an account other than root can change,
 * or undefined when root may run it. `program` is what a service starts: a
 * release's `bin/masond`, or Node and a script. Checked are the way to each
 * and all the code beside the last one (the whole release), with the shared
 * Node its `node` link leads to. `renewable` says that installing the same
 * release again as root replaces that file, or the `current` link.
 */
export function programChangeable(
  program: string[],
  owner?: FileOwner,
): (Changeable & { renewable: boolean }) | undefined {
  const files = program.filter((word) => path.isAbsolute(word))
  let code: string | undefined
  try {
    code = path.resolve(realpathSync(files.at(-1) ?? ''), '../..')
  } catch {}
  const found = changeableByOthers(
    [...files, ...(code == null ? [] : [code])],
    owner,
  )
  if (found == null) return undefined
  const inside = (dir: string): boolean =>
    found.file === dir || found.file.startsWith(dir + path.sep)
  return {
    ...found,
    renewable:
      code != null &&
      (inside(code) ||
        ['current', 'node'].some((name) =>
          inside(path.join(path.dirname(code!), name)),
        )),
  }
}
