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
      ['mason', 'mason-cli'],
    )
    assert.deepEqual(
      build.stages.map((stage) => stage.run),
      ['buildMason', 'buildCli'],
    )
    assert.deepEqual(
      build.stages.map((stage) => stage.needs),
      [[], []],
    )
    assert.deepEqual(
      build.stages.map((stage) => stage.secrets),
      [[], []],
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
      ['mason', 'mason-cli', 'github'],
    )
    const github = publishing.stages[2]!
    assert.equal(github.run, 'publishGitHub')
    assert.deepEqual(github.needs, ['mason', 'mason-cli'])
    assert.deepEqual(github.secrets, ['GITHUB_TOKEN'])
    assert.equal(github.tools?.brew, undefined)
    assert.equal(github.tools?.node, '24')
    assert.ok(source.includes("'src/release/githubPublish.ts'"))
    assert.equal(graphOf({}).workflows[0]!.stages.length, 2)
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
    // Without the conditioner's tarball or checksums, nothing is published.
    for (const missing of [
      'dist/mason/mason-udm-conditioner-2.5.0-any.tar.gz',
      'dist/mason/SHA256SUMS.udm',
    ])
      await assert.rejects(
        publishWith(files.filter((file) => file !== missing)),
        /UDM conditioner tarball|three checksum files/,
      )
  })
})
