import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, it } from 'mocha'
import type { ParamValue, Setup, Stage } from '../../types/mason/index.js'
import { Recorder, type Graph } from './graph.js'
import {
  moduleSpecifiers,
  pushBuilds,
  sourcePushBranches,
} from './pushTriggers.js'

const sourcePath = fileURLToPath(new URL('../../Masonfile.ts', import.meta.url))

describe('The Masonfile for Mason itself', () => {
  it('builds only by request, and publishes to GitHub only when asked', async () => {
    const source = readFileSync(sourcePath, 'utf8')
    const push = sourcePushBranches(source)
    assert.deepEqual(push, {})
    assert.equal(pushBuilds(push, 'master'), false)
    assert.deepEqual(moduleSpecifiers(source), [])
    const mod = (await import(sourcePath)) as {
      setup: (m: Setup) => void
    }
    const graphOf = (params: Record<string, ParamValue>): Graph => {
      const recorder = new Recorder(
        {
          workflow: 'build',
          branch: 'master',
          commit: 'a'.repeat(40),
          trigger: 'request',
          params,
        },
        mod,
      )
      mod.setup(recorder.setup())
      return recorder.graph()
    }
    const build = graphOf({ publish: false, version: '' }).workflows[0]!
    assert.equal(build.name, 'build')
    assert.deepEqual(build.triggers, [{ request: true }])
    assert.deepEqual(
      build.stages.map((stage) => stage.name),
      ['mason', 'mason-cli', 'npm'],
    )
    assert.deepEqual(
      build.stages.map((stage) => stage.run),
      ['buildMason', 'buildCli', 'buildNpm'],
    )
    assert.deepEqual(
      build.stages.map((stage) => stage.needs),
      [[], [], []],
    )
    assert.deepEqual(
      build.stages.map((stage) => stage.secrets),
      [[], [], []],
    )
    for (const name of [
      'linux-x64',
      'linux-arm64',
      'darwin-arm64',
      'darwin-x64',
    ])
      assert.ok(source.includes(`'${name}'`), name)
    const publishing = graphOf({ publish: true, version: '' }).workflows[0]!
    assert.deepEqual(
      publishing.stages.map((stage) => stage.name),
      ['mason', 'mason-cli', 'npm', 'github', 'npm-publish'],
    )
    const github = publishing.stages[3]!
    assert.equal(github.run, 'publishGitHub')
    assert.deepEqual(github.needs, ['mason', 'mason-cli', 'npm'])
    assert.deepEqual(github.secrets, ['GITHUB_TOKEN'])
    assert.equal(github.tools?.brew, undefined)
    assert.equal(github.tools?.node, '24')
    assert.ok(source.includes("'src/release/githubPublish.ts'"))
    const npmPublish = publishing.stages[4]!
    assert.equal(npmPublish.run, 'publishNpm')
    assert.deepEqual(npmPublish.needs, ['github'])
    assert.deepEqual(npmPublish.secrets, ['GITHUB_TOKEN'])
    assert.equal(npmPublish.tools?.node, '24')
    assert.equal(graphOf({}).workflows[0]!.stages.length, 3)
  })

  it('publishes the UDM conditioner with the four platform families', async () => {
    const mod = (await import(sourcePath)) as {
      publishGitHub: (ctx: Stage) => Promise<void>
    }
    const platforms = ['linux-x64', 'linux-arm64', 'darwin-arm64', 'darwin-x64']
    const files = [
      ...platforms.map((p) => `dist/mason/mason-2.5.0-${p}.tar.gz`),
      'dist/mason/mason-udm-conditioner-2.5.0-any.tar.gz',
      'dist/mason/install.sh',
      'dist/mason/SHA256SUMS',
      'dist/mason/SHA256SUMS.udm',
      ...platforms.map((p) => `dist/cli/mason-cli-2.5.0-${p}.tar.gz`),
      'dist/cli/SHA256SUMS.cli',
      'dist/npm/edge.app-mason-types-2.5.0.tgz',
      'dist/npm/edge.app-mason-2.5.0.tgz',
      'dist/npm/SHA256SUMS.npm',
    ]
    // A glob as the stage sees it: `*` within one path segment.
    const match = (pattern: string, file: string): boolean =>
      new RegExp(
        '^' +
          pattern
            .replace(/[.+?^${}()|[\]\\]/g, '\\$&')
            .replace(/\*/g, '[^/]*') +
          '$',
      ).test(file)
    const publishWith = async (present: string[]): Promise<string[]> => {
      const execs: string[][] = []
      const ctx = {
        run: { commit: 'b'.repeat(40), params: { publish: true, version: '' } },
        unstash: async () => {},
        secret: () => 'token',
        exec: async (command: string, args: string[]) => {
          execs.push([command, ...args])
        },
        fs: {
          glob: async (patterns: string | string[]) =>
            present.filter((file) =>
              [patterns].flat().some((pattern) => match(pattern, file)),
            ),
          read: async () =>
            JSON.stringify({
              version: '2.5.0',
              masonReleases: 'EdgeApp/mason',
            }),
        },
      } as unknown as Stage
      await mod.publishGitHub(ctx)
      assert.equal(execs.length, 1)
      return execs[0]!
    }
    const args = await publishWith(files)
    for (const file of files) assert.ok(args.includes(file), file)
    // The npm files go last, types first.
    assert.deepEqual(args.slice(-3), files.slice(-3))
    // Without the conditioner's tarball or checksums, nothing is published.
    for (const missing of [
      'dist/mason/mason-udm-conditioner-2.5.0-any.tar.gz',
      'dist/mason/SHA256SUMS.udm',
    ])
      await assert.rejects(
        publishWith(files.filter((file) => file !== missing)),
        /UDM conditioner tarball|three checksum files/,
      )
    // Without an npm file, or with a stray one, nothing is published.
    for (const missing of files.slice(-3))
      await assert.rejects(
        publishWith(files.filter((file) => file !== missing)),
        new RegExp(
          `expected the two npm tarballs and SHA256SUMS\\.npm in dist/npm; missing ${missing.replace(/\./g, '\\.')}`,
        ),
      )
    await assert.rejects(
      publishWith([...files, 'dist/npm/edge.app-mason-2.4.0.tgz']),
      /unexpected dist\/npm\/edge\.app-mason-2\.4\.0\.tgz/,
    )
  })

  it('publishes to npm from the release through npmPublish.ts, under latest or next', async () => {
    const mod = (await import(sourcePath)) as {
      publishNpm: (ctx: Stage) => Promise<void>
    }
    const run = async (
      version: string,
      present: (v: string) => string[] = (v) => [
        `dist/npm/edge.app-mason-types-${v}.tgz`,
        `dist/npm/edge.app-mason-${v}.tgz`,
        'dist/npm/SHA256SUMS.npm',
      ],
      manifest: Record<string, string> = {
        version: '2.5.0',
        masonReleases: 'EdgeApp/mason',
      },
    ): Promise<{ execs: [string[], unknown][]; unstashed: string[] }> => {
      const execs: [string[], unknown][] = []
      const unstashed: string[] = []
      const ctx = {
        run: { commit: 'b'.repeat(40), params: { publish: true, version } },
        unstash: async (name: string) => {
          unstashed.push(name)
        },
        secret: (name: string) => `secret:${name}`,
        exec: async (command: string, args: string[], options: unknown) => {
          execs.push([[command, ...args], options])
        },
        fs: {
          glob: async () => present(version || '2.5.0'),
          read: async () => JSON.stringify(manifest),
        },
      } as unknown as Stage
      await mod.publishNpm(ctx)
      return { execs, unstashed }
    }
    const release = await run('')
    assert.deepEqual(release.unstashed, ['npm'])
    assert.deepEqual(release.execs, [
      [
        [
          'node',
          'src/release/npmPublish.ts',
          '--repo',
          'EdgeApp/mason',
          '--release',
          'v2.5.0',
          '--version',
          '2.5.0',
          '--dist-tag',
          'latest',
          'dist/npm/edge.app-mason-types-2.5.0.tgz',
          'dist/npm/edge.app-mason-2.5.0.tgz',
        ],
        { env: { GH_TOKEN: 'secret:GITHUB_TOKEN' } },
      ],
    ])
    const dev = await run('2.5.0-dev.1')
    const args = dev.execs[0]![0]
    assert.equal(args[args.indexOf('--dist-tag') + 1], 'next')
    assert.equal(args[args.indexOf('--release') + 1], 'v2.5.0-dev.1')
    await assert.rejects(
      run('', (v) => [`dist/npm/edge.app-mason-${v}.tgz`]),
      /missing dist\/npm\/edge\.app-mason-types-2\.5\.0\.tgz/,
    )
    await assert.rejects(
      run('', undefined, { version: '2.5.0' }),
      /package\.json names no masonReleases repository/,
    )
  })

  it('packs the npm artifact with npm run pack:npm, and stashes it only to publish', async () => {
    const mod = (await import(sourcePath)) as {
      buildNpm: (ctx: Stage) => Promise<void>
    }
    const packed = [
      'dist/npm/edge.app-mason-types-2.5.0-dev.1.tgz',
      'dist/npm/edge.app-mason-2.5.0-dev.1.tgz',
      'dist/npm/SHA256SUMS.npm',
    ]
    const build = async (
      params: Record<string, ParamValue>,
      present = packed,
    ): Promise<{
      execs: string[][]
      saved: [string, string[]][]
      stashed: [string, string[]][]
    }> => {
      const execs: string[][] = []
      const saved: [string, string[]][] = []
      const stashed: [string, string[]][] = []
      const ctx = {
        run: { commit: 'b'.repeat(40), params },
        exec: async (command: string, args: string[]) => {
          execs.push([command, ...args])
        },
        stash: async (name: string, paths: string[]) => {
          stashed.push([name, paths])
        },
        artifacts: {
          save: async (name: string, paths: string[]) => {
            saved.push([name, paths])
          },
        },
        fs: {
          glob: async () => present,
          read: async () => JSON.stringify({ version: '2.5.0' }),
        },
      } as unknown as Stage
      await mod.buildNpm(ctx)
      return { execs, saved, stashed }
    }
    const dev = await build({ publish: true, version: '2.5.0-dev.1' })
    assert.deepEqual(dev.execs, [
      ['npm', 'ci'],
      [
        'npm',
        'run',
        'pack:npm',
        '--',
        '--out',
        'dist/npm',
        '--version',
        '2.5.0-dev.1',
      ],
    ])
    assert.deepEqual(dev.saved, [['npm', packed]])
    assert.deepEqual(dev.stashed, [['npm', packed]])
    const release = packed.map((file) => file.replace('-dev.1', ''))
    const plain = await build({ publish: false, version: '' }, release)
    assert.deepEqual(plain.execs[1], [
      'npm',
      'run',
      'pack:npm',
      '--',
      '--out',
      'dist/npm',
    ])
    assert.deepEqual(plain.saved, [['npm', release]])
    assert.deepEqual(plain.stashed, [])
    await assert.rejects(
      build({ publish: false, version: '' }, release.slice(1)),
      /missing dist\/npm\/edge\.app-mason-types-2\.5\.0\.tgz/,
    )
  })
})
