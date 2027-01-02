import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Json, ParamSpec, Setup, Stage } from '../../types/mason/index.js'
import { MaskedLog } from '../builder/execution.js'
import { inexactCocoapods } from '../validation.js'
import { createContext, inside, type StageSnapshot } from './context.js'
import {
  GraphError,
  ParamsError,
  Recorder,
  decide,
  evaluateWhen,
  postRuns,
  runStatus,
  scriptGraph,
  seconds,
  validateGraph,
  validateParams,
  type Graph,
  type GraphStage,
  type ProjectFacts,
  type SetupContext,
} from './graph.js'
import { runSetup, runSetupProbed, SetupFailed } from './setup.js'
import {
  maskValue,
  recoverSecretFiles,
  secretFilesPaths,
  runStage,
  secretForms,
  type StageOptions,
  type StepRecord,
} from './stage.js'
import { StepChannel, type Port } from './steps.js'
import { stdinFailure, stoppableScript, stopped } from '../test/stdinError.js'

const root = (): string =>
  mkdtempSync(
    path.join(realpathSync(process.env.MASON_TEST_ROOT!), 'pipeline-'),
  )

const context: SetupContext = {
  workflow: 'build',
  branch: 'master',
  commit: 'a'.repeat(40),
  trigger: 'push',
  params: {},
}

function record(
  setup: (m: Setup) => void,
  exports: Record<string, unknown> = {},
  ctx: Partial<SetupContext> = {},
): Graph {
  const recorder = new Recorder({ ...context, ...ctx }, { setup, ...exports })
  setup(recorder.setup())
  return recorder.graph()
}

/** A checkout holding `Masonfile.ts`, with no node_modules anywhere. */
function checkout(source: string): { dir: string; masonfile: string } {
  const dir = root()
  const masonfile = path.join(dir, 'Masonfile.ts')
  writeFileSync(masonfile, source)
  return { dir, masonfile }
}

function memoryLog(): { write: (text: string) => void; text: () => string } {
  let out = ''
  return {
    write: (text): void => {
      out += text
    },
    text: () => out,
  }
}

const project: ProjectFacts = {
  apps: ['app.example.one'],
  secrets: [
    { name: 'API_TOKEN', configs: [] },
    { name: 'SIGNING_KEY', configs: [] },
  ],
}

describe('pipeline graph', () => {
  it('parses durations', () => {
    assert.equal(seconds('90s'), 90)
    assert.equal(seconds('20m'), 1200)
    assert.equal(seconds('4h'), 14400)
    assert.equal(seconds('2d'), 172800)
    assert.throws(() => seconds('5'), GraphError)
    assert.throws(() => seconds('0s'), GraphError)
    assert.throws(() => seconds('40d'), GraphError)
  })

  it('records sequential, parallel, sequence, approval and post stages with resolved needs', () => {
    const fn = (): void => {}
    const other = (): void => {}
    const graph = record(
      (m) => {
        m.apiVersion(1)
        const test = m.stage('test', {
          on: 'linux',
          run: fn,
          secrets: ['API_TOKEN'],
        })
        const builds = m.parallel('build', {
          ios: [
            { name: 'compile', on: 'mac-xcode', run: fn },
            {
              name: 'sign',
              on: { type: 'mac-xcode', labels: ['apple-signing'] },
              run: other,
            },
          ],
          web: { on: { os: 'linux', arch: 'x64' }, run: fn },
        })
        const ship = m.approval('ship', {
          message: 'Ship?',
          timeout: '1h',
          params: { notes: { type: 'text' } },
        })
        m.stage('upload', {
          needs: [ship],
          on: 'linux',
          run: fn,
          publishes: ['app.example.one'],
        })
        m.stage('lint', { needs: [], on: 'linux', run: fn })
        m.stage('after-test', {
          needs: [test, builds],
          on: 'linux',
          run: fn,
          timeout: '5m',
          activityTimeout: '1m',
        })
        m.post({
          always: { on: 'linux', run: other },
          failure: { on: 'linux', run: fn },
        })
      },
      { fn, other },
    )
    const build = graph.workflows[0]!
    assert.equal(build.name, 'build')
    assert.deepEqual(build.triggers, [{ push: true }, { request: true }])
    const needs = Object.fromEntries(
      build.stages.map((stage) => [stage.name, stage.needs]),
    )
    assert.deepEqual(needs, {
      test: [],
      'build/ios/compile': ['test'],
      'build/ios/sign': ['build/ios/compile'],
      'build/web': ['test'],
      ship: ['build/ios/sign', 'build/web'],
      upload: ['ship'],
      lint: [],
      'after-test': ['test', 'build/ios/sign', 'build/web'],
    })
    const byName = (name: string): GraphStage =>
      build.stages.find((stage) => stage.name === name)!
    assert.equal(byName('build/ios/sign').run, 'other')
    assert.equal(byName('build/web').group, 'build')
    assert.equal(byName('ship').kind, 'approval')
    assert.deepEqual(byName('ship').approval, {
      roles: ['admin', 'manager'],
      message: 'Ship?',
      timeout: 3600,
      params: { notes: { type: 'text' } },
    })
    assert.equal(byName('after-test').timeout, 300)
    assert.equal(byName('after-test').activityTimeout, 60)
    assert.equal(byName('test').timeout, 7200)
    assert.deepEqual(
      build.post.map((stage) => [stage.name, stage.post]),
      [
        ['post/always', 'always'],
        ['post/failure', 'failure'],
      ],
    )
    assert.equal(
      validateGraph(JSON.parse(JSON.stringify(graph)), project).workflows
        .length,
      1,
    )
  })

  it('records workflows, their options and the setup context', () => {
    const fn = (): void => {}
    const seen: unknown[] = []
    const graph = record(
      (m) => {
        m.apiVersion(1)
        seen.push(
          m.currentWorkflow,
          m.branch,
          m.commit,
          m.trigger,
          m.params.track,
        )
        m.workflow('build', { failFast: false, env: { A: '1' } }, (w) => {
          w.stage('one', { on: 'linux', run: fn })
        })
        m.stage('two', { on: 'linux', run: fn, env: { B: '2' } })
        m.workflow(
          'release',
          {
            triggers: [
              { request: true },
              { after: { workflow: 'build', status: 'success' } },
              { schedule: '0 3 * * *', branches: ['master'] },
            ],
            params: {
              track: {
                type: 'choice',
                choices: ['testflight', 'store'],
                default: 'testflight',
              },
            },
            concurrency: { group: 'project', cancelPrevious: true },
            keep: { runs: 10, stashes: 1 },
            timeout: '1h',
          },
          (w) => {
            w.stage('ship', { on: 'master', run: fn })
          },
        )
      },
      { fn },
      { workflow: 'release', params: { track: 'store' } },
    )
    assert.deepEqual(seen, [
      'release',
      'master',
      'a'.repeat(40),
      'push',
      'store',
    ])
    const [build, release] = graph.workflows
    assert.equal(build!.failFast, false)
    assert.deepEqual(build!.env, { A: '1' })
    assert.deepEqual(
      build!.stages.map((stage) => [stage.name, stage.env]),
      [
        ['one', {}],
        ['two', { B: '2' }],
      ],
    )
    assert.deepEqual(release!.concurrency, {
      group: 'project',
      cancelPrevious: true,
    })
    assert.deepEqual(release!.keep, { runs: 10, stashes: 1 })
    assert.equal(release!.timeout, 3600)
    assert.deepEqual(build!.keep, { stashes: 3 })
    assert.deepEqual(build!.concurrency, {
      group: 'branch',
      cancelPrevious: false,
    })
  })

  it('U6.3 refuses graphs setup gets wrong', () => {
    const fn = (): void => {}
    const fails = (
      setup: (m: Setup) => void,
      pattern: RegExp,
      exports: Record<string, unknown> = { fn },
    ): void => {
      assert.throws(
        () => record(setup, exports),
        (error: Error) =>
          error instanceof GraphError && pattern.test(error.message),
      )
    }
    fails((m) => {
      m.stage('x', { on: 'linux', run: fn })
    }, /apiVersion\(1\)/)
    fails((m) => {
      m.apiVersion(2 as 1)
    }, /version 2 is not supported/)
    fails((m) => {
      m.apiVersion(1)
      m.stage('x', { on: 'linux', run: fn })
      m.stage('x', { on: 'linux', run: fn })
    }, /declared twice/)
    fails((m) => {
      m.apiVersion(1)
      m.stage('x', { on: 'linux', run: fn })
      m.approval('x')
    }, /declared twice/)
    fails((m) => {
      m.apiVersion(1)
      m.stage('g/a', { on: 'linux', run: fn })
    }, /Invalid stage name g\/a/)
    fails((m) => {
      m.apiVersion(1)
      m.stage('x', { on: { os: 'beos' as 'linux' }, run: fn })
    }, /unknown OS beos/)
    fails((m) => {
      m.apiVersion(1)
      m.stage('x', { on: { arch: 'mips' as 'x64' }, run: fn })
    }, /unknown architecture/)
    fails((m) => {
      m.apiVersion(1)
      m.stage('x', { on: 'linux', run: fn, tools: { cobol: '1' } as never })
    }, /unknown tool cobol/)
    fails((m) => {
      m.apiVersion(1)
      m.stage('x', { on: 'linux', run: () => {} })
    }, /not exported/)
    fails((m) => {
      m.apiVersion(1)
      for (let i = 0; i < 501; i++) m.stage(`s${i}`, { on: 'linux', run: fn })
    }, /at most 500 stages/)
    fails((m) => {
      m.apiVersion(1)
      m.matrix('big', {
        axes: {
          a: Array.from({ length: 20 }, (_, i) => i),
          b: Array.from({ length: 20 }, (_, i) => i),
        },
        on: 'linux',
        run: fn,
      })
    }, /400 combinations/)
    fails((m) => {
      m.apiVersion(1)
      m.stage('x', {
        on: 'linux',
        run: fn,
        needs: [{ name: 'later', kind: 'stage' }],
      })
    }, /needs later, which is not declared in workflow build/)
    fails((m) => {
      m.apiVersion(1)
      m.stage('a', {
        on: 'linux',
        run: fn,
        needs: [{ name: 'b', kind: 'stage' }],
      })
      m.stage('b', { on: 'linux', run: fn })
    }, /has a cycle: a → b → a/)
    fails((m) => {
      m.apiVersion(1)
      m.stage('x', { on: 'linux', run: fn, timeout: 'soon' as '1h' })
    }, /Invalid Stage x timeout/)
    fails((m) => {
      m.apiVersion(1)
      m.stage('x', { on: 'linux', run: fn, retry: 11 })
    }, /retry/)
    fails((m) => {
      m.apiVersion(1)
      m.stage('x', { on: 'linux', run: fn, workspace: { path: '../up' } })
    }, /cannot contain/)
    fails((m) => {
      m.apiVersion(1)
      m.stage('x', {
        on: 'linux',
        run: fn,
        apple: { distribution: 'pirate' as 'adHoc' },
      })
    }, /apple distribution/)
    fails((m) => {
      m.apiVersion(1)
      m.stage('x', {
        on: 'linux',
        run: fn,
        apple: { distribution: 'adHoc', platform: 'watchos' as 'tvos' },
      })
    }, /apple\.platform is ios, macos or tvos/)
    fails((m) => {
      m.apiVersion(1)
      m.workflow('nightly', { triggers: [{ schedule: 'daily' }] }, () => {})
    }, /5-field cron/)
    fails((m) => {
      m.apiVersion(1)
      m.workflow('n', { triggers: [{ bogus: true } as never] }, () => {})
    }, /unknown trigger/)
    fails((m) => {
      m.apiVersion(1)
      m.workflow('n', {}, () => {})
      m.workflow('n', {}, () => {})
    }, /declared twice/)
    fails((m) => {
      m.apiVersion(1)
      m.post({ sometimes: { on: 'linux', run: fn } } as never)
    }, /Unknown post condition/)
    fails((m) => {
      m.apiVersion(1)
      m.approval('ok', { roles: ['king' as 'admin'] })
    }, /unknown role/)
    fails((m) => {
      m.apiVersion(1)
      m.workflow(
        'r',
        { params: { x: { type: 'choice', choices: ['a'], default: 'b' } } },
        () => {},
      )
    }, /must be one of a/)
    fails((m) => {
      m.apiVersion(1)
      m.stage('x', {
        on: 'linux',
        run: fn,
        when: { weather: 'sunny' } as never,
      })
    }, /unknown when field/)
    fails((m) => {
      m.apiVersion(1)
      m.stage('x', { on: 'linux', run: fn, env: { MASON_APP: 'x' } })
    }, /env must map/)
    fails((m) => {
      m.apiVersion(1)
      m.stage('x', { on: 'linux', run: fn, configs: ['a b'] })
    }, /configs must be at most 20 names/)
    fails((m) => {
      m.apiVersion(1)
      m.stage('x', {
        on: 'linux',
        run: fn,
        configs: Array.from({ length: 21 }, (_, i) => `c${i}`),
      })
    }, /configs must be at most 20 names/)

    const fixed = record(
      (m) => {
        m.apiVersion(1)
        m.stage('a', {
          on: 'linux',
          run: fn,
          secrets: ['API_TOKEN'],
          publishes: ['app.example.one'],
        })
        m.stage('b', { on: 'linux', run: fn })
      },
      { fn },
    )
    const copy = (): Graph => JSON.parse(JSON.stringify(fixed)) as Graph
    const invalid = (
      graph: unknown,
      pattern: RegExp,
      facts = project,
    ): void => {
      assert.throws(
        () => validateGraph(graph, facts),
        (error: Error) =>
          error instanceof GraphError && pattern.test(error.message),
      )
    }
    const cycle = copy()
    cycle.workflows[0]!.stages[0]!.needs = ['b']
    invalid(cycle, /cycle: a → b → a/)
    const secret = copy()
    secret.workflows[0]!.stages[0]!.secrets = ['ROOT_PASSWORD']
    invalid(secret, /secret ROOT_PASSWORD, which the project does not have/)
    // A stage's configs are checked, and a graph from an older node gets none.
    const noConfigs = copy()
    delete (noConfigs.workflows[0]!.stages[0] as { configs?: string[] }).configs
    assert.deepEqual(
      validateGraph(noConfigs, project).workflows[0]!.stages[0]!.configs,
      [],
    )
    const badConfigs = copy()
    ;(badConfigs.workflows[0]!.stages[0] as { configs: unknown }).configs =
      'develop'
    invalid(badConfigs, /Stage a configs must be at most 20 names/)
    const withConfigs = copy()
    withConfigs.workflows[0]!.stages[0]!.configs = ['develop']
    assert.equal(
      validateGraph(withConfigs, {
        ...project,
        secrets: [{ name: 'API_TOKEN', configs: ['develop'] }],
      }).workflows[0]!.stages[0]!.configs[0],
      'develop',
    )
    // A secret with variants for some configs only resolves to nothing for a stage without them.
    invalid(
      copy(),
      /secret API_TOKEN, which has no variant for configs \(none\) and no default/,
      { ...project, secrets: [{ name: 'API_TOKEN', configs: ['develop'] }] },
    )
    const app = copy()
    app.workflows[0]!.stages[0]!.publishes = ['com.someone.else']
    invalid(app, /app ID com.someone.else, which this project does not own/)
    const version = copy()
    version.apiVersion = 3
    invalid(version, /version 3 is not supported/)
    invalid(null, /no graph/)
    const big = copy()
    big.warnings = ['x'.repeat(1024 * 1024)]
    invalid(big, /larger than 1 MiB/)
    const duplicate = copy()
    duplicate.workflows.push(copy().workflows[0]!)
    invalid(duplicate, /Workflow build is declared twice/)
    const unknownType = copy()
    unknownType.workflows[0]!.stages[0]!.on = 'mac-quantum'
    invalid(unknownType, /unknown node type mac-quantum/, {
      ...project,
      nodeTypes: ['linux'],
    })
    const os = copy()
    os.workflows[0]!.stages[0]!.on = { os: 'plan9' as 'linux' }
    invalid(os, /unknown OS/)
    // A list of selectors: any of them; each is checked, and so is its length.
    const listed = copy()
    listed.workflows[0]!.stages[0]!.on = [{ os: 'linux' }, { os: 'macos' }]
    assert.deepEqual(
      validateGraph(listed, project).workflows[0]!.stages[0]!.on,
      [{ os: 'linux' }, { os: 'macos' }],
    )
    const listedType = copy()
    listedType.workflows[0]!.stages[0]!.on = ['linux', 'mac-quantum']
    invalid(listedType, /unknown node type mac-quantum/, {
      ...project,
      nodeTypes: ['linux'],
    })
    const listedOs = copy()
    listedOs.workflows[0]!.stages[0]!.on = ['linux', { os: 'plan9' as 'linux' }]
    invalid(listedOs, /unknown OS/)
    for (const on of [[], Array.from({ length: 9 }, () => 'linux')]) {
      const sized = copy()
      sized.workflows[0]!.stages[0]!.on = on
      invalid(sized, /a list of node selectors has 1 to 8 entries/)
    }
    // CocoaPods takes an exact version and macOS; the Android licences only 'accept'.
    const pods = copy()
    pods.workflows[0]!.stages[0]!.tools = {
      cocoapods: '1.16.2',
      androidLicenses: 'accept',
    }
    pods.workflows[0]!.stages[0]!.on = [{ os: 'linux' }, { os: 'macos' }]
    validateGraph(pods, project)
    const loose = copy()
    loose.workflows[0]!.stages[0]!.tools = { cocoapods: '1.16' }
    invalid(loose, /CocoaPods needs an exact version/)
    assert.equal(inexactCocoapods('1.16.2'), undefined)
    for (const inexact of ['~> 1.16', 1, undefined])
      assert.match(String(inexactCocoapods(inexact)), /exact version/)
    const licences = copy()
    licences.workflows[0]!.stages[0]!.tools = {
      androidLicenses: 'yes' as 'accept',
    }
    invalid(licences, /androidLicenses is 'accept'/)
    const linux = copy()
    linux.workflows[0]!.stages[0]!.tools = { cocoapods: '1.16.2' }
    linux.workflows[0]!.stages[0]!.on = { os: 'linux' }
    invalid(linux, /asks for CocoaPods, which installs on macOS only/)
    const after = copy()
    after.workflows[0]!.triggers = [{ after: { workflow: 'ghost' } }]
    invalid(after, /after unknown workflow ghost/)
    const twice = copy()
    twice.workflows[0]!.stages[1]!.name = 'a'
    twice.workflows[0]!.stages[1]!.needs = []
    invalid(twice, /Stage a is declared twice/)
  })

  it('U6.6 matches when conditions and skips dependents of stages that did not succeed', () => {
    const facts = {
      branch: 'release/1.2/hotfix',
      trigger: 'push' as const,
      params: { dryRun: false },
    }
    assert.equal(evaluateWhen(undefined, facts), true)
    assert.equal(
      evaluateWhen({ branch: ['master', 'release/**'] }, facts),
      true,
    )
    assert.equal(evaluateWhen({ branch: ['release/*'] }, facts), false)
    assert.equal(evaluateWhen({ notBranch: ['release/**'] }, facts), false)
    assert.equal(evaluateWhen({ trigger: ['schedule'] }, facts), false)
    assert.equal(evaluateWhen({ params: { dryRun: false } }, facts), true)
    assert.equal(evaluateWhen({ params: { dryRun: true } }, facts), false)
    assert.equal(
      evaluateWhen({ changed: ['ios/**'] }, facts),
      true,
      'unknown changes run the stage',
    )
    assert.equal(
      evaluateWhen(
        { changed: ['ios/**'] },
        { ...facts, changed: ['android/a.kt'] },
      ),
      false,
    )
    assert.equal(
      evaluateWhen(
        { changed: ['ios/**'] },
        { ...facts, changed: ['ios/App/a.swift'] },
      ),
      true,
    )

    const stage = (
      name: string,
      needs: string[],
      extra: Partial<GraphStage> = {},
    ): GraphStage => ({
      ...scriptGraph({ timeoutSeconds: 60, script: {} }).workflows[0]!
        .stages[0]!,
      kind: 'stage',
      name,
      needs,
      ...extra,
    })
    const deploy = stage('deploy', ['test', 'build'])
    assert.equal(
      decide(deploy, { test: 'succeeded', build: 'running' }, facts),
      'wait',
    )
    assert.equal(decide(deploy, { test: 'succeeded' }, facts), 'wait')
    assert.equal(
      decide(deploy, { test: 'succeeded', build: 'succeeded' }, facts),
      'run',
    )
    assert.equal(
      decide(deploy, { test: 'succeeded', build: 'unstable' }, facts),
      'run',
    )
    assert.equal(
      decide(
        { ...deploy, requireSuccess: true },
        { test: 'succeeded', build: 'unstable' },
        facts,
      ),
      'skip',
    )
    assert.equal(
      decide(deploy, { test: 'failed', build: 'succeeded' }, facts),
      'skip',
    )
    assert.equal(
      decide(deploy, { test: 'skipped', build: 'succeeded' }, facts),
      'skip',
    )
    assert.equal(
      decide(deploy, { test: 'cancelled', build: 'succeeded' }, facts),
      'skip',
    )
    assert.equal(
      decide(
        { ...deploy, when: { branch: ['master'] } },
        { test: 'succeeded', build: 'succeeded' },
        facts,
      ),
      'skip',
    )
    assert.equal(decide(stage('first', []), {}, facts), 'run')

    assert.equal(runStatus(['succeeded', 'skipped']), 'succeeded')
    assert.equal(runStatus(['succeeded', 'unstable']), 'unstable')
    assert.equal(runStatus(['unstable', 'cancelled']), 'cancelled')
    assert.equal(runStatus(['cancelled', 'failed', 'unstable']), 'failed')
    assert.equal(runStatus(['timed_out', 'interrupted']), 'timed_out')
    assert.equal(
      runStatus(['failed'], [stage('x', [], { continueOnError: true })]),
      'unstable',
    )

    assert.equal(postRuns('always', 'failed', undefined), true)
    assert.equal(postRuns('success', 'succeeded', undefined), true)
    assert.equal(postRuns('success', 'unstable', undefined), false)
    assert.equal(postRuns('unstable', 'unstable', undefined), true)
    assert.equal(postRuns('failure', 'timed_out', undefined), true)
    assert.equal(postRuns('failure', 'cancelled', undefined), false)
    assert.equal(postRuns('aborted', 'cancelled', undefined), true)
    assert.equal(postRuns('fixed', 'succeeded', 'failed'), true)
    assert.equal(postRuns('fixed', 'succeeded', 'succeeded'), false)
    assert.equal(postRuns('fixed', 'succeeded', undefined), false)
    assert.equal(postRuns('regression', 'failed', 'succeeded'), true)
    assert.equal(postRuns('regression', 'cancelled', 'succeeded'), false)
    assert.equal(postRuns('regression', 'failed', 'failed'), false)
  })

  it('U6.7 gives a script project one build stage', () => {
    const graph = scriptGraph({ timeoutSeconds: 1800, script: {} })
    assert.equal(graph.format, 'script')
    assert.deepEqual(
      graph.workflows.map((workflow) => workflow.name),
      ['build'],
    )
    const [stage] = graph.workflows[0]!.stages
    assert.equal(stage!.name, 'build')
    assert.equal(stage!.kind, 'script')
    assert.deepEqual(stage!.on, { os: 'macos' })
    assert.equal(stage!.timeout, 1800)
    assert.deepEqual(
      scriptGraph({ timeoutSeconds: 60, script: { on: 'linux' } }).workflows[0]!
        .stages[0]!.on,
      'linux',
    )
    assert.equal(validateGraph(graph, project), graph)
  })

  it('U6.8 records and validates build-number schemes and warns about dateless per-branch TestFlight numbers', () => {
    async function ship(ctx: Stage): Promise<void> {
      await ctx.apple.testflight({ path: 'a.ipa' })
    }
    const fn = (): void => {}
    const graph = record(
      (m) => {
        m.apiVersion(1)
        m.buildNumber('app.example.one', { scope: 'branch' })
        m.buildNumber('dated', {
          scope: 'branch',
          format: 'YYMMDDCC',
          check: 'apple',
        })
        m.stage('ship', {
          on: 'mac-xcode',
          run: ship,
          publishes: ['app.example.one'],
        })
        m.stage('store', {
          on: 'mac-xcode',
          run: fn,
          buildNumbers: ['app.example.one'],
          apple: { distribution: 'appStore' },
        })
        m.stage('fine', { on: 'mac-xcode', run: ship, buildNumbers: ['dated'] })
      },
      { ship, fn },
    )
    assert.deepEqual(graph.buildNumbers['dated'], {
      scope: 'branch',
      format: 'YYMMDDCC',
      start: 1,
      timeZone: 'UTC',
      check: 'apple',
    })
    assert.deepEqual(graph.buildNumbers['app.example.one'], {
      scope: 'branch',
      format: 'N',
      start: 1,
      timeZone: 'UTC',
    })
    assert.equal(graph.warnings.length, 1)
    assert.match(
      graph.warnings[0]!,
      /app\.example\.one to TestFlight with a per-branch build number that has no date/,
    )
    assert.throws(
      () =>
        record((m) => {
          m.apiVersion(1)
          m.buildNumber('x', { format: 'NN' })
        }),
      /Build number x: A build-number format has exactly one/,
    )
    assert.throws(
      () =>
        record((m) => {
          m.apiVersion(1)
          m.buildNumber('x')
          m.buildNumber('x')
        }),
      /declared twice/,
    )
    assert.throws(
      () =>
        record((m) => {
          m.apiVersion(1)
          m.buildNumber('')
        }),
      /1–160 characters/,
    )
    // A sequence's apps take their numbers from it, each from one sequence only.
    const shared = record((m) => {
      m.apiVersion(1)
      m.buildNumber('app', {
        apps: ['app.example.one', 'app.example.one', 'app.example.two'],
      })
    })
    assert.deepEqual(shared.buildNumbers['app']!.apps, [
      'app.example.one',
      'app.example.two',
    ])
    for (const [apps, error] of [
      ['app.example.one', /apps lists app IDs/],
      [[''], /apps lists app IDs/],
      [[7], /apps lists app IDs/],
    ] as const)
      assert.throws(
        () =>
          record((m) => {
            m.apiVersion(1)
            m.buildNumber('app', { apps: apps as never })
          }),
        error,
      )
    assert.throws(
      () =>
        record((m) => {
          m.apiVersion(1)
          m.buildNumber('a', { apps: ['app.example.one'] })
          m.buildNumber('b', { apps: ['app.example.one'] })
        }),
      /app\.example\.one already takes its numbers from a/,
    )
  })

  it('U6.9 expands a matrix with stable names and checks request parameters', () => {
    const fn = (): void => {}
    const graph = record(
      (m) => {
        m.apiVersion(1)
        const before = m.stage('before', { on: 'linux', run: fn })
        m.matrix('platforms', {
          axes: {
            target: ['ios', 'android', 'cli'],
            config: ['debug', 'release'],
          },
          exclude: [{ target: 'cli', config: 'debug' }],
          on: ({ target }) => (target === 'ios' ? 'mac-xcode' : 'linux'),
          tools: ({ target }) => (target === 'android' ? { java: '21' } : {}),
          needs: [before],
          run: fn,
        })
        m.matrix('tests', {
          axes: { shard: [1, 2] },
          on: 'linux',
          run: fn,
          failFast: false,
        })
      },
      { fn },
    )
    const stages = graph.workflows[0]!.stages
    assert.deepEqual(
      stages.map((stage) => stage.name),
      [
        'before',
        'platforms[target=ios,config=debug]',
        'platforms[target=ios,config=release]',
        'platforms[target=android,config=debug]',
        'platforms[target=android,config=release]',
        'platforms[target=cli,config=release]',
        'tests[shard=1]',
        'tests[shard=2]',
      ],
    )
    const ios = stages[1]!
    assert.equal(ios.on, 'mac-xcode')
    assert.equal(ios.group, 'platforms')
    assert.deepEqual(ios.matrix, { target: 'ios', config: 'debug' })
    assert.deepEqual(ios.needs, ['before'])
    assert.deepEqual(stages[3]!.tools, { java: '21' })
    assert.equal(stages[5]!.on, 'linux')
    assert.deepEqual(
      stages[6]!.needs,
      stages.slice(1, 6).map((stage) => stage.name),
    )
    assert.equal(stages[6]!.failFast, false)
    assert.throws(
      () =>
        record(
          (m) => {
            m.apiVersion(1)
            m.matrix('none', {
              axes: { a: [1] },
              exclude: [{ a: 1 }],
              on: 'linux',
              run: fn,
            })
          },
          { fn },
        ),
      /excludes every combination/,
    )
    assert.throws(
      () =>
        record(
          (m) => {
            m.apiVersion(1)
            m.matrix('empty', { axes: { a: [] }, on: 'linux', run: fn })
          },
          { fn },
        ),
      /non-empty list/,
    )

    const specs = {
      track: {
        type: 'choice',
        choices: ['testflight', 'store'],
        default: 'testflight',
      },
      dryRun: { type: 'boolean', default: true },
      shards: { type: 'number', default: 4, min: 1, max: 16 },
      notes: { type: 'text' },
      tag: {
        type: 'string',
        pattern: '^v\\d+\\.\\d+\\.\\d+$',
        default: 'v1.0.0',
      },
    } satisfies Record<string, ParamSpec>
    assert.deepEqual(validateParams(specs, { notes: 'hi\nthere' }), {
      track: 'testflight',
      dryRun: true,
      shards: 4,
      notes: 'hi\nthere',
      tag: 'v1.0.0',
    })
    const bad = (values: unknown, pattern: RegExp): void => {
      assert.throws(
        () => validateParams(specs, values),
        (error: Error) =>
          error instanceof ParamsError && pattern.test(error.message),
      )
    }
    bad({}, /notes is required/)
    bad({ notes: 'x', track: 'beta' }, /track must be one of testflight, store/)
    bad({ notes: 'x', dryRun: 'yes' }, /dryRun must be true or false/)
    bad({ notes: 'x', shards: 0 }, /at least 1/)
    bad({ notes: 'x', shards: 17 }, /at most 16/)
    bad({ notes: 'x', shards: '4' }, /must be a number/)
    bad({ notes: 'x', tag: '1.0' }, /must match/)
    bad({ notes: 'x', tag: 'v1.0.0\nv2.0.0' }, /one line/)
    bad({ notes: 3 }, /must be text/)
    bad({ notes: 'x', extra: 1 }, /Unknown parameter extra/)
    bad([], /must be an object/)
    assert.deepEqual(validateParams({}, undefined), {})
  })

  it('U4.1 records a stage priority, 0 when missing, and refuses anything but an integer from -100 to 100', () => {
    const fn = (): void => {}
    const graph = record(
      (m) => {
        m.apiVersion(1)
        m.stage('first', { on: 'linux', run: fn, priority: 5 })
        m.stage('second', { on: 'linux', run: fn })
        m.stage('low', { on: 'linux', run: fn, priority: -100 })
      },
      { fn },
    )
    const stages = graph.workflows[0]!.stages
    assert.deepEqual(
      stages.map((stage) => [stage.name, stage.priority]),
      [
        ['first', 5],
        ['second', 0],
        ['low', -100],
      ],
    )
    for (const priority of [1.5, 101, -101, 'high', Number.NaN])
      assert.throws(
        () =>
          record(
            (m) => {
              m.apiVersion(1)
              m.stage('x', { on: 'linux', run: fn, priority: priority as 1 })
            },
            { fn },
          ),
        (error: Error) =>
          error instanceof GraphError &&
          error.message === 'Stage x: priority is an integer from -100 to 100',
      )
    // The master checks a received graph's priorities the same way.
    assert.equal(
      validateGraph(JSON.parse(JSON.stringify(graph)), project).workflows[0]!
        .stages[0]!.priority,
      5,
    )
    for (const priority of [1.5, 101, -101, 'high', 'NaN']) {
      const sent = JSON.parse(JSON.stringify(graph)) as typeof graph
      ;(sent.workflows[0]!.stages[0] as { priority?: unknown }).priority =
        priority === 'NaN' ? Number.NaN : priority
      assert.throws(
        () => validateGraph(sent, project),
        (error: Error) =>
          error instanceof GraphError &&
          error.message ===
            'Stage first: priority is an integer from -100 to 100',
      )
    }
  })

  it('U10 records givesWay where it is true, and only beside a priority below 0, in a received graph too', () => {
    const fn = (): void => {}
    const graphOf = (options: object): ReturnType<typeof record> =>
      record(
        (m) => {
          m.apiVersion(1)
          m.stage('check', { on: 'linux', run: fn, ...options })
        },
        { fn },
      )
    const stageOf = (graph: ReturnType<typeof record>): object =>
      graph.workflows[0]!.stages[0]!
    const graph = graphOf({ givesWay: true, priority: -50 })
    assert.equal((stageOf(graph) as { givesWay?: unknown }).givesWay, true)
    validateGraph(JSON.parse(JSON.stringify(graph)), project)
    for (const options of [{}, { givesWay: false }])
      assert(!('givesWay' in stageOf(graphOf(options))))
    for (const [fields, message] of [
      [{ givesWay: true }, 'Stage check: givesWay needs a priority below 0'],
      [{ givesWay: 'yes' }, 'Stage check: givesWay is true or false'],
    ] as const) {
      const refused = (error: Error): boolean =>
        error instanceof GraphError && error.message === message
      assert.throws(() => graphOf(fields), refused)
      const sent = JSON.parse(JSON.stringify(graph)) as typeof graph
      Object.assign(stageOf(sent), { priority: 0, ...fields })
      assert.throws(() => validateGraph(sent, project), refused)
    }
  })

  it('U1 records commitStatus where it is true, and refuses anything but true or false, in a received graph too', () => {
    const fn = (): void => {}
    const workflow = (options: object): ReturnType<typeof record> =>
      record(
        (m) => {
          m.apiVersion(1)
          m.workflow('checks', options, (w) => {
            w.stage('a', { on: 'linux', run: fn })
          })
        },
        { fn },
      )
    const recorded = (options: object): unknown =>
      workflow(options).workflows.find((entry) => entry.name === 'checks')!
    assert.equal(
      (recorded({ commitStatus: true }) as { commitStatus: unknown })
        .commitStatus,
      true,
    )
    for (const options of [{}, { commitStatus: false }])
      assert(!('commitStatus' in (recorded(options) as object)))
    const refused = (error: Error): boolean =>
      error instanceof GraphError &&
      error.message === 'Workflow checks: commitStatus is true or false'
    const graph = workflow({ commitStatus: true })
    for (const value of ['yes', 1, {}]) {
      assert.throws(() => workflow({ commitStatus: value }), refused)
      const sent = JSON.parse(JSON.stringify(graph)) as typeof graph
      const checks = sent.workflows.find((entry) => entry.name === 'checks')!
      ;(checks as { commitStatus?: unknown }).commitStatus = value
      assert.throws(() => validateGraph(sent, project), refused)
    }
    // A graph recorded before the option existed stays valid.
    validateGraph(JSON.parse(JSON.stringify(workflow({}))), project)
    validateGraph(JSON.parse(JSON.stringify(graph)), project)
  })
})

describe('pipeline setup run', function () {
  this.timeout(30000)

  it('U6.1/U6.2 runs setup with no secrets, records the graph to MASON_RESULT_FILE and calls no stage function', async () => {
    const { dir, masonfile } = checkout(`
import type { Setup, Stage } from '@mason/types'
import { writeFileSync } from 'node:fs'

export function setup(m: Setup) {
  m.apiVersion(1)
  const probes: string[] = []
  for (const name of ['secret', 'secretFile', 'sh', 'publish'])
    try { (m as any)[name] } catch (error) { probes.push((error as Error).message) }
  m.stage('env', {
    on: 'linux',
    run: build,
    env: {
      KEYS: Object.keys(process.env).sort().join(','),
      VALUES: Object.values(process.env).join(','),
      PROBES: probes.join('|'),
      WORKFLOW: m.currentWorkflow,
    },
  })
}

export async function build(ctx: Stage) {
  writeFileSync('called', 'yes')
}
`)
    process.env.MASON_TEST_SECRET = 'hunter2-setup'
    const log = memoryLog()
    try {
      const graph = (await runSetup({
        masonfile,
        checkout: dir,
        context: { ...context, workflow: 'nightly' },
        scratch: dir,
        log,
      })) as Graph
      const env = graph.workflows[0]!.stages[0]!.env
      assert(!env.KEYS!.split(',').includes('MASON_TEST_SECRET'))
      assert(
        !env
          .KEYS!.split(',')
          .some(
            (name) =>
              name.startsWith('MASON_') &&
              name !== 'MASON_RESULT_FILE' &&
              name !== 'MASON_SETUP_CONTEXT',
          ),
      )
      assert(!env.VALUES!.includes('hunter2-setup'))
      assert.equal(env.WORKFLOW, 'nightly')
      const probes = env.PROBES!.split('|')
      assert.equal(probes.length, 4)
      for (const probe of probes) assert.match(probe, /is not part of setup/)
      assert.equal(existsSync(path.join(dir, 'called')), false)
      assert.deepEqual(
        validateGraph(graph, project).workflows[0]!.stages.map(
          (stage) => stage.run,
        ),
        ['build'],
      )
    } finally {
      delete process.env.MASON_TEST_SECRET
    }
  })

  it("U6.3 hands the run's app ID to setup as m.app in the sandbox, and undefined without one", async () => {
    const { dir, masonfile } = checkout(`
import type { Setup, Stage } from '@mason/types'
export function setup(m: Setup) {
  m.apiVersion(1)
  m.stage('build', { on: 'linux', run: build, env: { APP: String(m.app) } })
}
export async function build(ctx: Stage) {}
`)
    for (const [app, expected] of [
      ['com.example.alpha', 'com.example.alpha'],
      [undefined, 'undefined'],
    ] as const) {
      const graph = (await runSetup({
        masonfile,
        checkout: dir,
        context: { ...context, ...(app == null ? {} : { app }) },
        scratch: dir,
        log: memoryLog(),
      })) as Graph
      assert.equal(graph.workflows[0]!.stages[0]!.env.APP, expected)
    }
  })

  it('records every reference example Masonfile', async () => {
    const examples = fileURLToPath(
      new URL('../../test/masonfile-examples/', import.meta.url),
    )
    const shapes: Record<string, string> = {}
    for (const name of [
      'eddy',
      'nightly',
      'release',
      'matrix',
      'app',
      'resign',
    ]) {
      const dir = root()
      copyFileSync(
        path.join(examples, `${name}.masonfile.ts`),
        path.join(dir, 'Masonfile.ts'),
      )
      const graph = (await runSetup({
        masonfile: path.join(dir, 'Masonfile.ts'),
        checkout: dir,
        context,
        scratch: dir,
        log: memoryLog(),
      })) as Graph
      shapes[name] = graph.workflows
        .map(
          (workflow) =>
            `${workflow.name}:${workflow.stages.length}+${workflow.post.length}`,
        )
        .join(' ')
    }
    assert.deepEqual(shapes, {
      eddy: 'build:2+0',
      nightly: 'build:4+0 nightly:1+2',
      release: 'release:3+0',
      matrix: 'build:11+0',
      app: 'build:5+1 release:2+0',
      resign: 'build:2+0',
    })
  })

  it('fails setup with its error, on a timeout and on cancel', async () => {
    const run = async (
      source: string,
      extra: { timeoutSeconds?: number; signal?: AbortSignal } = {},
    ): Promise<Error> => {
      const { dir, masonfile } = checkout(source)
      return await runSetup({
        masonfile,
        checkout: dir,
        context,
        scratch: dir,
        log: memoryLog(),
        ...extra,
      }).then(
        () => assert.fail('setup succeeded'),
        (error: Error) => error,
      )
    }
    const missing = await run(`export const x = 1\n`)
    assert(missing instanceof SetupFailed)
    assert.match(missing.message, /does not export a setup function/)
    const graphError = await run(
      `export function setup(m: any) { m.stage('x', { on: 'linux', run: () => {} }) }\n`,
    )
    assert.match(graphError.message, /not exported from the Masonfile/)
    const thrown = await run(
      `export function setup() { throw new Error('boom in setup') }\n`,
    )
    assert.match(thrown.message, /boom in setup/)
    const slow = await run(
      `export async function setup() { await new Promise((r) => setTimeout(r, 60000)) }\n`,
      { timeoutSeconds: 1 },
    )
    assert.equal(slow.message, 'Setup timed out')
    const controller = new AbortController()
    setTimeout(() => {
      controller.abort()
    }, 500)
    const cancelled = await run(
      `export async function setup() { await new Promise((r) => setTimeout(r, 60000)) }\n`,
      { signal: controller.signal },
    )
    assert.equal(cancelled.message, 'Setup cancelled')
  })

  it('U7.15 returns the graph of a runner whose exit hangs after it recorded it, and stops that runner', async () => {
    // An exit that never finishes, as process.exit() can hang in V8.
    const { dir, masonfile } = checkout(`
export function setup(m: any) {
  m.apiVersion(1)
  process.on('exit', () => { for (;;) {} })
  m.stage('build', { on: 'linux', run: build })
}
export async function build() {}
`)
    const log = memoryLog()
    const started = Date.now()
    const graph = (await runSetup({
      masonfile,
      checkout: dir,
      context,
      scratch: dir,
      log,
      exitGraceMs: 300,
    })) as Graph
    assert.deepEqual(
      graph.workflows[0]!.stages.map((stage) => stage.run),
      ['build'],
    )
    assert.match(
      log.text(),
      /Setup recorded its graph, but its runner did not exit; stopping it/,
    )
    assert(Date.now() - started < 10_000, 'setup waited for the runner')
  })
})

describe('pipeline setup branch probe', function () {
  this.timeout(30000)
  const ALPHA = 'com.example.alpha'
  const BETA = 'com.example.beta'
  const branches = ['feature/b', 'develop', 'feature/a', 'master']
  const apps = [ALPHA, BETA]

  /** Edge's appFor: develop builds beta, every other branch alpha. Each evaluation appends its branch and m.app to `evals`. */
  const appFor = (body: string): string => `
import type { Setup } from '@mason/types'
import { appendFileSync } from 'node:fs'
export function setup(m: Setup) {
  m.apiVersion(1)
  const note = (app: unknown) => appendFileSync('evals', m.branch + ' ' + String(app) + '\\n')
  ${body}
  m.workflow('release', { triggers: [{ request: true }] }, (w) => {
    w.stage('ship', { on: 'linux', run: build })
  })
}
export async function build() {}
`

  const evals = (dir: string): string[] =>
    existsSync(path.join(dir, 'evals'))
      ? readFileSync(path.join(dir, 'evals'), 'utf8').trim().split('\n')
      : []

  async function probed(
    source: string,
    extra: Partial<Parameters<typeof runSetupProbed>[0]> = {},
  ): Promise<{
    graph: Graph
    probe?: { checked: string[]; allowed: Record<string, string[]> }
    dir: string
    log: string
  }> {
    const { dir, masonfile } = checkout(source)
    const log = memoryLog()
    const out = await runSetupProbed({
      masonfile,
      checkout: dir,
      context: { ...context, trigger: 'request' },
      scratch: dir,
      log,
      probe: { branches, apps },
      ...extra,
    })
    return {
      graph: out.graph as Graph,
      ...(out.probe == null ? {} : { probe: out.probe }),
      dir,
      log: log.text(),
    }
  }

  it('alpha allows every branch but develop and beta only develop, from one evaluation per branch', async () => {
    const { graph, probe, dir, log } = await probed(
      appFor(`
  note('-')
  const app = m.branch === 'develop' ? '${BETA}' : '${ALPHA}'
  console.log('evaluating ' + m.branch)
  m.stage('build', { on: 'linux', publishes: [app], run: build })`),
    )
    assert.deepEqual(probe, {
      checked: branches,
      allowed: {
        [ALPHA]: ['feature/b', 'feature/a', 'master'],
        [BETA]: ['develop'],
      },
    })
    // The run's own setup, then one evaluation per branch and no more.
    assert.deepEqual(evals(dir), [
      'master -',
      ...branches.map((branch) => `${branch} -`),
    ])
    assert.deepEqual(graph.workflows[0]!.stages[0]!.publishes, [ALPHA])
    // Masonfile output is the run's own, once; the probe logs one line.
    assert.equal(log.match(/evaluating/g)?.length, 1)
    assert.match(log, /Branch probe: 4 of 4 branches checked in/)
  })

  it('a Masonfile reading m.app allows every branch for each app ID it honours, evaluated again per app ID only where it read it', async () => {
    const { probe, dir } = await probed(
      appFor(`
  const app = m.branch.startsWith('feature/')
    ? (m.app ?? '${ALPHA}')
    : m.branch === 'develop' ? '${BETA}' : '${ALPHA}'
  note(m.branch.startsWith('feature/') ? m.app : '-')
  m.stage('build', { on: 'linux', publishes: [app], run: build })`),
    )
    assert.deepEqual(probe, {
      checked: branches,
      allowed: {
        [ALPHA]: ['feature/b', 'feature/a', 'master'],
        [BETA]: ['feature/b', 'develop', 'feature/a'],
      },
    })
    assert.deepEqual(evals(dir), [
      'master -',
      'feature/b undefined',
      `feature/b ${ALPHA}`,
      `feature/b ${BETA}`,
      'develop -',
      'feature/a undefined',
      `feature/a ${ALPHA}`,
      `feature/a ${BETA}`,
      'master -',
    ])
  })

  it('a workflow that publishes and numbers nothing writes no probe result', async () => {
    const { probe, graph, dir, log } = await probed(
      appFor(`
  note('-')
  m.stage('build', { on: 'linux', publishes: ['${ALPHA}'], run: build })`),
      { context: { ...context, workflow: 'release', trigger: 'request' } },
    )
    assert.equal(probe, undefined)
    assert.deepEqual(evals(dir), ['master -'], 'no branch was evaluated')
    assert.deepEqual(
      graph.workflows.map((workflow) => workflow.name),
      ['build', 'release'],
    )
    assert.doesNotMatch(log, /Branch probe/)
  })

  it('a branch whose evaluation throws is left out; buildNumbers count', async () => {
    const { probe } = await probed(
      appFor(`
  if (m.branch === 'feature/b') throw new Error('not on this branch')
  m.stage('build', { on: 'linux', buildNumbers: ['${ALPHA}'], run: build })`),
    )
    assert.deepEqual(probe, {
      checked: ['develop', 'feature/a', 'master'],
      allowed: { [ALPHA]: ['develop', 'feature/a', 'master'], [BETA]: [] },
    })
  })

  it('a branch whose workflow lists no app ID allows every app ID, as the check after setup does', async () => {
    const { probe } = await probed(
      appFor(`
  const app = m.app ?? '${ALPHA}'
  if (m.branch === 'feature/a') return
  if (m.branch === 'develop' && m.app === '${BETA}') return
  m.stage('build', { on: 'linux', publishes: [app], run: build })`),
    )
    assert.deepEqual(probe, {
      checked: branches,
      allowed: {
        // feature/a's build lists nothing, with or without an app ID.
        [ALPHA]: ['feature/b', 'develop', 'feature/a', 'master'],
        // develop with m.app set to beta lists nothing either.
        [BETA]: ['feature/b', 'develop', 'feature/a', 'master'],
      },
    })
  })

  it('a slow Masonfile stops at the budget, with the rest unchecked', async () => {
    const { probe, graph } = await probed(
      appFor(`
  if (m.branch === 'develop') await new Promise((r) => setTimeout(r, 5000))
  m.stage('build', { on: 'linux', publishes: ['${ALPHA}'], run: build })`).replace(
        'export function setup',
        'export async function setup',
      ),
      { probeBudgetMs: 500 },
    )
    assert.deepEqual(probe, {
      checked: ['feature/b'],
      allowed: { [ALPHA]: ['feature/b'], [BETA]: [] },
    })
    assert.deepEqual(graph.workflows[0]!.stages[0]!.publishes, [ALPHA])
  })

  it('a probe gets only what is left of the setup’s timeout, so a setup that ends just inside it succeeds', async () => {
    const { probe, graph, log } = await probed(
      appFor(`
  const state = globalThis as { recorded?: boolean }
  // The run's own setup takes 1.5 of its 6 seconds; the probe's develop never ends in time.
  if (state.recorded !== true) {
    state.recorded = true
    await new Promise((r) => setTimeout(r, 1500))
  } else if (m.branch === 'develop') await new Promise((r) => setTimeout(r, 30000))
  m.stage('build', { on: 'linux', publishes: ['${ALPHA}'], run: build })`).replace(
        'export function setup',
        'export async function setup',
      ),
      { timeoutSeconds: 6 },
    )
    assert.deepEqual(probe, {
      checked: ['feature/b'],
      allowed: { [ALPHA]: ['feature/b'], [BETA]: [] },
    })
    assert.deepEqual(graph.workflows[0]!.stages[0]!.publishes, [ALPHA])
    assert.match(log, /Branch probe: 1 of 4 branches checked/)
  })

  it('a probe starts no evaluation that could outlast the setup’s timeout, so a synchronous setup taking over half of it succeeds', async () => {
    const { probe, graph, dir } = await probed(
      appFor(`
  note('-')
  // Each evaluation blocks for 2.6 of the setup's 5 seconds; nothing can interrupt it.
  const until = Date.now() + 2600
  while (Date.now() < until);
  m.stage('build', { on: 'linux', publishes: ['${ALPHA}'], run: build })`),
      { timeoutSeconds: 5 },
    )
    assert.deepEqual(graph.workflows[0]!.stages[0]!.publishes, [ALPHA])
    assert.deepEqual(evals(dir), ['master -'], 'no branch was evaluated')
    assert.deepEqual(probe?.checked ?? [], [])
  })

  it('a probe failure leaves the setup and its graph intact', async () => {
    // The probe's file cannot be written: something already sits there.
    const { probe, graph, log } = await probed(
      appFor(`
  const file = process.env.MASON_PROBE_FILE
  if (file != null && m.branch !== 'master') (await import('node:fs')).mkdirSync(file, { recursive: true })
  m.stage('build', { on: 'linux', publishes: ['${ALPHA}'], run: build })`).replace(
        'export function setup',
        'export async function setup',
      ),
    )
    assert.equal(probe, undefined)
    assert.deepEqual(graph.workflows[0]!.stages[0]!.publishes, [ALPHA])
    assert.match(log, /Branch probe failed/)
  })

  it('a setup sent no probe evaluates nothing more and sees no probe variables', async () => {
    const { probe, dir } = await probed(
      appFor(`
  note(String(process.env.MASON_SETUP_PROBE) + String(process.env.MASON_PROBE_FILE))
  m.stage('build', { on: 'linux', publishes: ['${ALPHA}'], run: build })`),
      { probe: undefined },
    )
    assert.equal(probe, undefined)
    assert.deepEqual(evals(dir), ['master undefinedundefined'])
  })
})

describe('pipeline step channel', () => {
  function pair(): [StepChannel, StepChannel] {
    const a = new EventEmitter()
    const b = new EventEmitter()
    const port = (self: EventEmitter, other: EventEmitter): Port => ({
      send: (message): boolean => {
        setImmediate(() =>
          other.emit('message', JSON.parse(JSON.stringify(message))),
        )
        return true
      },
      on: (event, listener) => self.on(event, listener),
      off: (event, listener) => self.off(event, listener),
    })
    return [new StepChannel(port(a, b)), new StepChannel(port(b, a))]
  }

  it('carries requests, errors and notices, and rejects pending requests on close', async () => {
    const [runner, worker] = pair()
    worker.handle((method, params) => {
      if (method === 'boom') throw new Error('it broke')
      if (method === 'string') throw 'plain'
      return { method, params }
    })
    assert.deepEqual(await runner.request('echo', { a: 1 }), {
      method: 'echo',
      params: { a: 1 },
    })
    assert.deepEqual(await runner.request('nothing'), {
      method: 'nothing',
      params: null,
    })
    await assert.rejects(runner.request('boom'), /it broke/)
    await assert.rejects(runner.request('string'), /plain/)
    await assert.rejects(
      worker.request('anything'),
      /anything is not available on this node/,
    )
    const seen: unknown[] = []
    worker.onNotice((type, data) => seen.push([type, data]))
    runner.notify('describe', { text: 'x' })
    runner.notify('ready')
    await new Promise((resolve) => setImmediate(resolve))
    await new Promise((resolve) => setImmediate(resolve))
    assert.deepEqual(seen, [
      ['describe', { text: 'x' }],
      ['ready', null],
    ])
    worker.handle(async () => await new Promise(() => {}))
    const pending = runner.request('forever')
    runner.close('gone')
    runner.close()
    await assert.rejects(pending, /gone/)
    await assert.rejects(runner.request('after'), /closed/)
    runner.notify('ignored')
  })

  it('closes when the port cannot send', async () => {
    const port: Port = {
      send: () => {
        throw new Error('channel closed')
      },
      on: () => undefined,
      off: () => undefined,
    }
    const channel = new StepChannel(port)
    await assert.rejects(channel.request('x'), /closed/)
  })
})

function snapshot(
  dir: string,
  masonfile: string,
  extra: Partial<StageSnapshot> = {},
): StageSnapshot {
  return {
    masonfile,
    function: 'main',
    workspace: dir,
    privateDir: path.join(dir, '.private'),
    run: {
      id: 'run-1',
      number: 7,
      workflow: 'build',
      branch: 'master',
      commit: 'a'.repeat(40),
      trigger: 'push',
      params: { dryRun: true },
      url: 'https://example.invalid/runs/run-1',
      changes: [],
    },
    stage: { name: 'main', attempt: 1, matrix: { target: 'ios' } },
    node: {
      name: 'worker-1',
      type: 'linux',
      os: 'linux',
      arch: 'arm64',
      labels: [],
    },
    env: { STAGE_ENV: 'plain' },
    secrets: {},
    files: {},
    buildNumbers: {},
    outputs: {},
    ...extra,
  }
}

async function stage(
  source: string,
  extra: Partial<StageSnapshot> = {},
  options: Partial<StageOptions> = {},
): Promise<{
  result: Awaited<ReturnType<typeof runStage>>
  log: string
  dir: string
  steps: StepRecord[]
  descriptions: string[]
}> {
  const { dir, masonfile } = checkout(source)
  const snap = snapshot(dir, masonfile, extra)
  const logFile = path.join(dir, 'stage.log')
  const log = new MaskedLog(
    logFile,
    // As the worker does: files are masked by their decoded contents.
    secretForms([
      ...Object.values(snap.secrets),
      ...Object.values(snap.files).map((contents) =>
        Buffer.from(contents, 'base64').toString(),
      ),
    ]),
  )
  const steps: StepRecord[] = []
  const descriptions: string[] = []
  const result = await runStage({
    snapshot: snap,
    log,
    timeout: 60,
    onStep: (step) => steps.push(step),
    onDescribe: (text) => descriptions.push(text),
    ...options,
  })
  log.write('', true)
  return {
    result,
    log: readFileSync(logFile, 'utf8'),
    dir,
    steps,
    descriptions,
  }
}

describe('pipeline stage run', function () {
  this.timeout(60000)

  it('U7.15 keeps the result of a runner whose exit hangs after reporting it, and stops that runner', async () => {
    const started = Date.now()
    const out = await stage(
      `
export async function main() {
  // An exit that never finishes, as process.exit() can hang in V8.
  process.on('exit', () => { for (;;) {} })
  return { built: true }
}
`,
      {},
      { exitGraceMs: 300 },
    )
    assert.equal(out.result.status, 'succeeded', out.log)
    assert.deepEqual(out.result.value, { built: true })
    assert.match(
      out.log,
      /The stage reported its result, but its runner did not exit; stopping it/,
    )
    assert(Date.now() - started < 10_000, 'the stage waited for the runner')
  })

  it('U7.15 ends a stage whose Masonfile leaves a timer running, without stopping its runner', async () => {
    const started = Date.now()
    const out = await stage(
      `
export async function main() {
  setInterval(() => {}, 60_000)
  return 'done'
}
`,
      {},
      { exitGraceMs: 30_000 },
    )
    assert.equal(out.result.status, 'succeeded', out.log)
    assert.equal(out.result.value, 'done')
    assert.doesNotMatch(out.log, /did not exit/)
    assert(Date.now() - started < 10_000, 'the runner did not exit')
  })

  it('U6.4/U6.5/U6.7 calls only the named export with declared secrets kept out of the environment and the log', async () => {
    const out = await stage(
      `
import type { Stage } from '@mason/types'
import { writeFileSync } from 'node:fs'

export async function other(ctx: Stage) {
  writeFileSync('other-called', 'yes')
}

export async function main(ctx: Stage) {
  const token = ctx.secret('API_TOKEN')
  const results: Record<string, unknown> = {}
  results.inEnv = Object.values(process.env).includes(token)
  results.childDeclared = (await ctx.sh('echo "[$API_TOKEN]"', { quiet: true })).stdout.trim()
  results.childWith = (await ctx.sh('printf %s "$API_TOKEN" | wc -c', { env: { API_TOKEN: token } })).stdout.trim()
  await ctx.sh('echo "token=$T b64=$(printf %s "$T" | base64)"', { env: { T: token } })
  try { ctx.secret('OTHER') } catch (error) { results.undeclared = (error as Error).message }
  try { await ctx.sh('echo failing; exit 3') } catch (error) { results.failed = (error as Error).message }
  try { await ctx.sh('seq 1 100; echo "quiet reason $API_TOKEN" >&2; exit 5', { quiet: true, env: { API_TOKEN: token } }) } catch {}
  results.allowed = (await ctx.sh('exit 4', { allowFailure: true })).code
  results.exec = (await ctx.exec('printf', ['%s-%s', 'a', 'b'])).stdout
  results.input = (await ctx.sh('cat', { input: 'from stdin' })).stdout
  results.unread = (await ctx.sh('echo unread', { input: 'y\\n'.repeat(512 * 1024) })).stdout
  results.cwd = (await ctx.sh('mkdir -p sub && cd sub && pwd')).stdout.trim().endsWith('/sub')
  results.inSub = (await ctx.sh('pwd', { cwd: 'sub' })).stdout.trim().endsWith('/sub')
  results.colour = (await ctx.sh('echo $FORCE_COLOR')).stdout.trim()
  results.noColour = (await ctx.sh('echo "[$FORCE_COLOR]"', { color: false })).stdout.trim()
  results.stageEnv = process.env.STAGE_ENV
  results.file = ctx.secretFile('SIGNING_KEY')
  results.fileAgain = ctx.secretFile('SIGNING_KEY') === results.file
  results.fileMode = (await import('node:fs')).statSync(results.file as string).mode & 0o777
  results.fileContents = (await import('node:fs')).readFileSync(results.file as string, 'utf8') === 'key material'
  try { ctx.secretFile('NOPE') } catch (error) { results.noFile = (error as Error).message }
  results.leak = token
  console.log('printed', token)
  return results
}
`,
      {
        secrets: { API_TOKEN: 's3cr3t-value' },
        files: { SIGNING_KEY: Buffer.from('key material').toString('base64') },
      },
    )
    assert.equal(out.result.status, 'succeeded', out.log)
    const value = out.result.value as Record<string, Json>
    assert.equal(value.inEnv, false)
    // A declared value is the commands' environment; returned, it is masked.
    assert.equal(value.childDeclared, '[[redacted]]')
    assert.equal(value.childWith, '12')
    assert.match(String(value.undeclared), /did not declare the secret OTHER/)
    assert.equal(
      value.failed,
      'Command failed with exit code 3: echo failing; exit 3',
    )
    assert.equal(value.allowed, 4)
    assert.equal(value.exec, 'a-b')
    assert.equal(value.input, 'from stdin')
    // A command that exits before reading a large input raises no EPIPE.
    assert.equal(value.unread, 'unread\n')
    assert.equal(value.cwd, true)
    assert.equal(value.inSub, true)
    assert.equal(value.colour, '1')
    assert.equal(value.noColour, '[]')
    assert.equal(value.stageEnv, 'plain')
    assert.equal(value.fileAgain, true)
    assert.equal(value.fileMode, 0o600)
    assert.equal(value.fileContents, true)
    assert.match(String(value.noFile), /did not declare the secret file NOPE/)
    assert.equal(value.leak, '[redacted]', 'returned values are masked')
    assert.equal(existsSync(path.join(out.dir, 'other-called')), false)
    assert.equal(
      existsSync(path.join(out.dir, '.private')),
      false,
      'secret files are deleted after the stage',
    )
    assert(!out.log.includes('s3cr3t-value'), out.log)
    assert(
      !out.log.includes(Buffer.from('s3cr3t-value').toString('base64')),
      out.log,
    )
    assert.match(out.log, /token=\[redacted\] b64=\[redacted\]/)
    assert.match(out.log, /printed \[redacted\]/)
    assert.match(out.log, /\$ echo failing; exit 3\nfailing\n/)
    assert.match(
      out.log,
      /\$ echo "\[\$API_TOKEN\]"\n\$ printf/,
      'quiet commands log the command line only',
    )
    // A quiet command that fails shows its last 40 lines, masked.
    assert.match(
      out.log,
      /The quiet command failed; its last lines:\n62\n(?:\d+\n){37}100\nquiet reason \[redacted\]\n/,
    )
    assert(!/^61$/m.test(out.log.split('The quiet command failed')[1]!))
    assert(
      out.steps.some(
        (step) =>
          step.kind === 'sh' &&
          step.status === 'failed' &&
          step.title === 'echo failing; exit 3',
      ),
    )
    assert(
      out.steps.some(
        (step) => step.kind === 'exec' && step.status === 'succeeded',
      ),
    )
  })

  it('U6.10 declared values are the commands’ environment; writeSecretFile writes into the checkout, refuses to leave it, and is cleaned up', async () => {
    const key = Buffer.from([0, 1, 2, 250])
    const out = await stage(
      `
import type { Stage } from '@mason/types'
import { existsSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'

export async function main(ctx: Stage) {
  const r: Record<string, unknown> = {}
  r.length = (await ctx.sh('printf %s "$API_TOKEN" | wc -c')).stdout.trim()
  r.override = (await ctx.sh('printf %s "$API_TOKEN"', { env: { API_TOKEN: 'mine' } })).stdout
  r.own = process.env.API_TOKEN === undefined
  const root = await ctx.writeSecretFile('config.json', '.')
  r.root = [root === ctx.workspace + '/config.json', readFileSync(root, 'utf8') === '{"k":1}', statSync(root).mode & 0o777]
  const nested = await ctx.writeSecretFile('config.json', 'android/app')
  r.nested = nested.endsWith('/android/app/config.json') && existsSync(nested)
  const named = await ctx.writeSecretFile('master/key.jks', 'keystores')
  r.named = [named.endsWith('/keystores/master/key.jks'), readFileSync(named).length]
  const shipped = await ctx.writeSecretFile('config.json', 'res', { mode: 0o644 })
  r.shipped = statSync(shipped).mode & 0o777
  r.badMode = await (async () => {
    try {
      await ctx.writeSecretFile('config.json', 'res', { mode: 0o7777 })
      return 'wrote'
    } catch (error) {
      return (error as Error).message
    }
  })()
  r.reserved = [(await ctx.sh('printf %s "[$GIT_SSH_COMMAND]"')).stdout, ctx.secret('GIT_SSH_COMMAND').length]
  mkdirSync('replace')
  writeFileSync('replace/config.json', 'old')
  await ctx.writeSecretFile('config.json', 'replace')
  r.replaced = readFileSync('replace/config.json', 'utf8') === '{"k":1}'
  const refused = async (name: string, directory: string): Promise<string> => {
    try {
      await ctx.writeSecretFile(name, directory)
      return 'wrote'
    } catch (error) {
      return (error as Error).message
    }
  }
  r.up = await refused('config.json', '..')
  r.absolute = await refused('config.json', '/tmp')
  r.undeclared = await refused('NOPE', '.')
  r.inherited = await refused('constructor', '.')
  r.empty = await refused('config.json', '')
  // A symlink at the target itself is replaced, never followed, even within the checkout.
  writeFileSync('real.json', 'orig')
  mkdirSync('d1')
  symlinkSync('../real.json', 'd1/config.json')
  const replacedLink = await ctx.writeSecretFile('config.json', 'd1')
  r.link = [replacedLink.endsWith('/d1/config.json'), readFileSync('real.json', 'utf8')]
  symlinkSync(tmpdir(), 'out')
  r.linkedDirectory = await refused('config.json', 'out')
  mkdirSync('linked')
  symlinkSync(tmpdir(), 'linked/master')
  r.linkedName = await refused('master/key.jks', 'linked')
  return r
}
`,
      {
        secrets: { API_TOKEN: 's3cr3t-value', GIT_SSH_COMMAND: 'ssh -evil' },
        files: {
          'config.json': Buffer.from('{"k":1}').toString('base64'),
          'master/key.jks': key.toString('base64'),
        },
      },
    )
    assert.equal(out.result.status, 'succeeded', out.log)
    const value = out.result.value as Record<string, Json>
    assert.equal(value.length, '12')
    assert.equal(value.override, 'mine')
    assert.equal(value.own, true)
    assert.deepEqual(value.root, [true, true, 0o600])
    assert.equal(value.nested, true)
    assert.deepEqual(value.named, [true, 4])
    assert.equal(value.shipped, 0o644)
    assert.match(String(value.badMode), /file mode from 0o400 to 0o777/)
    // A secret named like a variable the build environment sets is read only through ctx.secret.
    assert.deepEqual(value.reserved, ['[]', 9])
    assert.match(
      String(value.inherited),
      /did not declare the secret file constructor/,
    )
    assert.equal(value.replaced, true)
    assert.deepEqual(value.link, [true, 'orig'])
    for (const name of ['up', 'absolute', 'linkedDirectory', 'linkedName'])
      assert.match(String(value[name]), /outside the workspace/, name)
    assert.match(
      String(value.undeclared),
      /did not declare the secret file NOPE/,
    )
    assert.match(String(value.empty), /takes a directory inside the checkout/)
    // Every file the stage wrote is gone, and so is the manifest.
    for (const file of [
      'config.json',
      'android/app/config.json',
      'keystores/master/key.jks',
    ])
      assert.equal(existsSync(path.join(out.dir, file)), false, file)
    // What the checkout had at a target is put back: the file and the symlink.
    assert.equal(
      readFileSync(path.join(out.dir, 'replace/config.json'), 'utf8'),
      'old',
    )
    assert.equal(
      readlinkSync(path.join(out.dir, 'd1/config.json')),
      '../real.json',
    )
    // The file the link pointed at is untouched.
    assert.equal(readFileSync(path.join(out.dir, 'real.json'), 'utf8'), 'orig')
    assert.deepEqual(
      readdirSync(out.dir).filter((name) => name.startsWith('secret-files-')),
      [],
    )
    assert(
      out.steps.some(
        (step) =>
          step.kind === 'secret' &&
          step.title === 'write secret file config.json to android/app' &&
          step.status === 'succeeded',
      ),
    )
    assert(!out.log.includes('s3cr3t-value'), out.log)
  })

  it('U6.10 a stage that times out or is cancelled leaves no secret file, and one a dead worker left is removed', async () => {
    const files = { 'config.json': Buffer.from('{"k":1}').toString('base64') }
    const slow = `
import type { Stage } from '@mason/types'
export async function main(ctx: Stage) {
  await ctx.writeSecretFile('config.json', 'deep/dir')
  await ctx.sh('sleep 30')
}
`
    // Each stop comes only after the file was written, so "no file left" means removed.
    const wrote = (step: StepRecord): boolean =>
      step.kind === 'secret' && step.status === 'succeeded'
    let written = false
    const timedOut = await stage(
      slow,
      { files },
      {
        timeout: 3,
        onStep: (step) => {
          written ||= wrote(step)
        },
      },
    )
    assert.equal(timedOut.result.status, 'timed_out', timedOut.log)
    assert.equal(written, true)
    assert.equal(
      existsSync(path.join(timedOut.dir, 'deep/dir/config.json')),
      false,
    )
    const abort = new AbortController()
    const cancelled = await stage(
      slow,
      { files },
      {
        signal: abort.signal,
        onStep: (step) => {
          if (wrote(step)) abort.abort()
        },
      },
    )
    assert.equal(cancelled.result.status, 'cancelled', cancelled.log)
    assert.equal(
      existsSync(path.join(cancelled.dir, 'deep/dir/config.json')),
      false,
    )
    // A stage function that throws after writing: the common failed build.
    const thrown = await stage(
      `
import type { Stage } from '@mason/types'
export async function main(ctx: Stage) {
  await ctx.writeSecretFile('config.json', '.')
  throw new Error('the build broke')
}
`,
      { files },
    )
    assert.equal(thrown.result.status, 'failed')
    assert.equal(existsSync(path.join(thrown.dir, 'config.json')), false)
    // A manifest a dead worker left: the worker's recovery, before the next
    // checkout, removes its files and puts back what they replaced.
    const { dir, masonfile } = checkout(`
import type { Stage } from '@mason/types'
import { existsSync } from 'node:fs'
export async function main(ctx: Stage) {
  const left = existsSync('left.json')
  try { await ctx.writeSecretFile('config.json', '.') } catch (error) { return { left, refused: (error as Error).message } }
  return { left }
}
`)
    const snap = snapshot(dir, masonfile, { files })
    writeFileSync(path.join(dir, 'left.json'), 'secret')
    const { manifest, originals } = secretFilesPaths(
      snap.workspace,
      snap.privateDir,
    )
    // What it replaced: a tracked file (its copy kept) and a symlink.
    mkdirSync(`${originals}`, { recursive: true })
    writeFileSync(`${originals}/1`, 'tracked placeholder')
    writeFileSync(path.join(dir, 'tracked.json'), 'secret too')
    writeFileSync(path.join(dir, 'linked.json'), 'secret three')
    writeFileSync(
      manifest,
      JSON.stringify([
        { target: path.join(dir, 'left.json') },
        {
          target: path.join(dir, 'tracked.json'),
          original: `${originals}/1`,
          mode: 0o644,
        },
        { target: path.join(dir, 'linked.json'), link: 'left.json' },
      ]),
    )
    const recovered: string[] = []
    recoverSecretFiles(dir, snap.privateDir, (text) => recovered.push(text))
    assert.equal(recovered.length, 0)
    assert.equal(existsSync(manifest), false)
    assert.equal(existsSync(`${originals}`), false)
    assert.equal(existsSync(path.join(dir, 'left.json')), false)
    assert.equal(
      readFileSync(path.join(dir, 'tracked.json'), 'utf8'),
      'tracked placeholder',
    )
    assert.equal(statSync(path.join(dir, 'tracked.json')).mode & 0o777, 0o644)
    assert.equal(readlinkSync(path.join(dir, 'linked.json')), 'left.json')
    rmSync(path.join(dir, 'linked.json'))
    rmSync(path.join(dir, 'tracked.json'))
    const run = async (
      name: string,
    ): Promise<{ value: unknown; log: string }> => {
      const log = new MaskedLog(path.join(dir, name), [])
      const result = await runStage({
        snapshot: snapshot(dir, masonfile, { files }),
        log,
        timeout: 60,
      })
      log.write('', true)
      assert.equal(result.status, 'succeeded')
      return {
        value: result.value,
        log: readFileSync(path.join(dir, name), 'utf8'),
      }
    }
    // With nothing left, the next stage writes and cleans as usual.
    assert.deepEqual((await run('stage1.log')).value, { left: false })
    assert.equal(existsSync(manifest), false)
    // An entry whose put-back fails stays listed, with the originals, and no
    // stage writes a secret file there until it is cleaned.
    writeFileSync(path.join(dir, 'kept.json'), 'secret four')
    mkdirSync(`${originals}`, { recursive: true })
    writeFileSync(`${originals}/2`, 'kept original')
    const keptEntry = {
      target: path.join(dir, 'kept.json'),
      original: `${originals}/missing`,
      mode: 0o644,
    }
    writeFileSync(
      manifest,
      JSON.stringify([{ target: path.join(dir, 'left.json') }, keptEntry]),
    )
    recoverSecretFiles(dir, snap.privateDir, (text) => recovered.push(text))
    assert.match(
      recovered.join(''),
      /Could not remove the secret file .*kept\.json and put back what it replaced/,
    )
    assert.deepEqual(JSON.parse(readFileSync(manifest, 'utf8')), [keptEntry])
    assert.equal(readFileSync(`${originals}/2`, 'utf8'), 'kept original')
    const blocked = await run('stage2.log')
    assert.match(
      (blocked.value as { refused: string }).refused,
      /Secret files cannot be written here until the files listed in .*, left by an earlier stage, are put back or removed and that list is deleted/,
    )
    // The stage's own clean leaves the earlier stage's manifest alone.
    assert.deepEqual(JSON.parse(readFileSync(manifest, 'utf8')), [keptEntry])
    // An unreadable manifest is reported and kept, and blocks writes the same way.
    writeFileSync(manifest, 'not json')
    recovered.length = 0
    recoverSecretFiles(dir, snap.privateDir, (text) => recovered.push(text))
    assert.match(
      recovered.join(''),
      /Could not read the secret files an earlier stage left/,
    )
    const unreadable = await run('stage3.log')
    assert.match(
      (unreadable.value as { refused: string }).refused,
      /cannot be written here until/,
    )
    assert.equal(readFileSync(manifest, 'utf8'), 'not json')
  })

  it('U6.10 a file or symlink the checkout had at the target is put back; a directory there is refused; cleanup goes on past a file it cannot remove', async () => {
    const out = await stage(
      `
import type { Stage } from '@mason/types'
import { chmodSync, mkdirSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
export async function main(ctx: Stage) {
  writeFileSync('tracked.json', 'placeholder', { mode: 0o644 })
  const mode = statSync('tracked.json').mode & 0o777
  await ctx.writeSecretFile('tracked.json', '.')
  // Written twice: what is put back is still the checkout's own file.
  await ctx.writeSecretFile('tracked.json', '.')
  writeFileSync('elsewhere.json', 'x')
  symlinkSync('elsewhere.json', 'linked.json')
  await ctx.writeSecretFile('linked.json', '.')
  mkdirSync('dir.json')
  let refused = ''
  try { await ctx.writeSecretFile('dir.json', '.') } catch (error) { refused = (error as Error).message }
  // A file the stage swapped for a directory is removed all the same.
  await ctx.writeSecretFile('swapped.json', '.')
  rmSync('swapped.json')
  mkdirSync('swapped.json/inside', { recursive: true })
  // A file whose directory the stage removed is put back, directory and all.
  mkdirSync('gen')
  writeFileSync('gen/out.json', 'generated')
  await ctx.writeSecretFile('out.json', 'gen')
  rmSync('gen', { recursive: true })
  // One the stage made unremovable stays listed, with the checkout's own file.
  mkdirSync('locked')
  writeFileSync('locked/mine.json', 'mine')
  await ctx.writeSecretFile('mine.json', 'locked')
  chmodSync('locked', 0o555)
  return { refused, mode }
}
`,
      {
        files: {
          'tracked.json': Buffer.from('{"t":1}').toString('base64'),
          'linked.json': Buffer.from('{"l":1}').toString('base64'),
          'dir.json': Buffer.from('{}').toString('base64'),
          'swapped.json': Buffer.from('{}').toString('base64'),
          'mine.json': Buffer.from('{"m":1}').toString('base64'),
          'out.json': Buffer.from('{"o":1}').toString('base64'),
        },
      },
    )
    assert.equal(out.result.status, 'succeeded', out.log)
    const value = out.result.value as { refused: string; mode: number }
    assert.match(value.refused, /dir\.json is a directory/)
    assert.equal(
      readFileSync(path.join(out.dir, 'tracked.json'), 'utf8'),
      'placeholder',
    )
    assert.equal(
      statSync(path.join(out.dir, 'tracked.json')).mode & 0o777,
      value.mode,
    )
    assert.equal(
      readlinkSync(path.join(out.dir, 'linked.json')),
      'elsewhere.json',
    )
    assert.equal(
      readFileSync(path.join(out.dir, 'elsewhere.json'), 'utf8'),
      'x',
    )
    assert.equal(existsSync(path.join(out.dir, 'swapped.json')), false)
    assert.equal(
      readFileSync(path.join(out.dir, 'gen/out.json'), 'utf8'),
      'generated',
    )
    chmodSync(path.join(out.dir, 'locked'), 0o755)
    assert.doesNotMatch(
      out.log,
      /Could not remove the secret file .*(swapped|out)\.json/,
    )
    assert.match(out.log, /Could not remove the secret file .*mine\.json/)
    // It stays listed for the next try, with the copy of the checkout's file.
    const { manifest } = secretFilesPaths(
      out.dir,
      path.join(out.dir, '.private'),
    )
    const left = JSON.parse(readFileSync(manifest, 'utf8')) as Array<{
      target: string
      original?: string
    }>
    assert.deepEqual(
      left.map((file) => path.basename(file.target)),
      ['mine.json'],
    )
    assert.equal(readFileSync(left[0]?.original ?? '', 'utf8'), 'mine')
  })

  it('U6.10 strings inside a JSON secret are masked where a build prints them alone', async () => {
    const token = 'sntrys_abcdef0123456789'
    assert(
      secretForms([JSON.stringify({ SENTRY: token, short: 'abc' })]).includes(
        token,
      ),
    )
    assert(!secretForms([JSON.stringify({ short: 'abc' })]).includes('abc'))
    // A config file's URLs, names and words are not secrets, and keys are never masked.
    const config = {
      url: 'https://info1.edge.app/v1/abc123def456',
      bundleId: 'co.edgesecure.app',
      header: 'authorization',
      path: '/var/lib/mason/workspace',
      sentence: 'not a token 1234567890 at all',
      sk_live_0123456789abcdefgh: 'x',
    }
    const forms = secretForms([JSON.stringify(config)])
    for (const kept of [
      config.url,
      config.bundleId,
      config.header,
      config.path,
      config.sentence,
      'sk_live_0123456789abcdefgh',
    ])
      assert(!forms.includes(kept), kept)
    assert(!secretForms(['{not json']).includes('not json'))
    // At any depth, and inside arrays, as Edge's keys.json keeps most of them.
    const nested = 'nested_0123456789ab'
    const listed = 'listed_0123456789ab'
    const nestedForms = secretForms([
      JSON.stringify({
        corePlugins: { ethereum: { apiKey: nested } },
        rampPlugins: [{ keys: ['short1', listed] }],
      }),
    ])
    assert(nestedForms.includes(nested))
    assert(nestedForms.includes(listed))
    // Sixteen characters is a token; fifteen is not.
    const lengths = secretForms([
      JSON.stringify({ a: 'abcdefghij12345', b: 'abcdefghij123456' }),
    ])
    assert(!lengths.includes('abcdefghij12345'))
    assert(lengths.includes('abcdefghij123456'))
    // A base64 token that starts with a slash is still a token, with or
    // without the + and = that would set it apart from a path.
    for (const slashed of [
      '/Zm9vYmFy+YmF6cXV4MTIz/NDU2==',
      '/Zm9vYmFy/YmF6cXV4MTIz',
      '/aGVsbG8w/d29ybGQx/Zm9vYmFy',
    ])
      assert(
        secretForms([JSON.stringify({ k: slashed })]).includes(slashed),
        slashed,
      )
    const out = await stage(
      `
import type { Stage } from '@mason/types'
import { readFileSync } from 'node:fs'
export async function main(ctx: Stage) {
  const path = await ctx.writeSecretFile('keys.json', '.')
  const keys = JSON.parse(readFileSync(path, 'utf8'))
  console.log('token', keys.SENTRY)
  console.log('server', keys.server)
  return { server: keys.server }
}
`,
      {
        files: {
          'keys.json': Buffer.from(
            JSON.stringify({ SENTRY: token, server: 'https://info1.edge.app' }),
          ).toString('base64'),
        },
      },
    )
    assert.equal(out.result.status, 'succeeded', out.log)
    assert.match(out.log, /token \[redacted\]/)
    assert(!out.log.includes(token))
    assert.match(out.log, /server https:\/\/info1\.edge\.app/)
    assert.deepEqual(out.result.value, { server: 'https://info1.edge.app' })
  })

  it('U6.4 fails a missing export and a throwing stage with the error in the log', async () => {
    const missing = await stage(`export function other() {}\n`)
    assert.equal(missing.result.status, 'failed')
    assert.match(
      missing.result.reason!,
      /does not export a function named main/,
    )
    const thrown = await stage(
      `export function main() { throw new Error('stage broke') }\n`,
    )
    assert.equal(thrown.result.status, 'failed')
    assert.equal(thrown.result.reason, 'stage broke')
    assert.match(thrown.log, /Error: stage broke\n\s+at main/)
    const large = await stage(
      `export function main() { return 'x'.repeat(70000) }\n`,
    )
    assert.equal(large.result.status, 'failed')
    assert.match(large.result.reason!, /64 KiB/)
    const exited = await stage(`export function main() { process.exit(0) }\n`)
    assert.equal(exited.result.status, 'failed')
    assert.equal(
      exited.result.reason,
      'The stage runner exited without a result',
    )
    const thrownString = await stage(
      `export function main() { throw 'just text' }\n`,
    )
    assert.equal(thrownString.result.reason, 'just text')
    const softly = await stage(
      `export function main() { throw new Error('soft') }\n`,
      {},
      { continueOnError: true },
    )
    assert.equal(softly.result.status, 'unstable')
  })

  it('U6.8 hands out reserved build numbers and the context values', async () => {
    const out = await stage(
      `
import type { Stage } from '@mason/types'
export async function main(ctx: Stage) {
  const first = ctx.getBuildNumber('app.example.one')
  let missing = ''
  try { ctx.getBuildNumber('other') } catch (error) { missing = (error as Error).message }
  let signing = ''
  try { ctx.apple.signing } catch (error) { signing = (error as Error).message }
  ctx.describe('TestFlight 1.4.2 (' + first + ')')
  ctx.log.info('plain line')
  ctx.log.warn('careful')
  ctx.log.error('bad thing')
  const sectioned = await ctx.log.section('Build', async () => 'inside')
  ctx.unstable('3 tests failed')
  return {
    first, again: ctx.getBuildNumber('app.example.one'), missing, signing, sectioned,
    run: ctx.run.number, params: ctx.run.params, stage: ctx.stage, node: ctx.node.name,
    workspace: ctx.workspace === process.cwd(),
    upstream: await ctx.output('test'),
    late: await ctx.output('later'),
  }
}
`,
      {
        buildNumbers: { 'app.example.one': '26101751' },
        outputs: { test: { version: '1.4.2' } },
      },
      { output: (name) => ({ late: name }) },
    )
    assert.equal(out.result.status, 'unstable', out.log)
    assert.equal(out.result.reason, '3 tests failed')
    assert.equal(out.result.description, 'TestFlight 1.4.2 (26101751)')
    assert.deepEqual(out.descriptions, ['TestFlight 1.4.2 (26101751)'])
    const value = out.result.value as Record<string, Json>
    assert.equal(value.first, '26101751')
    assert.equal(value.again, '26101751')
    assert.match(
      String(value.missing),
      /no build number for other; list it in buildNumbers or publishes/,
    )
    assert.match(String(value.signing), /declared no apple signing/)
    assert.equal(value.sectioned, 'inside')
    assert.equal(value.run, 7)
    assert.deepEqual(value.params, { dryRun: true })
    assert.deepEqual(value.stage, {
      name: 'main',
      attempt: 1,
      matrix: { target: 'ios' },
    })
    assert.equal(value.node, 'worker-1')
    assert.equal(value.workspace, true)
    assert.deepEqual(value.upstream, { version: '1.4.2' })
    assert.deepEqual(value.late, { late: 'later' })
    assert.match(
      out.log,
      /plain line\n\u001b\[33mwarning: careful\u001b\[0m\n\u001b\[31merror: bad thing\u001b\[0m\n::group::Build\n::endgroup::\n/,
    )
    assert(
      out.steps.some(
        (step) =>
          step.kind === 'section' &&
          step.title === 'Build' &&
          step.status === 'succeeded',
      ),
    )
  })

  it('U6.8 a step records the section it runs in, even when two sections run at once', async () => {
    const out = await stage(
      `
import type { Stage } from '@mason/types'
export async function main(ctx: Stage) {
  await ctx.sh('true')
  await Promise.all([
    ctx.log.section('A', async () => {
      await ctx.sh('sleep 0.2; echo a1')
      await ctx.log.section('A inner', async () => await ctx.sh('echo a2'))
    }),
    ctx.log.section('B', async () => await ctx.sh('echo b1')),
  ])
}
`,
      {},
    )
    assert.equal(out.result.status, 'succeeded', out.log)
    const done = out.steps.filter((step) => step.status !== 'running')
    const title = (id: number | undefined): string | undefined =>
      done.find((step) => step.id === id)?.title
    assert.deepEqual(
      Object.fromEntries(done.map((step) => [step.title, title(step.parent)])),
      {
        true: undefined,
        A: undefined,
        B: undefined,
        'sleep 0.2; echo a1': 'A',
        'A inner': 'A',
        'echo a2': 'A inner',
        'echo b1': 'B',
      },
    )
    // A step's start and end carry the same parent.
    for (const step of out.steps.filter((step) => step.status === 'running'))
      assert.equal(
        step.parent,
        done.find((other) => other.id === step.id)?.parent,
      )
  })

  it('passes worker services over the step channel and refuses ones the node lacks', async () => {
    const calls: unknown[] = []
    const out = await stage(
      `
import type { Stage } from '@mason/types'
export async function main(ctx: Stage) {
  await ctx.stash('web', 'dist/**', { exclude: ['*.map'] })
  await ctx.unstash('web')
  await ctx.artifacts.save('coverage', 'coverage/**', { kind: 'report' })
  await ctx.artifacts.fetch({ workflow: 'build', name: 'cli' }, 'out')
  await ctx.tests('junit', 'reports/*.xml')
  await ctx.publish({ app: 'app.example.one', platform: 'ios', path: 'a.ipa' })
  await ctx.cache.restore('k', ['node_modules'])
  await ctx.cache.save('k', ['node_modules'])
  await ctx.checkout({ repository: 'git@github.com:a/b.git', path: 'b' })
  await ctx.git.tag('v1', { push: true })
  await ctx.apple.archive({ scheme: 'App' })
  await ctx.apple.resign({ path: 'build/App.xcarchive' })
  await ctx.apple.testflight({ path: 'a.ipa' })
  await ctx.apple.notarize({ path: 'a.dmg' })
  let refused = ''
  try { await ctx.stash('refused', 'x') } catch (error) { refused = (error as Error).message }
  return refused
}
`,
      {},
      {
        steps: (method, args) => {
          calls.push([method, args])
          if ((args as unknown[])[0] === 'refused')
            throw new Error('No stash space')
          return null
        },
      },
    )
    assert.equal(out.result.status, 'succeeded', out.log)
    assert.equal(out.result.value, 'No stash space')
    assert.deepEqual(
      calls.map((call) => (call as [string])[0]),
      [
        'stash',
        'unstash',
        'artifacts.save',
        'artifacts.fetch',
        'tests',
        'publish',
        'cache.restore',
        'cache.save',
        'checkout',
        'git.tag',
        'apple.archive',
        'apple.resign',
        'apple.testflight',
        'apple.notarize',
        'stash',
      ],
    )
    assert.deepEqual(calls[11], [
      'apple.resign',
      ['build/App.xcarchive', { path: 'build/App.xcarchive' }],
    ])
    assert.deepEqual(calls[0], [
      'stash',
      ['web', 'dist/**', { exclude: ['*.map'] }],
    ])
    const none = await stage(`
import type { Stage } from '@mason/types'
export async function main(ctx: Stage) {
  try { await ctx.publish({ app: 'a', platform: 'ios', path: 'a' }) } catch (error) { return (error as Error).message }
}
`)
    assert.equal(none.result.value, 'publish is not available on this node')
    const noOutput = await stage(`
import type { Stage } from '@mason/types'
export async function main(ctx: Stage) { return await ctx.output('ghost') }
`)
    assert.equal(noOutput.result.status, 'failed')
    assert.equal(noOutput.result.reason, 'Stage ghost has no output')
  })

  it('scopes ctx.fs to the workspace and runs the timing helpers', async () => {
    const out = await stage(`
import type { Stage } from '@mason/types'
export async function main(ctx: Stage) {
  await ctx.fs.write('a/b/c.txt', 'hello')
  await ctx.fs.write('a/d.md', 'x')
  const info = await ctx.fs.stat('a/b/c.txt')
  const dir = await ctx.fs.stat('a')
  const read = await ctx.fs.read('a/b/c.txt')
  const all = await ctx.fs.glob('a/**')
  const text = await ctx.fs.glob(['**/*.txt'])
  let escaped = ''
  try { await ctx.fs.read('../../etc/passwd') } catch (error) { escaped = (error as Error).message }
  let tries = 0
  const retried = await ctx.retry(3, async () => { if (++tries < 3) throw new Error('flaky'); return tries })
  let exhausted = ''
  try { await ctx.retry(2, async () => { throw new Error('always') }) } catch (error) { exhausted = (error as Error).message }
  let timedOut = ''
  try { await ctx.timeout('1s', async (signal) => await new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('inner'))))) } catch (error) { timedOut = (error as Error).message }
  const quick = await ctx.timeout('5s', async () => 'fast')
  await ctx.sleep('1s')
  let polls = 0
  await ctx.waitUntil(() => ++polls >= 2, { interval: '1s', timeout: '10s' })
  let never = ''
  try { await ctx.waitUntil(() => false, { interval: '1s', timeout: '1s' }) } catch (error) { never = (error as Error).message }
  let slow = ''
  try { await ctx.sh('sleep 30', { timeout: '1s' }) } catch (error) { slow = (error as Error).message }
  return { size: info.size, isFile: info.isFile, isDir: dir.isDirectory, read, all, text, escaped, retried, exhausted, timedOut, quick, polls, never, slow }
}
`)
    assert.equal(out.result.status, 'succeeded', out.log)
    const value = out.result.value as Record<string, Json>
    assert.equal(value.size, 5)
    assert.equal(value.isFile, true)
    assert.equal(value.isDir, true)
    assert.equal(value.read, 'hello')
    assert.deepEqual(value.all, ['a/b/c.txt', 'a/d.md'])
    assert.deepEqual(value.text, ['a/b/c.txt'])
    assert.match(String(value.escaped), /outside the workspace/)
    assert.equal(value.retried, 3)
    assert.equal(value.exhausted, 'always')
    assert.equal(value.timedOut, 'Timed out after 1s')
    assert.equal(value.quick, 'fast')
    assert.equal(value.polls, 2)
    assert.equal(value.never, 'Condition not met within 1s')
    assert.match(
      String(value.slow),
      /Command failed with exit code 128: sleep 30/,
    )
    assert.match(out.log, /Attempt 1 of 3 failed: flaky/)
    assert.match(out.log, /Command timed out after 1s: sleep 30/)
  })

  it('stops a stage on cancel, timeout and silence, killing what it started', async () => {
    const source = `
import type { Stage } from '@mason/types'
export async function main(ctx: Stage) {
  console.log('started')
  ctx.signal.addEventListener('abort', () => console.log('aborted: ' + (ctx.signal.reason as Error).message))
  await ctx.sh('sleep 30')
}
`
    const controller = new AbortController()
    setTimeout(() => {
      controller.abort()
    }, 1500)
    const cancelled = await stage(source, {}, { signal: controller.signal })
    assert.equal(cancelled.result.status, 'cancelled')
    assert.match(cancelled.log, /The stage was cancelled\./)
    // The worker's reason for the abort is the stage's reason.
    const stopping = new AbortController()
    setTimeout(() => {
      stopping.abort(new Error('The worker is stopping'))
    }, 1500)
    const stopped = await stage(source, {}, { signal: stopping.signal })
    assert.equal(stopped.result.status, 'cancelled')
    assert.equal(
      stopped.result.reason,
      'The stage was cancelled: The worker is stopping.',
    )
    const timed = await stage(source, {}, { timeout: 1 })
    assert.equal(timed.result.status, 'timed_out')
    assert.match(timed.log, /passed its 1 s timeout/)
    assert.equal(
      timed.result.reason,
      'The stage passed its 1 s timeout; stopping it.',
    )
    assert(
      !timed.log.includes('    at '),
      'a stop is reported without a stack trace',
    )
    const silent = await stage(source, {}, { activityTimeout: 1 })
    assert.equal(silent.result.status, 'timed_out')
    assert.match(silent.log, /No output for 1 s/)
    assert.equal(silent.result.reason, 'No output for 1 s; stopping the stage.')
    const early = new AbortController()
    early.abort()
    const before = await stage(
      `export function main() { return 1 }\n`,
      {},
      { signal: early.signal },
    )
    assert.equal(before.result.status, 'cancelled')
    assert.equal(before.result.value, undefined)
  })

  it('U6.7 runs a pipeline Masonfile whose @mason/types import is type-only with no package installed', async () => {
    const out = await stage(`
import type { Stage, Json } from '@mason/types'
type Shape = { ok: boolean }
export async function main(ctx: Stage): Promise<Json> {
  const value: Shape = { ok: true }
  return value
}
`)
    assert.equal(out.result.status, 'succeeded', out.log)
    assert.deepEqual(out.result.value, { ok: true })
    assert.equal(existsSync(path.join(out.dir, 'node_modules')), false)
  })
})

describe('pipeline context helpers', () => {
  it('masks secret forms in values and keeps paths inside the workspace', () => {
    assert.deepEqual(secretForms(['a b', '', 'a b']), ['a b', 'YSBi', 'a%20b'])
    assert.deepEqual(
      maskValue({ 'key a b': ['x a b y', 1, null, true, { z: 'YSBi' }] }, [
        'a b',
      ]),
      {
        'key [redacted]': [
          'x [redacted] y',
          1,
          null,
          true,
          { z: '[redacted]' },
        ],
      },
    )
    const dir = root()
    mkdirSync(path.join(dir, 'in'))
    assert.equal(inside(dir, 'in/new/file'), path.join(dir, 'in/new/file'))
    assert.equal(inside(dir, '.'), dir)
    assert.throws(() => inside(dir, '..'), /outside the workspace/)
    assert.equal(statSync(dir).isDirectory(), true)
  })

  it('refuses a cancelled context', async () => {
    const dir = root()
    const controller = new AbortController()
    controller.abort(new Error('gone'))
    const channel = new StepChannel({
      send: (): boolean => true,
      on: (): undefined => undefined,
      off: (): undefined => undefined,
    })
    const ctx = createContext(
      snapshot(dir, path.join(dir, 'M.ts')),
      channel,
      controller.signal,
      {},
    )
    await assert.rejects(ctx.sh('true'), /gone/)
    await assert.rejects(ctx.sleep('1s'), /gone/)
    const plain = new AbortController()
    plain.abort('no reason')
    const other = createContext(
      snapshot(dir, path.join(dir, 'M.ts')),
      channel,
      plain.signal,
      {},
    )
    await assert.rejects(other.sleep('1s'), /Stage cancelled/)
    await assert.rejects(
      other.retry(3, async () => await Promise.reject(new Error('once'))),
      /once/,
    )
  })

  it('stops a command whose stdin fails, and fails its step with that error once it has exited', async () => {
    const dir = root()
    const notes: unknown[] = []
    const channel = new StepChannel({
      send: (message): boolean => {
        notes.push(message)
        return true
      },
      on: (): undefined => undefined,
      off: (): undefined => undefined,
    })
    const ctx = createContext(
      snapshot(dir, path.join(dir, 'M.ts')),
      channel,
      new AbortController().signal,
      {},
    )
    const error = Object.assign(new Error('write EIO'), { code: 'EIO' })
    const undo = stdinFailure(dir, 'stage input', error)
    try {
      await assert.rejects(
        ctx.sh(stoppableScript(dir), {
          input: 'stage input',
          quiet: true,
          timeout: '20s',
        }),
        (thrown) => {
          assert.strictEqual(thrown, error)
          assert(stopped(dir), 'the command ended before its step failed')
          return true
        },
      )
    } finally {
      undo()
    }
    assert.match(JSON.stringify(notes.at(-1)), /"status":"failed"/)
  })
})
