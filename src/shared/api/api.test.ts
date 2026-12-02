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
  testSpacePath,
} from './index.js'
import { asString } from 'cleaners'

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
    })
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
    assert.deepEqual(asTestSpaceCreated(created), created)
    const secretless: Partial<typeof created> = { ...created }
    delete secretless.secretAccessKey
    assert.throws(() => asTestSpaceCreated(secretless))
    assert.equal(testSpacePath('a space'), '/api/v2/test-storage/a%20space')
  })
})
