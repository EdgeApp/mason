import assert from 'node:assert/strict'
import { describe, it } from 'mocha'
import {
  asCompleteData,
  asLayoutStage,
  asProjectCard,
  asRecord,
  asRunPage,
  asTestSpace,
  asTestSpaceCreated,
  asTestSpaces,
  runPath,
  testSpaceCorsPath,
  testSpacePath,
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
  it('reads test Spaces and a create’s answer, and refuses one missing a field', () => {
    const space = {
      name: 'mason-ts-0123456789abcdef',
      region: 'sfo3',
      endpoint: 'https://sfo3.digitaloceanspaces.com',
      bucketUrl:
        'https://mason-ts-0123456789abcdef.sfo3.digitaloceanspaces.com',
      owner: 'account:1',
      ownerLabel: 'Mona',
      state: 'deleted',
      createdAt: 1,
      expiresAt: 2,
      bytes: 0,
      deletedAt: 3,
      deleteReason: 'expired',
    }
    assert.deepEqual(asTestSpace(space), {
      ...space,
      measuredAt: undefined,
      error: undefined,
      cors: undefined,
      labels: [],
    })
    // cors: a rule with its defaults filled in reads back as it is.
    const cors = {
      origins: ['https://example.com'],
      methods: ['GET', 'PUT'],
      allowedHeaders: ['*'],
      maxAgeSeconds: 3000,
    }
    assert.deepEqual(asTestSpace({ ...space, cors }).cors, cors)
    // labels: read as given; an older master's answer without them reads [].
    assert.deepEqual(asTestSpace({ ...space, labels: ['ci'] }).labels, ['ci'])
    assert.throws(() => asTestSpace({ ...space, labels: [7] }))
    assert.throws(() =>
      asTestSpace({ ...space, cors: { ...cors, methods: ['PATCH'] } }),
    )
    assert.equal(asTestSpaces({ spaces: [space] }).spaces.length, 1)
    assert.throws(() => asTestSpace({ ...space, state: 'lost' }))
    const unlabelled: Partial<typeof space> = { ...space }
    delete unlabelled.ownerLabel
    assert.throws(() => asTestSpace(unlabelled))
    assert.throws(() => asTestSpaces({}))
    const created = {
      name: 'a-space',
      region: 'sfo3',
      endpoint: 'https://sfo3.digitaloceanspaces.com',
      bucketUrl: 'https://a-space.sfo3.digitaloceanspaces.com',
      accessKeyId: 'DO0000',
      secretAccessKey: 'secret',
      owner: 'key:abc',
      createdAt: 1,
      expiresAt: 2,
    }
    assert.deepEqual(asTestSpaceCreated(created), {
      ...created,
      cors: undefined,
      labels: [],
    })
    assert.deepEqual(
      asTestSpaceCreated({ ...created, labels: ['ci'] }).labels,
      ['ci'],
    )
    assert.deepEqual(asTestSpaceCreated({ ...created, cors }).cors, cors)
    const secretless: Partial<typeof created> = { ...created }
    delete secretless.secretAccessKey
    assert.throws(() => asTestSpaceCreated(secretless))
    assert.equal(testSpacePath('a space'), '/api/v2/test-storage/a%20space')
    assert.equal(
      testSpaceCorsPath('a space'),
      '/api/v2/test-storage/a%20space/cors',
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
