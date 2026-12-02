/**
 * Dotted versions (`24.04`, `12`, `9`) and the ranges a test-machine request
 * names them by. Versions compare part by part, a missing part being 0, so
 * `24.04` equals `24.4`; a record keeps the catalog's own text.
 */

const VERSION = /^[0-9]+(?:\.[0-9]+)*$/

/** A version's parts, or undefined when it is not dot-separated integers. */
export function versionParts(text: string): number[] | undefined {
  if (!VERSION.test(text)) return undefined
  return text.split('.').map(Number)
}

/** Negative, zero or positive as `a` is older than, equal to or newer than `b`. */
export function compareVersions(a: string, b: string): number {
  const x = versionParts(a) ?? []
  const y = versionParts(b) ?? []
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const diff = (x[i] ?? 0) - (y[i] ?? 0)
    if (diff !== 0) return diff
  }
  return 0
}

type Comparator = (version: string) => boolean

/** The version just past `parts` at `index`: `24.04` at 0 is `25`, at 1 `24.5`. */
const bump = (parts: number[], index: number): string =>
  [...parts.slice(0, index), parts[index]! + 1].join('.')

function comparator(word: string): Comparator | undefined {
  if (word === '*') return () => true
  const match = /^(>=|<=|>|<|=|\^|~)?(.*)$/.exec(word)!
  const operator = match[1] ?? '='
  const text = match[2]!
  const parts = versionParts(text)
  if (parts == null) return undefined
  const cmp = (version: string): number => compareVersions(version, text)
  switch (operator) {
    case '>=':
      return (version) => cmp(version) >= 0
    case '>':
      return (version) => cmp(version) > 0
    case '<=':
      return (version) => cmp(version) <= 0
    case '<':
      return (version) => cmp(version) < 0
    case '^': {
      const next = bump(parts, 0)
      return (version) =>
        cmp(version) >= 0 && compareVersions(version, next) < 0
    }
    case '~': {
      const next = bump(parts, parts.length - 1)
      return (version) =>
        cmp(version) >= 0 && compareVersions(version, next) < 0
    }
    default:
      return (version) => cmp(version) === 0
  }
}

/** A parsed range: its text, and whether a version is in it. */
export interface VersionRange {
  text: string
  holds(version: string): boolean
}

/**
 * A range: space-separated comparators, all of which must hold. Each is
 * `>=`, `>`, `<=`, `<`, `=` or a bare version (exact), `^v` (from v to the
 * next first part), `~v` (from v to the next last part: `~24.04` is
 * `>=24.04 <24.05`) or `*`, separated by single spaces. Anything else
 * is refused.
 */
export function parseRange(text: string): VersionRange {
  // An empty comparator (an empty range, or a doubled, leading or trailing
  // space) is refused like any other unreadable one.
  const words = text.split(' ')
  const comparators = words.map((word) =>
    word === '' ? undefined : comparator(word),
  )
  if (comparators.some((entry) => entry == null))
    throw new Error(`Version range ${text} is invalid`)
  return {
    text,
    holds: (version) =>
      versionParts(version) != null &&
      comparators.every((entry) => entry!(version)),
  }
}
