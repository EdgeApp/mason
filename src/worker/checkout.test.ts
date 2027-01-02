import { deflateSync } from 'node:zlib'
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import { describe, it } from 'mocha'
import { endLeftGits, stoppableGit } from '../stoppableGit.js'
import { brokenObjects, damagedName } from './checkoutDamage.js'
import { checkout, checkoutEnvironment } from './checkout.js'
import type { GitBridge } from './gitProxy.js'

const REPOSITORY = 'https://github.com/fixtures/app.git'
const temp = (name: string): string =>
  mkdtempSync(path.join(realpathSync(process.env.MASON_TEST_ROOT!), name))
const git = (dir: string, ...args: string[]): string =>
  execFileSync('git', args, {
    cwd: dir,
    env: checkoutEnvironment(),
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  }).trim()

/** Real repositories in one directory, reached at their GitHub URLs as the bridge would. */
class Fixture {
  readonly root = temp('checkout-')
  readonly up = path.join(this.root, 'app.git')
  readonly dir = path.join(this.root, 'workspace')
  readonly gitDir = path.join(this.dir, '.git')
  readonly first: string
  readonly second: string
  text = ''
  /** What git's own trace needs, when a test reads it. */
  trace: Record<string, string> = {}

  constructor() {
    git(this.root, 'init', '--quiet', '--initial-branch=master', this.up)
    git(this.up, 'config', 'uploadpack.allowAnySHA1InWant', 'true')
    for (let i = 0; i < 12; i++) this.write(`same${i}.txt`, `same ${i}\n`)
    this.write('.gitignore', 'node_modules\n')
    this.write('changes.txt', 'one\n')
    this.write('deleted.txt', 'the next commit has no such file\n')
    this.first = this.commit()
    this.write('changes.txt', 'two\n')
    rmSync(path.join(this.up, 'deleted.txt'))
    this.second = this.commit()
  }

  write(file: string, contents: string): void {
    writeFileSync(path.join(this.up, file), contents)
  }

  commit(): string {
    git(this.up, 'add', '--all')
    git(this.up, 'commit', '--quiet', '--message', 'A change')
    return git(this.up, 'rev-parse', 'HEAD')
  }

  /** Told each line of the log as it comes. */
  logged: (text: string) => void = () => undefined

  async checkout(
    commit: string,
    options: {
      mode?: 'clean' | 'reuse'
      signal?: AbortSignal
      submodules?: boolean
      depth?: number
      lfs?: boolean
      records?: string
      lookMs?: number
      since?: number
    } = {},
  ): Promise<void> {
    this.text = ''
    const bridge = {
      issue: (): unknown => ({ id: 'ticket', revoke: () => undefined }),
      environment: (): Record<string, string> => ({
        GIT_CONFIG_COUNT: '3',
        GIT_CONFIG_KEY_2: 'lfs.url',
        GIT_CONFIG_VALUE_2: `file://${this.up}`,
        GIT_CONFIG_KEY_1: 'protocol.file.allow',
        GIT_CONFIG_VALUE_1: 'always',
        ...this.trace,
        GIT_CONFIG_KEY_0: `url.file://${this.root}/.insteadOf`,
        GIT_CONFIG_VALUE_0: 'https://github.com/fixtures/',
      }),
    } as unknown as GitBridge
    await checkout({
      dir: this.dir,
      repository: REPOSITORY,
      commit,
      repositories: [],
      submodules: options.submodules ?? false,
      lfs: options.lfs ?? false,
      mode: options.mode ?? 'reuse',
      bridge,
      ticket: { key: 'k', token: 't' },
      log: (text) => {
        this.text += text
        this.logged(text)
      },
      ...(options.signal == null ? {} : { signal: options.signal }),
      ...(options.depth == null ? {} : { depth: options.depth }),
      ...(options.records == null ? {} : { records: options.records }),
      ...(options.lookMs == null ? {} : { lookMs: options.lookMs }),
      ...(options.since == null ? {} : { since: options.since }),
    })
  }

  /** Every command line git was started with during `body`, its own children included. */
  async traced(body: () => Promise<void>): Promise<string> {
    const file = path.join(this.root, `trace-${Math.random()}`)
    this.trace = {
      GIT_TRACE2_EVENT: file,
      GIT_TRACE2_CONFIG_PARAMS: 'core.fsync,core.fsyncmethod,gc.autodetach',
    }
    try {
      await body()
    } finally {
      this.trace = {}
    }
    return readFileSync(file, 'utf8')
  }

  /** The workspace as an earlier run left it, with what that run installed. */
  async used(): Promise<this> {
    await this.checkout(this.first)
    mkdirSync(path.join(this.dir, 'node_modules'))
    writeFileSync(path.join(this.dir, 'node_modules', 'dep.js'), 'installed')
    return this
  }

  object(name: string): string {
    const id = git(this.dir, 'rev-parse', name)
    return path.join(this.gitDir, 'objects', id.slice(0, 2), id.slice(2))
  }

  pack(extension: string): string {
    git(this.dir, 'repack', '-adq')
    const dir = path.join(this.gitDir, 'objects', 'pack')
    const file = path.join(
      dir,
      readdirSync(dir).find((name) => name.endsWith(extension))!,
    )
    chmodSync(file, 0o600)
    return file
  }

  /** The workspace is at `commit`, whole, with its untracked files as `kept` says. */
  holds(commit: string, kept: boolean): void {
    assert.equal(git(this.dir, 'rev-parse', 'HEAD'), commit)
    assert.equal(git(this.dir, 'status', '--porcelain'), '')
    git(this.dir, 'fsck', '--no-dangling')
    assert.equal(
      existsSync(path.join(this.dir, 'node_modules', 'dep.js')),
      kept,
    )
    assert(!existsSync(`${this.gitDir}.mason-damaged`))
  }

  get heals(): number {
    return this.text.split('The checkout is damaged').length - 1
  }
}

/** Runs `body` with a git that for the `commands` says `said` and exits so, or hangs without a code. */
const withGit = async (
  f: Fixture,
  commands: string[],
  said: string,
  code: number | undefined,
  body: () => Promise<void>,
): Promise<void> => {
  const bin = path.join(f.root, 'bin')
  mkdirSync(bin, { recursive: true })
  const real = execFileSync('sh', ['-c', 'command -v git'], {
    encoding: 'utf8',
  }).trim()
  const these = commands.map((name) => `*' ${name} '*`).join('|')
  writeFileSync(
    path.join(bin, 'git'),
    `#!/bin/sh\ncase " $* " in ${these}) echo '${said}' >&2; ${code == null ? 'sleep 90' : `exit ${code}`};; esac\nexec ${real} "$@"\n`,
    { mode: 0o755 },
  )
  f.trace = { PATH: `${bin}:${process.env.PATH}` }
  try {
    await body()
  } finally {
    f.trace = {}
  }
}

/** Waits for a file that `work` leads to, and no longer than `work`. */
const appears = async (file: string, work: Promise<unknown>): Promise<void> => {
  let over = false
  const end = (): void => {
    over = true
  }
  work.then(end, end)
  while (!existsSync(file)) {
    assert(!over, `It ended without ${file}`)
    await new Promise((go) => setImmediate(go))
  }
}

const empty = (file: string): void => {
  chmodSync(file, 0o600)
  truncateSync(file, 0)
}

const half = (file: string): void => {
  chmodSync(file, 0o600)
  truncateSync(file, statSync(file).size >> 1)
}

const zero = (file: string): void => {
  chmodSync(file, 0o600)
  writeFileSync(file, Buffer.alloc(statSync(file).size))
}

/** Has the next checkout repack: two packs, and a limit of one. The other objects are loose. */
const dueRepack = (gitDir: string): void => {
  const inside = (...args: string[]): string =>
    git(gitDir, `--git-dir=${gitDir}`, ...args)
  for (const name of ['HEAD', 'HEAD^{tree}'])
    execFileSync(
      'git',
      [`--git-dir=${gitDir}`, 'pack-objects', '-q', 'objects/pack/pack'],
      {
        cwd: gitDir,
        input: `${inside('rev-parse', name)}\n`,
        env: checkoutEnvironment(),
      },
    )
  inside('config', 'gc.autoPackLimit', '1')
}

const damages: Record<string, (f: Fixture) => void> = {
  'several empty objects and an empty ref': (f) => {
    const names = ['HEAD', 'HEAD^{tree}', 'HEAD:same1.txt']
    for (const file of names.map((name) => f.object(name))) empty(file)
    empty(path.join(f.gitDir, 'refs/mason/checkout'))
  },
  'one empty commit': (f) => empty(f.object('HEAD')),
  'a broken ref': (f) =>
    writeFileSync(path.join(f.gitDir, 'refs/mason/checkout'), 'garbage\n'),
  'a zeroed loose commit': (f) => zero(f.object('HEAD')),
  'a loose tree cut in half': (f) => {
    const file = f.object('HEAD^{tree}')
    chmodSync(file, 0o600)
    truncateSync(file, statSync(file).size >> 1)
  },
  'the pinned commit already there, zeroed, and reached by no ref': (f) => {
    git(
      f.dir,
      '-c',
      'protocol.file.allow=always',
      'fetch',
      '--quiet',
      f.up,
      f.second,
    )
    rmSync(path.join(f.gitDir, 'FETCH_HEAD'))
    zero(f.object(f.second))
  },
  'zeros over the packed commit': (f) => {
    const pack = f.pack('.pack')
    const bytes = readFileSync(pack)
    writeFileSync(pack, bytes.fill(0, 12, bytes.length - 20))
  },
  'packed refs cut in the middle of a line': (f) => {
    git(f.dir, 'pack-refs', '--all')
    const file = path.join(f.gitDir, 'packed-refs')
    truncateSync(file, statSync(file).size - 5)
  },
  'an empty HEAD': (f) => empty(path.join(f.gitDir, 'HEAD')),
  'a broken config': (f) =>
    writeFileSync(path.join(f.gitDir, 'config'), '[core\nx'),
  'an empty index': (f) => empty(path.join(f.gitDir, 'index')),
  'an index full of zeros': (f) => zero(path.join(f.gitDir, 'index')),
  'an index whose tail is zeros': (f) => {
    const file = path.join(f.gitDir, 'index')
    const bytes = readFileSync(file)
    writeFileSync(file, bytes.fill(0, bytes.length >> 1))
  },
  'a broken list of shallow commits': (f) =>
    writeFileSync(path.join(f.gitDir, 'shallow'), 'x\n'),
}

describe('checkout of a damaged workspace', function () {
  this.timeout(20_000)

  for (const [name, damage] of Object.entries(damages))
    for (const mode of name.startsWith('several')
      ? (['clean', 'reuse'] as const)
      : (['reuse'] as const))
      it(`fetches afresh, once, and goes on: ${name}, ${mode}`, async () => {
        const f = await new Fixture().used()
        damage(f)
        await f.checkout(f.second, { mode })
        assert.equal(f.heals, 1, f.text)
        f.holds(f.second, mode === 'reuse')
        assert(!existsSync(path.join(f.dir, 'deleted.txt')))
        await f.checkout(f.first, { mode })
        assert.equal(f.heals, 0, f.text)
      })

  it('finds an object the pinned commit needs corrupt inside a pack', async () => {
    const f = await new Fixture().used()
    await f.checkout(f.second)
    await f.checkout(f.first)
    const pack = f.pack('.pack')
    const bytes = readFileSync(pack)
    bytes.fill(0, 40, bytes.length - 40)
    writeFileSync(pack, bytes)
    await f.checkout(f.second)
    assert.equal(f.heals, 1, f.text)
    f.holds(f.second, true)
  })

  for (const extension of ['.pack', '.idx'])
    it(`goes on without healing where git itself fetches again what a cut ${extension} held`, async () => {
      const f = await new Fixture().used()
      const file = f.pack(extension)
      truncateSync(file, statSync(file).size >> 1)
      await f.checkout(f.second)
      assert.equal(f.heals, 0)
      assert.equal(
        readFileSync(path.join(f.dir, 'changes.txt'), 'utf8'),
        'two\n',
      )
      assert(existsSync(path.join(f.dir, 'node_modules', 'dep.js')))
    })

  it('leaves the time of an unchanged file alone, and removes a deleted one', async () => {
    const f = await new Fixture().used()
    const same = path.join(f.dir, 'same3.txt')
    const { mtimeMs } = statSync(same)
    empty(f.object('HEAD'))
    await f.checkout(f.second)
    assert.equal(statSync(same).mtimeMs, mtimeMs)
    assert(!existsSync(path.join(f.dir, 'deleted.txt')))
  })

  it('keeps every file when the index is lost with the commit it came from', async () => {
    const f = await new Fixture().used()
    empty(f.object('HEAD'))
    empty(path.join(f.gitDir, 'index'))
    await f.checkout(f.second)
    assert.match(f.text, /Its list of tracked files is lost/)
    assert(existsSync(path.join(f.dir, 'deleted.txt')))
    assert(existsSync(path.join(f.dir, 'node_modules', 'dep.js')))
    assert.equal(git(f.dir, 'rev-parse', 'HEAD'), f.second)
  })

  it('keeps the git directory when nothing in it is damaged', async () => {
    const f = await new Fixture().used()
    const { ino } = statSync(f.gitDir)
    const same = (): void => {
      assert.equal(f.heals, 0, f.text)
      assert.equal(statSync(f.gitDir).ino, ino)
      assert(existsSync(path.join(f.dir, 'node_modules', 'dep.js')))
    }
    await assert.rejects(f.checkout('1'.repeat(40)))
    same()
    await assert.rejects(f.checkout(f.second, { signal: AbortSignal.abort() }))
    same()
    // Stopped while git runs.
    const stage = new AbortController()
    const timer = setInterval(() => {
      if (f.text.includes('Fetching')) stage.abort()
    }, 1)
    await assert.rejects(f.checkout(f.second, { signal: stage.signal }))
    clearInterval(timer)
    assert.doesNotMatch(f.text, /Looking for damage/)
    same()
    // A disk that takes no more objects, as a full one.
    const objects = path.join(f.gitDir, 'objects')
    chmodSync(objects, 0o500)
    await assert.rejects(f.checkout(f.second))
    chmodSync(objects, 0o700)
    same()
    // The remote's own objects are damaged, as the master's mirror's could be.
    const id = git(f.up, 'rev-parse', `${f.second}^{tree}`)
    const object = path.join(f.up, '.git/objects', id.slice(0, 2), id.slice(2))
    const bytes = readFileSync(object)
    empty(object)
    await assert.rejects(f.checkout(f.second))
    same()
    writeFileSync(object, bytes)
    // No remote at all.
    const away = `${f.up}.away`
    renameSync(f.up, away)
    await assert.rejects(f.checkout(f.second))
    same()
    renameSync(away, f.up)
    await f.checkout(f.second)
    same()
  })

  it('keeps the sound git directory of a submodule that the commit dropped', async () => {
    const f = await new Nested().used()
    git(f.up, 'rm', '--quiet', '--force', 'lib/sub')
    const dropped = f.commit()
    await f.checkout(dropped, { mode: 'clean', submodules: true })
    assert(!existsSync(f.sub))
    const { ino } = statSync(f.subGit)
    await assert.rejects(f.checkout('1'.repeat(40), { submodules: true }))
    assert.match(f.text, /Looking for damage/)
    assert.doesNotMatch(f.text, /is damaged/)
    assert.equal(statSync(f.subGit).ino, ino)
  })

  it('keeps the git directory on a node without git-lfs', async () => {
    const f = await new Fixture().used()
    const { ino } = statSync(f.gitDir)
    const bin = path.join(f.root, 'bin')
    mkdirSync(bin)
    const found = execFileSync('sh', ['-c', 'command -v git'], {
      encoding: 'utf8',
    }).trim()
    symlinkSync(found, path.join(bin, 'git'))
    const PATH = process.env.PATH
    process.env.PATH = bin
    try {
      await assert.rejects(
        f.checkout(f.second, { lfs: true }),
        /git-lfs is not installed on this node/,
      )
    } finally {
      process.env.PATH = PATH
    }
    assert.doesNotMatch(f.text, /Looking for damage/)
    assert.equal(statSync(f.gitDir).ino, ino)
  })

  it('leaves nothing running that git started when it is stopped', async () => {
    const f = await new Fixture().used()
    const pid = path.join(f.root, 'pid')
    f.write('.gitattributes', 'slow.txt filter=slow\n')
    f.write('slow.txt', 'slow\n')
    const slow = f.commit()
    git(
      f.dir,
      'config',
      'filter.slow.smudge',
      `echo $$ > ${pid}.new; mv ${pid}.new ${pid}; exec sleep 60`,
    )
    const stage = new AbortController()
    const timer = setInterval(() => {
      if (existsSync(pid)) stage.abort()
    }, 5)
    await assert.rejects(f.checkout(slow, { signal: stage.signal }))
    clearInterval(timer)
    assert.throws(() => process.kill(Number(readFileSync(pid, 'utf8')), 0), {
      code: 'ESRCH',
    })
  })

  for (const [name, damage] of Object.entries({ empty, zero }))
    it(`gets every LFS file with a damaged pointer in the checkout: ${name}`, async () => {
      const f = new Fixture()
      const pointer = (text: string): string => {
        const oid = createHash('sha256').update(text).digest('hex')
        const dir = path.join(
          f.up,
          '.git/lfs/objects',
          oid.slice(0, 2),
          oid.slice(2, 4),
        )
        mkdirSync(dir, { recursive: true })
        writeFileSync(path.join(dir, oid), text)
        return `version https://git-lfs.github.com/spec/v1\noid sha256:${oid}\nsize ${text.length}\n`
      }
      f.write('.gitattributes', '*.bin filter=lfs diff=lfs merge=lfs -text\n')
      f.write('a.bin', pointer('large a'))
      f.write('b.bin', pointer('large b'))
      const one = f.commit()
      await f.checkout(one, { lfs: true })
      assert.equal(readFileSync(path.join(f.dir, 'a.bin'), 'utf8'), 'large a')
      damage(f.object('HEAD:a.bin'))
      f.write('b.bin', pointer('large b, changed'))
      const two = f.commit()
      await f.checkout(two, { lfs: true })
      // git-lfs 3.4 passes over the pointer it cannot read; 3.8 stops there.
      assert.equal(f.heals, f.text.includes('Scanner error') ? 1 : 0, f.text)
      assert.equal(
        readFileSync(path.join(f.dir, 'b.bin'), 'utf8'),
        'large b, changed',
      )
    })

  it('takes a git-lfs that stops its scan but exits 0 for refused', async () => {
    const f = await new Fixture().used()
    const bin = path.join(f.root, 'bin')
    const asked = path.join(f.root, 'asked')
    mkdirSync(bin)
    writeFileSync(
      path.join(bin, 'git-lfs'),
      `#!/bin/sh
[ "$1" = pull ] || exit 0
[ -e ${asked} ] || echo 'Scanner error: error in git ls-tree: exit status 128' >&2
touch ${asked}
`,
      { mode: 0o755 },
    )
    const PATH = process.env.PATH
    process.env.PATH = `${bin}:${PATH}`
    try {
      await f.checkout(f.first, { lfs: true })
      assert.fail('a sound checkout is not healed')
    } catch (error) {
      assert.match(String(error), /git lfs pull/)
      assert.equal(f.heals, 0)
      rmSync(asked)
      zero(f.object('HEAD:same1.txt'))
      await f.checkout(f.first, { lfs: true })
      assert.equal(f.heals, 1)
      f.holds(f.first, true)
    } finally {
      process.env.PATH = PATH
    }
  })

  it('fetches afresh when only a repack meets the damage', async () => {
    const f = await new Fixture().used()
    // An old blob that no other step reads.
    await f.checkout(f.second)
    zero(f.object(`${f.first}:deleted.txt`))
    dueRepack(f.gitDir)
    await f.checkout(f.second)
    assert.equal(f.heals, 1, f.text)
    f.holds(f.second, true)
  })

  it('goes on when a repack fails in a sound checkout', async () => {
    const f = await new Fixture().used()
    const { ino } = statSync(f.gitDir)
    dueRepack(f.gitDir)
    // As on a full disk: no pack can be written.
    const packs = path.join(f.gitDir, 'objects/pack')
    chmodSync(packs, 0o500)
    const repacks = async (): Promise<number> =>
      (await f.traced(async () => await f.checkout(f.second)))
        .split('\n')
        .filter((line) => /"start".*"maintenance"/.test(line)).length
    assert.equal(await repacks(), 1)
    chmodSync(packs, 0o700)
    assert.match(f.text, /Looking for damage/)
    assert.match(f.text, /trying again in a day/)
    // Not at every checkout: only once the day is over.
    for (const name of ['tmp_pack_x', '.tmp-9-pack-x.pack'])
      writeFileSync(path.join(packs, name), 'not finished')
    assert.equal(await repacks(), 0)
    const mark = path.join(f.gitDir, 'mason-repack-failed')
    utimesSync(mark, 1, 1)
    git(f.dir, 'config', 'gc.pruneExpire', 'nonsense')
    assert.equal(await repacks(), 1)
    git(f.dir, 'config', '--unset', 'gc.pruneExpire')
    assert(!readdirSync(packs).some((name) => /tmp/.test(name)))
    utimesSync(mark, 1, 1)
    await f.checkout(f.second)
    assert.doesNotMatch(f.text, /Looking for damage/)
    assert.equal(statSync(f.gitDir).ino, ino)
    f.holds(f.second, true)
  })

  for (const name of [
    'objects/maintenance.lock',
    'gc.pid.lock',
    'objects/info/commit-graph.lock',
    'packed-refs.new',
    'logs/HEAD.lock',
  ])
    it(`repacks again after a lock that a power cut left: ${name}`, async () => {
      const f = await new Fixture().used()
      f.pack('.pack')
      git(f.dir, 'config', 'gc.autoPackLimit', '1')
      git(f.dir, 'config', 'fetch.unpackLimit', '1')
      const lock = path.join(f.gitDir, name)
      writeFileSync(lock, '')
      utimesSync(lock, 1, 1)
      await f.checkout(f.second)
      assert(f.text.includes(`git left: ${name}`), f.text)
      const packs = readdirSync(path.join(f.gitDir, 'objects/pack'))
      assert.equal(packs.filter((name) => name.endsWith('.pack')).length, 1)
    })

  it('stops the gits that a dead worker left, and no other program', async () => {
    const records = path.join(new Fixture().root, 'git')
    mkdirSync(records)
    const left = spawn('git', ['-c', 'alias.wait=!sleep 60', 'wait'], {
      detached: true,
      stdio: 'ignore',
    })
    const other = spawn('sleep', ['60'], { detached: true, stdio: 'ignore' })
    const older = spawn('git', ['-c', 'alias.wait=!sleep 60', 'wait'], {
      detached: true,
      stdio: 'ignore',
    })
    const ended = once(left, 'exit')
    await new Promise((resolve) => setTimeout(resolve, 200))
    for (const { pid } of [left, other, older])
      writeFileSync(path.join(records, String(pid)), '')
    for (const name of ['0', 'x']) writeFileSync(path.join(records, name), '')
    // Written before this boot: the number is another process's now.
    utimesSync(path.join(records, String(older.pid)), 1, 1)
    await endLeftGits(records)
    await ended
    assert.throws(() => process.kill(-left.pid!, 0), { code: 'ESRCH' })
    assert.equal(process.kill(other.pid!, 0), true)
    other.kill()
    assert.equal(process.kill(-older.pid!, 'SIGKILL'), true)
    assert.deepEqual(readdirSync(records), [])
    await endLeftGits(path.join(records, 'none'))
    // Without `ps` nobody knows whose the number is.
    writeFileSync(path.join(records, '999999'), '')
    const { PATH } = process.env
    process.env.PATH = '/nonexistent'
    try {
      await endLeftGits(records)
    } finally {
      process.env.PATH = PATH
    }
    assert.deepEqual(readdirSync(records), [])
  })

  it('ends a stopped git though a program it left holds its output', async () => {
    const stop = new AbortController()
    const { root } = new Fixture()
    const mark = path.join(root, 'left')
    // A child of its own group, as a filter that starts a daemon leaves it.
    // `exec`, as a shell that is stopped while it forks can leave its new child.
    const daemon = `${JSON.stringify(process.execPath)} -e "require('child_process').spawn('sleep',['20'],{detached:true,stdio:'inherit'}).unref()"`
    const run = stoppableGit(
      ['-c', `alias.d=!${daemon}; touch ${mark}; exec sleep 60`, 'd'],
      {
        cwd: root,
        env: checkoutEnvironment(),
        timeout: 60_000,
        signal: stop.signal,
      },
    )
    await appears(mark, run)
    const began = Date.now()
    stop.abort()
    await assert.rejects(run, /was stopped/)
    assert(Date.now() - began < 5_000)
  })

  it('fails, and does not end the worker, when no file can be opened', () => {
    const script = `
const { stoppableGit } = await import(${JSON.stringify(new URL('../stoppableGit.js', import.meta.url).href)})
const fs = await import('node:fs')
const files = []
try { for (;;) files.push(fs.openSync('/dev/null', 'r')) } catch {}
const error = await stoppableGit(['version'], { env: process.env, timeout: 5000 }).catch((error) => error)
// On macOS stdout itself takes a free file.
for (const file of files) fs.closeSync(file)
process.stdout.write(error.code)`
    const said = execFileSync(
      'sh',
      [
        '-c',
        'ulimit -n 64; exec "$0" --input-type=module -e "$1"',
        process.execPath,
        script,
      ],
      { encoding: 'utf8' },
    )
    assert.equal(said, 'EMFILE')
  })

  it('fetches when it cannot name its gits', async () => {
    const f = new Fixture()
    const records = path.join(f.root, 'a-file')
    writeFileSync(records, '')
    await f.checkout(f.first, { records })
    assert.equal(git(f.dir, 'rev-parse', 'HEAD'), f.first)
  })

  it('names each git while it runs, and only then', async () => {
    const f = await new Fixture().used()
    const records = path.join(f.root, 'git')
    let most = 0
    const timer = setInterval(() => {
      if (existsSync(records))
        most = Math.max(most, readdirSync(records).length)
    }, 1)
    await f.checkout(f.second, { records })
    clearInterval(timer)
    assert.equal(most, 1)
    assert.deepEqual(readdirSync(records), [])
  })

  it('keeps the sound part of the LFS store of a git directory made afresh', async () => {
    const f = await new Fixture().used()
    const store = (contents: string): string => {
      const id = createHash('sha256').update(contents).digest('hex')
      const dir = path.join(
        f.gitDir,
        'lfs/objects',
        id.slice(0, 2),
        id.slice(2, 4),
      )
      mkdirSync(dir, { recursive: true })
      writeFileSync(path.join(dir, id), contents)
      return path.join(dir, id)
    }
    const [sound, zeros] = [store('large'), store('larger')]
    zero(zeros)
    empty(f.object('HEAD'))
    await f.checkout(f.second)
    assert.equal(f.heals, 1)
    assert.equal(readFileSync(sound, 'utf8'), 'large')
    // git-lfs would use it unread: its size is right.
    assert(!existsSync(zeros))
  })

  it('has git tidy up before it ends, not beside the look', async () => {
    const f = await new Fixture().used()
    f.pack('.pack')
    git(f.dir, 'config', 'gc.autoPackLimit', '1')
    git(f.dir, 'config', 'fetch.unpackLimit', '1')
    const trace = await f.traced(async () => await f.checkout(f.second))
    assert.match(trace, /"param":"gc.autodetach".*"value":"false"/)
    const packs = readdirSync(path.join(f.gitDir, 'objects/pack'))
    assert.equal(packs.filter((name) => name.endsWith('.pack')).length, 1)
    f.holds(f.second, true)
  })

  it('keeps the git directory beside a symbolic ref to a ref that is gone, and still finds damage there', async () => {
    const f = await new Fixture().used()
    const { ino } = statSync(f.gitDir)
    git(f.dir, 'symbolic-ref', 'refs/remotes/o/HEAD', 'refs/remotes/o/gone')
    await assert.rejects(f.checkout('d'.repeat(40)))
    assert.match(f.text, /Looking for damage/)
    assert.equal(f.heals, 0, f.text)
    assert.equal(statSync(f.gitDir).ino, ino)
    rmSync(f.object('HEAD:same1.txt'))
    await assert.rejects(f.checkout('d'.repeat(40)))
    assert.equal(f.heals, 1, f.text)
  })

  it('keeps the git directory with a commit graph that names pruned commits', async () => {
    const f = await new Fixture().used()
    const { ino } = statSync(f.gitDir)
    await f.checkout(f.second)
    git(f.dir, 'commit-graph', 'write', '--reachable')
    git(f.dir, 'update-ref', 'refs/mason/checkout', f.first)
    git(f.dir, 'checkout', '--quiet', '--detach', f.first)
    git(f.dir, 'reflog', 'expire', '--expire=now', '--all')
    git(f.dir, '-c', 'gc.writeCommitGraph=false', 'prune', '--expire=now')
    assert.throws(() => git(f.dir, 'fsck'))
    await assert.rejects(f.checkout('d'.repeat(40)))
    assert.equal(f.heals, 0, f.text)
    assert.equal(statSync(f.gitDir).ino, ino)
  })

  it('heals a checkout with a split index, once', async () => {
    const f = await new Fixture().used()
    git(f.dir, 'update-index', '--split-index')
    assert(readdirSync(f.gitDir).some((name) => /^sharedindex/.test(name)))
    empty(f.object('HEAD'))
    await f.checkout(f.second)
    assert.equal(f.heals, 1, f.text)
    f.holds(f.second, true)
    assert(!existsSync(path.join(f.dir, 'deleted.txt')))
    // The shared part is damaged: the files come from the old commit.
    git(f.dir, 'update-index', '--split-index')
    for (const name of readdirSync(f.gitDir))
      if (name.startsWith('sharedindex.')) empty(path.join(f.gitDir, name))
    await f.checkout(f.first)
    assert.equal(f.heals, 1, f.text)
    f.holds(f.first, true)
  })

  it('takes no stop for damage', async () => {
    const f = await new Fixture().used()
    // git writes no hash into such an index, so git has to read it.
    git(f.dir, 'config', 'index.skipHash', 'true')
    git(f.dir, 'read-tree', 'HEAD')
    const { ino } = statSync(f.gitDir)
    const stopAt = async (
      line: RegExp,
      ms: number,
      commit: string,
    ): Promise<void> => {
      const stop = new AbortController()
      f.logged = (text): void => {
        if (line.test(text)) setTimeout(() => stop.abort(new Error('x')), ms)
      }
      await f.checkout(commit, { signal: stop.signal }).catch(() => undefined)
      f.logged = (): void => undefined
    }
    for (const ms of [0, 2, 4, 6, 8, 10, 14, 18, 24]) {
      await stopAt(/Looking for damage/, ms, 'd'.repeat(40))
      assert.equal(f.heals, 0, f.text)
      assert.equal(statSync(f.gitDir).ino, ino)
    }
  })

  // Each has git flush what three checkouts write, so each has the time limit
  // to itself.
  for (const ms of [0, 3, 6, 9, 12, 15, 18, 24])
    it(`keeps the list of tracked files over a stop ${ms} ms into a repair`, async () => {
      const g = await new Fixture().used()
      empty(path.join(g.gitDir, 'index'))
      const stop = new AbortController()
      g.logged = (text): void => {
        if (text.includes('is damaged'))
          setTimeout(() => stop.abort(new Error('x')), ms)
      }
      await g.checkout(g.second, { signal: stop.signal }).catch(() => undefined)
      g.logged = (): void => undefined
      await g.checkout(g.second)
      g.holds(g.second, true)
      assert(!existsSync(path.join(g.dir, 'deleted.txt')))
    })

  it('goes on when what was damaged cannot be deleted', async function () {
    if (process.getuid?.() === 0) this.skip()
    const f = await new Fixture().used()
    const fixed = path.dirname(f.object('HEAD^{tree}'))
    empty(f.object('HEAD'))
    chmodSync(fixed, 0o500)
    await f.checkout(f.second)
    assert.match(f.text, /could not be deleted: .*mason-left-/)
    f.holds(f.second, true)
    await f.checkout(f.first)
    assert.doesNotMatch(f.text, /damaged/)
    const left = readdirSync(f.gitDir).find((name) => /^mason-left/.test(name))!
    chmodSync(path.join(f.gitDir, left, 'objects', path.basename(fixed)), 0o700)
  })

  it('repacks once a day where many loose objects are left that nothing reaches', async () => {
    const f = await new Fixture().used()
    git(f.dir, 'config', 'gc.auto', '256')
    // git counts the ones in this directory, times 256.
    const dir = path.join(f.gitDir, 'objects', '17')
    for (let i = 0, made = 0; made < 3; i++) {
      const body = `blob ${String(i).length}\0${i}`
      const id = createHash('sha1').update(body).digest('hex')
      if (!id.startsWith('17')) continue
      mkdirSync(dir, { recursive: true })
      writeFileSync(path.join(dir, id.slice(2)), deflateSync(body))
      made++
    }
    git(f.dir, 'config', 'gc.cruftPacks', 'false')
    const repacks = async (): Promise<number> =>
      (await f.traced(async () => await f.checkout(f.second)))
        .split('\n')
        .filter((line) => /"start".*"repack"/.test(line)).length
    assert.equal(await repacks(), 1)
    assert.match(f.text, /too many unreachable loose objects/)
    assert.equal(await repacks(), 0)
    f.holds(f.second, true)
  })

  it('does not judge a repaired checkout by the index of before', async () => {
    const f = await new Fixture().used()
    empty(path.join(f.gitDir, 'HEAD'))
    // Stops git's checkout after the old index is in use, before a new one is.
    const at = path.join(f.root, 'at')
    git(f.up, 'checkout', '--quiet', '--detach', f.second)
    f.write('.gitattributes', 'changes.txt filter=slow\n')
    f.write('changes.txt', 'three\n')
    const third = f.commit()
    const stop = new AbortController()
    f.trace = {
      GIT_CONFIG_PARAMETERS: `'filter.slow.smudge=touch ${at}; sleep 30' 'filter.slow.required=true'`,
    }
    const ended = f.checkout(third, { signal: stop.signal, depth: 1 })
    await appears(at, ended)
    stop.abort()
    await assert.rejects(ended, /was stopped/)
    f.trace = {}
    assert.equal(f.heals, 1, f.text)
    await assert.rejects(f.checkout('d'.repeat(40), { depth: 1 }))
    assert.equal(f.heals, 0, f.text)
    await f.checkout(third, { depth: 1 })
    f.holds(third, true)
    assert(!existsSync(path.join(f.gitDir, 'mason-older-index')))
  })

  it('leaves a lock that may be of a live git of the stage', async () => {
    const f = await new Fixture().used()
    const since = Date.now() - 60_000
    writeFileSync(path.join(f.gitDir, 'index.lock'), '')
    await assert.rejects(f.checkout(f.second, { since }), /git checkout/)
    assert.match(f.text, /index\.lock': File exists/)
    assert(existsSync(path.join(f.gitDir, 'index.lock')))
    utimesSync(path.join(f.gitDir, 'index.lock'), 1, 1)
    await f.checkout(f.second, { since })
    f.holds(f.second, true)
  })

  it('repacks again after a power cut emptied the times of a cruft pack', async () => {
    const f = await new Fixture().used()
    git(f.dir, 'commit-tree', 'HEAD^{tree}', '-m', 'nothing reaches this')
    git(f.dir, 'repack', '--cruft', '-d', '-q')
    const packs = path.join(f.gitDir, 'objects', 'pack')
    const times = readdirSync(packs).filter((name) => /mtimes$/.test(name))
    assert.equal(times.length, 1)
    empty(path.join(packs, times[0]!))
    dueRepack(f.gitDir)
    const { ino } = statSync(f.gitDir)
    await f.checkout(f.second)
    assert.match(f.text, /Removed what a power cut broke: pack-.*\.mtimes/)
    assert.doesNotMatch(f.text, /trying again in a day/)
    assert.equal(statSync(f.gitDir).ino, ino)
    f.holds(f.second, true)
  })

  it('takes no shortage of memory for damage', async () => {
    const f = await new Fixture().used()
    const { ino } = statSync(f.gitDir)
    const said =
      'fatal: Out of memory, malloc failed (tried to allocate 9 bytes)'
    await withGit(f, ['fsck'], said, 128, async () => {
      await assert.rejects(f.checkout('d'.repeat(40)), /git fetch/)
    })
    assert.equal(f.heals, 0, f.text)
    assert(f.text.includes(`could not finish looking for damage: ${said}`))
    assert.equal(statSync(f.gitDir).ino, ino)
  })

  it('keeps a complete checkout when the look cannot finish either', async () => {
    const f = await new Fixture().used()
    dueRepack(f.gitDir)
    const said =
      'fatal: Out of memory, malloc failed (tried to allocate 9 bytes)'
    const all = ['maintenance', 'ls-files', 'for-each-ref', 'fsck']
    await withGit(f, all, said, 128, async () => {
      await f.checkout(f.second)
      assert.match(f.text, /trying again in a day/)
      await assert.rejects(f.checkout('d'.repeat(40)), /git fetch/)
    })
    assert.equal(f.heals, 0, f.text)
    f.holds(f.second, true)
  })

  it('takes the time of a git that hangs on an index out of the look', async () => {
    const f = await new Fixture().used()
    await withGit(f, ['ls-files'], '', undefined, async () => {
      await assert.rejects(
        f.checkout('d'.repeat(40), { lookMs: 2_000 }),
        /git fetch/,
      )
    })
    assert.match(f.text, /The time to look for damage was over/)
    assert.equal(f.heals, 0)
  })

  it('ends in the middle of a file when the stage stops or the time is over', async () => {
    const f = await new Fixture().used()
    // Reading it all takes minutes; on the disk it is empty.
    const id = 'a'.repeat(64)
    const large = path.join(f.gitDir, 'lfs/objects/aa/aa', id)
    mkdirSync(path.dirname(large), { recursive: true })
    writeFileSync(large, '')
    truncateSync(large, 2 ** 38)
    empty(f.object('HEAD'))
    const stop = new AbortController()
    f.logged = (text): void => {
      if (text.includes('is damaged')) setTimeout(() => stop.abort(), 500)
    }
    await assert.rejects(f.checkout(f.second, { signal: stop.signal }))
    f.logged = (): void => undefined
    const aside = large.replace('/.git/', '/.git.mason-damaged/')
    assert(existsSync(aside))
    await f.checkout(f.second, { lookMs: 300 })
    f.holds(f.second, true)
    assert(!existsSync(large))
  })

  it('goes on with a repair only when the master answers', async () => {
    const f = await new Fixture().used()
    const aside = `${f.gitDir}.mason-damaged`
    renameSync(f.gitDir, aside)
    renameSync(f.up, `${f.up}.away`)
    await assert.rejects(f.checkout(f.second), /master does not answer/)
    assert(existsSync(path.join(aside, 'index')))
    renameSync(`${f.up}.away`, f.up)
    await f.checkout(f.second)
    f.holds(f.second, true)
  })

  it('keeps a complete checkout whose old lock cannot be removed', async function () {
    if (process.getuid?.() === 0) this.skip()
    const f = await new Fixture().used()
    const objects = path.join(f.gitDir, 'objects')
    await f.checkout(f.second)
    const lock = path.join(objects, 'maintenance.lock')
    writeFileSync(lock, '')
    utimesSync(lock, 1, 1)
    chmodSync(objects, 0o500)
    try {
      await f.checkout(f.second)
    } finally {
      chmodSync(objects, 0o700)
    }
    assert.match(f.text, /Tidying the checkout failed/)
    f.holds(f.second, true)
  })

  it('goes on without the list of tracked files when git cannot read the old one', async () => {
    const f = await new Fixture().used()
    empty(path.join(f.gitDir, 'index'))
    const said =
      'fatal: Out of memory, malloc failed (tried to allocate 9 bytes)'
    await withGit(f, ['read-tree'], said, 128, async () => {
      await f.checkout(f.second)
    })
    assert.equal(f.heals, 1, f.text)
    assert.match(f.text, /list of tracked files is lost/)
    assert.equal(git(f.dir, 'rev-parse', 'HEAD'), f.second)
  })

  for (const file of ['HEAD', 'config'])
    it(`goes on with a repair after a second power cut emptied its ${file}`, async () => {
      const f = await new Fixture().used()
      renameSync(f.gitDir, `${f.gitDir}.mason-damaged`)
      git(f.dir, 'init', '--quiet')
      empty(path.join(f.gitDir, file))
      await f.checkout(f.second)
      f.holds(f.second, true)
    })

  it('heals when the commit is gone and a symbolic ref dangles', async () => {
    const f = await new Fixture().used()
    git(
      f.dir,
      'symbolic-ref',
      'refs/remotes/origin/HEAD',
      'refs/remotes/origin/gone',
    )
    git(f.dir, 'commit', '--quiet', '--allow-empty', '--message', 'By a stage')
    rmSync(f.object('HEAD'))
    await f.checkout(f.second)
    assert.equal(f.heals, 1, f.text)
    f.holds(f.second, true)
  })

  it('checks out in a linked work tree, and repairs nothing there', async () => {
    const f = new Fixture()
    const main = path.join(f.root, 'main')
    git(f.root, 'clone', '--quiet', f.up, main)
    git(main, 'worktree', 'add', '--quiet', '--detach', f.dir, f.first)
    for (const commit of [f.second, f.first]) {
      await f.checkout(commit)
      assert.equal(git(f.dir, 'rev-parse', 'HEAD'), commit)
      assert.equal(git(f.dir, 'status', '--porcelain'), '')
    }
    const link = readFileSync(f.gitDir, 'utf8')
    await assert.rejects(f.checkout('d'.repeat(40)), /git fetch/)
    assert.doesNotMatch(f.text, /damage/)
    assert.equal(readFileSync(f.gitDir, 'utf8'), link)
    // Its repack is the one of the repository behind it.
    dueRepack(path.join(main, '.git'))
    const packs = (): number =>
      readdirSync(path.join(main, '.git/objects/pack')).length
    const before = packs()
    // Another git's, which is being written.
    const live = path.join(main, '.git/objects/pack/tmp_pack_live')
    const left = path.join(main, '.git/objects/pack/tmp_pack_left')
    writeFileSync(live, '')
    writeFileSync(left, '')
    utimesSync(left, 1, 1)
    await withGit(f, ['maintenance'], 'fatal: no', 128, async () => {
      await f.checkout(f.second)
      assert.match(f.text, /trying again in a day/)
    })
    assert(existsSync(live))
    assert(!existsSync(left))
    rmSync(path.join(main, '.git/mason-repack-failed'))
    await f.checkout(f.second)
    assert(packs() < before)
  })

  it('drops an index without a hash in a repair when git cannot read it for want of memory', async () => {
    const f = await new Fixture().used()
    const index = path.join(f.gitDir, 'index')
    const bytes = readFileSync(index)
    writeFileSync(index, bytes.fill(0, 90))
    empty(f.object('HEAD'))
    const said =
      'fatal: Out of memory, malloc failed (tried to allocate 9 bytes)'
    await withGit(f, ['ls-files'], said, 128, async () => {
      await f.checkout(f.second)
    })
    assert.equal(f.heals, 1, f.text)
    // The old commit is lost as well, so there is nothing to read it from.
    assert.match(f.text, /list of tracked files is lost/)
    assert.equal(git(f.dir, 'rev-parse', 'HEAD'), f.second)
    git(f.dir, 'fsck', '--no-dangling')
  })

  it('keeps a sound index in a repair when git cannot read it for want of memory', async () => {
    const f = await new Fixture().used()
    empty(f.object('HEAD'))
    const said =
      'fatal: Out of memory, malloc failed (tried to allocate 9 bytes)'
    await withGit(f, ['ls-files'], said, 128, async () => {
      await f.checkout(f.second)
    })
    assert.equal(f.heals, 1, f.text)
    f.holds(f.second, true)
    assert(!existsSync(path.join(f.dir, 'deleted.txt')))
  })

  it('takes no stray file beside the refs for damage', async () => {
    const f = await new Fixture().used()
    writeFileSync(path.join(f.gitDir, 'refs', '.DS_Store'), '')
    const at = async (said: string): Promise<void> =>
      await withGit(f, ['fsck'], said, 8, async () => {
        await assert.rejects(f.checkout('d'.repeat(40)))
      })
    await at('error: refs/.DS_Store: badRefName: invalid refname format')
    assert.equal(f.heals, 0, f.text)
    await at('error: HEAD: detached HEAD points at nothing')
    assert.equal(f.heals, 1, f.text)
  })

  it('asks git for English, whatever the node speaks', async () => {
    const f = await new Fixture().used()
    const seen = path.join(f.root, 'seen')
    git(f.up, 'checkout', '--quiet', '--detach', f.second)
    f.write('.gitattributes', '*.txt filter=see\n')
    const third = f.commit()
    git(f.dir, 'config', 'filter.see.smudge', `echo $LANGUAGE > ${seen}; cat`)
    await f.checkout(third)
    assert.equal(readFileSync(seen, 'utf8'), 'en\n')
  })

  it('says why a look came to nothing', async () => {
    const f = await new Fixture().used()
    zero(f.object('HEAD^{tree}'))
    await assert.rejects(f.checkout('d'.repeat(40), { lookMs: 0 }))
    assert.match(f.text, /The master did not answer|time to look .* was over/)
    const up = `${f.up}.away`
    renameSync(f.up, up)
    await assert.rejects(f.checkout(f.second))
    renameSync(up, f.up)
    assert.match(f.text, /The master did not answer, so nothing/)
    assert.equal(f.heals, 0)
  })

  it('writes what a lost origin fetched, and keeps what a stage set', async () => {
    const f = await new Fixture().used()
    const refspec = (): string =>
      git(f.dir, 'config', '--get-all', 'remote.origin.fetch')
    git(f.dir, 'remote', 'remove', 'origin')
    await f.checkout(f.second)
    assert.equal(refspec(), '+refs/heads/*:refs/remotes/origin/*')
    git(f.dir, 'config', 'remote.origin.fetch', '+refs/heads/a:refs/a')
    await f.checkout(f.first)
    assert.equal(refspec(), '+refs/heads/a:refs/a')
  })

  it('gives a repack that ran out of time twice as long the next day', async () => {
    const f = await new Fixture().used()
    dueRepack(f.gitDir)
    const mark = path.join(f.gitDir, 'mason-repack-failed')
    // No git starts and repacks in so many milliseconds.
    writeFileSync(mark, '1')
    for (const next of ['2 1', '4 1']) {
      utimesSync(mark, 1, 1)
      await f.checkout(f.second)
      assert.match(f.text, /trying again in a day/)
      assert.equal(readFileSync(mark, 'utf8'), next)
    }
    // A stage that ends first would end first again.
    const packs = readdirSync(path.join(f.gitDir, 'objects/pack')).length
    const stop = new AbortController()
    writeFileSync(mark, '60000 1')
    utimesSync(mark, 1, 1)
    const ended = f.checkout(f.second, { signal: stop.signal })
    const running = path.join(f.gitDir, 'gc.pid')
    await appears(running, ended)
    stop.abort()
    await assert.rejects(ended, /was stopped/)
    assert.equal(readFileSync(mark, 'utf8'), '60000 14')
    const days = (count: number): Date =>
      new Date(Date.now() - count * 24 * 60 * 60 * 1000)
    utimesSync(mark, days(13), days(13))
    await f.checkout(f.second)
    const { mtimeMs } = statSync(mark)
    assert(mtimeMs < Number(days(12)))
    assert(readdirSync(path.join(f.gitDir, 'objects/pack')).length >= packs)
    assert.equal(f.heals, 0)
    f.holds(f.second, true)
  })

  it('puts off a repack that the end of the stage stops', async () => {
    const f = await new Fixture().used()
    dueRepack(f.gitDir)
    const hook = path.join(f.root, 'slow')
    writeFileSync(hook, '#!/bin/sh\nsleep 30\n', { mode: 0o755 })
    git(f.dir, 'config', 'gc.recentObjectsHook', hook)
    git(f.dir, 'config', 'gc.cruftPacks', 'true')
    const stop = new AbortController()
    const ended = f.checkout(f.second, { signal: stop.signal })
    const trace = path.join(f.gitDir, 'gc.pid')
    await appears(trace, ended)
    stop.abort(new Error('the end'))
    await assert.rejects(ended, /was stopped/)
    assert(existsSync(path.join(f.gitDir, 'mason-repack-failed')))
    await f.checkout(f.second)
    f.holds(f.second, true)
  })

  it('writes an empty config again and keeps the git directory', async () => {
    const f = await new Fixture().used()
    const { ino } = statSync(f.gitDir)
    empty(path.join(f.gitDir, 'config'))
    await f.checkout(f.second)
    f.holds(f.second, true)
    assert.equal(statSync(f.gitDir).ino, ino)
  })

  it('names the master again in a checkout without an origin', async () => {
    const f = await new Fixture().used()
    git(f.dir, 'remote', 'remove', 'origin')
    await f.checkout(f.second)
    f.holds(f.second, true)
    assert.equal(git(f.dir, 'config', 'remote.origin.url'), REPOSITORY)
    assert.doesNotMatch(f.text, /damage/)
  })

  it('knows the tracked files still when damaged again before the fetch', async () => {
    const f = await new Fixture().used()
    empty(f.object('HEAD'))
    // The master answers, but cannot send the commit.
    const id = git(f.up, 'rev-parse', `${f.second}^{tree}`)
    const tree = path.join(f.up, '.git/objects', id.slice(0, 2), id.slice(2))
    const bytes = readFileSync(tree)
    empty(tree)
    await assert.rejects(f.checkout(f.second))
    assert.equal(f.heals, 1)
    empty(path.join(f.gitDir, 'HEAD'))
    writeFileSync(tree, bytes)
    await f.checkout(f.second)
    assert.equal(f.heals, 1)
    f.holds(f.second, true)
    assert(!existsSync(path.join(f.dir, 'deleted.txt')))
  })

  it('does not take an oddly written commit for damage', async () => {
    const f = await new Fixture().used()
    const odd = path.join(f.root, 'odd')
    writeFileSync(
      odd,
      `tree ${git(f.dir, 'rev-parse', 'HEAD^{tree}')}\nauthor a <a 1 +0000\ncommitter a <a@b> 1 +0000\n\nodd\n`,
    )
    const id = git(
      f.dir,
      'hash-object',
      '-t',
      'commit',
      '-w',
      '--literally',
      odd,
    )
    git(f.dir, 'update-ref', 'refs/heads/odd', id)
    await assert.rejects(f.checkout('1'.repeat(40)))
    assert.equal(f.heals, 0, f.text)
  })

  it('throws nothing away while the master does not answer, and heals later', async () => {
    const f = await new Fixture().used()
    empty(f.object('HEAD'))
    const { ino } = statSync(f.gitDir)
    const away = `${f.up}.away`
    renameSync(f.up, away)
    await assert.rejects(f.checkout(f.second), /git fetch/)
    assert.equal(f.heals, 0, f.text)
    assert.equal(statSync(f.gitDir).ino, ino)
    renameSync(away, f.up)
    await f.checkout(f.second)
    assert.equal(f.heals, 1, f.text)
    f.holds(f.second, true)
  })

  it('tries once more only, and a failed second try is not damage to the next run', async () => {
    const f = await new Fixture().used()
    empty(f.object('HEAD'))
    const unknown = '1'.repeat(40)
    await assert.rejects(f.checkout(unknown), /git fetch/)
    assert.equal(f.heals, 1, f.text)
    await assert.rejects(f.checkout(unknown), /git fetch/)
    assert.equal(f.heals, 0, f.text)
    await f.checkout(f.second)
    assert.equal(f.heals, 0, f.text)
    f.holds(f.second, true)
    assert(!existsSync(path.join(f.dir, 'deleted.txt')))
  })

  it('reads the whole checkout for damage at most once, not at all without a master, and only in the time given', async () => {
    const f = await new Fixture().used()
    const unknown = '1'.repeat(40)
    const checks = async (lookMs?: number): Promise<number> => {
      const trace = await f.traced(async () => {
        await assert.rejects(
          f.checkout(unknown, lookMs == null ? {} : { lookMs }),
        )
      })
      return trace
        .split('\n')
        .filter((line) => /"event":"start"/.test(line) && /"fsck"/.test(line))
        .length
    }
    assert.equal(await checks(), 2)
    assert.equal(await checks(0), 0)
    renameSync(f.up, `${f.up}.away`)
    assert.equal(await checks(), 0)
  })

  it('does not wait for the read of another checkout after a stop', async () => {
    const f = await new Fixture().used()
    const look = { env: checkoutEnvironment(), left: 60_000 }
    const ended: string[] = []
    const other = brokenObjects(f.gitDir, look).then(() => ended.push('other'))
    const signal = AbortSignal.abort()
    await brokenObjects(f.gitDir, { ...look, signal })
    ended.push('stopped')
    await other
    assert.deepEqual(ended, ['stopped', 'other'])
  })

  it('reads one checkout at a time, however many are refused at once', async () => {
    const both = [await new Fixture().used(), await new Fixture().used()]
    const times = await Promise.all(
      both.map(async (f) => {
        const trace = await f.traced(
          async () => await assert.rejects(f.checkout('1'.repeat(40))),
        )
        const events = trace
          .split('\n')
          .filter((line) => line !== '')
          .map((line) => JSON.parse(line) as Record<string, unknown>)
        const reads = events
          .filter(
            (event) =>
              event.event === 'start' &&
              (event.argv as string[]).includes('fsck'),
          )
          .map((event) => event.sid)
        const of = events.filter((event) => reads.includes(event.sid))
        assert.equal(reads.length, 2)
        return of.map((event) => Date.parse(String(event.time))).sort()
      }),
    )
    const [one, two] = times.sort((a, b) => a[0]! - b[0]!)
    assert(one!.at(-1)! <= two![0]!, JSON.stringify(times))
  })

  it('has git flush the objects and the index it writes', async () => {
    const f = new Fixture()
    const trace = await f.traced(async () => await f.checkout(f.first))
    const fetches = trace
      .split('\n')
      .filter((line) => /"core.fsync"/.test(line))
    assert(fetches.length >= 3, trace)
    for (const line of fetches)
      assert.match(line, /"value":"objects,derived-metadata,index"/)
    assert.match(trace, /"param":"core.fsyncmethod".*"value":"batch"/)
    assert.equal(git(f.dir, 'config', '--list').includes('fsync'), false)
  })

  it('removes old locks and keeps the git directory; a new lock stays', async () => {
    const f = await new Fixture().used()
    const { ino } = statSync(f.gitDir)
    const locks = ['index.lock', 'refs/mason/checkout.lock'].map((name) =>
      path.join(f.gitDir, name),
    )
    for (const lock of locks) {
      writeFileSync(lock, '')
      utimesSync(lock, 1, 1)
    }
    await f.checkout(f.second)
    assert.match(f.text, /git left: index\.lock, refs\/mason\/checkout\.lock/)
    assert.equal(f.heals, 0)
    assert.equal(statSync(f.gitDir).ino, ino)
    f.holds(f.second, true)
    writeFileSync(locks[0]!, '')
    utimesSync(locks[0]!, new Date(), new Date(Date.now() + 60_000))
    await assert.rejects(f.checkout(f.first))
    assert(existsSync(locks[0]!))
  })

  for (const done of ['nothing', 'the new directory', 'the index moved'])
    it(`goes on with a repair that a dying worker cut short: ${done}`, async () => {
      const f = await new Fixture().used()
      renameSync(f.gitDir, `${f.gitDir}.mason-damaged`)
      if (done !== 'nothing') git(f.dir, 'init', '--quiet')
      if (done === 'the index moved')
        renameSync(
          path.join(`${f.gitDir}.mason-damaged`, 'index'),
          path.join(f.gitDir, 'mason-index'),
        )
      await f.checkout(f.second)
      assert.match(f.text, /damaged \(an earlier repair was cut short\)/)
      f.holds(f.second, true)
      assert(!existsSync(path.join(f.dir, 'deleted.txt')))
    })

  it('never takes a parent directory for the checkout', async () => {
    const f = await new Fixture().used()
    git(f.root, 'init', '--quiet')
    empty(path.join(f.gitDir, 'HEAD'))
    await f.checkout(f.second)
    assert.equal(f.heals, 1, f.text)
    assert.equal(
      git(f.root, 'config', '--list', '--local').includes('hookspath'),
      false,
    )
  })
})

/** The app with a submodule, `lib/sub`, that has one of its own, `nest`. */
class Nested extends Fixture {
  readonly sub = path.join(this.dir, 'lib/sub')
  readonly nest = path.join(this.sub, 'nest')
  readonly subGit = path.join(this.gitDir, 'modules/lib/sub')
  readonly nestGit = path.join(this.subGit, 'modules/nest')
  readonly before: string
  after = ''

  constructor() {
    super()
    const make = (name: string, files: Record<string, string>): string => {
      const dir = path.join(this.root, `${name}.git`)
      git(this.root, 'init', '--quiet', '--initial-branch=master', dir)
      git(dir, 'config', 'uploadpack.allowAnySHA1InWant', 'true')
      for (const [file, text] of Object.entries(files))
        writeFileSync(path.join(dir, file), text)
      return dir
    }
    const commit = (dir: string): void => {
      git(dir, 'add', '--all')
      git(dir, 'commit', '--quiet', '--message', 'A change')
    }
    const add = (dir: string, name: string, at: string): void => {
      git(
        dir,
        '-c',
        'protocol.file.allow=always',
        'submodule',
        '--quiet',
        'add',
        path.join(this.root, `${name}.git`),
        at,
      )
      git(
        dir,
        'config',
        '--file',
        '.gitmodules',
        `submodule.${at}.url`,
        `https://github.com/fixtures/${name}.git`,
      )
      commit(dir)
    }
    commit(make('nest', { 'n.txt': 'nested\n' }))
    const sub = make('sub', { 's.txt': 'one\n', 'gone.txt': 'gone\n' })
    commit(sub)
    add(sub, 'nest', 'nest')
    add(this.up, 'sub', 'lib/sub')
    this.before = git(this.up, 'rev-parse', 'HEAD')
  }

  override async used(): Promise<this> {
    await this.checkout(this.before, { submodules: true })
    for (const dir of [this.dir, this.sub, this.nest])
      writeFileSync(path.join(dir, 'installed'), 'kept')
    // The submodule's next commit comes after the workspace was fetched.
    const sub = path.join(this.root, 'sub.git')
    writeFileSync(path.join(sub, 's.txt'), 'two\n')
    rmSync(path.join(sub, 'gone.txt'))
    git(sub, 'add', '--all')
    git(sub, 'commit', '--quiet', '--message', 'A change')
    git(path.join(this.up, 'lib/sub'), 'pull', '--quiet', sub, 'master')
    this.after = this.commit()
    return this
  }

  isAfter(kept: boolean): void {
    assert.equal(git(this.dir, 'rev-parse', 'HEAD'), this.after)
    assert.doesNotMatch(
      git(this.dir, 'submodule', 'status', '--recursive'),
      /^[-+U]/m,
    )
    assert.equal(readFileSync(path.join(this.sub, 's.txt'), 'utf8'), 'two\n')
    assert.equal(
      readFileSync(path.join(this.nest, 'n.txt'), 'utf8'),
      'nested\n',
    )
    // Without its git directory nothing says that a file was tracked.
    assert.equal(
      existsSync(path.join(this.sub, 'gone.txt')),
      /list of tracked files is lost/.test(this.text),
    )
    for (const dir of [this.dir, this.sub, this.nest])
      assert.equal(existsSync(path.join(dir, 'installed')), kept, dir)
    git(this.sub, 'fsck', '--no-dangling')
    git(this.nest, 'fsck', '--no-dangling')
  }
}

/** Makes every packed object a loose one. */
const unpackAll = (gitDir: string): void => {
  const objects = path.join(gitDir, 'objects')
  const packs = path.join(objects, 'pack')
  for (const name of readdirSync(packs).filter((file) =>
    file.endsWith('.pack'),
  )) {
    const away = path.join(gitDir, name)
    renameSync(path.join(packs, name), away)
    for (const rest of readdirSync(packs))
      rmSync(path.join(packs, rest), { force: true })
    execFileSync('git', [`--git-dir=${gitDir}`, 'unpack-objects', '-q'], {
      input: readFileSync(away),
      env: checkoutEnvironment(),
    })
    rmSync(away, { force: true })
  }
}

/** Empties every object, as loose ones. */
const emptyAll = (gitDir: string): void => {
  unpackAll(gitDir)
  const objects = path.join(gitDir, 'objects')
  for (const part of readdirSync(objects).filter((name) => name.length === 2))
    for (const name of readdirSync(path.join(objects, part)))
      empty(path.join(objects, part, name))
}

describe('checkout of damaged submodules', function () {
  this.timeout(20_000)
  const cases: Record<string, [(f: Nested) => void, number]> = {
    'the objects of a submodule': [(f): void => emptyAll(f.subGit), 1],
    'the config of a nested submodule, broken': [
      (f): void => writeFileSync(path.join(f.nestGit, 'config'), '[core\nx'),
      1,
    ],
    'a submodule whose git directory is gone': [
      (f): void => rmSync(f.subGit, { recursive: true }),
      2,
    ],
    'a repair of a submodule cut short': [
      (f): void => renameSync(f.subGit, `${f.subGit}\n.mason-damaged`),
      1,
    ],
    'a repair of a submodule stopped after git init': [
      (f): void => {
        renameSync(f.subGit, `${f.subGit}\n.mason-damaged`)
        mkdirSync(f.subGit)
        execFileSync('git', ['init', '--quiet'], {
          cwd: f.subGit,
          env: { ...checkoutEnvironment(), GIT_DIR: f.subGit },
        })
      },
      1,
    ],
    'the repairs of a submodule and of the one inside it, cut short': [
      (f): void => {
        renameSync(f.nestGit, `${f.nestGit}\n.mason-damaged`)
        renameSync(f.subGit, `${f.subGit}\n.mason-damaged`)
      },
      2,
    ],
    'a repair stopped inside git init, of the top directory too': [
      (f): void => {
        for (const own of [f.subGit, f.gitDir]) {
          renameSync(own, damagedName(own))
          mkdirSync(own)
          for (const lock of ['HEAD.lock', 'config.lock'])
            writeFileSync(path.join(own, lock), '')
        }
      },
      2,
    ],
    'the config of a submodule, gone': [
      (f): void => rmSync(path.join(f.subGit, 'config')),
      1,
    ],
    "the config of a submodule, cut inside its origin's address": [
      (f): void => {
        const file = path.join(f.subGit, 'config')
        const at = readFileSync(file, 'utf8').indexOf('/fixtures/sub')
        assert(at > 0)
        truncateSync(file, at + 4)
      },
      1,
    ],
    'the .git file of a submodule, cut in half': [
      (f): void => half(path.join(f.sub, '.git')),
      1,
    ],
    'the .git file of a nested submodule, zeros after its first word': [
      (f): void => {
        const file = path.join(f.nest, '.git')
        writeFileSync(file, readFileSync(file).fill(0, 'gitdir: '.length))
      },
      1,
    ],
    'a lock in a submodule': [
      (f): void => {
        const lock = path.join(f.subGit, 'index.lock')
        writeFileSync(lock, '')
        utimesSync(lock, 1, 1)
      },
      0,
    ],
    'zeros over the pack of a submodule': [
      (f): void => {
        const packs = path.join(f.subGit, 'objects/pack')
        const name = readdirSync(packs).find((file) => file.endsWith('.pack'))!
        const bytes = readFileSync(path.join(packs, name))
        chmodSync(path.join(packs, name), 0o600)
        writeFileSync(
          path.join(packs, name),
          bytes.fill(0, 12, bytes.length - 20),
        )
      },
      1,
    ],
    'an old object of a submodule that only a repack reads': [
      (f): void => {
        unpackAll(f.subGit)
        const id = git(f.sub, 'rev-parse', 'HEAD:gone.txt')
        zero(path.join(f.subGit, 'objects', id.slice(0, 2), id.slice(2)))
        dueRepack(f.subGit)
      },
      1,
    ],
    'the .git file of a submodule': [
      (f): void => empty(path.join(f.sub, '.git')),
      1,
    ],
    'the HEAD of a nested submodule': [
      (f): void => empty(path.join(f.nestGit, 'HEAD')),
      1,
    ],
    'the top directory alone': [(f): void => emptyAll(f.gitDir), 1],
    'all three': [
      (f): void => {
        emptyAll(f.gitDir)
        emptyAll(f.subGit)
        emptyAll(f.nestGit)
      },
      3,
    ],
  }
  for (const [name, [damage, heals]] of Object.entries(cases))
    for (const mode of name === 'all three'
      ? (['clean', 'reuse'] as const)
      : (['reuse'] as const))
      it(`fetches afresh in place: ${name}, ${mode}`, async () => {
        const f = await new Nested().used()
        damage(f)
        await f.checkout(f.after, { mode, submodules: true })
        assert.equal(
          f.text.split(/ is damaged \(|Corrected the /).length - 1,
          heals,
          f.text,
        )
        f.isAfter(mode === 'reuse')
        await f.checkout(f.before, { mode, submodules: true })
        await f.checkout(f.after, { mode, submodules: true })
        assert.doesNotMatch(f.text, /damaged/)
      })

  it('fills a submodule that a stopped repair left empty, in a run that heals the top directory too', async () => {
    const f = await new Nested().used()
    emptyAll(f.subGit)
    const stop = new AbortController()
    f.logged = (text): void => {
      // The submodule's git directory is made afresh by then, and empty.
      if (
        /^Fetching/.test(text) &&
        existsSync(path.join(f.subGit, 'mason-unfilled'))
      )
        stop.abort(new Error('stopped'))
    }
    await assert.rejects(
      f.checkout(f.after, { submodules: true, signal: stop.signal }),
      /stopped/,
    )
    f.logged = (): void => undefined
    assert(existsSync(path.join(f.subGit, 'mason-unfilled')))
    emptyAll(f.gitDir)
    await f.checkout(f.after, { submodules: true })
    assert.equal(f.heals, 1, f.text)
    f.isAfter(true)
    assert(!existsSync(path.join(f.subGit, 'mason-unfilled')))
  })

  it('makes a submodule afresh again when the fill of the last repair was damaged', async () => {
    const f = await new Nested().used()
    empty(path.join(f.subGit, 'HEAD'))
    const ref = path.join(f.subGit, 'refs/mason/checkout')
    const stop = new AbortController()
    const timer = setInterval(() => {
      if (existsSync(ref) && existsSync(path.join(f.subGit, 'mason-unfilled')))
        stop.abort(new Error('stopped'))
    }, 1)
    await f
      .checkout(f.after, { submodules: true, signal: stop.signal })
      .catch(() => undefined)
    clearInterval(timer)
    // As a power cut leaves it: the fetch's ref is zeros, HEAD names no commit.
    mkdirSync(path.dirname(ref), { recursive: true })
    writeFileSync(ref, Buffer.alloc(41))
    writeFileSync(path.join(f.subGit, 'HEAD'), 'ref: refs/heads/master\n')
    rmSync(path.join(f.subGit, 'refs/heads/master'), { force: true })
    writeFileSync(path.join(f.subGit, 'mason-unfilled'), '')
    await f.checkout(f.after, { submodules: true })
    f.isAfter(true)
  })

  it('does not wait for the index of each submodule', async () => {
    const f = new Nested()
    const trace = await f.traced(
      async () => await f.checkout(f.before, { submodules: true }),
    )
    const inside = trace
      .split('\n')
      .filter((line) => /"core.fsync"/.test(line))
      .map((line) => (JSON.parse(line) as { value: string }).value)
    assert(inside.includes('objects,derived-metadata'), trace)
  })

  it('keeps the git directory of a submodule under a new name', async () => {
    const f = await new Nested().used()
    git(
      f.up,
      'config',
      '--file',
      '.gitmodules',
      '--rename-section',
      'submodule.lib/sub',
      'submodule.renamed',
    )
    f.after = f.commit()
    const good = f.after
    await f.checkout(good, { submodules: true })
    const { ino } = statSync(f.subGit)
    git(f.up, 'update-index', '--cacheinfo', `160000,${'d'.repeat(40)},lib/sub`)
    git(f.up, 'commit', '--quiet', '--message', 'A commit nobody has')
    const none = git(f.up, 'rev-parse', 'HEAD')
    await assert.rejects(f.checkout(none, { submodules: true }))
    assert.doesNotMatch(f.text, /damaged/)
    assert.equal(statSync(f.subGit).ino, ino)
    await f.checkout(good, { submodules: true })
    f.isAfter(true)
    // Damaged, it is made afresh where it is.
    emptyAll(f.subGit)
    await f.checkout(good, { submodules: true })
    assert.match(f.text, /damaged/)
    f.isAfter(true)
    assert(!existsSync(path.join(f.gitDir, 'modules', 'renamed')))
  })

  it('repacks the submodules of a linked work tree', async () => {
    const f = new Nested()
    const main = path.join(f.root, 'main')
    git(f.root, 'clone', '--quiet', f.up, main)
    git(main, 'worktree', 'add', '--quiet', '--detach', f.dir, f.before)
    await f.checkout(f.before, { submodules: true })
    const own = git(f.sub, 'rev-parse', '--absolute-git-dir')
    dueRepack(own)
    // They are this work tree's alone: what a killed git left goes.
    const lock = path.join(own, 'objects', 'maintenance.lock')
    writeFileSync(lock, '')
    utimesSync(lock, 1, 1)
    const live = path.join(own, 'objects', 'pack', 'tmp_pack_x')
    writeFileSync(live, '')
    // Refused in the submodule only.
    const said = 'fatal: no'
    const own1 = `--git-dir=${own} --work-tree=${path.dirname(own)} maintenance`
    await withGit(f, [own1], said, 128, async () => {
      await f.checkout(f.before, { submodules: true })
      assert.match(f.text, /trying again in a day/)
    })
    assert(!existsSync(live))
    assert(!existsSync(lock))
    rmSync(path.join(own, 'mason-repack-failed'))
    const packs = (): number =>
      readdirSync(path.join(own, 'objects', 'pack')).length
    const before = packs()
    await f.checkout(f.before, { submodules: true })
    assert(packs() < before)
  })

  it('leaves a submodule alone whose name ends as a repair does', async () => {
    const f = new Nested()
    const name = 'lib/sub.mason-damaged'
    git(
      f.up,
      ...['config', '--file', '.gitmodules', '--rename-section'],
      ...['submodule.lib/sub', `submodule.${name}`],
    )
    const commit = f.commit()
    await f.checkout(commit, { submodules: true })
    const own = path.join(f.gitDir, 'modules', name)
    const { ino } = statSync(own)
    await f.checkout(commit, { submodules: true })
    assert.doesNotMatch(f.text, /damaged \(/)
    assert.equal(statSync(own).ino, ino)
    emptyAll(own)
    await f.checkout(commit, { submodules: true })
    assert.match(f.text, /damaged \(/)
    assert.equal(git(f.sub, 'status', '--porcelain'), '')
  })

  it('fetches one commit of a damaged submodule marked shallow', async () => {
    const f = new Nested()
    git(
      f.up,
      'config',
      '--file',
      '.gitmodules',
      'submodule.lib/sub.shallow',
      'true',
    )
    const commit = f.commit()
    const commits = (): string => git(f.sub, 'rev-list', '--count', 'HEAD')
    await f.checkout(commit, { submodules: true })
    assert.equal(commits(), '1')
    empty(path.join(f.subGit, 'HEAD'))
    await f.checkout(commit, { submodules: true })
    assert.match(f.text, /damaged/)
    assert.equal(commits(), '1')
  })

  it('does not call a submodule damaged that the master cannot give', async () => {
    const f = new Nested()
    const sub = path.join(f.root, 'sub.git')
    const tree = git(sub, 'rev-parse', 'HEAD^{tree}')
    empty(path.join(sub, '.git/objects', tree.slice(0, 2), tree.slice(2)))
    await assert.rejects(f.checkout(f.before, { submodules: true }))
    assert.doesNotMatch(f.text, /damaged/)
    assert(!existsSync(f.subGit))
  })

  it('heals the checkout and a submodule in one run', async () => {
    const f = await new Nested().used()
    empty(path.join(f.subGit, 'index'))
    unpackAll(f.gitDir)
    zero(f.object('HEAD^{tree}'))
    await f.checkout(f.after, { submodules: true })
    assert.equal(f.text.split(' is damaged (').length - 1, 2, f.text)
    f.isAfter(true)
  })

  it('fills a submodule when the time for the look is over', async () => {
    const f = await new Nested().used()
    renameSync(f.subGit, `${f.subGit}\n.mason-damaged`)
    await f.checkout(f.after, { submodules: true, lookMs: 0 })
    f.isAfter(true)
  })

  it('puts right a damaged submodule in a stage without submodules', async () => {
    const f = await new Nested().used()
    zero(path.join(f.subGit, 'config'))
    await f.checkout(f.after)
    assert.match(f.text, /The submodule lib\/sub is damaged/)
    await f.checkout(f.after, { submodules: true })
    f.isAfter(true)
  })

  it('leaves a submodule alone whose .git is a directory of its own', async () => {
    const f = await new Nested().used()
    rmSync(path.join(f.sub, '.git'))
    renameSync(f.subGit, path.join(f.sub, '.git'))
    const { ino } = statSync(path.join(f.sub, '.git'))
    emptyAll(f.gitDir)
    await f.checkout(f.after, { submodules: true })
    assert.equal(f.heals, 1, f.text)
    assert.equal(readFileSync(path.join(f.sub, 's.txt'), 'utf8'), 'two\n')
    assert.equal(statSync(path.join(f.sub, '.git')).ino, ino)
  })

  it('heals beside an entry of .gitmodules that a later one replaces', async () => {
    const f = await new Nested().used()
    const file = path.join(f.up, '.gitmodules')
    const old = `[submodule "old"]\n\tpath = lib/sub\n\turl = https://github.com/fixtures/none.git\n`
    writeFileSync(file, old + readFileSync(file, 'utf8'))
    f.after = f.commit()
    emptyAll(f.gitDir)
    emptyAll(f.subGit)
    await f.checkout(f.after, { submodules: true })
    f.isAfter(true)
  })

  it('goes through the submodules once only after one was dropped damaged', async () => {
    const f = await new Nested().used()
    git(f.up, 'rm', '--quiet', 'lib/sub')
    const none = f.commit()
    empty(path.join(f.subGit, 'HEAD'))
    emptyAll(f.gitDir)
    await f.checkout(none, { submodules: true })
    assert(!existsSync(path.join(f.subGit, 'mason-unfilled')))
    await f.checkout(f.after, { submodules: true })
    assert.equal(readFileSync(path.join(f.sub, 's.txt'), 'utf8'), 'two\n')
  })

  it('heals at a commit whose last submodule is gone', async () => {
    const f = await new Nested().used()
    git(f.up, 'rm', '--quiet', 'lib/sub')
    const none = f.commit()
    assert.equal(readFileSync(path.join(f.up, '.gitmodules'), 'utf8'), '')
    emptyAll(f.gitDir)
    await f.checkout(none, { submodules: true })
    assert.equal(f.heals, 1, f.text)
    assert.equal(git(f.dir, 'rev-parse', 'HEAD'), none)
  })

  it('heals a submodule of any name, and takes none for a repair', async () => {
    const f = new Nested()
    for (const name of ['q.path r', 'x.damaged']) {
      const from = path.join(f.root, 'nest.git')
      const file = ['-c', 'protocol.file.allow=always']
      const add = ['submodule', '--quiet', 'add', '--name', name]
      git(f.up, ...file, ...add, from, `at ${name}`)
      git(
        f.up,
        'config',
        '--file',
        '.gitmodules',
        `submodule.${name}.url`,
        'https://github.com/fixtures/nest.git',
      )
    }
    const named = f.commit()
    await f.checkout(named, { submodules: true })
    assert.doesNotMatch(f.text, /damaged \(|afresh/)
    emptyAll(path.join(f.gitDir, 'modules', 'q.path r'))
    empty(path.join(f.gitDir, 'modules', 'q.path r', 'HEAD'))
    git(f.up, 'commit', '--quiet', '--allow-empty', '--message', 'Another')
    await f.checkout(git(f.up, 'rev-parse', 'HEAD'), { submodules: true })
    rmSync(path.join(f.dir, 'at q.path r', 'n.txt'))
    await f.checkout(named, { submodules: true })
    assert.equal(
      readFileSync(path.join(f.dir, 'at q.path r', 'n.txt'), 'utf8'),
      'nested\n',
    )
  })

  it('fetches a damaged submodule no deeper than asked', async () => {
    const f = await new Nested().used()
    emptyAll(f.subGit)
    await f.checkout(f.after, { submodules: true, depth: 1 })
    f.isAfter(true)
    assert.equal(git(f.sub, 'rev-list', '--count', 'HEAD'), '1')
  })

  it('fetches a submodule it never had no deeper than asked, while it heals', async () => {
    const f = new Nested()
    await f.checkout(f.before, { submodules: false })
    emptyAll(f.gitDir)
    await f.checkout(f.before, { submodules: true, depth: 1 })
    assert.equal(f.heals, 1)
    assert.equal(git(f.sub, 'rev-list', '--count', 'HEAD'), '1')
  })

  it('fills a submodule in the next run that this one could not', async () => {
    const f = await new Nested().used()
    emptyAll(f.subGit)
    const remote = path.join(f.root, 'sub.git')
    renameSync(remote, `${remote}.away`)
    const { ino } = statSync(f.subGit)
    await assert.rejects(f.checkout(f.after, { submodules: true }))
    assert.doesNotMatch(f.text, /afresh/)
    assert.equal(statSync(f.subGit).ino, ino)
    // A run that needs no submodule goes on beside it.
    await f.checkout(f.after)
    assert.equal(statSync(f.subGit).ino, ino)
    renameSync(`${remote}.away`, remote)
    await f.checkout(f.after, { submodules: true })
    f.isAfter(true)
  })

  for (const made of [false, true])
    it(`goes on with a submodule's repair only when its source answers${made ? ', also when its new directory is there' : ''}`, async () => {
      const f = await new Nested().used()
      const aside = damagedName(f.subGit)
      renameSync(f.subGit, aside)
      if (made) git(f.root, 'init', '--quiet', '--bare', f.subGit)
      const remote = path.join(f.root, 'sub.git')
      renameSync(remote, `${remote}.away`)
      await assert.rejects(f.checkout(f.after, { submodules: true }))
      assert(existsSync(path.join(aside, 'index')), f.text)
      await f.checkout(f.after)
      assert(existsSync(path.join(aside, 'index')), f.text)
      renameSync(`${remote}.away`, remote)
      await f.checkout(f.after, { submodules: true })
      assert(!existsSync(aside))
      f.isAfter(true)
    })

  it('reads the objects of the refused submodule alone', async () => {
    const f = await new Nested().used()
    // Its remote answers but cannot send the commit: nothing here is damaged.
    const id = git(path.join(f.root, 'sub.git'), 'rev-parse', 'HEAD^{tree}')
    empty(
      path.join(f.root, 'sub.git/.git/objects', id.slice(0, 2), id.slice(2)),
    )
    const read = async (lookMs?: number): Promise<string[]> => {
      const trace = await f.traced(async () => {
        await assert.rejects(
          f.checkout(f.after, {
            submodules: true,
            ...(lookMs == null ? {} : { lookMs }),
          }),
          /git submodule update --init --recursive/,
        )
      })
      return trace
        .split('\n')
        .filter((line) => /"event":"start"/.test(line) && /"fsck"/.test(line))
        .map((line) => /--git-dir=([^"]+)/.exec(line)![1]!)
    }
    assert.deepEqual(await read(), [f.subGit, f.subGit])
    assert.deepEqual(await read(0), [])
    assert.doesNotMatch(f.text, /is damaged/)
  })

  it('keeps sound submodules when one cannot be fetched', async () => {
    const f = await new Nested().used()
    const { ino } = statSync(f.subGit)
    rmSync(path.join(f.root, 'sub.git'), { recursive: true })
    await assert.rejects(
      f.checkout(f.after, { submodules: true }),
      /git submodule update --init --recursive/,
    )
    assert.doesNotMatch(f.text, /is damaged/)
    assert.equal(statSync(f.subGit).ino, ino)
    assert(existsSync(path.join(f.sub, 'installed')))
  })
})
