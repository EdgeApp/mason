// Publishes Mason's two npm packages through GitHub trusted publishing: the
// Masonfile's npm-publish stage runs this file from source (no build), so it
// imports only node: modules. It checks the tarballs Mason built, checks
// the registry and the GitHub release, dispatches .github/workflows/
// npm-publish.yml with each tarball's SHA-256, follows that run, and
// confirms both versions on the registry. The workflow builds nothing: it
// downloads the release's files, refuses any whose hash differs, and
// publishes them with an OIDC token, so no npm token exists anywhere.
import { createHash, randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { gunzipSync } from 'node:zlib'

/** The packages, in the order they publish: types first. */
export const npmPackages = ['@edge.app/mason-types', '@edge.app/mason'] as const

/** The binaries `@edge.app/mason` must carry, executable. */
export const bundledBinaries = [
  'package/bin/mason-darwin-arm64',
  'package/bin/mason-darwin-x64',
  'package/bin/mason-linux-x64',
] as const

export const workflowFile = 'npm-publish.yml'

export type DistTag = 'latest' | 'next'

export interface TarEntry {
  size: number
  mode: number
  /** `0` a file, `5` a directory, as ustar's typeflag. */
  type: string
}

export interface Tarball {
  file: string
  name: string
  version: string
  /** Hex SHA-256 of the file, as the workflow checks it. */
  sha256: string
  /** `sha512-<base64>`, as the registry reports `dist.integrity`. */
  integrity: string
  size: number
  entries: Map<string, TarEntry>
}

const field = (block: Buffer, start: number, length: number): string => {
  const raw = block.subarray(start, start + length)
  const end = raw.indexOf(0)
  return raw.subarray(0, end < 0 ? raw.length : end).toString('utf8')
}

const octal = (block: Buffer, start: number, length: number): number =>
  parseInt(field(block, start, length).trim() || '0', 8)

/** The `key=value` records of a pax extended header. */
function pax(body: Buffer): Record<string, string> {
  const out: Record<string, string> = {}
  let at = 0
  while (at < body.length) {
    const space = body.indexOf(0x20, at)
    if (space < 0) break
    const length = parseInt(body.subarray(at, space).toString('utf8'), 10)
    if (!(length > 0)) break
    const record = body.subarray(space + 1, at + length - 1).toString('utf8')
    const eq = record.indexOf('=')
    if (eq > 0) out[record.slice(0, eq)] = record.slice(eq + 1)
    at += length
  }
  return out
}

/**
 * Reads an npm tarball: every entry's name, size and mode, and its
 * `package/package.json`. Handles ustar prefixes, pax `path` and `size`
 * records, and GNU long names.
 */
export function readTarball(file: string): Tarball {
  const gz = readFileSync(file)
  const tar = gunzipSync(gz)
  const entries = new Map<string, TarEntry>()
  let manifest: Record<string, unknown> | undefined
  let next: Record<string, string> = {}
  let at = 0
  while (at + 512 <= tar.length) {
    const header = tar.subarray(at, at + 512)
    if (header.every((byte) => byte === 0)) break
    const type = field(header, 156, 1) || '0'
    let size = octal(header, 124, 12)
    if (next.size != null) size = parseInt(next.size, 10)
    const prefix = field(header, 345, 155)
    let name = field(header, 0, 100)
    if (prefix !== '') name = `${prefix}/${name}`
    if (next.path != null) name = next.path
    const body = tar.subarray(at + 512, at + 512 + size)
    at += 512 + Math.ceil(size / 512) * 512
    if (type === 'x') {
      next = pax(body)
      continue
    }
    if (type === 'L') {
      next = { path: field(body, 0, body.length) }
      continue
    }
    next = {}
    if (type === 'g') continue
    entries.set(name, { size, mode: octal(header, 100, 8), type })
    if (name === 'package/package.json')
      manifest = JSON.parse(body.toString('utf8')) as Record<string, unknown>
  }
  if (manifest == null)
    throw new Error(`${path.basename(file)} has no package/package.json`)
  return {
    file,
    name: String(manifest.name),
    version: String(manifest.version),
    sha256: createHash('sha256').update(gz).digest('hex'),
    integrity: `sha512-${createHash('sha512').update(gz).digest('base64')}`,
    size: gz.length,
    entries,
  }
}

const semver = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/

/**
 * Step 1: the two packages, each once, at `version`, `@edge.app/mason`
 * with both executable binaries and its drivers, and a dist-tag that suits
 * the version. Returns them types first.
 */
export function checkTarballs(
  files: readonly string[],
  version: string,
  distTag: string,
): [Tarball, Tarball] {
  if (!semver.test(version))
    throw new Error(`${version} is not a semver version`)
  const prerelease = version.includes('-')
  if (distTag !== 'latest' && distTag !== 'next')
    throw new Error(`--dist-tag is latest or next, not ${distTag}`)
  if (distTag === 'latest' && prerelease)
    throw new Error(
      `${version} is a prerelease: publish it under next, not latest`,
    )
  if (distTag === 'next' && !prerelease)
    throw new Error(
      `${version} is a release: publish it under latest, not next`,
    )
  const byName = new Map<string, Tarball>()
  for (const file of files) {
    const tarball = readTarball(file)
    if (!(npmPackages as readonly string[]).includes(tarball.name))
      throw new Error(
        `${path.basename(file)} is ${tarball.name}, not one of ${npmPackages.join(', ')}`,
      )
    if (byName.has(tarball.name))
      throw new Error(`${tarball.name} is given twice`)
    if (tarball.version !== version)
      throw new Error(
        `${path.basename(file)} is ${tarball.name}@${tarball.version}, not ${version}`,
      )
    byName.set(tarball.name, tarball)
  }
  for (const name of npmPackages)
    if (!byName.has(name)) throw new Error(`No tarball of ${name}`)
  const mason = byName.get('@edge.app/mason')!
  for (const binary of bundledBinaries) {
    const entry = mason.entries.get(binary)
    if (entry == null)
      throw new Error(
        `@edge.app/mason has no ${binary.slice('package/'.length)}`,
      )
    if ((entry.mode & 0o111) === 0)
      throw new Error(
        `@edge.app/mason's ${binary.slice('package/'.length)} is not executable (mode ${entry.mode.toString(8)})`,
      )
  }
  if (
    ![...mason.entries.keys()].some((name) =>
      name.startsWith('package/drivers/'),
    )
  )
    throw new Error('@edge.app/mason has no drivers/')
  return [byName.get(npmPackages[0])!, mason]
}

export interface PublishNpmOptions {
  /** `owner/name`, whose release holds the tarballs and whose workflow publishes. */
  repo: string
  /** The release tag, `v<version>`. */
  release: string
  version: string
  distTag: DistTag
  files: string[]
  /** A GitHub token that can read the release and dispatch the workflow. */
  token: string
  dryRun?: boolean
  /** https://api.github.com, or a stand-in for tests. */
  apiUrl?: string
  /** https://github.com, whose release downloads need no token, or a stand-in. */
  downloadUrl?: string
  /** https://registry.npmjs.org, or a stand-in. */
  registryUrl?: string
  log?: (text: string) => void
  /** Waits between polls; real time by default. */
  sleep?: (ms: number) => Promise<void>
  now?: () => number
  /** The workflow run's request id; random by default. */
  request?: string
  /** Poll intervals and windows in milliseconds. */
  timing?: Partial<typeof defaultTiming>
}

export const defaultTiming = {
  findEvery: 5_000,
  findFor: 2 * 60_000,
  followEvery: 15_000,
  followFor: 45 * 60_000,
  verifyEvery: 10_000,
  verifyFor: 15 * 60_000,
}

export interface PublishNpmResult {
  /** Already on the registry with the same bytes. */
  skipped: string[]
  /** `https://www.npmjs.com/package/<name>/v/<version>` for each package. */
  urls: string[]
  /** The workflow run, when one was dispatched. */
  run?: string
}

interface Packument {
  'dist-tags'?: Record<string, string>
  versions?: Record<
    string,
    { dist?: { integrity?: string; attestations?: unknown } }
  >
}

/** The registry's path for a package: `@scope%2fname`. */
const escaped = (name: string): string => name.replace('/', '%2f')

/** Publishes, or explains why not by throwing. */
export async function publishNpm(
  options: PublishNpmOptions,
): Promise<PublishNpmResult> {
  const api = (options.apiUrl ?? 'https://api.github.com').replace(/\/+$/, '')
  const download = (options.downloadUrl ?? 'https://github.com').replace(
    /\/+$/,
    '',
  )
  const registry = (
    options.registryUrl ?? 'https://registry.npmjs.org'
  ).replace(/\/+$/, '')
  const log = options.log ?? ((): void => {})
  const sleep =
    options.sleep ??
    ((ms: number): Promise<void> =>
      new Promise((resolve) => setTimeout(resolve, ms)))
  const now = options.now ?? Date.now
  const timing = { ...defaultTiming, ...options.timing }
  if (options.release !== `v${options.version}`)
    throw new Error(`--release is v${options.version}, not ${options.release}`)

  // 1. The tarballs.
  const tarballs = checkTarballs(
    options.files,
    options.version,
    options.distTag,
  )
  const urls = tarballs.map(
    (t) => `https://www.npmjs.com/package/${t.name}/v/${t.version}`,
  )

  // 2. The registry.
  const packument = async (name: string): Promise<Packument | undefined> => {
    const url = `${registry}/${escaped(name)}`
    const res = await fetch(url, { headers: { Accept: 'application/json' } })
    if (res.status === 404) return undefined
    if (!res.ok)
      throw new Error(`GET ${url} answered ${res.status}: ${await res.text()}`)
    return (await res.json()) as Packument
  }
  const state = async (t: Tarball): Promise<'absent' | 'published'> => {
    const published = (await packument(t.name))?.versions?.[t.version]
    if (published == null) return 'absent'
    if (published.dist?.integrity !== t.integrity)
      throw new Error(
        `${t.name}@${t.version} is already on the registry with other contents (${published.dist?.integrity ?? 'no integrity'}, here ${t.integrity}): npm versions cannot change, so publish a new version`,
      )
    return 'published'
  }
  const skipped: string[] = []
  for (const t of tarballs)
    if ((await state(t)) === 'published') {
      skipped.push(t.name)
      log(`${t.name}@${t.version} is already published`)
    }
  if (skipped.length === tarballs.length) return { skipped, urls }

  // 3. The release, through the API and as the workflow downloads it.
  const headers = {
    Accept: 'application/vnd.github+json',
    Authorization: `Bearer ${options.token}`,
    'X-GitHub-Api-Version': '2022-11-28',
  }
  const github = async (
    method: string,
    url: string,
    body?: unknown,
  ): Promise<{ status: number; json: unknown }> => {
    const res = await fetch(url, {
      method,
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await res.text()
    if (!res.ok)
      throw new Error(`${method} ${url} answered ${res.status}: ${text}`)
    return { status: res.status, json: text === '' ? null : JSON.parse(text) }
  }
  const release = (
    await github(
      'GET',
      `${api}/repos/${options.repo}/releases/tags/${encodeURIComponent(options.release)}`,
    )
  ).json as { assets?: { name: string; size: number }[] }
  for (const t of tarballs) {
    const name = path.basename(t.file)
    const asset = release.assets?.find((a) => a.name === name)
    if (asset == null)
      throw new Error(`Release ${options.release} has no ${name}`)
    if (asset.size !== t.size)
      throw new Error(
        `Release ${options.release}'s ${name} is ${asset.size} bytes, not ${t.size}`,
      )
    const url = `${download}/${options.repo}/releases/download/${encodeURIComponent(options.release)}/${encodeURIComponent(name)}`
    const res = await fetch(url)
    if (!res.ok) throw new Error(`GET ${url} answered ${res.status}`)
    const sha256 = createHash('sha256')
      .update(Buffer.from(await res.arrayBuffer()))
      .digest('hex')
    if (sha256 !== t.sha256)
      throw new Error(
        `${url} has SHA-256 ${sha256}, not ${t.sha256} as Mason built it`,
      )
    log(`Release ${options.release} holds ${name} (sha256 ${t.sha256})`)
  }

  // 4. Dispatch.
  const request = options.request ?? randomBytes(16).toString('hex')
  const since = new Date(now() - 60_000).toISOString().replace(/\.\d+Z$/, 'Z')
  const workflow = `${api}/repos/${options.repo}/actions/workflows/${workflowFile}`
  await github('POST', `${workflow}/dispatches`, {
    ref: 'master',
    inputs: {
      version: options.version,
      'dist-tag': options.distTag,
      release: options.release,
      request,
      'mason-types-sha256': tarballs[0].sha256,
      'mason-sha256': tarballs[1].sha256,
      'dry-run': options.dryRun === true ? 'true' : 'false',
    },
  })
  log(`Dispatched ${workflowFile} (request ${request})`)

  // 5. Find the run.
  interface Run {
    id: number
    html_url: string
    display_title?: string
    status?: string
    conclusion?: string | null
  }
  let run: Run | undefined
  for (const start = now(); ; ) {
    const runs = (
      await github(
        'GET',
        `${workflow}/runs?event=workflow_dispatch&created=${encodeURIComponent(`>=${since}`)}`,
      )
    ).json as { workflow_runs?: Run[] }
    run = runs.workflow_runs?.find((r) => r.display_title?.includes(request))
    if (run != null) break
    if (now() - start >= timing.findFor)
      throw new Error(
        `No ${workflowFile} run for request ${request} appeared within ${timing.findFor / 1000} s`,
      )
    await sleep(timing.findEvery)
  }
  log(`Following ${run.html_url}`)

  // 6. Follow it.
  for (const start = now(); ; ) {
    const current = (
      await github('GET', `${api}/repos/${options.repo}/actions/runs/${run.id}`)
    ).json as Run
    if (current.status === 'completed') {
      if (current.conclusion !== 'success')
        throw new Error(
          `${workflowFile} concluded ${current.conclusion ?? 'without a conclusion'}: ${current.html_url}`,
        )
      break
    }
    if (now() - start >= timing.followFor)
      throw new Error(
        `${workflowFile} did not finish within ${timing.followFor / 60_000} min: ${run.html_url}`,
      )
    await sleep(timing.followEvery)
  }
  log(`${run.html_url} succeeded`)
  if (options.dryRun === true) return { skipped, urls, run: run.html_url }

  // 7. Verify on the registry.
  const missing = (
    p: Packument | undefined,
    t: Tarball,
  ): string | undefined => {
    const published = p?.versions?.[t.version]
    if (published == null)
      return `${t.name}@${t.version} is not on the registry`
    if (published.dist?.integrity !== t.integrity)
      return `${t.name}@${t.version} has integrity ${published.dist?.integrity}, not ${t.integrity}`
    if (p?.['dist-tags']?.[options.distTag] !== t.version)
      return `${t.name}'s ${options.distTag} is ${p?.['dist-tags']?.[options.distTag] ?? 'unset'}, not ${t.version}`
    if (published.dist?.attestations == null)
      return `${t.name}@${t.version} has no provenance attestation`
    return undefined
  }
  for (const start = now(); ; ) {
    const problems: string[] = []
    for (const t of tarballs) {
      const problem = missing(await packument(t.name), t)
      if (problem != null) problems.push(problem)
    }
    if (problems.length === 0) break
    if (now() - start >= timing.verifyFor)
      throw new Error(
        `After ${timing.verifyFor / 60_000} min: ${problems.join('; ')}`,
      )
    await sleep(timing.verifyEvery)
  }
  for (const url of urls) log(`Published ${url}`)
  return { skipped, urls, run: run.html_url }
}

const usage =
  'Usage: node src/release/npmPublish.ts --repo <owner/name> --release v<version> --version <version> --dist-tag <latest|next> [--dry-run] <tarball>… (GH_TOKEN in the environment)'

/** The command line; answers the exit code. */
export async function main(
  argv: string[],
  env: Record<string, string | undefined> = process.env,
  overrides: Partial<
    Pick<
      PublishNpmOptions,
      | 'apiUrl'
      | 'downloadUrl'
      | 'registryUrl'
      | 'log'
      | 'sleep'
      | 'now'
      | 'timing'
    >
  > = {},
): Promise<number> {
  const values: Record<string, string> = {}
  const files: string[] = []
  let dryRun = false
  const known = [
    'repo',
    'release',
    'version',
    'dist-tag',
    'api-url',
    'download-url',
    'registry-url',
  ]
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    if (arg === '--dry-run') dryRun = true
    else if (arg.startsWith('--')) {
      const key = arg.slice(2)
      const value = argv[++i]
      if (!known.includes(key)) {
        console.error(`Unknown option ${arg}\n${usage}`)
        return 2
      }
      if (value === undefined) {
        console.error(`${arg} needs a value\n${usage}`)
        return 2
      }
      values[key] = value
    } else files.push(arg)
  }
  const missing = ['repo', 'release', 'version', 'dist-tag'].filter(
    (key) => values[key] == null,
  )
  const token = env.GH_TOKEN ?? ''
  if (missing.length > 0 || files.length === 0 || token === '') {
    console.error(
      `${missing.length > 0 ? `Missing --${missing.join(', --')}. ` : ''}${files.length === 0 ? 'No tarballs. ' : ''}${token === '' ? 'GH_TOKEN is not set. ' : ''}\n${usage}`,
    )
    return 2
  }
  try {
    await publishNpm({
      repo: values.repo!,
      release: values.release!,
      version: values.version!,
      distTag: values['dist-tag'] as DistTag,
      files,
      token,
      dryRun,
      log: (text): void => console.log(text),
      ...(values['api-url'] == null ? {} : { apiUrl: values['api-url'] }),
      ...(values['download-url'] == null
        ? {}
        : { downloadUrl: values['download-url'] }),
      ...(values['registry-url'] == null
        ? {}
        : { registryUrl: values['registry-url'] }),
      ...overrides,
    })
    return 0
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e))
    return 1
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url))
  process.exitCode = await main(process.argv.slice(2))
