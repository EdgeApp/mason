import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, it } from 'mocha'
import type { ParamValue, Setup } from '../../types/mason/index.js'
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
})
