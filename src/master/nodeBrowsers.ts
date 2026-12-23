import {
  BROWSER_COUNT_MAX,
  BROWSER_FEATURE_NAMES,
  BROWSER_SET_FEATURES,
  BROWSER_SET_LABELS,
  BROWSER_SETS,
  type BrowserFeature,
  type BrowserProbe,
  type BrowserCounts,
  type BrowserSet,
  type PushedBrowsers,
  type WithdrawnBrowsers,
} from '../shared/api/testDevices.js'

/** A browsers body a manager may correct: a 400 with this sentence. */
export class BrowsersRefusal extends Error {}

/** Every set's browser count, 0 to 16; 0 is off. */
export type BrowserSettings = BrowserCounts

/** A pool machine with less life than this left offers no browser. */
export const END_OF_LIFE_MS = 10 * 60_000

/** A whole number of browsers a set may hold: 0 (off) to 16. */
const isCount = (value: unknown): value is number =>
  typeof value === 'number' &&
  Number.isInteger(value) &&
  value >= 0 &&
  value <= BROWSER_COUNT_MAX

/** Every set's stored count; a set never set (or stored in another shape) is 0. */
export function defaultSettings(
  stored?: Partial<Record<BrowserSet, unknown>>,
): BrowserSettings {
  const out = {} as BrowserSettings
  for (const set of BROWSER_SETS) {
    const count = stored?.[set]
    out[set] = isCount(count) ? count : 0
  }
  return out
}

/**
 * The sets a probe supports, least capable first: `generic` when it found a
 * browser, then each set whose features it all detected. A probe that is
 * `checking` counts with the last result's: found when that result named a
 * browser (it was `ok`), as the engine and the card count it. One that
 * carries no result yet (checking a node never probed, no `source`), like
 * no probe at all, supports Generic only, so a manager can configure a
 * node before its first report; one whose last result found no browser
 * supports none.
 */
export function supportedSets(probe: BrowserProbe | null): BrowserSet[] {
  const found =
    probe != null &&
    (probe.state === 'ok' ||
      (probe.state === 'checking' && probe.browser != null))
  if (!found)
    return probe == null || (probe.state === 'checking' && probe.source == null)
      ? ['generic']
      : []
  return BROWSER_SETS.filter((set) =>
    BROWSER_SET_FEATURES[set].every((feature) => probe[feature]),
  )
}

/**
 * Each set's count as the engine gets it. With `supported`, an unsupported
 * set counts 0 (what the node offers); without it, the stored counts, which
 * the engine withdraws by its own probe.
 */
export function effectiveCounts(
  sets: BrowserSettings,
  supported?: BrowserSet[],
): PushedBrowsers {
  const out = {} as PushedBrowsers
  for (const set of BROWSER_SETS)
    out[set] = supported == null || supported.includes(set) ? sets[set] : 0
  return out
}

/** The sets with browsers that the probe does not support, with their counts and what it lacks. */
export function withdrawnSets(
  sets: BrowserSettings,
  supported: BrowserSet[],
  probe: BrowserProbe | null,
): WithdrawnBrowsers[] {
  return BROWSER_SETS.filter(
    (set) => sets[set] > 0 && !supported.includes(set),
  ).map((set) => ({
    set,
    count: sets[set],
    missing: BROWSER_SET_FEATURES[set].filter(
      (feature) => probe == null || !probe[feature],
    ),
  }))
}

/**
 * The browsers of counts that serve a set: its own, and those of every
 * more capable set whose features cover it, as the engine places a lease
 * on the least capable free one. Above 0, the counts offer the set.
 */
export function servingCount(counts: BrowserCounts, set: BrowserSet): number {
  const needs = BROWSER_SET_FEATURES[set]
  let total = 0
  for (const other of BROWSER_SETS)
    if (needs.every((feature) => BROWSER_SET_FEATURES[other].includes(feature)))
      total += counts[other]
  return total
}

/**
 * Takes up to `need` browsers serving a set out of `counts`, the least
 * capable first, as the engine places a lease; returns how many it took.
 */
export function takeBrowsers(
  counts: BrowserCounts,
  set: BrowserSet,
  need: number,
): number {
  const needs = BROWSER_SET_FEATURES[set]
  let taken = 0
  for (const other of BROWSER_SETS) {
    if (taken >= need) break
    if (
      !needs.every((feature) => BROWSER_SET_FEATURES[other].includes(feature))
    )
      continue
    const take = Math.min(counts[other], need - taken)
    counts[other] -= take
    taken += take
  }
  return taken
}

/** A list in a sentence: "a", "a and b", "a, b and c". */
export function sentenceList(items: string[]): string {
  if (items.length <= 1) return items[0] ?? ''
  return `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`
}

/** The features of sets, each once, least capable set's first. */
export const featuresOf = (sets: BrowserSet[]): BrowserFeature[] => [
  ...new Set(sets.flatMap((set) => BROWSER_SET_FEATURES[set])),
]

/** Sets' names in a sentence: "Generic and GPU". */
export const setNames = (sets: BrowserSet[]): string =>
  sentenceList(sets.map((set) => BROWSER_SET_LABELS[set]))

/** Features' names in a sentence: "GPU and video decode". */
export const featureNames = (features: BrowserFeature[]): string =>
  sentenceList(features.map((feature) => BROWSER_FEATURE_NAMES[feature]))

/**
 * A browser pool's warning for a set it asks browsers of that its probe
 * record (`supported`) does not support: the sheet's notice and its save's
 * answer.
 */
export function probeWarning(
  name: string,
  set: BrowserSet,
  supported: BrowserSet[],
): string {
  const browsers = `its ${BROWSER_SET_LABELS[set]} browsers will not be offered`
  if (supported.length === 0)
    return `The ${name} pool’s machines last found no browser, so ${browsers}`
  const has = featuresOf(supported)
  const lacks = BROWSER_SET_FEATURES[set].filter(
    (feature) => !has.includes(feature),
  )
  return `The ${name} pool’s machines last offered ${setNames(supported)} only (no ${featureNames(lacks)}), so ${browsers}`
}

/**
 * A saved browser pool's warnings: one for each set it asks browsers of
 * that its probe record does not support. None before any record.
 */
export function probeWarnings(
  name: string,
  counts: BrowserCounts,
  supported: BrowserSet[] | undefined,
): string[] {
  if (supported == null) return []
  return BROWSER_SETS.filter(
    (set) => counts[set] > 0 && !supported.includes(set),
  ).map((set) => probeWarning(name, set, supported))
}

/**
 * A `PUT …/browsers` body checked: only `sets`, with only the four set
 * keys, each a whole count from 0 (off) to 16; a missing set keeps its
 * stored count. A set the node's probe does not support may be saved only
 * as stored, or 0.
 */
export function browsersInput(
  body: unknown,
  stored: BrowserSettings,
  supported: BrowserSet[],
  node: { name: string; probe: BrowserProbe | null },
): BrowserSettings {
  if (body == null || typeof body !== 'object' || Array.isArray(body))
    throw new BrowsersRefusal('Expected {sets}')
  const value = body as Record<string, unknown>
  for (const field of Object.keys(value))
    if (field !== 'sets')
      throw new BrowsersRefusal(
        `The browsers have no field ${field.slice(0, 40)}`,
      )
  const raw = value.sets
  if (raw == null || typeof raw !== 'object' || Array.isArray(raw))
    throw new BrowsersRefusal('sets maps each capability set to its count')
  const given = raw as Record<string, unknown>
  for (const key of Object.keys(given))
    if (!(BROWSER_SETS as readonly string[]).includes(key))
      throw new BrowsersRefusal(
        `${JSON.stringify(key.slice(0, 40))} is not a capability set; the sets are ${BROWSER_SETS.join(', ')}`,
      )
  const out = {} as BrowserSettings
  for (const set of BROWSER_SETS) {
    const count = given[set]
    if (count === undefined) {
      out[set] = stored[set]
      continue
    }
    if (!isCount(count))
      throw new BrowsersRefusal(
        `sets.${set} is a whole number from 0 to ${BROWSER_COUNT_MAX}; 0 is off`,
      )
    out[set] = count
  }
  for (const set of BROWSER_SETS) {
    if (supported.includes(set) || out[set] === 0) continue
    if (stored[set] === out[set]) continue
    const missing: BrowserFeature[] = BROWSER_SET_FEATURES[set].filter(
      (feature) => node.probe == null || !node.probe[feature],
    )
    const what =
      missing.length === 0
        ? 'a browser'
        : sentenceList(missing.map((feature) => BROWSER_FEATURE_NAMES[feature]))
    throw new BrowsersRefusal(
      `${node.name} does not detect ${what}; Re-check if that has changed`,
    )
  }
  return out
}
