// Publishes a GitHub release over the REST API, with Node's own fetch: the
// Masonfile's github stage runs this file from source (no build, no gh), so it
// imports only node: modules.
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export interface PublishOptions {
  /** `owner/name`. */
  repo: string
  /** `v<version>`; created at `target` when it does not exist. */
  tag: string
  /** The commit the tag names when the release creates it. */
  target: string
  title: string
  notes: string
  prerelease: boolean
  files: string[]
  token: string
  /** https://api.github.com, or a stand-in for tests. */
  apiUrl?: string
  /** https://uploads.github.com, or a stand-in for tests. */
  uploadUrl?: string
  log?: (text: string) => void
}

interface Release {
  id: number
  html_url: string
}

/**
 * Creates the release as a draft, uploads every file, then publishes it, so
 * a failed upload leaves a draft (deleted here) and never a release with
 * some of its files. A prerelease is never marked latest.
 */
export async function publishRelease(options: PublishOptions): Promise<string> {
  const api = (options.apiUrl ?? 'https://api.github.com').replace(/\/+$/, '')
  const uploads = (options.uploadUrl ?? 'https://uploads.github.com').replace(
    /\/+$/,
    '',
  )
  const log = options.log ?? ((): void => {})
  const names = options.files.map((file) => path.basename(file))
  const duplicate = names.find((name, i) => names.indexOf(name) !== i)
  if (duplicate != null)
    throw new Error(`Two files would upload as ${duplicate}`)
  const headers = {
    Accept: 'application/vnd.github+json',
    Authorization: `Bearer ${options.token}`,
    'X-GitHub-Api-Version': '2022-11-28',
  }
  const call = async (
    method: string,
    url: string,
    body?: unknown,
  ): Promise<unknown> => {
    const res = await fetch(url, {
      method,
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await res.text()
    if (!res.ok)
      throw new Error(`${method} ${url} answered ${res.status}: ${text}`)
    return text === '' ? null : JSON.parse(text)
  }
  const base = `${api}/repos/${options.repo}/releases`
  const release = (await call('POST', base, {
    tag_name: options.tag,
    target_commitish: options.target,
    name: options.title,
    body: options.notes,
    draft: true,
    prerelease: options.prerelease,
  })) as Release
  log(`Created draft release ${options.tag} (${release.id})`)
  try {
    for (const [i, file] of options.files.entries()) {
      const name = names[i]!
      const data = readFileSync(file)
      const url = `${uploads}/repos/${options.repo}/releases/${release.id}/assets?name=${encodeURIComponent(name)}`
      const res = await fetch(url, {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/octet-stream' },
        body: data,
      })
      if (!res.ok)
        throw new Error(
          `Uploading ${name} answered ${res.status}: ${await res.text()}`,
        )
      log(`Uploaded ${name} (${data.length} bytes)`)
    }
  } catch (e) {
    await call('DELETE', `${base}/${release.id}`).catch(() => {})
    throw e
  }
  const published = (await call('PATCH', `${base}/${release.id}`, {
    draft: false,
    make_latest: options.prerelease ? 'false' : 'true',
  })) as Release
  log(`Published ${published.html_url}`)
  return published.html_url
}

const usage =
  'Usage: node src/release/githubPublish.ts --repo <owner/name> --tag <tag> --target <commit> --title <title> --notes <notes> [--prerelease] <file>… (GH_TOKEN in the environment)'

/** The command line; answers the exit code. */
export async function main(
  argv: string[],
  env: Record<string, string | undefined> = process.env,
  overrides: Pick<PublishOptions, 'apiUrl' | 'uploadUrl' | 'log'> = {},
): Promise<number> {
  const values: Record<string, string> = {}
  const files: string[] = []
  let prerelease = false
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    if (arg === '--prerelease') prerelease = true
    else if (arg.startsWith('--')) {
      const value = argv[++i]
      if (value === undefined) {
        console.error(`${arg} needs a value\n${usage}`)
        return 2
      }
      values[arg.slice(2)] = value
    } else files.push(arg)
  }
  const missing = ['repo', 'tag', 'target', 'title', 'notes'].filter(
    (key) => values[key] == null,
  )
  const token = env.GH_TOKEN ?? ''
  if (missing.length > 0 || files.length === 0 || token === '') {
    console.error(
      `${missing.length > 0 ? `Missing --${missing.join(', --')}. ` : ''}${files.length === 0 ? 'No files. ' : ''}${token === '' ? 'GH_TOKEN is not set. ' : ''}\n${usage}`,
    )
    return 2
  }
  try {
    await publishRelease({
      repo: values.repo!,
      tag: values.tag!,
      target: values.target!,
      title: values.title!,
      notes: values.notes!,
      prerelease,
      files,
      token,
      log: overrides.log ?? ((text): void => console.log(text)),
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
