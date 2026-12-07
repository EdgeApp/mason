import assert from 'node:assert/strict'
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import { describe, it } from 'mocha'
import {
  ADB_PORT,
  ADB_SERVER_STEP_MS,
  adbOnPath,
  adbPort,
  type AdbRun,
  foreignServer,
  LoginShellAdb,
  masonSdkAdbs,
  noAdbError,
  resolveAdb,
  resolveLocalAdb,
  restartServer,
  runProgram,
} from './adb.js'

const root = (name: string): string =>
  mkdtempSync(path.join(realpathSync(process.env.MASON_TEST_ROOT!), name))

/** An executable `adb` stub at `<dir>/adb`. */
function stub(dir: string, name = 'adb'): string {
  mkdirSync(dir, { recursive: true })
  const file = path.join(dir, name)
  writeFileSync(file, '#!/bin/sh\nexit 0\n')
  chmodSync(file, 0o755)
  return file
}

/** A run that answers each command line from a table and records it. */
function recorder(
  answers: Record<string, { stdout?: string; code?: number | null }>,
): AdbRun & { calls: string[] } {
  const calls: string[] = []
  const run = (async (file: string, args: string[]) => {
    const line = [file, ...args].join(' ')
    calls.push(line)
    const answer = answers[line] ?? { code: 1 }
    return {
      stdout: answer.stdout ?? '',
      code: answer.code === undefined ? 0 : answer.code,
    }
  }) as AdbRun & { calls: string[] }
  run.calls = calls
  return run
}

describe("A node's adb", function () {
  describe('resolveAdb (U19)', function () {
    it('takes each source in order: the setting, Mason’s SDK, ANDROID_HOME then ANDROID_SDK_ROOT, PATH, then the login shell; else none', async () => {
      const dir = root('adb-order-')
      const data = path.join(dir, 'data')
      const home = path.join(dir, 'android-home')
      const sdkRoot = path.join(dir, 'sdk-root')
      const onPath = path.join(dir, 'bin')
      const shellAdb = stub(path.join(dir, 'shell-bin'))
      let asked = 0
      const loginShell = async (): Promise<string | undefined> => {
        asked++
        return shellAdb
      }
      const env = {
        ANDROID_HOME: home,
        ANDROID_SDK_ROOT: sdkRoot,
        PATH: `relative:${onPath}`,
      }
      const resolve = async (setting?: string): Promise<unknown> =>
        await resolveAdb({ setting, dataDir: data, env, loginShell })

      // Nothing anywhere but the login shell.
      assert.deepEqual(await resolve(), { path: shellAdb, source: 'path' })
      const pathAdb = stub(onPath)
      // masond's own PATH is its own source, apart from the login shell's.
      assert.deepEqual(await resolve(), {
        path: pathAdb,
        source: 'masond-path',
      })
      const sdkRootAdb = stub(path.join(sdkRoot, 'platform-tools'))
      assert.deepEqual(await resolve(), {
        path: sdkRootAdb,
        source: 'androidHome',
      })
      const homeAdb = stub(path.join(home, 'platform-tools'))
      assert.deepEqual(await resolve(), {
        path: homeAdb,
        source: 'androidHome',
      })
      // Worker tools before data tools.
      const [workerSdk, dataSdk] = masonSdkAdbs(data)
      stub(path.dirname(dataSdk!))
      assert.deepEqual(await resolve(), { path: dataSdk, source: 'mason' })
      stub(path.dirname(workerSdk!))
      assert.deepEqual(await resolve(), { path: workerSdk, source: 'mason' })
      assert.equal(
        workerSdk,
        path.join(data, 'worker/tools/android/sdk/platform-tools/adb'),
      )
      // The setting wins over all, a file or a directory, as given.
      const elsewhere = stub(path.join(dir, 'elsewhere'))
      assert.deepEqual(await resolve(elsewhere), {
        path: elsewhere,
        source: 'setting',
      })
      assert.deepEqual(await resolve(`${path.dirname(elsewhere)}/`), {
        path: elsewhere,
        source: 'setting',
      })
      assert.deepEqual(await resolve(onPath), {
        path: path.join(onPath, 'adb'),
        source: 'setting',
      })
      // One that names no executable file still wins, and says so: a
      // mistyped directory, a file that is not executable.
      assert.deepEqual(await resolve('/opt/androd/platform-tools'), {
        path: '/opt/androd/platform-tools',
        source: 'setting',
        error:
          "The adb path /opt/androd/platform-tools is not an executable file: Android phones can't be found",
      })
      assert.deepEqual(await resolve('/opt/androd/platform-tools/'), {
        path: '/opt/androd/platform-tools/adb',
        source: 'setting',
        error:
          "The adb path /opt/androd/platform-tools/adb is not an executable file: Android phones can't be found",
      })
      chmodSync(elsewhere, 0o644)
      assert.equal(
        ((await resolve(elsewhere)) as { error?: string }).error,
        `The adb path ${elsewhere} is not an executable file: Android phones can't be found`,
      )
      // A blank setting is no setting.
      assert.deepEqual(await resolve('  '), {
        path: workerSdk,
        source: 'mason',
      })
      // The login shell was asked only while nothing else had adb.
      assert.equal(asked, 1)
      // No adb anywhere: none.
      assert.deepEqual(
        await resolveAdb({
          dataDir: path.join(dir, 'empty'),
          env: { ANDROID_HOME: '', PATH: '' },
          loginShell: async () => undefined,
        }),
        { source: 'none' },
      )
      assert.equal(
        resolveLocalAdb({ dataDir: path.join(dir, 'empty'), env: {} }),
        undefined,
      )
    })

    it('a directory, a non-executable file or a relative PATH entry is not adb', () => {
      const dir = root('adb-not-')
      mkdirSync(path.join(dir, 'a', 'adb'), { recursive: true })
      mkdirSync(path.join(dir, 'b'))
      writeFileSync(path.join(dir, 'b', 'adb'), '', { mode: 0o644 })
      stub(path.join(dir, 'relative-only'))
      assert.equal(adbOnPath(`${path.join(dir, 'a')}:${dir}/b:bin:`), undefined)
      assert.equal(adbOnPath(undefined), undefined)
    })

    it('remembers the adb the login shell finds, takes its last absolute line, and counts a hang, a failure or no SHELL as none', async () => {
      const dir = root('adb-shell-')
      const adb = stub(path.join(dir, 'bin'))
      const run = recorder({
        [`/bin/zsh -l -c command -v adb`]: {
          stdout: `Welcome!\n${adb}\n`,
        },
      })
      const shell = new LoginShellAdb({ SHELL: '/bin/zsh' }, run)
      assert.equal(await shell.lookup(), adb)
      assert.equal(await shell.lookup(), adb)
      assert.equal(run.calls.length, 1)
      // A shell that hangs is killed: code null, none.
      const hung = new LoginShellAdb(
        { SHELL: '/bin/zsh' },
        recorder({
          [`/bin/zsh -l -c command -v adb`]: { stdout: adb, code: null },
        }),
      )
      assert.equal(await hung.lookup(), undefined)
      // A path that is not there, no SHELL, a relative SHELL.
      assert.equal(
        await new LoginShellAdb(
          { SHELL: '/bin/zsh' },
          recorder({
            [`/bin/zsh -l -c command -v adb`]: { stdout: '/nowhere/adb\n' },
          }),
        ).lookup(),
        undefined,
      )
      assert.equal(await new LoginShellAdb({}, run).lookup(), undefined)
      assert.equal(
        await new LoginShellAdb({ SHELL: 'zsh' }, run).lookup(),
        undefined,
      )
      assert.equal(run.calls.length, 1)
    })

    it('asks the login shell again while it finds no adb, so one installed since is found, and again once the adb it found is gone', async () => {
      const dir = root('adb-shell-later-')
      const adb = path.join(dir, 'bin', 'adb')
      const line = `/bin/zsh -l -c command -v adb`
      // Before the install the profile times out, then finds nothing.
      const answers: Record<string, { stdout?: string; code?: number | null }> =
        { [line]: { code: null } }
      const run = recorder(answers)
      const shell = new LoginShellAdb({ SHELL: '/bin/zsh' }, run)
      assert.equal(await shell.lookup(), undefined)
      answers[line] = { code: 1 }
      assert.equal(await shell.lookup(), undefined)
      assert.equal(run.calls.length, 2)
      // brew install android-platform-tools: the next lookup finds it, and
      // keeps it without asking again.
      stub(path.join(dir, 'bin'))
      answers[line] = { stdout: `${adb}\n` }
      const [first, second] = await Promise.all([
        shell.lookup(),
        shell.lookup(),
      ])
      assert.equal(first, adb)
      assert.equal(second, adb)
      assert.equal(run.calls.length, 3)
      assert.equal(await shell.lookup(), adb)
      assert.equal(run.calls.length, 3)
      // Uninstalled: asked again, and none.
      chmodSync(adb, 0o644)
      answers[line] = { code: 1 }
      assert.equal(await shell.lookup(), undefined)
      assert.equal(run.calls.length, 4)
    })

    it('runs the real login shell with a 5 s limit: one that sleeps past the limit is none', async function () {
      this.timeout(10_000)
      const dir = root('adb-real-shell-')
      const adb = stub(path.join(dir, 'bin'))
      const fast = path.join(dir, 'fast.sh')
      writeFileSync(fast, `#!/bin/sh\necho ${adb}\n`)
      chmodSync(fast, 0o755)
      assert.equal(await new LoginShellAdb({ SHELL: fast }).lookup(), adb)
      const slow = path.join(dir, 'slow.sh')
      writeFileSync(slow, `#!/bin/sh\nsleep 5\necho ${adb}\n`)
      chmodSync(slow, 0o755)
      const started = Date.now()
      assert.equal(
        await new LoginShellAdb({ SHELL: slow }, runProgram, 300).lookup(),
        undefined,
      )
      assert(Date.now() - started < 3000)
    })
  })

  describe('foreignServer (U20)', function () {
    it('names the listener on the adb port when its program is another adb; this adb, a symlink to it, no listener or no lsof is none', async () => {
      const dir = root('adb-foreign-')
      const ours = stub(path.join(dir, 'mason'))
      const link = path.join(dir, 'link-adb')
      symlinkSync(ours, link)
      const listening = (pid: string): Record<string, { stdout: string }> => ({
        'lsof -nP -iTCP:5037 -sTCP:LISTEN -Fp': { stdout: `p${pid}\n` },
      })
      const program = (
        pid: string,
        file: string,
      ): Record<string, { stdout: string }> => ({
        [`lsof -p ${pid} -a -d txt -Fn`]: {
          stdout: `p${pid}\nftxt\nn${file}\nftxt\nn/usr/lib/dyld\n`,
        },
      })
      const other =
        '/opt/homebrew/Caskroom/android-platform-tools/37.0.1/platform-tools/adb'
      assert.deepEqual(
        await foreignServer(
          ours,
          recorder({ ...listening('42'), ...program('42', other) }),
        ),
        { pid: 42, path: other },
      )
      assert.equal(
        await foreignServer(
          ours,
          recorder({ ...listening('42'), ...program('42', ours) }),
        ),
        undefined,
      )
      assert.equal(
        await foreignServer(
          link,
          recorder({ ...listening('42'), ...program('42', ours) }),
        ),
        undefined,
      )
      // Nothing listening: lsof exits 1.
      assert.equal(await foreignServer(ours, recorder({})), undefined)
      // A listener whose files lsof cannot read, or an empty answer.
      assert.equal(
        await foreignServer(ours, recorder(listening('42'))),
        undefined,
      )
      assert.equal(
        await foreignServer(
          ours,
          recorder({
            ...listening('42'),
            'lsof -p 42 -a -d txt -Fn': { stdout: 'p42\n' },
          }),
        ),
        undefined,
      )
      assert.equal(
        await foreignServer(
          ours,
          recorder({ 'lsof -nP -iTCP:5037 -sTCP:LISTEN -Fp': { stdout: '' } }),
        ),
        undefined,
      )
      // Another port.
      const run = recorder({
        'lsof -nP -iTCP:5038 -sTCP:LISTEN -Fp': { stdout: 'p7\n' },
        ...program('7', other),
      })
      assert.deepEqual(await foreignServer(ours, run, 5038), {
        pid: 7,
        path: other,
      })
      assert.equal(adbPort({}), ADB_PORT)
      assert.equal(adbPort({ ANDROID_ADB_SERVER_PORT: '5038' }), 5038)
      assert.equal(adbPort({ ANDROID_ADB_SERVER_PORT: 'x' }), ADB_PORT)
    })

    it('restarts the server: kill-server, then start-server, with the environment, each within 20 s and both by the deadline; a start that fails rejects', async () => {
      const env = { ANDROID_ADB_SERVER_PORT: '5038' }
      const seen: Array<{ line: string; env: unknown; timeoutMs?: number }> = []
      const run: AdbRun = async (file, args, options) => {
        seen.push({
          line: [file, ...args].join(' '),
          env: options?.env,
          ...(options?.timeoutMs == null
            ? {}
            : { timeoutMs: options.timeoutMs }),
        })
        return { stdout: '', code: 0 }
      }
      await restartServer('/x/adb', run, env)
      assert.deepEqual(seen, [
        { line: '/x/adb kill-server', env, timeoutMs: ADB_SERVER_STEP_MS },
        { line: '/x/adb start-server', env, timeoutMs: ADB_SERVER_STEP_MS },
      ])
      assert.equal(ADB_SERVER_STEP_MS, 20_000)
      // A deadline closer than a step shortens the steps; one passed refuses.
      seen.length = 0
      await restartServer('/x/adb', run, env, Date.now() + 5000)
      assert(seen.every((call) => (call.timeoutMs ?? 0) <= 5000))
      assert(seen.every((call) => (call.timeoutMs ?? 0) > 4000))
      seen.length = 0
      await assert.rejects(
        restartServer('/x/adb', run, env, Date.now() - 1),
        /\/x\/adb did not restart its server in time/,
      )
      assert.deepEqual(seen, [])
      await assert.rejects(
        restartServer('/x/adb', recorder({ '/x/adb kill-server': {} })),
        /\/x\/adb start-server failed \(exit 1\)/,
      )
      await assert.rejects(
        restartServer(
          '/x/adb',
          recorder({ '/x/adb start-server': { code: null } }),
        ),
        /timed out/,
      )
    })

    it('runProgram answers the output and the exit code; one that cannot start is 127', async () => {
      assert.deepEqual(await runProgram('/bin/sh', ['-c', 'echo hi']), {
        stdout: 'hi\n',
        code: 0,
      })
      assert.equal((await runProgram('/bin/sh', ['-c', 'exit 3'])).code, 3)
      assert.equal((await runProgram('/nowhere/at/all', [])).code, 127)
      assert.equal(
        (await runProgram('/bin/sh', ['-c', 'echo $X'], { env: { X: 'y' } }))
          .stdout,
        'y\n',
      )
    })
  })

  it('the no-adb error says what to do', () => {
    const start = "No adb on this node: Android phones can't be found."
    assert.equal(
      noAdbError({ licencesAccepted: false, nodeType: 'mac', java: false }),
      `${start} Accept the Android SDK licences for node type mac in Settings → Node types and install Java (a stage's tools.java), or set the adb path.`,
    )
    assert.equal(
      noAdbError({ licencesAccepted: false, nodeType: 'mac', java: true }),
      `${start} Accept the Android SDK licences for node type mac in Settings → Node types, or set the adb path.`,
    )
    assert.equal(
      noAdbError({ licencesAccepted: true, nodeType: 'mac', java: false }),
      `${start} Install Java (a stage's tools.java), or set the adb path.`,
    )
    assert.equal(
      noAdbError({ licencesAccepted: true, nodeType: 'mac', java: true }),
      `${start} Set the adb path.`,
    )
    // No node type (a master's own engine with no worker beside it): no
    // licences to accept, so only the adb path.
    for (const nodeType of [undefined, ''])
      assert.equal(
        noAdbError({ licencesAccepted: false, nodeType, java: false }),
        `${start} Set the adb path.`,
      )
    assert.equal(
      noAdbError({
        licencesAccepted: true,
        java: true,
        installError: 'offline',
      }),
      `${start} Installing Android platform-tools failed: offline`,
    )
  })
})
