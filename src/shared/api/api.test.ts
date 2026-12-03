import assert from 'node:assert/strict'
import { describe, it } from 'mocha'
import {
  asCompleteData,
  asLayoutStage,
  asProjectCard,
  asRecord,
  asRunPage,
  runPath,
} from './index.js'
import { asString } from 'cleaners'
import { readFileSync } from 'node:fs'
import { DEVICE_FARM_BOUNDS } from './settings.js'

describe('The shared contract’s cleaners', () => {
  it('reads a record, a stage’s matrix and a registration’s end, and refuses what is not one', () => {
    assert.deepEqual(asRecord(asString)({ a: 'b' }), { a: 'b' })
    for (const bad of [null, [], 'text'])
      assert.throws(() => asRecord(asString)(bad), /Expected an object/)
    const stage = {
      name: 'android',
      kind: 'stage',
      needs: [],
      matrix: { arch: 'arm64', api: 35, debug: false },
    }
    assert.deepEqual(asLayoutStage(stage), { ...stage, group: undefined })
    assert.throws(
      () => asLayoutStage({ ...stage, matrix: { arch: ['arm64'] } }),
      /Expected a string, number or boolean/,
    )
    assert.deepEqual(asCompleteData({ state: 'registering' }), {
      state: 'registering',
    })
    assert.deepEqual(
      asCompleteData({
        state: 'registered',
        device: { id: 3, model: 'iPhone' },
      }),
      { state: 'registered', device: { id: 3, model: 'iPhone' } },
    )
    assert.throws(() => asCompleteData({ state: 'registered' }))
    assert.throws(() => asCompleteData({ state: 'lost' }))
    assert.throws(
      () =>
        asProjectCard({
          id: 1,
          slug: 'p',
          name: 'P',
          defaultBranch: null,
          webhook: 'yes',
          runs: [],
          apps: [],
        }),
      /Expected a boolean/,
    )
    assert.throws(() => asRunPage({ id: 'r' }))
    assert.equal(
      runPath('a b', ['graph', 'steps']),
      '/api/v2/runs/a%20b?include=graph,steps',
    )
  })
})

describe('Device Farm’s limit bounds', () => {
  it('are the ones the engine checks its push against', () => {
    const go = readFileSync('engine/pkg/masonengine/devicefarm.go', 'utf8')
    const pair = (names: string): number[] => {
      const line = go.match(
        new RegExp(
          `^\\s*${names}\\s*=\\s*([\\d_]+)(?:,\\s*([\\d_]+))?\\s*$`,
          'm',
        ),
      )
      assert(line != null, `${names} in devicefarm.go`)
      return line
        .slice(1)
        .filter((value) => value != null)
        .map((value) => Number(value.replaceAll('_', '')))
    }
    const bounds = DEVICE_FARM_BOUNDS
    assert.deepEqual(pair('maxDeviceFarmDevices'), [bounds.maxDevices.max])
    assert.equal(bounds.maxDevices.min, 0)
    assert.deepEqual(pair('minIdleReleaseSec, maxIdleReleaseSec'), [
      bounds.idleReleaseMinutes.min * 60,
      bounds.idleReleaseMinutes.max * 60,
    ])
    assert.deepEqual(pair('minSessionMinutes, maxSessionMinutes'), [
      bounds.sessionMinutes.min,
      bounds.sessionMinutes.max,
    ])
    // The engine refuses a negative maxDevices, as the master does.
    assert.match(
      go,
      /b\.MaxDevices < 0 \|\| b\.MaxDevices > maxDeviceFarmDevices/,
    )
  })
})
