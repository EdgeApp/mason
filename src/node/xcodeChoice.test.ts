import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { describe, it } from 'mocha'
import type { XcodeInstall } from '../worker/tools/versions.js'
import {
  chooseXcode,
  installedXcodes,
  readIphoneSdk,
  scanNodeXcodes,
  type InstalledXcode,
} from './xcodeChoice.js'

const root = (name: string): string =>
  mkdtempSync(path.join(realpathSync(process.env.MASON_TEST_ROOT!), name))

function xcode(version: string, sdk: string, beta = false): InstalledXcode {
  const app = `/Applications/Xcode-${version}${beta ? '-beta' : ''}.app`
  return {
    name: `Xcode ${version}${beta ? ' beta' : ''}`,
    version,
    path: app,
    beta,
    sdk,
    developerDir: `${app}/Contents/Developer`,
  }
}

const chosen = (
  xcodes: InstalledXcode[],
  ios: string[],
): string | undefined => {
  const choice = chooseXcode(xcodes, ios, 'kefir')
  return 'xcode' in choice ? choice.xcode.path : undefined
}

describe('The Xcode a node builds WebDriverAgent with', () => {
  it('is the newest whose iPhoneOS SDK covers every shared iPhone', () => {
    const x26 = xcode('26.6', '26.6')
    const x27 = xcode('27.1', '27.1')
    assert.equal(chosen([x26, x27], ['26.6']), x27.path)
    assert.equal(chosen([x27, x26], ['26.6']), x27.path)
    // A patch release of iOS needs only its major.minor.
    assert.equal(chosen([x26], ['26.6.1']), x26.path)
    // Two iOS versions: the one that covers both.
    assert.equal(chosen([x26, x27], ['18.6', '27.1']), x27.path)
  })

  it('names the Xcode each uncovered iOS version needs when none covers them all', () => {
    const xcodes = [xcode('26.6', '26.6'), xcode('27.1', '27.1')]
    assert.deepEqual(chooseXcode(xcodes, ['26.6', '27.2'], 'kefir'), {
      needs: [{ ios: '27.2', sdk: '27.2' }],
      message:
        'No Xcode on kefir builds for iOS 27.2: install Xcode 27.2 or newer (Settings → Nodes)',
    })
    assert.deepEqual(chooseXcode(xcodes, ['27.2', '99.0.1'], 'kefir'), {
      needs: [
        { ios: '27.2', sdk: '27.2' },
        { ios: '99.0.1', sdk: '99.0' },
      ],
      message:
        'No Xcode on kefir builds for iOS 27.2: install Xcode 27.2 or newer; for iOS 99.0.1: install Xcode 99.0 or newer (Settings → Nodes)',
    })
  })

  it('takes a release before a beta of the same SDK, and the newest across SDKs even when it is a beta', () => {
    const release = xcode('27.1', '27.1')
    const beta = xcode('27.1', '27.1', true)
    assert.equal(chosen([beta, release], ['26.6']), release.path)
    assert.equal(chosen([release, beta], ['26.6']), release.path)
    const newerBeta = xcode('27.1', '27.1', true)
    assert.equal(
      chosen([xcode('26.6', '26.6'), newerBeta], ['26.6']),
      newerBeta.path,
    )
    // A beta alone that covers is the choice.
    assert.equal(chosen([beta], ['27.0']), beta.path)
    // Same SDK and both releases: the newer Xcode, then the path.
    const a = { ...xcode('27.1', '27.1'), path: '/Applications/Xcode-a.app' }
    const b = { ...xcode('27.1.1', '27.1'), path: '/Applications/Xcode-b.app' }
    assert.equal(chosen([a, b], ['26.6']), b.path)
    const c = { ...a, path: '/Applications/Xcode-c.app' }
    assert.equal(chosen([c, a], ['26.6']), a.path)
  })

  it('names the SDK, not a made-up Xcode version, for an iOS before 26', () => {
    assert.deepEqual(chooseXcode([xcode('16.4', '18.5')], ['18.6'], 'kefir'), {
      needs: [{ ios: '18.6', sdk: '18.6' }],
      message:
        'No Xcode on kefir builds for iOS 18.6: install an Xcode with the iPhoneOS 18.6 SDK or newer (Settings → Nodes)',
    })
    assert.deepEqual(chooseXcode([], ['17.5', '26.0'], 'kefir'), {
      needs: [
        { ios: '17.5', sdk: '17.5' },
        { ios: '26.0', sdk: '26.0' },
      ],
      message:
        'No Xcode on kefir builds for iOS 17.5: install an Xcode with the iPhoneOS 17.5 SDK or newer; for iOS 26.0: install Xcode 26.0 or newer (Settings → Nodes)',
    })
  })

  it('with no Xcode at all, every iOS version is uncovered; an iOS version that does not read as one asks nothing', () => {
    assert.deepEqual(chooseXcode([], ['26.6'], 'mini'), {
      needs: [{ ios: '26.6', sdk: '26.6' }],
      message:
        'No Xcode on mini builds for iOS 26.6: install Xcode 26.6 or newer (Settings → Nodes)',
    })
    assert.equal(
      chosen([xcode('26.6', '26.6')], ['unknown', '17']),
      '/Applications/Xcode-26.6.app',
    )
    // An Xcode whose SDK does not read as a version is never chosen.
    assert.equal(chosen([xcode('26.6', 'n/a')], ['17.0']), undefined)
  })

  it('lists each installed Xcode with its SDK, read once per app, version and build; one whose SDK cannot be read is skipped and read again next time', async () => {
    const installs: XcodeInstall[] = [
      { version: '26.6', build: '17F1', path: '/A/Xcode.app', beta: false },
      { version: '27.1', build: '27A1', path: '/A/Xcode-27.1.app', beta: true },
      { version: '25.0', build: '25A1', path: '/A/Xcode-25.app', beta: false },
      { version: '24.0', build: '24A1', path: '/A/Xcode-24.app', beta: false },
    ]
    const reads: string[] = []
    const cache = new Map<string, Promise<string | undefined>>()
    const readSdk = async (developerDir: string): Promise<string> => {
      reads.push(developerDir)
      if (developerDir.startsWith('/A/Xcode-25.app'))
        throw new Error('xcodebuild: error: SDK "iphoneos" cannot be located')
      if (developerDir.startsWith('/A/Xcode-24.app')) return 'garbage'
      return developerDir.includes('27.1') ? '27.1' : '26.5'
    }
    const listed = await installedXcodes({
      scan: () => installs,
      readSdk,
      cache,
    })
    assert.deepEqual(listed, [
      {
        name: 'Xcode 26.6',
        version: '26.6',
        path: '/A/Xcode.app',
        beta: false,
        sdk: '26.5',
        developerDir: '/A/Xcode.app/Contents/Developer',
      },
      {
        name: 'Xcode 27.1 beta',
        version: '27.1',
        path: '/A/Xcode-27.1.app',
        beta: true,
        sdk: '27.1',
        developerDir: '/A/Xcode-27.1.app/Contents/Developer',
      },
    ])
    assert.equal(reads.length, 4)
    // Read again: an SDK that read is not asked again; one that failed is
    // (a licence accepted since, say), and is listed once it reads.
    await installedXcodes({ scan: () => installs, readSdk, cache })
    assert.deepEqual(reads.slice(4), [
      '/A/Xcode-25.app/Contents/Developer',
      '/A/Xcode-24.app/Contents/Developer',
    ])
    const fixed = async (developerDir: string): Promise<string> => {
      reads.push(developerDir)
      return '25.0'
    }
    assert.deepEqual(
      (
        await installedXcodes({ scan: () => installs, readSdk: fixed, cache })
      ).map((x) => [x.path, x.sdk]),
      [
        ['/A/Xcode.app', '26.5'],
        ['/A/Xcode-27.1.app', '27.1'],
        ['/A/Xcode-25.app', '25.0'],
        ['/A/Xcode-24.app', '25.0'],
      ],
    )
    assert.equal(reads.length, 8)
    await installedXcodes({ scan: () => installs, readSdk, cache })
    assert.equal(reads.length, 8)
    // A new version at the same path is read; so is a new build of the
    // same version (a beta updated to the next beta).
    await installedXcodes({
      scan: () => [{ ...installs[0]!, version: '26.7' }],
      readSdk,
      cache,
    })
    assert.equal(reads.length, 9)
    await installedXcodes({
      scan: () => [{ ...installs[1]!, build: '27A2' }],
      readSdk,
      cache,
    })
    assert.equal(reads.length, 10)
    assert.equal(reads[9], '/A/Xcode-27.1.app/Contents/Developer')
  })

  it('finds the Xcodes in /Applications and ~/Applications, and the one xcode-select -p names wherever it is, each once', async () => {
    const dir = root('xcode-scan-')
    const bundle = (app: string, version: string): string => {
      mkdirSync(path.join(app, 'Contents'), { recursive: true })
      writeFileSync(
        path.join(app, 'Contents', 'Info.plist'),
        `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict><key>CFBundleShortVersionString</key><string>${version}</string><key>DTXcodeBuild</key><string>${version}A</string></dict></plist>`,
      )
      return app
    }
    const system = path.join(dir, 'Applications')
    const home = path.join(dir, 'home', 'Applications')
    bundle(path.join(system, 'Xcode.app'), '26.6')
    bundle(path.join(home, 'Xcode-beta.app'), '27.1')
    const other = bundle(path.join(dir, 'Volume', 'Tools', 'Mine.app'), '27.0')
    const found = async (selected?: string): Promise<string[][]> =>
      (
        await scanNodeXcodes({
          applications: [system, home],
          selected: async () => selected,
        })
      ).map((x) => [path.relative(dir, x.path), x.version, String(x.beta)])
    const scanned = [
      ['Applications/Xcode.app', '26.6', 'false'],
      ['home/Applications/Xcode-beta.app', '27.1', 'true'],
    ]
    // An Xcode elsewhere, chosen with xcode-select -s, is found too.
    assert.deepEqual(await found(`${other}/Contents/Developer`), [
      ...scanned,
      ['Volume/Tools/Mine.app', '27.0', 'false'],
    ])
    // One already scanned is listed once; the command line tools, none,
    // or a bundle that is not an Xcode add nothing.
    for (const selected of [
      `${system}/Xcode.app/Contents/Developer/`,
      '/Library/Developer/CommandLineTools',
      `${dir}/Missing.app/Contents/Developer`,
      undefined,
    ])
      assert.deepEqual(await found(selected), scanned, String(selected))
    // And the build can choose it: the only Xcode is the selected one.
    const sdkOf = async (developerDir: string): Promise<string> =>
      developerDir.includes('Mine.app') ? '27.0' : '26.5'
    const listed = await installedXcodes({
      scan: async () =>
        await scanNodeXcodes({
          applications: [path.join(dir, 'none')],
          selected: async () => `${other}/Contents/Developer`,
        }),
      readSdk: sdkOf,
      cache: new Map(),
    })
    assert.deepEqual(chooseXcode(listed, ['26.6'], 'kefir'), {
      xcode: {
        name: 'Xcode 27.0',
        version: '27.0',
        path: other,
        beta: false,
        sdk: '27.0',
        developerDir: `${other}/Contents/Developer`,
      },
    })
  })

  it('reads an SDK with xcodebuild and that Xcode’s DEVELOPER_DIR, and scans this node’s Xcodes by default', async () => {
    const dir = root('xcode-choice-')
    const bin = path.join(dir, 'bin')
    mkdirSync(bin)
    writeFileSync(
      path.join(bin, 'xcodebuild'),
      [
        '#!/bin/sh',
        'case "$DEVELOPER_DIR" in */Broken.app/*) exit 1;; esac',
        'echo "$* from $DEVELOPER_DIR"',
        '',
      ].join('\n'),
      { mode: 0o755 },
    )
    const previous = process.env.PATH
    process.env.PATH = `${bin}:${previous ?? ''}`
    try {
      assert.equal(
        await readIphoneSdk('/Applications/X.app/Contents/Developer'),
        '-version -sdk iphoneos SDKVersion from /Applications/X.app/Contents/Developer',
      )
      await assert.rejects(
        readIphoneSdk('/Applications/Broken.app/Contents/Developer'),
      )
      // The default scan and reader: whatever this machine has, each with an SDK that reads.
      for (const found of await installedXcodes({ cache: new Map() }))
        assert.fail(
          `the fake xcodebuild reads no SDK, yet ${found.path} was listed`,
        )
    } finally {
      process.env.PATH = previous
    }
  })
})
