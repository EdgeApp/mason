import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import { gzipSync } from 'node:zlib'
import { after, before, beforeEach, describe, it } from 'mocha'
import {
  checkTarballs,
  main,
  publishNpm,
  readTarball,
  type PublishNpmOptions,
} from './npmPublish.js'

const scratch = (): string =>
  mkdtempSync(path.join(process.env.MASON_TEST_ROOT!, 'npmpublish-'))

interface Entry {
  name: string
  body?: string
  mode?: number
  dir?: boolean
}

/** A ustar header block for one entry; names over 100 bytes use the prefix. */
function header(
  name: string,
  size: number,
  mode: number,
  type: string,
): Buffer {
  const block = Buffer.alloc(512)
  let prefix = ''
  let base = name
  if (Buffer.byteLength(name) > 100) {
    const cut = name.lastIndexOf('/', 155)
    prefix = name.slice(0, cut)
    base = name.slice(cut + 1)
  }
  block.write(base, 0, 100)
  block.write(mode.toString(8).padStart(7, '0') + '\0', 100, 8)
  block.write('0000000\0', 108, 8)
  block.write('0000000\0', 116, 8)
  block.write(size.toString(8).padStart(11, '0') + '\0', 124, 12)
  block.write('00000000000\0', 136, 12)
  block.write(type, 156, 1)
  block.write('ustar\0', 257, 6)
  block.write('00', 263, 2)
  block.write(prefix, 345, 155)
  block.fill(' ', 148, 156)
  let sum = 0
  for (const byte of block) sum += byte
  block.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8)
  return block
}

const pad = (data: Buffer): Buffer =>
  Buffer.concat([data, Buffer.alloc((512 - (data.length % 512)) % 512)])

/** A gzipped tarball of these entries, with a pax `path` record for any name given as pax. */
function tarball(
  file: string,
  entries: Entry[],
  paxNames: string[] = [],
): string {
  const parts: Buffer[] = []
  for (const entry of entries) {
    const body = Buffer.from(entry.body ?? '')
    if (paxNames.includes(entry.name)) {
      const record = (length: number): string =>
        `${length} path=${entry.name}\n`
      let length = record(0).length
      while (record(length).length !== length) length = record(length).length
      const pax = Buffer.from(record(length))
      parts.push(header('PaxHeader/x', pax.length, 0o644, 'x'), pad(pax))
      parts.push(
        header('short-name', body.length, entry.mode ?? 0o644, '0'),
        pad(body),
      )
      continue
    }
    parts.push(
      header(
        entry.name,
        entry.dir === true ? 0 : body.length,
        entry.mode ?? (entry.dir === true ? 0o755 : 0o644),
        entry.dir === true ? '5' : '0',
      ),
    )
    if (entry.dir !== true) parts.push(pad(body))
  }
  parts.push(Buffer.alloc(1024))
  writeFileSync(file, gzipSync(Buffer.concat(parts)))
  return file
}

const manifest = (name: string, version: string): Entry => ({
  name: 'package/package.json',
  body: JSON.stringify({ name, version }),
})

interface Packs {
  types: string
  mason: string
}

/** The two tarballs at `version`, with `change` applied to the mason one's entries. */
function packs(
  dir: string,
  version: string,
  change: (entries: Entry[]) => Entry[] = (e) => e,
): Packs {
  const types = tarball(path.join(dir, `edge.app-mason-types-${version}.tgz`), [
    manifest('@edge.app/mason-types', version),
    { name: 'package/index.d.ts', body: 'export {}\n' },
  ])
  const mason = tarball(
    path.join(dir, `edge.app-mason-${version}.tgz`),
    change([
      manifest('@edge.app/mason', version),
      {
        name: 'package/bin/mason.js',
        body: '#!/usr/bin/env node\n',
        mode: 0o755,
      },
      { name: 'package/bin/mason-darwin-arm64', body: 'darwin', mode: 0o755 },
      { name: 'package/bin/mason-darwin-x64', body: 'intel', mode: 0o755 },
      { name: 'package/bin/mason-linux-x64', body: 'linux', mode: 0o755 },
      { name: 'package/drivers/ios/', dir: true },
      { name: 'package/drivers/ios/wda.txt', body: 'wda\n' },
    ]),
  )
  return { types, mason }
}

const sha256 = (file: string): string =>
  createHash('sha256').update(readFileSync(file)).digest('hex')
const integrity = (file: string): string =>
  `sha512-${createHash('sha512').update(readFileSync(file)).digest('base64')}`

interface Seen {
  method: string
  url: string
  auth?: string
  body?: unknown
}

/** GitHub (API and downloads) and the registry, as the tests set them up. */
interface World {
  /** The registry's packument per package name, or 404. */
  packuments: Record<string, unknown>
  /** Packuments the registry answers once the run has finished. */
  after?: Record<string, unknown>
  /** The release's assets (name, size), or 404. */
  assets?: { name: string; size: number }[]
  /** What the public download serves per file name. */
  downloads: Record<string, Buffer>
  dispatchStatus: number
  dispatchBody: string
  /** Whether the runs list shows the dispatched run. */
  runAppears: boolean
  /** The run's states, one per poll; the last repeats. */
  runStates: { status: string; conclusion: string | null }[]
  seen: Seen[]
}

const freshWorld = (): World => ({
  packuments: {},
  downloads: {},
  dispatchStatus: 204,
  dispatchBody: '',
  runAppears: true,
  runStates: [
    { status: 'queued', conclusion: null },
    { status: 'completed', conclusion: 'success' },
  ],
  seen: [],
})

const read = (req: IncomingMessage): Promise<string> =>
  new Promise((resolve) => {
    let text = ''
    req.on('data', (chunk: Buffer) => (text += chunk.toString('utf8')))
    req.on('end', () => resolve(text))
  })

describe('npm publishing (npmPublish)', function () {
  this.timeout(30000)
  let server: Server
  let base: string
  let world: World
  let finished = false
  let request = ''

  before(async () => {
    server = createServer((req, res) => {
      void (async (): Promise<void> => {
        const url = req.url ?? ''
        const text = await read(req)
        world.seen.push({
          method: req.method ?? '',
          url,
          ...(req.headers.authorization == null
            ? {}
            : { auth: req.headers.authorization }),
          ...(text === '' ? {} : { body: JSON.parse(text) }),
        })
        const json = (status: number, body: unknown): void => {
          res.writeHead(status, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify(body))
        }
        const registry = /^\/registry\/(@edge\.app%2f[a-z-]+)$/.exec(url)
        if (registry != null) {
          const name = decodeURIComponent(registry[1]!)
          const table =
            finished && world.after != null ? world.after : world.packuments
          const doc = table[name]
          return doc == null
            ? json(404, { error: 'Not found' })
            : json(200, doc)
        }
        if (url === '/api/repos/EdgeApp/mason/releases/tags/v1.2.3')
          return world.assets == null
            ? json(404, { message: 'Not Found' })
            : json(200, { assets: world.assets })
        const dl =
          /^\/dl\/EdgeApp\/mason\/releases\/download\/v1\.2\.3\/(.+)$/.exec(url)
        if (dl != null) {
          const data = world.downloads[decodeURIComponent(dl[1]!)]
          if (data == null) return json(404, {})
          res.writeHead(200)
          res.end(data)
          return
        }
        const workflow =
          '/api/repos/EdgeApp/mason/actions/workflows/npm-publish.yml'
        if (url === `${workflow}/dispatches` && req.method === 'POST') {
          request = (JSON.parse(text) as { inputs: { request: string } }).inputs
            .request
          res.writeHead(world.dispatchStatus)
          res.end(world.dispatchBody)
          return
        }
        if (url.startsWith(`${workflow}/runs?`))
          return json(200, {
            workflow_runs: [
              {
                id: 1,
                html_url: 'https://gh/runs/1',
                display_title: 'npm publish 1.2.2 (old)',
              },
              ...(world.runAppears
                ? [
                    {
                      id: 7,
                      html_url: 'https://gh/runs/7',
                      display_title: `npm publish 1.2.3 (${request})`,
                    },
                  ]
                : []),
            ],
          })
        if (url === '/api/repos/EdgeApp/mason/actions/runs/7') {
          const state =
            world.runStates.length > 1
              ? world.runStates.shift()!
              : world.runStates[0]!
          if (state.status === 'completed') finished = true
          return json(200, { id: 7, html_url: 'https://gh/runs/7', ...state })
        }
        json(500, { message: `unexpected ${req.method} ${url}` })
      })()
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  })

  after(() => {
    server.close()
  })

  let dir: string
  let p: Packs
  beforeEach(() => {
    world = freshWorld()
    finished = false
    request = ''
    dir = scratch()
    p = packs(dir, '1.2.3')
    world.assets = [p.types, p.mason].map((file) => ({
      name: path.basename(file),
      size: readFileSync(file).length,
    }))
    world.downloads = Object.fromEntries(
      [p.types, p.mason].map((file) => [
        path.basename(file),
        readFileSync(file),
      ]),
    )
    const published = (file: string, tag = 'latest'): unknown => ({
      'dist-tags': { [tag]: '1.2.3' },
      versions: {
        '1.2.3': {
          dist: { integrity: integrity(file), attestations: { url: 'x' } },
        },
      },
    })
    world.after = {
      '@edge.app/mason-types': published(p.types),
      '@edge.app/mason': published(p.mason),
    }
  })

  const logged: string[] = []
  /** One call's options; the registry shows the first state again. */
  const options = (
    extra: Partial<PublishNpmOptions> = {},
  ): PublishNpmOptions => {
    finished = false
    return {
      repo: 'EdgeApp/mason',
      release: 'v1.2.3',
      version: '1.2.3',
      distTag: 'latest',
      files: [p.mason, p.types],
      token: 'gh-token',
      apiUrl: `${base}/api`,
      downloadUrl: `${base}/dl`,
      registryUrl: `${base}/registry`,
      log: (text) => logged.push(text),
      sleep: async (): Promise<void> => {},
      timing: { findFor: 0, followFor: 60_000, verifyFor: 0 },
      ...extra,
    }
  }

  const dispatched = (): Seen[] =>
    world.seen.filter((s) => s.url.endsWith('/dispatches'))

  it("publishes: registry, release, public download, dispatch with Mason's hashes, the run followed, the registry verified", async () => {
    const result = await publishNpm(options())
    assert.deepEqual(result, {
      skipped: [],
      urls: [
        'https://www.npmjs.com/package/@edge.app/mason-types/v/1.2.3',
        'https://www.npmjs.com/package/@edge.app/mason/v/1.2.3',
      ],
      run: 'https://gh/runs/7',
    })
    const [dispatch] = dispatched()
    assert.equal(dispatch!.auth, 'Bearer gh-token')
    assert.deepEqual(dispatch!.body, {
      ref: 'master',
      inputs: {
        version: '1.2.3',
        'dist-tag': 'latest',
        release: 'v1.2.3',
        request,
        'mason-types-sha256': sha256(p.types),
        'mason-sha256': sha256(p.mason),
        'dry-run': 'false',
      },
    })
    assert.match(request, /^[0-9a-f]{32}$/)
    // The downloads carry no credentials, as the workflow's do not.
    for (const s of world.seen.filter((s) => s.url.startsWith('/dl/')))
      assert.equal(s.auth, undefined)
    for (const s of world.seen.filter((s) => s.url.startsWith('/registry/')))
      assert.equal(s.auth, undefined)
    const order = world.seen.map((s) => s.url.split('?')[0]!.split('/')[1])
    assert.deepEqual(order.slice(0, 5), [
      'registry',
      'registry',
      'api',
      'dl',
      'dl',
    ])
    assert.ok(
      logged.includes(
        'Published https://www.npmjs.com/package/@edge.app/mason/v/1.2.3',
      ),
    )
  })

  it('refuses a prerelease under latest before any network call', async () => {
    const pre = packs(scratch(), '1.2.3-dev.1')
    await assert.rejects(
      publishNpm(
        options({
          version: '1.2.3-dev.1',
          release: 'v1.2.3-dev.1',
          files: [pre.types, pre.mason],
        }),
      ),
      /1\.2\.3-dev\.1 is a prerelease: publish it under next, not latest/,
    )
    assert.deepEqual(world.seen, [])
  })

  it('skips a package already published with the same bytes, and dispatches nothing when both are', async () => {
    world.packuments = world.after!
    const result = await publishNpm(options())
    assert.deepEqual(result.skipped, [
      '@edge.app/mason-types',
      '@edge.app/mason',
    ])
    assert.equal(result.run, undefined)
    assert.deepEqual(dispatched(), [])
    assert.ok(world.seen.every((s) => s.url.startsWith('/registry/')))
  })

  it('dispatches for the one package still missing', async () => {
    world.packuments = {
      '@edge.app/mason-types': world.after!['@edge.app/mason-types'],
    }
    const result = await publishNpm(options())
    assert.deepEqual(result.skipped, ['@edge.app/mason-types'])
    assert.equal(dispatched().length, 1)
  })

  it('refuses a version already published with other bytes, before any dispatch', async () => {
    world.packuments = {
      '@edge.app/mason': {
        versions: { '1.2.3': { dist: { integrity: 'sha512-other' } } },
      },
    }
    await assert.rejects(
      publishNpm(options()),
      /@edge\.app\/mason@1\.2\.3 is already on the registry with other contents \(sha512-other/,
    )
    assert.deepEqual(dispatched(), [])
  })

  for (const [what, change, error] of [
    [
      'a missing bin/mason-linux-x64',
      (e: Entry[]): Entry[] =>
        e.filter((x) => x.name !== 'package/bin/mason-linux-x64'),
      /@edge\.app\/mason has no bin\/mason-linux-x64/,
    ],
    [
      'a binary that is not executable',
      (e: Entry[]): Entry[] =>
        e.map((x) =>
          x.name === 'package/bin/mason-darwin-arm64'
            ? { ...x, mode: 0o644 }
            : x,
        ),
      /bin\/mason-darwin-arm64 is not executable \(mode 644\)/,
    ],
    [
      'a missing drivers/',
      (e: Entry[]): Entry[] =>
        e.filter((x) => !x.name.startsWith('package/drivers/')),
      /@edge\.app\/mason has no drivers\//,
    ],
    [
      'an unknown package',
      (e: Entry[]): Entry[] => [
        manifest('@edge.app/mason-cli', '1.2.3'),
        ...e.slice(1),
      ],
      /is @edge\.app\/mason-cli, not one of @edge\.app\/mason-types, @edge\.app\/mason/,
    ],
    [
      'a version mismatch',
      (e: Entry[]): Entry[] => [
        manifest('@edge.app/mason', '1.2.4'),
        ...e.slice(1),
      ],
      /is @edge\.app\/mason@1\.2\.4, not 1\.2\.3/,
    ],
  ] as const)
    it(`refuses ${what} before any network call`, async () => {
      const bad = packs(scratch(), '1.2.3', change)
      await assert.rejects(
        publishNpm(options({ files: [bad.types, bad.mason] })),
        error,
      )
      assert.deepEqual(world.seen, [])
    })

  it('refuses a missing or doubled package, a bad dist-tag, a bad version and a release tag that does not match, before any network call', async () => {
    assert.throws(
      () => checkTarballs([p.types], '1.2.3', 'latest'),
      /No tarball of @edge\.app\/mason/,
    )
    assert.throws(
      () => checkTarballs([p.types, p.types, p.mason], '1.2.3', 'latest'),
      /@edge\.app\/mason-types is given twice/,
    )
    assert.throws(
      () => checkTarballs([p.types, p.mason], '1.2.3', 'beta'),
      /--dist-tag is latest or next, not beta/,
    )
    assert.throws(
      () => checkTarballs([p.types, p.mason], '1.2.3', 'next'),
      /1\.2\.3 is a release: publish it under latest, not next/,
    )
    assert.throws(
      () => checkTarballs([p.types, p.mason], 'v1', 'latest'),
      /v1 is not a semver version/,
    )
    await assert.rejects(
      publishNpm(options({ release: 'v9.9.9' })),
      /--release is v1\.2\.3, not v9\.9\.9/,
    )
    const empty = path.join(dir, 'empty.tgz')
    tarball(empty, [{ name: 'package/index.js', body: '' }])
    assert.throws(
      () => readTarball(empty),
      /empty\.tgz has no package\/package\.json/,
    )
    assert.deepEqual(world.seen, [])
  })

  it('reads pax path records and ustar prefixes', () => {
    const long = `package/drivers/ios/${'Deep/'.repeat(25)}file.txt`
    const file = tarball(
      path.join(dir, 'long.tgz'),
      [
        manifest('@edge.app/mason', '1.2.3'),
        { name: long, body: 'x' },
        { name: 'package/bin/mason-linux-x64', body: 'l', mode: 0o755 },
      ],
      ['package/bin/mason-linux-x64'],
    )
    const read = readTarball(file)
    assert.equal(read.entries.get(long)?.size, 1)
    assert.equal(read.entries.get('package/bin/mason-linux-x64')?.mode, 0o755)
    assert.equal(read.entries.has('short-name'), false)
  })

  it('refuses a release that lacks a file, has another size, or serves other bytes, with no dispatch', async () => {
    world.assets = world.assets!.slice(1)
    await assert.rejects(
      publishNpm(options()),
      /Release v1\.2\.3 has no edge\.app-mason-types-1\.2\.3\.tgz/,
    )
    world.assets = [p.types, p.mason].map((file) => ({
      name: path.basename(file),
      size: 1,
    }))
    await assert.rejects(
      publishNpm(options()),
      /edge\.app-mason-types-1\.2\.3\.tgz is 1 bytes, not \d+/,
    )
    world.assets = [p.types, p.mason].map((file) => ({
      name: path.basename(file),
      size: readFileSync(file).length,
    }))
    world.downloads[path.basename(p.mason)] = Buffer.alloc(
      readFileSync(p.mason).length,
    )
    await assert.rejects(
      publishNpm(options()),
      new RegExp(
        `edge\\.app-mason-1\\.2\\.3\\.tgz has SHA-256 [0-9a-f]{64}, not ${sha256(p.mason)} as Mason built it`,
      ),
    )
    delete world.downloads[path.basename(p.mason)]
    await assert.rejects(
      publishNpm(options()),
      /download\/v1\.2\.3\/edge\.app-mason-1\.2\.3\.tgz answered 404/,
    )
    world.assets = undefined
    await assert.rejects(
      publishNpm(options()),
      /releases\/tags\/v1\.2\.3 answered 404/,
    )
    assert.deepEqual(dispatched(), [])
  })

  it("fails with GitHub's message when the dispatch is refused", async () => {
    world.dispatchStatus = 403
    world.dispatchBody = '{"message":"Resource not accessible by integration"}'
    await assert.rejects(
      publishNpm(options()),
      /dispatches answered 403: \{"message":"Resource not accessible by integration"\}/,
    )
  })

  it('fails when no run appears within the window', async () => {
    world.runAppears = false
    let clock = 0
    await assert.rejects(
      publishNpm(
        options({
          now: () => clock,
          sleep: async (ms) => {
            clock += ms
          },
          timing: { findFor: 20_000, findEvery: 5_000 },
        }),
      ),
      /No npm-publish\.yml run for request [0-9a-f]{32} appeared within 20 s/,
    )
    assert.equal(world.seen.filter((s) => s.url.includes('/runs?')).length, 5)
  })

  it('fails naming the run when it concludes failure, or does not finish in time', async () => {
    world.runStates = [{ status: 'completed', conclusion: 'failure' }]
    await assert.rejects(
      publishNpm(options()),
      /npm-publish\.yml concluded failure: https:\/\/gh\/runs\/7/,
    )
    world.runStates = [{ status: 'in_progress', conclusion: null }]
    await assert.rejects(
      publishNpm(options({ timing: { followFor: 0 } })),
      /npm-publish\.yml did not finish within 0 min: https:\/\/gh\/runs\/7/,
    )
  })

  it('fails after the window when the registry never shows the version, its tag or its provenance, naming the package', async () => {
    world.after = {}
    await assert.rejects(
      publishNpm(options()),
      /After 0 min: @edge\.app\/mason-types@1\.2\.3 is not on the registry; @edge\.app\/mason@1\.2\.3 is not on the registry/,
    )
    const versions = (file: string, extra: object = {}): unknown => ({
      '1.2.3': { dist: { integrity: integrity(file), ...extra } },
    })
    world.after = {
      '@edge.app/mason-types': {
        'dist-tags': { latest: '1.2.2' },
        versions: versions(p.types, { attestations: {} }),
      },
      '@edge.app/mason': {
        'dist-tags': { latest: '1.2.3' },
        versions: versions(p.mason),
      },
    }
    await assert.rejects(
      publishNpm(options()),
      /@edge\.app\/mason-types's latest is 1\.2\.2, not 1\.2\.3; @edge\.app\/mason@1\.2\.3 has no provenance attestation/,
    )
    world.after = {
      '@edge.app/mason-types': {
        'dist-tags': { latest: '1.2.3' },
        versions: { '1.2.3': { dist: { integrity: 'sha512-x' } } },
      },
      '@edge.app/mason': world.after['@edge.app/mason']!,
    }
    await assert.rejects(
      publishNpm(options()),
      /@edge\.app\/mason-types@1\.2\.3 has integrity sha512-x, not sha512-/,
    )
  })

  it('waits for the registry to catch up', async () => {
    const ready = world.after!
    let polls = 0
    world.after = new Proxy(
      {},
      {
        get: (_, name: string): unknown =>
          ++polls > 2 ? ready[name] : undefined,
      },
    )
    await publishNpm(options({ timing: { verifyFor: 60_000 } }))
    assert.ok(polls > 2)
  })

  it('--dry-run passes dry-run to the workflow and skips verification', async () => {
    world.after = {}
    const result = await publishNpm(options({ dryRun: true }))
    assert.equal(result.run, 'https://gh/runs/7')
    const body = dispatched()[0]!.body as { inputs: Record<string, string> }
    assert.equal(body.inputs['dry-run'], 'true')
  })

  it('main reads its arguments, needs GH_TOKEN, and answers 0, 1 or 2', async () => {
    const quiet = async <T>(fn: () => Promise<T>): Promise<T> => {
      const error = console.error
      const log = console.log
      console.error = (): void => {}
      console.log = (): void => {}
      try {
        return await fn()
      } finally {
        console.error = error
        console.log = log
      }
    }
    const args = [
      '--repo',
      'EdgeApp/mason',
      '--release',
      'v1.2.3',
      '--version',
      '1.2.3',
      '--dist-tag',
      'latest',
      '--api-url',
      `${base}/api`,
      '--download-url',
      `${base}/dl`,
      '--registry-url',
      `${base}/registry`,
      p.types,
      p.mason,
    ]
    const env = { GH_TOKEN: 'gh-token' }
    const fast = {
      sleep: async (): Promise<void> => {},
      timing: { verifyFor: 0 },
    }
    assert.equal(await quiet(() => main(args, env, fast)), 0)
    assert.equal(await quiet(() => main(args, {}, fast)), 2)
    assert.equal(await quiet(() => main(args.slice(2), env, fast)), 2)
    assert.equal(await quiet(() => main(args.slice(0, -2), env, fast)), 2)
    assert.equal(await quiet(() => main(['--repo'], env, fast)), 2)
    assert.equal(
      await quiet(() => main(['--frobnicate', 'x', ...args], env, fast)),
      2,
    )
    world.after = {}
    finished = false
    world.runStates = [{ status: 'completed', conclusion: 'success' }]
    assert.equal(await quiet(() => main(['--dry-run', ...args], env, fast)), 0)
    world.dispatchStatus = 500
    assert.equal(await quiet(() => main(args, env, fast)), 1)
  })
})
