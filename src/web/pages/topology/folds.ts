// Which branches of the map are drawn folded, pure: the viewer's own folds,
// less those a match lies in while a search or a filter is on.
import type { Filter } from './filter.js'

export interface Folds {
  /** The branches the viewer has folded, which no filter changes. */
  folded: ReadonlySet<string>
  /** Those of them folded while this filter was on: they stay so under it. */
  shut: { filter: Filter; ids: ReadonlySet<string> } | undefined
}

export const NO_FOLDS: Folds = { folded: new Set(), shut: undefined }

/** What a filter asks of the folds: the branches its matches lie in, which are drawn open. */
export interface Opening {
  filter: Filter
  over: ReadonlySet<string>
}

const shutUnder = (folds: Folds, filter: Filter): ReadonlySet<string> =>
  folds.shut?.filter === filter ? folds.shut.ids : new Set()

/** The branches drawn folded. */
export function drawnFolds(
  folds: Folds,
  { filter, over }: Opening,
): ReadonlySet<string> {
  const { folded } = folds
  const shut = shutUnder(folds, filter)
  const drawn = [...folded].filter((id) => !over.has(id) || shut.has(id))
  return drawn.length === folded.size ? folded : new Set(drawn)
}

/** An object's fold button pressed: its branch opens if it is drawn folded, and folds if not. */
export function pressFold(folds: Folds, id: string, opening: Opening): Folds {
  const folded = new Set(folds.folded)
  if (drawnFolds(folds, opening).has(id)) {
    folded.delete(id)
    return { ...folds, folded }
  }
  const { filter } = opening
  return {
    folded: folded.add(id),
    shut: { filter, ids: new Set([...shutUnder(folds, filter), id]) },
  }
}

/** With these branches open; itself when they are. */
export const unfold = (folds: Folds, ids: ReadonlySet<string>): Folds =>
  [...folds.folded].some((id) => ids.has(id))
    ? {
        ...folds,
        folded: new Set([...folds.folded].filter((id) => !ids.has(id))),
      }
    : folds
