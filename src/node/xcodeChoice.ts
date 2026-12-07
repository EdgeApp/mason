import { execFile } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { readXcodeApp, scanXcodes } from '../worker/inventory.js'
import type { XcodeInstall } from '../worker/tools/versions.js'

/** An installed Xcode with the iPhoneOS SDK it builds against. */
export interface InstalledXcode {
  /** `Xcode 27.1`, `Xcode 27.1 beta`: how the build log and the status name it. */
  name: string
  version: string
  /** The `Xcode*.app` bundle. */
  path: string
  beta: boolean
  /** Its iPhoneOS SDK version (`xcodebuild -version -sdk iphoneos SDKVersion`). */
  sdk: string
  /** `<app>/Contents/Developer`: its `DEVELOPER_DIR`. */
  developerDir: string
}

/** The Xcode a build uses, or which Xcode each uncovered iOS version needs. */
export type XcodeChoice =
  | { xcode: InstalledXcode }
  | {
      /** Per uncovered iOS version, the lowest iPhoneOS SDK that builds for it. */
      needs: Array<{ ios: string; sdk: string }>
      message: string
    }

/** Reads an Xcode's iPhoneOS SDK version, given its `DEVELOPER_DIR`. */
export type SdkReader = (developerDir: string) => Promise<string>

/**
 * Each Xcode's SDK version, by app path, version and build, for the life
 * of masond; only a read that succeeded stays.
 */
const sdkCache = new Map<string, Promise<string | undefined>>()

/** `xcodebuild -version -sdk iphoneos SDKVersion` with that Xcode's `DEVELOPER_DIR`. */
export const readIphoneSdk: SdkReader = async (developerDir) =>
  await new Promise((resolve, reject) => {
    execFile(
      'xcodebuild',
      ['-version', '-sdk', 'iphoneos', 'SDKVersion'],
      {
        encoding: 'utf8',
        timeout: 60_000,
        env: { ...process.env, DEVELOPER_DIR: developerDir },
      },
      (error, stdout) => {
        if (error != null) reject(error)
        else resolve(stdout.trim())
      },
    )
  })

/**
 * The developer directory `xcode-select -p` reports, which only reads it;
 * none when it fails or reports nothing.
 */
export const selectedDeveloperDir = async (): Promise<string | undefined> =>
  await new Promise((resolve) => {
    execFile(
      'xcode-select',
      ['-p'],
      { encoding: 'utf8', timeout: 10_000 },
      (error, stdout) => {
        const dir = stdout?.trim() ?? ''
        resolve(error == null && dir !== '' ? dir : undefined)
      },
    )
  })

/** A path's real path, or the path itself when it does not resolve. */
function real(file: string): string {
  try {
    return realpathSync(file)
  } catch {
    return file
  }
}

/**
 * The Xcodes this node can build with: each `Xcode*.app` in
 * `/Applications` and `~/Applications`, and the Xcode whose developer
 * directory `xcode-select -p` reports, wherever it is (another volume, a
 * bundle by another name), each bundle listed once.
 */
export async function scanNodeXcodes(
  options: {
    applications?: string[]
    selected?: () => Promise<string | undefined>
  } = {},
): Promise<XcodeInstall[]> {
  const applications = options.applications ?? [
    '/Applications',
    path.join(homedir(), 'Applications'),
  ]
  const out: XcodeInstall[] = []
  const add = (install: XcodeInstall): void => {
    if (!out.some((seen) => real(seen.path) === real(install.path)))
      out.push(install)
  }
  for (const dir of applications)
    for (const found of scanXcodes(dir)) add(found)
  const developerDir = await (options.selected ?? selectedDeveloperDir)()
  const app =
    developerDir == null
      ? undefined
      : /^(.+\.app)\/Contents\/Developer\/?$/.exec(developerDir)?.[1]
  const selected = app == null ? undefined : readXcodeApp(app)
  if (selected != null) add(selected)
  return out
}

/**
 * Every Xcode `scanNodeXcodes` finds, with its iPhoneOS SDK version; one
 * whose SDK cannot be read is left out, and read again next time (a
 * licence not yet accepted, a first launch not yet run). Each SDK version
 * that reads is kept per app path, Xcode version and build (a beta
 * updated to the next beta keeps its version) for the life of masond.
 */
export async function installedXcodes(
  options: {
    scan?: () => XcodeInstall[] | Promise<XcodeInstall[]>
    readSdk?: SdkReader
    cache?: Map<string, Promise<string | undefined>>
  } = {},
): Promise<InstalledXcode[]> {
  const scan = options.scan ?? scanNodeXcodes
  const readSdk = options.readSdk ?? readIphoneSdk
  const cache = options.cache ?? sdkCache
  const out: InstalledXcode[] = []
  for (const install of await scan()) {
    const developerDir = path.join(install.path, 'Contents', 'Developer')
    const key = `${install.path}\0${install.version}\0${install.build}`
    let sdk = cache.get(key)
    if (sdk == null) {
      sdk = readSdk(developerDir).then(
        (text) => (parseVersion(text) == null ? undefined : text),
        () => undefined,
      )
      cache.set(key, sdk)
    }
    const version = await sdk
    if (version == null) {
      if (cache.get(key) === sdk) cache.delete(key)
      continue
    }
    out.push({
      name: `Xcode ${install.version}${install.beta ? ' beta' : ''}`,
      version: install.version,
      path: install.path,
      beta: install.beta,
      sdk: version,
      developerDir,
    })
  }
  return out
}

/** A version's numeric parts (`26.6.1` → [26, 6, 1]); undefined when it does not read as one. */
function parseVersion(text: string): number[] | undefined {
  const match = /^\s*(\d+(?:\.\d+)*)\s*$/.exec(text)
  if (match == null) return undefined
  return match[1]!.split('.').map(Number)
}

/** Compares two versions part by part, a missing part being 0. */
function compare(a: number[], b: number[]): number {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const d = (a[i] ?? 0) - (b[i] ?? 0)
    if (d !== 0) return d
  }
  return 0
}

/** A version's major.minor (`26.6.1` → [26, 6]). */
const majorMinor = (parts: number[]): number[] => [parts[0]!, parts[1] ?? 0]

/**
 * The Xcode that ships an iPhoneOS SDK: from SDK 26 on, Xcode and SDK
 * share their version; before it they did not (iOS 18.x came with Xcode
 * 16.x), so the SDK is named instead of a made-up Xcode version.
 */
function xcodeFor(sdk: string): string {
  return Number(sdk.split('.')[0]) >= 26
    ? `Xcode ${sdk}`
    : `an Xcode with the iPhoneOS ${sdk} SDK`
}

/**
 * The Xcode to build for these iOS versions: of those whose iPhoneOS SDK
 * major.minor is at least every version's major.minor, the one with the
 * highest SDK version (a beta is a candidate like a release; only between
 * two with the same SDK version does the release come first). With none,
 * which SDK each uncovered version needs, and the sentence that says so.
 * An iOS version that does not read as one asks nothing.
 */
export function chooseXcode(
  xcodes: InstalledXcode[],
  iosVersions: string[],
  node: string,
): XcodeChoice {
  const wanted = iosVersions
    .map((ios) => ({ ios, parts: parseVersion(ios) }))
    .filter(
      (entry): entry is { ios: string; parts: number[] } => entry.parts != null,
    )
  const covers = (sdk: number[], ios: number[]): boolean =>
    compare(majorMinor(sdk), majorMinor(ios)) >= 0
  const candidates = xcodes
    .map((xcode) => ({ xcode, sdk: parseVersion(xcode.sdk) }))
    .filter(
      (entry): entry is { xcode: InstalledXcode; sdk: number[] } =>
        entry.sdk != null &&
        wanted.every((version) => covers(entry.sdk!, version.parts)),
    )
    .sort(
      (a, b) =>
        compare(b.sdk, a.sdk) ||
        Number(a.xcode.beta) - Number(b.xcode.beta) ||
        compare(
          parseVersion(b.xcode.version) ?? [],
          parseVersion(a.xcode.version) ?? [],
        ) ||
        a.xcode.path.localeCompare(b.xcode.path),
    )
  if (candidates.length > 0) return { xcode: candidates[0]!.xcode }
  const sdks = xcodes
    .map((xcode) => parseVersion(xcode.sdk))
    .filter((sdk): sdk is number[] => sdk != null)
  const needs = wanted
    .filter((version) => !sdks.some((sdk) => covers(sdk, version.parts)))
    .map((version) => ({
      ios: version.ios,
      sdk: majorMinor(version.parts).join('.'),
    }))
  const clauses = needs.map(
    (need) => `iOS ${need.ios}: install ${xcodeFor(need.sdk)} or newer`,
  )
  return {
    needs,
    message: `No Xcode on ${node} builds for ${clauses.join('; for ')} (Settings → Nodes)`,
  }
}
