import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, it } from 'mocha'
import type { ParamValue, Setup, Stage } from '../../types/mason/index.js'
import { unitPools } from '../test/unitPools.js'
import {
  Recorder,
  type Graph,
  type GraphStage,
  type GraphWorkflow,
} from './graph.js'
import {
  moduleSpecifiers,
  pushBuilds,
  sourcePushBranches,
} from './pushTriggers.js'

const sourcePath = fileURLToPath(new URL('../../Masonfile.ts', import.meta.url))

const root = fileURLToPath(new URL('../../', import.meta.url))
const read = (file: string): string => readFileSync(root + file, 'utf8')

/** The workflow `checks` as a push to a branch records it. */
async function checksOf(
  branch = 'someone/change',
  commit = 'a'.repeat(40),
): Promise<GraphWorkflow> {
  const mod = (await import(sourcePath)) as { setup: (m: Setup) => void }
  const recorder = new Recorder(
    { workflow: 'checks', branch, commit, trigger: 'push', params: {} },
    mod,
  )
  mod.setup(recorder.setup())
  return recorder.graph().workflows.find((w) => w.name === 'checks')!
}

/** The command a check's stage runs, and its options. */
async function commandOf(
  stage: GraphStage,
): Promise<{ script: string; args: string[]; options: unknown }> {
  const mod = (await import(sourcePath)) as Record<
    string,
    (ctx: Stage) => Promise<void>
  >
  const calls: Array<[string, string[], unknown]> = []
  await mod[stage.run!]!({
    exec: async (...call: [string, string[], unknown]) => {
      calls.push(call)
    },
  } as unknown as Stage)
  assert.equal(calls.length, 1, stage.name)
  const [command, [script, ...args], options] = calls[0]!
  assert.equal(command, 'bash')
  return { script: script!, args, options }
}

describe('The Masonfile for Mason itself', () => {
  it('builds only by request, and publishes to GitHub only when asked', async () => {
    const source = readFileSync(sourcePath, 'utf8')
    const push = sourcePushBranches(source)
    // Read from the source, so the master needs no setup to decide a push.
    assert.deepEqual(push, { checks: true })
    assert.equal(pushBuilds(push, 'master'), true)
    assert.equal(pushBuilds(push, 'someone/change'), true)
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
    assert.ok(!('commitStatus' in build))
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
        'dist',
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
      'dist',
    ])
    assert.deepEqual(plain.saved, [['npm', release]])
    assert.deepEqual(plain.stashed, [])
    await assert.rejects(
      build({ publish: false, version: '' }, release.slice(1)),
      /missing dist\/npm\/edge\.app-mason-types-2\.5\.0\.tgz/,
    )
  })

  it('checks every push in a workflow beside the release build, which stays as it was', async () => {
    const checks = await checksOf()
    assert.deepEqual(checks.triggers, [{ push: true }, { request: true }])
    assert.equal(checks.commitStatus, true)
    assert.equal(checks.failFast, false)
    assert.equal(checks.timeout, 24 * 3600)
    assert.deepEqual(checks.keep, { days: 14, stashes: 1 })
    assert.deepEqual(checks.params, {})
    // A newer push ends the branch's older run; each master commit keeps its own.
    assert.deepEqual(checks.concurrency, {
      group: 'branch',
      cancelPrevious: true,
    })
    for (const commit of ['b'.repeat(40), 'c'.repeat(40)])
      assert.deepEqual((await checksOf('master', commit)).concurrency, {
        group: `checks-${commit}`,
        cancelPrevious: true,
      })

    const macs = ['macos-coverage', 'client-macos']
    const minutes: Record<string, number> = {
      'udm-conditioner': 15,
      commits: 10,
    }
    for (const stage of checks.stages) {
      const what = stage.name
      assert.deepEqual(stage.needs, [], what)
      assert.equal(stage.priority, -50, what)
      assert.deepEqual(stage.secrets, [], what)
      assert.equal(stage.retry.attempts, 1, what)
      assert.equal(stage.continueOnError, false, what)
      assert.equal(stage.when, undefined, what)
      assert.equal(stage.timeout, (minutes[what] ?? 60) * 60, what)
      assert.deepEqual(stage.lock, [], what)
      // On our Macs an app build that waits gets a check's slot.
      assert.equal(stage.givesWay, macs.includes(what) ? true : undefined, what)
      // Fields, never a bare name: a master that does not know a name fails
      // the whole file's setup, the release build's too.
      assert.deepEqual(
        stage.on,
        macs.includes(what)
          ? { os: 'macos', arch: 'arm64' }
          : { type: 'mason-checks', os: 'linux', arch: 'x64' },
        what,
      )
    }
    const names = checks.stages.map((stage) => stage.name)
    assert.ok(names.includes('commits'))
    // Master's commits are not compared with master.
    assert.deepEqual(
      (await checksOf('master')).stages.map((stage) => stage.name),
      names.filter((name) => name !== 'commits'),
    )

    const apt = (name: string): string[] =>
      checks.stages.find((stage) => stage.name === name)!.tools?.apt ?? []
    assert.deepEqual(apt('commits'), [])
    assert.deepEqual(apt('udm-conditioner'), ['make'])
    for (const name of ['static', 'packages', 'client-linux'])
      assert.deepEqual(apt(name), ['build-essential'], name)
    for (const name of ['engine-static', 'engine-js', 'release-snapshot'])
      assert.deepEqual(apt(name), ['build-essential', 'zip', 'unzip'], name)
    for (const name of ['expect', 'git-lfs', 'openssl', 'python3'])
      assert.ok(apt('unit-tests').includes(name), name)
    for (const engine of ['engine-tests', 'browser-tests-0', 'browser-tests-1'])
      for (const name of ['build-essential', 'libnss3', 'fonts-liberation'])
        assert.ok(apt(engine).includes(name), `${engine} ${name}`)
  })

  it('starts a check’s machine in the free pool first, then in the paid one', async () => {
    const checks = await checksOf()
    const on = checks.stages.find((stage) => stage.name === 'static')!.on!
    assert.ok(!Array.isArray(on))
    const u = unitPools([
      {
        name: 'paid',
        type: 'mason-checks',
        provider: 'digitalocean',
        size: 'c-4',
        labels: ['setup'],
        maxNodes: 2,
      },
      {
        name: 'free',
        type: 'mason-checks',
        provider: 'proxmox',
        cpus: 4,
        memoryGb: 16,
        diskGb: 100,
        labels: ['setup'],
      },
      // The end-to-end tests' own pool, which checks never take a place of.
      { name: 'tests', type: 'on-prem', provider: 'proxmox', cpus: 4 },
    ])
    u.arch.set('free-host', 'x64')
    u.sizes.set('do', {
      'c-4': { priceHourly: 0.125, cores: 4, memoryGb: 8, diskGb: 50 },
    })
    await u.readPrices()
    for (const expected of ['free', 'paid', 'paid']) {
      assert.equal(u.pools.demand(on)?.pool, expected)
      u.machine(expected)
    }
    assert.match(u.pools.demand(on)!.reason, /machine limit/)
    assert.deepEqual(u.created, ['free', 'paid', 'paid'])
    // Without such a pool the check waits for one.
    const none = unitPools([
      { name: 'tests', type: 'on-prem', provider: 'proxmox' },
    ])
    assert.equal(none.pools.demand(on), undefined)
  })

  it('runs every step of GitHub’s workflows but the Windows job', async () => {
    // Each GitHub job, and the stages that run its steps.
    const jobs: Record<string, string[]> = {
      check: ['static', 'unit-tests'],
      macos: ['macos-coverage'],
      'udm-conditioner': ['udm-conditioner'],
      engine: ['engine-static', 'engine-tests', 'engine-js'],
      'engine-cdp': ['browser-tests-0', 'browser-tests-1'],
      'cli-js': ['client-linux', 'client-macos'],
      packages: ['packages'],
      // Dropped, by decision: Mason has no Windows machine.
      'engine-windows': [],
      'engine-release-build': ['release-snapshot'],
      commits: ['commits'],
    }
    const github = new Map(
      ['ci.yml', 'pr-checks.yml'].flatMap((file) =>
        workflowJobs(read(`.github/workflows/${file}`)),
      ),
    )
    assert.deepEqual([...github.keys()].sort(), Object.keys(jobs).sort())
    const { stages } = await checksOf()
    assert.deepEqual(
      stages.map((stage) => stage.name).sort(),
      Object.values(jobs).flat().sort(),
    )

    const lib = read('scripts/checks/lib.sh')
    const inAll: string[] = []
    for (const [job, names] of Object.entries(jobs)) {
      if (names.length === 0) continue
      const text = github.get(job)!
      const own: string[] = []
      for (const name of names) {
        const stage = stages.find((stage) => stage.name === name)!
        const { script, args, options } = await commandOf(stage)
        // Forced colour changes what some tests read.
        assert.deepEqual(options, { color: false }, name)
        const source = read(script)
        assert.ok(source.includes('source "$(dirname "$0")/lib.sh"'), name)
        own.push(source)
        inAll.push([script.replace(/^.*\/|\.sh$/g, ''), ...args].join(' '))
        assert.equal(
          stage.timeout,
          Number(/timeout-minutes: (\d+)/.exec(text)![1]) * 60,
          name,
        )
        // The stage's tools are the versions its script asks for, and GitHub's.
        const used = Object.fromEntries(
          [...source.matchAll(/^use (\w+) (\S+)$/gm)].map((m) => [
            m[1]!,
            m[2]!,
          ]),
        )
        const tools: Record<string, unknown> = { ...stage.tools }
        delete tools.apt
        assert.deepEqual(used, tools, name)
        for (const [, tool, version] of text.matchAll(
          /(\w+)-version: '([\d.]+)'/g,
        ))
          if (used[tool!] != null) assert.equal(used[tool!], version, name)
        if (name === 'engine-tests' || name.startsWith('browser-tests'))
          assert.match(source, /^use_ffmpeg$/m, name)
      }
      const commands = runCommands(text)
      assert.ok(commands.length > 0, job)
      const scripts = plain(own.join('\n'))
      for (const command of commands) {
        if (/^sudo apt-get (update|install -y expect)$/.test(command)) {
          assert.match(scripts, /need expect /)
          continue
        }
        // The stage runs its parts side by side; the next test compares them.
        if (command === 'npm run test:lib') continue
        // FFmpeg's directory goes on PATH in lib.sh.
        if (command.startsWith('echo "$work/ffmpeg')) continue
        const url = /^curl \S+ (https:\S+)/.exec(command)?.[1]
        assert.ok(
          url != null
            ? lib.includes(url)
            : (scripts + plain(lib)).includes(command),
          `${job} on GitHub runs a step that no script of its stages has: ${command}`,
        )
      }
    }
    assert.match(lib, /export MAESTRO_D_REQUIRE_FFPROBE=1/)
    const goreleaser = /version: (v2\.\S+)/.exec(
      github.get('engine-release-build')!,
    )![1]!
    assert.ok(
      read('scripts/checks/release-snapshot.sh').includes(
        `version=${goreleaser}\n`,
      ),
    )
    // Without Mason, the same scripts: all.sh has Linux's and macos.sh the Mac's.
    const listed = (file: string): string[] =>
      [
        ...plain(read(`scripts/checks/${file}`))
          .match(/for check in (.*?); do/)![1]!
          .matchAll(/'([^']+)'|(\S+)/g),
      ].map((m) => m[1] ?? m[2]!)
    assert.deepEqual(
      listed('all.sh').sort(),
      [...new Set(inAll)].filter((name) => name !== 'macos-coverage').sort(),
    )
    assert.deepEqual(listed('macos.sh'), ['macos-coverage', 'client'])
    // The document names every stage, and every package someone has to install.
    const doc = read('docs/checks.md')
    for (const name of stages.flatMap((stage) => [
      stage.name,
      ...(stage.tools?.apt ?? []),
    ]))
      assert.match(
        doc,
        new RegExp(`[\\s\`]${name.replace(/\./g, '\\.')}[\\s\`]`),
      )
  })

  it('gives the Mac’s tests a home of their own, away from the keychain list that app builds sign with', () => {
    assert.match(
      read('scripts/checks/macos-coverage.sh'),
      /^HOME=\$\(mktemp -d\)\nexport HOME\n.*\nstep npm run coverage$/m,
    )
  })

  it('runs the unit tests in parts that are npm run test:lib together', () => {
    const { scripts } = JSON.parse(read('package.json')) as {
      scripts: Record<string, string>
    }
    const build = 'node scripts/clean-lib.mjs && tsc'
    const bundle = ' && node scripts/bundle-web.mjs'
    assert.equal(scripts.build, `${build} -p tsconfig.json${bundle}`)
    assert.equal(
      scripts['test:lib'],
      `${build}${bundle} && npm run test:lib:mocha`,
    )
    assert.equal(
      scripts['test:lib:mocha'],
      'npm run test:lib:node && npm run test:lib:web',
    )
    const source = read('scripts/checks/unit-tests.sh')
    assert.match(source, /^step npm run build$/m)
    assert.match(source, /^part web test:lib:web$/m)
    // Every numbered part, without the files of the others alone.
    assert.match(
      source,
      /for \(\(number = 1; number <= parts; number\+\+\)\); do\n.*\$1 != part \{ print "--ignore=" \$2 \}.*\n  part \$number test:lib:node "\$\{ignored\[@\]\}"\ndone/,
    )
  })
})

/** Each job of a GitHub workflow file, by its key, with its text without comments. */
function workflowJobs(source: string): Array<[string, string]> {
  const lines = source
    .slice(source.indexOf('\njobs:\n') + 7)
    .split('\n')
    .filter((line) => !/^\s*#/.test(line))
  const out: Array<[string, string]> = []
  for (const line of lines) {
    const name = /^ {2}([\w-]+):$/.exec(line)?.[1]
    if (name != null) out.push([name, ''])
    else if (out.length > 0) out.at(-1)![1] += `${line}\n`
  }
  return out
}

/** Every command of a job’s `run` steps, one at a time, in the scripts’ words. */
function runCommands(job: string): string[] {
  const lines = job.split('\n')
  const out: string[] = []
  lines.forEach((line, index) => {
    const step = /^( *)(?:- )?run: (.*)$/.exec(line)
    if (step == null) return
    if (step[2] !== '|') {
      out.push(step[2]!)
      return
    }
    // A block: the lines after it that are indented deeper.
    const rest = lines.slice(index + 1)
    const end = rest.findIndex((next) => next.search(/\S/) <= step[1]!.length)
    const block = end < 0 ? rest : rest.slice(0, end)
    out.push(...plain(block.join('\n')).split('\n'))
  })
  return out
    .flatMap((command) => command.split(' && '))
    .map((command) =>
      command
        .trim()
        .replaceAll('$RUNNER_TEMP', '$work')
        .replace('${{ matrix.half }}', '"$half"')
        .replace('GORELEASER=goreleaser', 'GORELEASER=')
        .replace(' "$BASE_SHA" "$HEAD_SHA"', ''),
    )
    .filter((command) => command !== '')
}

/** A shell source with each command on one line, and without `step`, which only prints it. */
function plain(source: string): string {
  return source
    .replace(/\\\n\s*/g, '')
    .replace(/\bstep /g, '')
    .replace(/^\s+/gm, '')
}
