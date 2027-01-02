import type { ParamValue, Setup, Stage } from '@mason/types'

/**
 * Release tarballs. `linux-x64` is Linux x86_64 (`uname` reports `x86_64`
 * or `amd64`). The others are Linux ARM64, macOS ARM64 and macOS x64.
 * There is no 32-bit build: Node 24 publishes none, and install.sh accepts
 * only arm64 and x86_64.
 */
const platforms = ['linux-x64', 'linux-arm64', 'darwin-arm64', 'darwin-x64']

/** Either Mac builds every platform. Go is cross-compiled and Node is downloaded. */
const onMac = [
  { os: 'macos' as const, arch: 'arm64' as const },
  { os: 'macos' as const, arch: 'x64' as const },
]

const tools = { node: '24', go: '1.24' }

/**
 * The Linux machines of the checks: two pools have this type, the free
 * host's and the cloud's, and nothing else asks for it. As fields, a master
 * without such a pool keeps the checks waiting; a bare name that it does not
 * know would fail every setup of this file, the release build's too.
 */
const onCheckLinux = {
  type: 'mason-checks',
  os: 'linux' as const,
  arch: 'x64' as const,
}

/** The checks' tools. The engine is built with Go 1.25.6, as its linter is. */
const engineTools = { go: '1.25.6', node: '22' }
const clientTools = { go: '1.25.6', node: '24' }

/** What a bare Ubuntu lacks to build Go with cgo and to archive. */
const engineApt = ['build-essential', 'zip', 'unzip']

/** What the Chromium that the engine's tests download needs, by Ubuntu 24.04's and later names. */
const chromiumApt = [
  'libnss3',
  'libatk1.0-0t64',
  'libatk-bridge2.0-0t64',
  'libcups2t64',
  'libdrm2',
  'libgbm1',
  'libgtk-3-0t64',
  'libxkbcommon0',
  'libxcomposite1',
  'libxdamage1',
  'libxfixes3',
  'libxrandr2',
  'libpango-1.0-0',
  'libcairo2',
  'libasound2t64',
  'fonts-liberation',
  'fonts-noto-color-emoji',
]

/**
 * What every check has: it starts at once, and is placed after any other
 * work (releases and app builds have priority 0).
 */
const everyCheck = { needs: [], priority: -50 }

/** Linux: GitHub's limit of an hour. */
const linuxCheck = {
  ...everyCheck,
  on: onCheckLinux,
  timeout: '60m' as const,
}

/** All checks together hold one stage slot on our Macs; the others stay for app builds. */
const macCheck = {
  ...everyCheck,
  on: { os: 'macos' as const, arch: 'arm64' as const },
  lock: 'mac-checks',
  timeout: '60m' as const,
}

/**
 * The version a request builds: package.json, or a prerelease of it. The
 * same rule as `releaseVersion`, so the tarball names and the GitHub tag match.
 */
function askedVersion(
  repoVersion: string,
  params: Readonly<Record<string, ParamValue>>,
): { version: string; prerelease: boolean } {
  const asked = params.version
  const version =
    typeof asked === 'string' && asked !== '' ? asked : repoVersion
  if (version !== repoVersion && !version.startsWith(`${repoVersion}-`))
    throw new Error(
      `package.json says ${repoVersion}: release ${repoVersion} or a prerelease of it such as ${repoVersion}-dev.1, not ${version}`,
    )
  return { version, prerelease: version.includes('-') }
}

async function packageVersion(ctx: Stage): Promise<string> {
  const pkg = JSON.parse(await ctx.fs.read('package.json')) as {
    version: string
  }
  return pkg.version
}

/** One archive family. `npm run build` compiles `lib/`, which `scripts/release.ts` imports. */
async function buildProduct(
  ctx: Stage,
  product: 'mason' | 'cli',
): Promise<void> {
  const out = product === 'mason' ? 'dist/mason' : 'dist/cli'
  await ctx.exec('npm', ['ci'])
  await ctx.exec('npm', ['run', 'build'])
  const version = await packageVersion(ctx)
  const { version: release } = askedVersion(version, ctx.run.params)
  const args = [
    'scripts/release.ts',
    '--out',
    out,
    '--product',
    product,
    ...(release === version ? [] : ['--version', release]),
  ]
  for (const platform of platforms) args.push('--platform', platform)
  await ctx.exec('node', args)
  const files = await ctx.fs.glob(
    product === 'mason'
      ? [
          `${out}/mason-*.tar.gz`,
          `${out}/install.sh`,
          `${out}/SHA256SUMS`,
          `${out}/SHA256SUMS.udm`,
        ]
      : [`${out}/mason-cli-*.tar.gz`, `${out}/SHA256SUMS.cli`],
  )
  await ctx.artifacts.save(product === 'mason' ? 'mason' : 'mason-cli', files)
  if (ctx.run.params.publish === true) await ctx.stash(product, files)
}

export async function buildMason(ctx: Stage): Promise<void> {
  await buildProduct(ctx, 'mason')
}

export async function buildCli(ctx: Stage): Promise<void> {
  await buildProduct(ctx, 'cli')
}

/**
 * Mason's two npm packages, `@edge.app/mason-types` and `@edge.app/mason`
 * (the client with the Go `mason` for macOS ARM64 and Linux x64 bundled),
 * at the run's version: `npm run pack:npm -- --out dist` builds and packs
 * them into `dist/npm` with `SHA256SUMS.npm` (staging in `dist/stage` and
 * `dist/go`), and the three files are the run's `npm`
 * artifact. With `publish` on they are stashed for the `github` stage.
 */
export async function buildNpm(ctx: Stage): Promise<void> {
  await ctx.exec('npm', ['ci'])
  const version = await packageVersion(ctx)
  const { version: release } = askedVersion(version, ctx.run.params)
  await ctx.exec('npm', [
    'run',
    'pack:npm',
    '--',
    '--out',
    'dist',
    ...(release === version ? [] : ['--version', release]),
  ])
  const files = await npmFiles(ctx, release)
  await ctx.artifacts.save('npm', files)
  if (ctx.run.params.publish === true) await ctx.stash('npm', files)
}

/**
 * `dist/npm`'s two tarballs at `version`, then `SHA256SUMS.npm`; anything
 * else there, or one of them missing, is refused.
 */
async function npmFiles(ctx: Stage, version: string): Promise<string[]> {
  const expected = [
    `dist/npm/edge.app-mason-types-${version}.tgz`,
    `dist/npm/edge.app-mason-${version}.tgz`,
    'dist/npm/SHA256SUMS.npm',
  ]
  const found = await ctx.fs.glob(['dist/npm/*.tgz', 'dist/npm/SHA256SUMS.npm'])
  const missing = expected.filter((file) => !found.includes(file))
  const extra = found.filter((file) => !expected.includes(file))
  if (missing.length > 0 || extra.length > 0)
    throw new Error(
      `expected the two npm tarballs and SHA256SUMS.npm in dist/npm${
        missing.length > 0 ? `; missing ${missing.join(', ')}` : ''
      }${extra.length > 0 ? `; unexpected ${extra.join(', ')}` : ''}`,
    )
  return expected
}

/**
 * Uploads both archive families, the UDM conditioner's `-any` tarball
 * with `SHA256SUMS.udm`, and the two npm tarballs with `SHA256SUMS.npm`, to
 * the GitHub release `v<version>`, tagged
 * at the run's commit, with title and notes `Mason <version>`; a prerelease
 * is never latest. `src/release/githubPublish.ts` publishes over GitHub's
 * REST API with Node alone (no gh, no build): it creates a draft, uploads
 * every file, then publishes it. `GH_TOKEN` is the project's `GITHUB_TOKEN`
 * secret, which this stage declares.
 */
export async function publishGitHub(ctx: Stage): Promise<void> {
  await ctx.unstash('mason')
  await ctx.unstash('cli')
  await ctx.unstash('npm')
  // The service family's glob also matches the UDM conditioner's tarball,
  // which is one for every platform (`-any`).
  const udmTarballs = await ctx.fs.glob(
    'dist/mason/mason-udm-conditioner-*-any.tar.gz',
  )
  const masonTarballs = (await ctx.fs.glob('dist/mason/mason-*.tar.gz')).filter(
    (file) => !udmTarballs.includes(file),
  )
  const cliTarballs = await ctx.fs.glob('dist/cli/mason-cli-*.tar.gz')
  const sums = await ctx.fs.glob([
    'dist/mason/install.sh',
    'dist/mason/SHA256SUMS',
    'dist/mason/SHA256SUMS.udm',
    'dist/cli/SHA256SUMS.cli',
  ])
  if (masonTarballs.length !== platforms.length)
    throw new Error(
      `expected ${platforms.length} Mason tarballs, found ${masonTarballs.length}`,
    )
  if (cliTarballs.length !== platforms.length)
    throw new Error(
      `expected ${platforms.length} Mason CLI tarballs, found ${cliTarballs.length}`,
    )
  if (udmTarballs.length !== 1)
    throw new Error(
      `expected one UDM conditioner tarball, found ${udmTarballs.length}`,
    )
  if (sums.length !== 4)
    throw new Error(
      `expected install.sh and the three checksum files, found ${sums.length}`,
    )
  const pkg = JSON.parse(await ctx.fs.read('package.json')) as {
    version: string
    masonReleases?: string
  }
  if (typeof pkg.masonReleases !== 'string')
    throw new Error('package.json names no masonReleases repository')
  const { version, prerelease } = askedVersion(pkg.version, ctx.run.params)
  const npm = await npmFiles(ctx, version)
  await ctx.exec(
    'node',
    [
      'src/release/githubPublish.ts',
      '--repo',
      pkg.masonReleases,
      '--tag',
      `v${version}`,
      '--target',
      ctx.run.commit,
      '--title',
      `Mason ${version}`,
      '--notes',
      `Mason ${version}`,
      ...(prerelease ? ['--prerelease'] : []),
      ...masonTarballs,
      ...udmTarballs,
      ...sums,
      ...cliTarballs,
      ...npm,
    ],
    { env: { GH_TOKEN: ctx.secret('GITHUB_TOKEN') } },
  )
}

/**
 * Publishes the two npm tarballs, already on the GitHub release, through
 * the repository's `npm-publish.yml` workflow and npm trusted publishing:
 * `src/release/npmPublish.ts` checks them and the registry, checks the
 * release serves the same bytes, dispatches the workflow with each
 * tarball's SHA-256, follows it, and confirms both versions on the registry
 * with provenance. A release publishes under `latest`, a prerelease under
 * `next`. `GH_TOKEN` is the project's `GITHUB_TOKEN`, which must be able to
 * dispatch workflows; no npm token is used.
 */
export async function publishNpm(ctx: Stage): Promise<void> {
  await ctx.unstash('npm')
  const pkg = JSON.parse(await ctx.fs.read('package.json')) as {
    version: string
    masonReleases?: string
  }
  if (typeof pkg.masonReleases !== 'string')
    throw new Error('package.json names no masonReleases repository')
  const { version, prerelease } = askedVersion(pkg.version, ctx.run.params)
  const tarballs = (await npmFiles(ctx, version)).filter((file) =>
    file.endsWith('.tgz'),
  )
  await ctx.exec(
    'node',
    [
      'src/release/npmPublish.ts',
      '--repo',
      pkg.masonReleases,
      '--release',
      `v${version}`,
      '--version',
      version,
      '--dist-tag',
      prerelease ? 'next' : 'latest',
      ...tarballs,
    ],
    { env: { GH_TOKEN: ctx.secret('GITHUB_TOKEN') } },
  )
}

/**
 * Mason's own checks. Each stage runs one script of `scripts/checks/`, which
 * does the same on any computer with the tools; docs/checks.md has the table.
 * Without forced colour, which changes what some tests read.
 */
async function check(
  ctx: Stage,
  script: string,
  ...args: string[]
): Promise<void> {
  await ctx.exec('bash', [`scripts/checks/${script}.sh`, ...args], {
    color: false,
  })
}

export async function checkStatic(ctx: Stage): Promise<void> {
  await check(ctx, 'static')
}

export async function checkUnitTests(ctx: Stage): Promise<void> {
  await check(ctx, 'unit-tests')
}

export async function checkMacosCoverage(ctx: Stage): Promise<void> {
  await check(ctx, 'macos-coverage')
}

export async function checkUdmConditioner(ctx: Stage): Promise<void> {
  await check(ctx, 'udm-conditioner')
}

export async function checkEngineStatic(ctx: Stage): Promise<void> {
  await check(ctx, 'engine-static')
}

export async function checkEngineTests(ctx: Stage): Promise<void> {
  await check(ctx, 'engine-tests')
}

export async function checkEngineJs(ctx: Stage): Promise<void> {
  await check(ctx, 'engine-js')
}

export async function checkBrowserTests0(ctx: Stage): Promise<void> {
  await check(ctx, 'browser-tests', '0')
}

export async function checkBrowserTests1(ctx: Stage): Promise<void> {
  await check(ctx, 'browser-tests', '1')
}

export async function checkClient(ctx: Stage): Promise<void> {
  await check(ctx, 'client')
}

export async function checkPackages(ctx: Stage): Promise<void> {
  await check(ctx, 'packages')
}

export async function checkReleaseSnapshot(ctx: Stage): Promise<void> {
  await check(ctx, 'release-snapshot')
}

export async function checkCommits(ctx: Stage): Promise<void> {
  await check(ctx, 'commits')
}

export function setup(m: Setup): void {
  m.apiVersion(1)
  m.workflow(
    'build',
    {
      triggers: [{ request: true }],
      params: {
        publish: {
          type: 'boolean',
          default: false,
          description:
            'Upload the tarballs to the GitHub release for this version, then publish the npm packages from it.',
        },
        version: {
          type: 'string',
          default: '',
          pattern: '^$|^\\d+\\.\\d+\\.\\d+(?:-[0-9A-Za-z.-]+)?$',
          description:
            'Empty uses package.json. A prerelease is that version plus a suffix, such as 2.3.1-dev.1.',
        },
      },
      timeout: '6h',
      concurrency: { group: 'project', cancelPrevious: false },
    },
    (w) => {
      const mason = w.stage('mason', {
        needs: [],
        on: onMac,
        tools,
        timeout: '3h',
        run: buildMason,
      })
      const cli = w.stage('mason-cli', {
        needs: [],
        on: onMac,
        tools,
        timeout: '3h',
        run: buildCli,
      })
      const npm = w.stage('npm', {
        needs: [],
        on: onMac,
        tools,
        timeout: '3h',
        run: buildNpm,
      })
      if (m.params.publish === true) {
        const github = w.stage('github', {
          needs: [mason, cli, npm],
          on: onMac,
          tools: { node: tools.node },
          secrets: ['GITHUB_TOKEN'],
          timeout: '1h',
          run: publishGitHub,
        })
        w.stage('npm-publish', {
          needs: [github],
          on: onMac,
          tools: { node: tools.node },
          secrets: ['GITHUB_TOKEN'],
          // Finding the workflow run, following it and waiting on the
          // registry take up to 2 + 45 + 15 minutes.
          timeout: '90m',
          run: publishNpm,
        })
      }
    },
  )
  m.workflow(
    'checks',
    {
      triggers: [{ push: true }, { request: true }],
      // Each stage's result shows on the commit in GitHub.
      commitStatus: true,
      failFast: false,
      // Waiting for a machine or the Mac lock counts here; each stage has its
      // own limit from its start.
      timeout: '24h',
      // A newer push to a branch ends its older run. Each master commit has a
      // group of its own, and so keeps its result.
      concurrency: {
        group: m.branch === 'master' ? `checks-${m.commit}` : 'branch',
        cancelPrevious: true,
      },
      keep: { days: 14, stashes: 1 },
    },
    (w) => {
      // Our Macs' stages first: they wait longest.
      w.stage('macos-coverage', {
        ...macCheck,
        tools: { node: '24' },
        run: checkMacosCoverage,
      })
      w.stage('client-macos', {
        ...macCheck,
        tools: clientTools,
        run: checkClient,
      })
      w.stage('unit-tests', {
        ...linuxCheck,
        tools: {
          node: '24',
          apt: [
            ...engineApt,
            'expect',
            'git-lfs',
            'openssl',
            'openssh-client',
            'python3',
          ],
        },
        run: checkUnitTests,
      })
      w.stage('browser-tests-0', {
        ...linuxCheck,
        tools: { ...engineTools, apt: [...engineApt, ...chromiumApt] },
        run: checkBrowserTests0,
      })
      w.stage('browser-tests-1', {
        ...linuxCheck,
        tools: { ...engineTools, apt: [...engineApt, ...chromiumApt] },
        run: checkBrowserTests1,
      })
      w.stage('engine-tests', {
        ...linuxCheck,
        // Some of its tests start Chromium too.
        tools: { ...engineTools, apt: [...engineApt, ...chromiumApt] },
        run: checkEngineTests,
      })
      w.stage('engine-static', {
        ...linuxCheck,
        tools: { ...engineTools, apt: engineApt },
        // The linter, built once.
        cache: [{ key: 'checks-tools', paths: ['dist/tools'] }],
        run: checkEngineStatic,
      })
      w.stage('engine-js', {
        ...linuxCheck,
        tools: { ...engineTools, apt: engineApt },
        run: checkEngineJs,
      })
      w.stage('release-snapshot', {
        ...linuxCheck,
        tools: { ...engineTools, apt: engineApt },
        run: checkReleaseSnapshot,
      })
      w.stage('packages', {
        ...linuxCheck,
        tools: { ...clientTools, apt: ['build-essential'] },
        run: checkPackages,
      })
      w.stage('client-linux', {
        ...linuxCheck,
        tools: { ...clientTools, apt: ['build-essential'] },
        run: checkClient,
      })
      w.stage('static', {
        ...linuxCheck,
        tools: { node: '24', apt: ['build-essential'] },
        run: checkStatic,
      })
      w.stage('udm-conditioner', {
        ...linuxCheck,
        tools: { python: '3.13', apt: ['make'] },
        timeout: '15m',
        run: checkUdmConditioner,
      })
      if (m.branch !== 'master')
        w.stage('commits', {
          ...linuxCheck,
          timeout: '10m',
          run: checkCommits,
        })
    },
  )
}
