import assert from 'node:assert/strict'
import { NO_FILTER } from './filter.js'
import { drawnFolds, NO_FOLDS, pressFold, unfold, type Folds } from './folds.js'

const none = { filter: NO_FILTER, over: new Set<string>() }
const search = {
  filter: { ...NO_FILTER, text: 'example' },
  over: new Set(['a', 'b']),
}
const folded = (...ids: string[]): Folds =>
  ids.reduce((folds, id) => pressFold(folds, id, none), NO_FOLDS)
const drawn = (folds: Folds, opening = none): string[] =>
  [...drawnFolds(folds, opening)].sort()

describe('The map’s folds', () => {
  it('U11 opens the branches a match lies in while the filter is on, and keeps the viewer’s folds', () => {
    const folds = folded('a', 'c')
    assert.deepEqual(drawn(folds), ['a', 'c'])
    assert.deepEqual(drawn(folds, search), ['c'])
    assert.deepEqual(drawn(folds), ['a', 'c'])
    assert.equal(drawnFolds(folds, none), folds.folded, 'the same set')
  })

  it('U11 folds a branch the filter opened when its button is pressed, until another filter', () => {
    const shut = pressFold(folded('a', 'c'), 'a', search)
    assert.deepEqual(drawn(shut, search), ['a', 'c'])
    assert.deepEqual(drawn(pressFold(shut, 'b', search), search), [
      'a',
      'b',
      'c',
    ])
    const other = { ...search, filter: { ...search.filter, text: 'other' } }
    assert.deepEqual(drawn(shut, other), ['c'])
    assert.deepEqual(drawn(pressFold(shut, 'b', other), other), ['b', 'c'])
    // Pressed again, it opens, and stays open without the filter.
    const again = pressFold(shut, 'a', search)
    assert.deepEqual(drawn(again, search), ['c'])
    assert.deepEqual(drawn(again), ['c'])
  })

  it('U11 opens what is over an object, and is itself when that is open', () => {
    const folds = folded('a', 'c')
    assert.deepEqual(drawn(unfold(folds, new Set(['a', 'b']))), ['c'])
    assert.equal(unfold(folds, new Set(['b'])), folds)
  })
})
