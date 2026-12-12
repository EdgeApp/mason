import assert from 'node:assert/strict'
import { describe, it } from 'mocha'
import {
  asBrowserProbe,
  asEngineDevice,
  asNodeBrowsersView,
  type BrowserProbe,
  nodeBrowsersCheckPath,
  nodeBrowsersPath,
} from '../shared/api/testDevices.js'
import {
  browsersInput,
  BrowsersRefusal,
  defaultSettings,
  effectiveCounts,
  supportedSets,
  withdrawnSets,
} from './nodeBrowsers.js'

/** U1's Mac with Chrome stable: every capability. */
const MAC: BrowserProbe = {
  state: 'ok',
  source: 'chrome',
  browser: 'Chrome/131.0.6778.86',
  renderer:
    'ANGLE (Apple, ANGLE Metal Renderer: Apple M2, Unspecified Version)',
  gpu: true,
  videoDecode: true,
  hevc: true,
  checkedAt: '2026-12-10T12:00:00Z',
}

/** U2's Linux without a GPU: a browser, no capability. */
const SOFTWARE: BrowserProbe = {
  state: 'ok',
  source: 'chromium',
  browser: 'Chrome/131.0.6778.86',
  renderer: 'SwiftShader',
  gpu: false,
  videoDecode: false,
  hevc: false,
}

const GPU_ONLY: BrowserProbe = { ...MAC, videoDecode: false, hevc: false }

/** A value as JSON carries it: no undefined fields. */
const plain = (value: unknown): unknown =>
  JSON.parse(JSON.stringify(value)) as unknown

const ALL_ON = { generic: 2, gpu: 1, videoDecode: 1, hevc: 1 }

const node = (
  probe: BrowserProbe | null,
): { name: string; probe: BrowserProbe | null } => ({
  name: 'Bench',
  probe,
})

describe('A node’s browsers on the master', () => {
  it('U26: accepts the four sets as counts 0–16, refuses anything else, and a missing set keeps its stored count', () => {
    const stored = defaultSettings()
    assert.deepEqual(stored, { generic: 0, gpu: 0, videoDecode: 0, hevc: 0 })
    const supported = supportedSets(MAC)
    assert.deepEqual(
      browsersInput({ sets: ALL_ON }, stored, supported, node(MAC)),
      ALL_ON,
    )
    // 0 is accepted: the set is off.
    assert.deepEqual(
      browsersInput(
        { sets: { generic: 0, gpu: 16, videoDecode: 0, hevc: 0 } },
        defaultSettings(ALL_ON),
        supported,
        node(MAC),
      ),
      { generic: 0, gpu: 16, videoDecode: 0, hevc: 0 },
    )
    const refused = (body: unknown, message: RegExp): void => {
      assert.throws(
        () => browsersInput(body, stored, supported, node(MAC)),
        (error: Error) =>
          error instanceof BrowsersRefusal && message.test(error.message),
      )
    }
    refused(null, /^Expected \{sets\}$/)
    refused([], /^Expected \{sets\}$/)
    refused({ sets: ALL_ON, extra: 1 }, /^The browsers have no field extra$/)
    refused({ sets: [] }, /^sets maps each capability set to its count$/)
    refused({}, /^sets maps each capability set to its count$/)
    refused(
      { sets: { av1: 1 } },
      /^"av1" is not a capability set; the sets are generic, gpu, videoDecode, hevc$/,
    )
    for (const count of [
      17,
      -1,
      1.5,
      '2',
      null,
      true,
      { enabled: true, count: 1 },
      [1],
    ])
      refused(
        { sets: { hevc: count } },
        /^sets\.hevc is a whole number from 0 to 16; 0 is off$/,
      )
    // A missing set keeps the count it had.
    const kept = browsersInput(
      { sets: { generic: 3 } },
      defaultSettings({ gpu: 5 }),
      supported,
      node(MAC),
    )
    assert.deepEqual(kept, { generic: 3, gpu: 5, videoDecode: 0, hevc: 0 })
    // A stored value in another shape (or out of range) reads as 0.
    assert.deepEqual(
      defaultSettings({ gpu: { enabled: true, count: 2 }, hevc: 40 }),
      { generic: 0, gpu: 0, videoDecode: 0, hevc: 0 },
    )
  })

  it('U27: a set the probe does not support is saved only as stored or 0; with no probe only Generic changes', () => {
    const supported = supportedSets(GPU_ONLY)
    assert.throws(
      () =>
        browsersInput(
          { sets: { hevc: 1 } },
          defaultSettings(),
          supported,
          node(GPU_ONLY),
        ),
      {
        message:
          'Bench does not detect video decode and HEVC; Re-check if that has changed',
      },
    )
    const stored = defaultSettings({ hevc: 2 })
    // Its stored value passes (a withdrawn set saved unchanged), and a
    // missing set keeps it.
    assert.equal(
      browsersInput(
        { sets: { gpu: 4, hevc: 2 } },
        stored,
        supported,
        node(GPU_ONLY),
      ).hevc,
      2,
    )
    assert.equal(
      browsersInput({ sets: { gpu: 4 } }, stored, supported, node(GPU_ONLY))
        .hevc,
      2,
    )
    // So does turning it off with 0.
    assert.equal(
      browsersInput({ sets: { hevc: 0 } }, stored, supported, node(GPU_ONLY))
        .hevc,
      0,
    )
    // A changed count on a withdrawn set is refused.
    assert.throws(
      () =>
        browsersInput({ sets: { hevc: 3 } }, stored, supported, node(GPU_ONLY)),
      /does not detect video decode and HEVC/,
    )
    // No probe yet: Generic only.
    assert.deepEqual(supportedSets(null), ['generic'])
    assert.equal(
      browsersInput(
        { sets: { generic: 4 } },
        defaultSettings(),
        supportedSets(null),
        node(null),
      ).generic,
      4,
    )
    assert.throws(
      () =>
        browsersInput(
          { sets: { gpu: 1 } },
          defaultSettings(),
          supportedSets(null),
          node(null),
        ),
      { message: 'Bench does not detect GPU; Re-check if that has changed' },
    )
    // A node that found no browser offers nothing, Generic included.
    const none: BrowserProbe = {
      state: 'noBrowser',
      gpu: false,
      videoDecode: false,
      hevc: false,
    }
    assert.throws(
      () =>
        browsersInput(
          { sets: { generic: 1 } },
          defaultSettings(),
          supportedSets(none),
          node(none),
        ),
      {
        message:
          'Bench does not detect a browser; Re-check if that has changed',
      },
    )
  })

  it('U28: the supported sets, the counts and the withdrawn sets from the Mac and the software-only probes', () => {
    assert.deepEqual(supportedSets(MAC), [
      'generic',
      'gpu',
      'videoDecode',
      'hevc',
    ])
    assert.deepEqual(supportedSets(SOFTWARE), ['generic'])
    assert.deepEqual(supportedSets(GPU_ONLY), ['generic', 'gpu'])
    assert.deepEqual(
      supportedSets({ ...MAC, state: 'failed', error: 'no launch answered' }),
      [],
    )
    // Checking: the last result's capabilities; none yet is Generic only.
    assert.deepEqual(supportedSets({ ...GPU_ONLY, state: 'checking' }), [
      'generic',
      'gpu',
    ])
    assert.deepEqual(
      supportedSets({
        state: 'checking',
        gpu: false,
        videoDecode: false,
        hevc: false,
      }),
      ['generic'],
    )
    // Checking after a result that found no browser (its source kept, no
    // browser): none, as the engine and the card count it.
    assert.deepEqual(
      supportedSets({
        state: 'checking',
        source: 'chromium',
        gpu: false,
        videoDecode: false,
        hevc: false,
      }),
      [],
    )
    // gpu at 0 is off: neither offered nor withdrawn.
    const sets = { ...ALL_ON, gpu: 0 }
    assert.deepEqual(effectiveCounts(sets), {
      generic: 2,
      gpu: 0,
      videoDecode: 1,
      hevc: 1,
    })
    assert.deepEqual(effectiveCounts(sets, supportedSets(SOFTWARE)), {
      generic: 2,
      gpu: 0,
      videoDecode: 0,
      hevc: 0,
    })
    assert.deepEqual(withdrawnSets(sets, supportedSets(MAC), MAC), [])
    assert.deepEqual(withdrawnSets(sets, supportedSets(SOFTWARE), SOFTWARE), [
      { set: 'videoDecode', count: 1, missing: ['gpu', 'videoDecode'] },
      { set: 'hevc', count: 1, missing: ['gpu', 'videoDecode', 'hevc'] },
    ])
    assert.deepEqual(
      withdrawnSets(ALL_ON, supportedSets(GPU_ONLY), GPU_ONLY).map((w) => [
        w.set,
        w.missing,
      ]),
      [
        ['videoDecode', ['videoDecode']],
        ['hevc', ['videoDecode', 'hevc']],
      ],
    )
    assert.deepEqual(withdrawnSets(ALL_ON, supportedSets(null), null)[0], {
      set: 'gpu',
      count: 1,
      missing: ['gpu'],
    })
  })

  it('U38: the shared cleaners keep a browser’s features and the probe without its binary', () => {
    assert.deepEqual(
      asEngineDevice({
        id: 'browser-gpu-1@w1',
        platform: 'web',
        kind: 'browser',
        features: ['gpu'],
      }).features,
      ['gpu'],
    )
    assert.equal(
      asEngineDevice({ id: 'a', platform: 'android' }).features,
      undefined,
    )
    const probe = asBrowserProbe({
      ...MAC,
      binary: '/Applications/Chrome',
      fingerprint: 'x',
      gpuBackend: ['--use-angle=metal'],
    })
    assert.deepEqual(plain(probe), MAC)
    assert.deepEqual(plain(asBrowserProbe({ state: 'checking' })), {
      state: 'checking',
      gpu: false,
      videoDecode: false,
      hevc: false,
    })
    assert.throws(() => asBrowserProbe({ state: 'sleeping' }))
    assert.equal(nodeBrowsersPath('a:b'), '/api/v2/nodes/a%3Ab/browsers')
    assert.equal(
      nodeBrowsersCheckPath('master'),
      '/api/v2/nodes/master/browsers/check',
    )
    const view = {
      node: { fingerprint: 'f', name: 'n', role: 'worker', connected: true },
      probe: null,
      sets: ALL_ON,
      supported: ['generic'],
      withdrawn: [{ set: 'gpu', count: 1, missing: ['gpu'] }],
      total: 2,
      applied: null,
      pending: false,
    }
    assert.deepEqual(plain(asNodeBrowsersView(view)), view)
  })
})
