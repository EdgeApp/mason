// The frame rate of the browsers a local mason daemon starts on macOS, end to
// end: the built binary, driven through its own command line, on a page of
// four looping 720p30 videos. macOS coalesces the timers of a daemon that a
// launchd agent with no ProcessType started, and video in its browsers then
// played at a few frames a second; such a daemon runs each browser in an
// Interactive launchd job of its own
// (docs/daemon/README.md#browsers-and-macos-timer-coalescing).
//
//   F1  headless: the page, its recording and its live stream at 25 fps
//   F2  the same with a window (--headed), without the stream
//   F3  no process, label, socket or secret is left, however a browser ends
//   F4  a daemon with normal timers, or with the switch off, launches directly
//   F5  pages reach the LAN, the camera, the microphone and Downloads
//   F6  the fallback when the job cannot run
//   F7  two-minute recordings, stopped by the step and by `daemon stop`
//
// The script stands alone, as the other scripts here do: Node strips its
// types (Node 22.18 or later runs a .ts file as is). Build the binary first:
//
//   make engine-build
//   MASON_BIN=$PWD/dist/engine/bin/mason MASON_BROWSER_BIN=<Chrome for Testing> \
//     [MASON_SCRATCH=<scratch directory, default $TMPDIR/mason-frame-rate-e2e>] \
//     [MASON_ARTIFACTS=<directory for F1's and F2's recordings>] \
//     node engine/e2e/browserFrameRate.e2e.ts [--only F1,F3,…] \
//     [--direct-asks lan,camera,microphone,downloads]
//
// It needs a Mac whose desktop is logged in, FFmpeg with libx264 and ffprobe
// on PATH, python3 and Xcode's command line tools. F1 and F2 read the window
// list, so the screen must be unlocked and awake. F5 must run from a session
// whose timers are coalesced, with somebody at the screen to answer macOS
// should it ask; it never answers and never resets a grant itself. What a
// directly launched browser asks for, macOS asks in the name of the program
// that started the session, so F5 has that browser ask only for what
// --direct-asks names: nothing, unless told that the program was asked before.
//
// Except in F5, each daemon runs in a temporary launchd job of the script's
// own, so the case is the same from a terminal and from an agent. Every
// daemon has a home, a name and a temporary directory of its own.
//
// Frame rates count only at a 1-minute load under the number of CPUs. The
// script waits up to 30 minutes for that, then reports the scenario as
// blocked. Every action is printed as a `$ ` line followed by what it
// returned, so the output is the scenario's log. The script exits 1 when a
// scenario failed, else 2 when one was blocked.
import assert from 'node:assert/strict'
import { execFile, spawn, type ChildProcess } from 'node:child_process'
import {
  copyFile,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import { cpus, homedir, loadavg, networkInterfaces, tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import './cloneRoot.mjs'

const engineRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)))

function required(key: string): string {
  const v = process.env[key]
  if (v == null || v === '') throw new Error(`${key} is required`)
  return v
}
const bin = path.resolve(required('MASON_BIN'))
const browserBin = required('MASON_BROWSER_BIN')
const scratch = path.resolve(
  process.env.MASON_SCRATCH ?? path.join(tmpdir(), 'mason-frame-rate-e2e'),
)
const artifacts = path.resolve(
  process.env.MASON_ARTIFACTS ?? path.join(scratch, 'artifacts'),
)
const onlyArg = process.argv.indexOf('--only')
const only =
  onlyArg > 0
    ? new Set(process.argv[onlyArg + 1].split(',').map((s) => s.trim()))
    : null

const asksArg = process.argv.indexOf('--direct-asks')
const directAsks = new Set(
  asksArg > 0 ? process.argv[asksArg + 1].split(',').map((s) => s.trim()) : [],
)

const wantFPS = 25
const viewport = { width: 1280, height: 800 }
const domain = `gui/${process.getuid!()}`
const labelPrefix = 'app.mason.browser-job.'
const warning = 'the browser could not run in a launchd job'

// --- the log -----------------------------------------------------------------

const started = Date.now()
// secrets are strings the log never prints, with what stands in for each.
const secrets = new Map<string, string>([
  [scratch, '<scratch>'],
  [homedir(), '~'],
])
function redact(text: string): string {
  let out = text
  for (const [secret, name] of secrets) out = out.split(secret).join(name)
  return out
}
function say(line: string): void {
  const at = ((Date.now() - started) / 1000).toFixed(1).padStart(6)
  console.log(redact(`+${at}s ${line}`))
}
function show(command: string): void {
  console.log(redact(`$ ${command}`))
}
async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms))
}
function load(): string {
  return `load ${loadavg()[0].toFixed(1)}`
}

/** A scenario that could not be judged: neither passed nor failed. */
class Blocked extends Error {}

let failures: string[] = []
/** Logs one observation; the scenario goes on and fails at its end. */
function check(what: string, ok: boolean): void {
  say(`${ok ? 'ok  ' : 'FAIL'} ${what}`)
  if (!ok) failures.push(what)
}
/** Checks a condition that may take a moment to come true. */
async function checkSoon(
  what: string,
  probe: () => Promise<boolean>,
  within = 10_000,
): Promise<void> {
  const start = Date.now()
  let ok = await probe()
  while (!ok && Date.now() - start < within) {
    await sleep(200)
    ok = await probe()
  }
  check(`${what} (after ${((Date.now() - start) / 1000).toFixed(1)} s)`, ok)
}

// --- commands ----------------------------------------------------------------

interface Result {
  code: number
  stdout: string
  stderr: string
  seconds: number
}
async function exec(
  file: string,
  args: string[],
  opts: { env?: NodeJS.ProcessEnv; timeout?: number } = {},
): Promise<Result> {
  const start = Date.now()
  return await new Promise((resolve) => {
    execFile(
      file,
      args,
      {
        env: opts.env ?? process.env,
        timeout: opts.timeout ?? 120_000,
        maxBuffer: 1 << 28,
      },
      (err, stdout, stderr) => {
        const code =
          err == null ? 0 : typeof err.code === 'number' ? err.code : -1
        const seconds = (Date.now() - start) / 1000
        resolve({ code, stdout, stderr, seconds })
      },
    )
  })
}
async function must(file: string, args: string[]): Promise<string> {
  const r = await exec(file, args)
  if (r.code !== 0)
    throw new Error(`${path.basename(file)} exited ${r.code}: ${r.stderr}`)
  return r.stdout
}

/** Two 16 ms sleeps in seven this long, in ms, mean coalesced timers, as in launchjob.Coalesced. */
const coalescedFrom = 45

const timerScript = `import select, time
took = []
for _ in range(7):
    start = time.monotonic()
    select.select([], [], [], 0.016)
    took.append((time.monotonic() - start) * 1000)
print(round(sorted(took)[-2]))
`

/** The program macOS holds responsible for what a process does, by file name. */
async function responsibleFor(pid: number): Promise<string> {
  const script = `import ctypes, sys
lib = ctypes.CDLL(None)
pid = lib.responsibility_get_pid_responsible_for_pid(int(sys.argv[1]))
buf = ctypes.create_string_buffer(4096)
lib.proc_pidpath(pid, buf, 4096)
print(buf.value.decode().rsplit("/", 1)[-1])
`
  return (await must('python3', ['-I', '-c', script, String(pid)])).trim()
}

async function alive(pid: number): Promise<boolean> {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/** The labels of the browser jobs one daemon made. */
async function labelsOf(owner: number): Promise<string[]> {
  const list = await must('/bin/launchctl', ['list'])
  return list
    .split('\n')
    .map((line) => line.split('\t')[2] ?? '')
    .filter((label) => label.startsWith(`${labelPrefix}${owner}.`))
}

/** Names in a directory that start with a prefix; none when it is missing. */
async function named(dir: string, prefix: string): Promise<string[]> {
  const names = await readdir(dir).catch(() => [] as string[])
  return names.filter((name) => name.startsWith(prefix)).sort()
}

// --- a daemon ----------------------------------------------------------------

type Launch = 'standard' | 'interactive' | 'child'

interface Browser {
  pid: number
  parent: number
  group: number
}

let daemons = 0
const running: Daemon[] = []

class Daemon {
  pid = 0
  /** The second longest of seven 16 ms select(2) calls where the daemon runs, in ms. */
  timer = 0
  private readonly name: string
  private readonly root: string // short: Unix sockets live below it
  private readonly launch: Launch
  private readonly program: string
  private readonly extraEnv: Record<string, string>
  private readonly label: string
  private readonly dir: string
  private child?: ChildProcess

  private constructor(
    name: string,
    root: string,
    launch: Launch,
    program: string,
    extraEnv: Record<string, string>,
  ) {
    this.name = name
    this.root = root
    this.launch = launch
    this.program = program
    this.extraEnv = extraEnv
    this.label = `app.mason.frame-rate-e2e.${name}`
    this.dir = path.join(scratch, name)
  }

  static async start(
    launch: Launch,
    opts: { env?: Record<string, string>; program?: string } = {},
  ): Promise<Daemon> {
    const name = `fr${process.pid}-${++daemons}`
    const root = path.join(runtime, String(daemons))
    const d = new Daemon(name, root, launch, opts.program ?? bin, {
      ...opts.env,
    })
    await mkdir(d.tmp, { recursive: true, mode: 0o700 })
    await mkdir(d.dir, { recursive: true })
    running.push(d)
    await d.serve()
    return d
  }

  get tmp(): string {
    return path.join(this.root, 'tmp')
  }
  get profiles(): string {
    return path.join(this.tmp, 'rod', 'user-data')
  }
  report(device: string): string {
    return path.join(this.dir, device)
  }
  private get launchesDirectly(): boolean {
    return (
      this.launch === 'interactive' ||
      this.program !== bin ||
      this.extraEnv.MAESTRO_D_BROWSER_JOB === 'off'
    )
  }
  /** What sets this daemon apart from every other on this Mac. */
  private get own(): Record<string, string> {
    return {
      TMPDIR: this.tmp,
      MASON_DAEMON_HOME: path.join(this.root, 'home'),
      ...this.extraEnv,
    }
  }
  private get env(): NodeJS.ProcessEnv {
    return { ...process.env, ...this.own }
  }

  private async serve(): Promise<void> {
    const args = ['daemon', 'serve', '-n', this.name, '--idle-timeout', '3600']
    const extra = Object.entries(this.extraEnv).map(([k, v]) => `${k}=${v}`)
    show(
      [...extra, 'mason', ...args].join(' ') +
        (this.launch === 'child'
          ? ' &'
          : ` &   # in a launchd job with ${this.launch === 'standard' ? 'no ProcessType' : 'ProcessType Interactive'}`),
    )
    const out = path.join(this.dir, 'daemon.out')
    const timing = path.join(this.dir, 'timer')
    const timer = path.join(this.dir, 'timer.py')
    await writeFile(timer, timerScript)
    if (this.launch === 'child') {
      this.timer = Number(await must('python3', ['-I', timer]))
      const log = await open(out, 'w')
      this.child = spawn(this.program, args, {
        env: this.env,
        stdio: ['ignore', log.fd, log.fd],
      })
      await log.close()
    } else {
      await this.bootstrap(args, out, timer, timing)
    }
    const ready = async (): Promise<boolean> =>
      (await readFile(out, 'utf8').catch(() => '')).includes('READY ')
    for (let i = 0; i < 100 && !(await ready()); i++) await sleep(200)
    const text = await readFile(out, 'utf8').catch(() => '')
    const pid = /READY .*pid=(\d+)/.exec(text)?.[1]
    assert.ok(pid, `the daemon did not start: ${text}`)
    this.pid = Number(pid)
    if (this.launch !== 'child')
      this.timer = Number(await readFile(timing, 'utf8'))
    say(
      `daemon ${this.name} runs (pid ${this.pid}); a 16 ms select(2) there takes ${this.timer} ms, the second longest of seven`,
    )
    if (this.launch === 'interactive')
      check('its timers are normal', this.timer < coalescedFrom)
    else if (this.timer < coalescedFrom)
      throw new Blocked(
        this.launch === 'child'
          ? 'the timers of this session are not coalesced: run it from an agent session'
          : 'macOS did not coalesce the timers of a launchd job with no ProcessType',
      )
  }

  /** Starts the daemon as launchd starts an agent, after timing select(2). */
  private async bootstrap(
    args: string[],
    out: string,
    timer: string,
    timing: string,
  ): Promise<void> {
    const quote = (s: string): string => `'${s.replaceAll("'", "'\\''")}'`
    const script = path.join(this.dir, 'daemon.sh')
    const vars = {
      PATH: process.env.PATH ?? '',
      HOME: homedir(),
      // cloneRoot.mjs sets it; launchd passes on nothing of this process's.
      MAESTRO_D_CODE_SIGN_CLONE_ROOT:
        process.env.MAESTRO_D_CODE_SIGN_CLONE_ROOT ?? '',
      ...this.own,
    }
    await writeFile(
      script,
      Object.entries(vars)
        .map(([key, value]) => `export ${key}=${quote(value)}\n`)
        .join('') +
        `python3 -I ${quote(timer)} > ${quote(timing)}\n` +
        `exec ${[this.program, ...args].map(quote).join(' ')}\n`,
      { mode: 0o600 },
    )
    const string = (s: string): string =>
      `<string>${s.replaceAll('&', '&amp;').replaceAll('<', '&lt;')}</string>`
    const plist = path.join(this.dir, 'daemon.plist')
    await writeFile(
      plist,
      `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>Label</key>${string(this.label)}
${this.launch === 'interactive' ? '<key>ProcessType</key><string>Interactive</string>' : ''}
<key>RunAtLoad</key><true/>
<key>ProgramArguments</key><array>${['/bin/sh', script].map(string).join('')}</array>
<key>StandardOutPath</key>${string(out)}
<key>StandardErrorPath</key>${string(out)}
</dict></plist>
`,
    )
    await must('/bin/launchctl', ['bootstrap', domain, plist])
  }

  /** Runs a mason command against this daemon. */
  async mason(
    args: string[],
    opts: { timeout?: number; quiet?: boolean } = {},
  ): Promise<Result> {
    if (opts.quiet !== true)
      show(
        `mason ${args.map((a) => (/^[\w./:=-]+$/.test(a) ? a : JSON.stringify(a))).join(' ')}`,
      )
    const r = await exec(bin, [...args, '-n', this.name], {
      env: this.env,
      timeout: opts.timeout,
    })
    if (opts.quiet !== true) {
      const text = (r.stdout + r.stderr).trim()
      if (text !== '') console.log(redact(text.slice(0, 1500)))
      say(`exit ${r.code} in ${r.seconds.toFixed(1)} s`)
    }
    return r
  }

  async attach(
    device: string,
    opts: { headed?: boolean; url?: string } = {},
  ): Promise<{ browser: Browser; seconds: number }> {
    if (this.launchesDirectly) await directLaunchFree()
    const args = ['daemon', 'attach', '--no-spawn', '--device', device]
    args.push('--platform', 'web', '--browser', browserBin)
    args.push('--window-size', `${viewport.width}x${viewport.height}`)
    args.push('--output-dir', this.report(device))
    if (opts.url !== undefined) args.push('--url', opts.url)
    if (opts.headed === true) args.push('--headed')
    const r = await this.mason(args)
    assert.equal(r.code, 0, `attach failed: ${r.stderr}`)
    const browser = await this.browser()
    assert.ok(browser, 'the attach started no browser')
    say(`the browser is pid ${browser.pid}`)
    return { browser, seconds: r.seconds }
  }
  async detach(device: string): Promise<void> {
    const r = await this.mason(['daemon', 'detach', '--device', device])
    assert.equal(r.code, 0, `detach failed: ${r.stderr}`)
  }

  /** Runs one step and answers its data, or the error it gave. */
  async step(
    device: string,
    name: string,
    args: string[] = [],
    opts: { quiet?: boolean; timeout?: number } = {},
  ): Promise<{ data?: unknown; error?: string; seconds: number }> {
    const timeout = opts.timeout ?? 60_000
    const r = await this.mason(
      [
        ...['device', device, name, ...args],
        ...['--timeout', String(timeout), '--json'],
      ],
      { quiet: true, timeout: timeout + 30_000 },
    )
    const answer = parse(r.stdout)
    const error =
      r.code === 0 ? undefined : (answer.error?.message ?? r.stderr.trim())
    if (opts.quiet !== true) {
      show(`mason device ${device} ${name} ${args.join(' ')}`.trimEnd())
      const data = JSON.stringify(answer.data ?? null)
      say(`${error ?? data} in ${r.seconds.toFixed(1)} s`)
    }
    return { data: answer.data, error, seconds: r.seconds }
  }

  /** Evaluates a function body in the page; it answers through JSON. */
  async page<T>(device: string, body: string, timeout?: number): Promise<T> {
    const script = `return JSON.stringify(await (async () => { ${body} })())`
    const r = await this.step(
      device,
      'evalBrowserScript',
      ['--script', script],
      {
        quiet: true,
        timeout,
      },
    )
    if (r.error !== undefined) throw new Error(`in the page: ${r.error}`)
    return JSON.parse(String(r.data)) as T
  }

  /** The processes that name this daemon's temporary directory. */
  async processes(): Promise<number[]> {
    // pgrep prints pids alone: a command line can hold somebody's secrets.
    const r = await exec('/usr/bin/pgrep', ['-f', `${this.tmp}/`])
    return r.stdout.split('\n').filter(Boolean).map(Number)
  }
  /** Chrome's own process, not its helpers or what guards it. */
  async browser(): Promise<Browser | undefined> {
    for (const pid of await this.processes()) {
      const r = await exec('/bin/ps', [
        ...['-o', 'ppid=,pgid=,comm=', '-p', String(pid)],
      ])
      const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(r.stdout.trimEnd())
      if (m?.[3] === browserBin)
        return { pid, parent: Number(m[1]), group: Number(m[2]) }
    }
    return undefined
  }
  async labels(): Promise<string[]> {
    return await labelsOf(this.pid)
  }
  async log(): Promise<string> {
    return await readFile(path.join(this.dir, 'daemon.out'), 'utf8')
  }

  /** Whether the script launchd ran for this daemon holds a text. */
  async startedWith(text: string): Promise<boolean> {
    const script = path.join(this.dir, 'daemon.sh')
    return (await readFile(script, 'utf8')).includes(text)
  }

  kill(): void {
    process.kill(this.pid, 'SIGKILL')
  }

  /** Ends the daemon and its launchd job, whatever state they are in. */
  async end(): Promise<void> {
    if (this.launch === 'child') {
      const child = this.child
      if (child?.exitCode === null && child.signalCode === null) {
        const exited = new Promise((resolve) => child.once('exit', resolve))
        await this.mason(['daemon', 'stop'], { quiet: true })
        child.kill('SIGKILL')
        await exited
      }
      return
    }
    if (this.pid > 0 && (await alive(this.pid)))
      await this.mason(['daemon', 'stop'], { quiet: true })
    await exec('/bin/launchctl', ['bootout', `${domain}/${this.label}`])
  }
}

/* eslint-disable @typescript-eslint/no-explicit-any */
/** The first JSON value of an output; a failed step prints it twice. */
function parse(text: string): any {
  try {
    return JSON.parse(text)
  } catch {
    const end = text.indexOf('\n}\n')
    return end < 0 ? {} : JSON.parse(text.slice(0, end + 2))
  }
}
/* eslint-enable @typescript-eslint/no-explicit-any */

// --- the page and its video --------------------------------------------------

let pageURL = ''
let video = Buffer.alloc(0)

async function listen(host: string): Promise<number> {
  const s = createServer((req, res) => {
    if (req.url === '/plain') {
      res.writeHead(200, { 'Content-Type': 'text/html' })
      res.end('<!doctype html><title>plain</title><h1>plain</h1>')
      return
    }
    if (req.url !== '/tile.mp4') {
      res.writeHead(200, { 'Content-Type': 'text/html' })
      res.end(
        `<!doctype html><title>frame rate</title>
<style>body{margin:0;display:grid;grid-template-columns:1fr 1fr}video{width:100%}</style>` +
          '<video src="/tile.mp4" muted autoplay loop playsinline></video>'.repeat(
            4,
          ),
      )
      return
    }
    const range = /bytes=(\d+)-(\d*)/.exec(req.headers.range ?? '')
    const from = range == null ? 0 : Number(range[1])
    const to =
      range == null || range[2] === '' ? video.length - 1 : Number(range[2])
    res.writeHead(range == null ? 200 : 206, {
      'Content-Type': 'video/mp4',
      'Accept-Ranges': 'bytes',
      'Content-Length': to - from + 1,
      ...(range != null && {
        'Content-Range': `bytes ${from}-${to}/${video.length}`,
      }),
    })
    res.end(video.subarray(from, to + 1))
  })
  await new Promise<void>((resolve) => s.listen(0, host, resolve))
  s.unref()
  return portOf(s)
}
function portOf(s: Server): number {
  const address = s.address()
  return typeof address === 'object' && address != null ? address.port : 0
}

/**
 * Waits until no other program holds the port go-rod uses as this Mac's lock
 * (leakless.LockPort): a direct launch waits for it with no limit.
 */
async function directLaunchFree(): Promise<void> {
  const start = Date.now()
  for (;;) {
    const s = createServer()
    const free = await new Promise<boolean>((resolve) => {
      s.once('error', () => resolve(false))
      s.listen(2978, '127.0.0.1', () => resolve(true))
    })
    if (free) {
      await new Promise((resolve) => s.close(resolve))
      return
    }
    if (Date.now() - start > 10 * 60_000)
      throw new Blocked(
        "another program has held go-rod's lock, port 2978, for 10 minutes",
      )
    say("another program holds go-rod's lock, port 2978; waiting")
    await sleep(15_000)
  }
}

/**
 * Four seconds of 720p30 H.264 with the frame's number in the picture: seven
 * black or white cells across its width, the lowest bit on the left, from
 * line 600 to line 720.
 */
async function makeVideo(): Promise<void> {
  const tools: Array<[string, string]> = [
    ['ffmpeg', '-encoders'],
    ['ffprobe', '-version'],
  ]
  for (const [tool, arg] of tools) {
    const r = await exec(tool, ['-hide_banner', arg])
    if (r.code !== 0) throw new Error(`${tool} is not on PATH`)
    if (tool === 'ffmpeg' && !r.stdout.includes('libx264'))
      throw new Error('ffmpeg on PATH has no libx264')
  }
  const file = path.join(scratch, 'tile.mp4')
  await must('ffmpeg', [
    ...['-y', '-f', 'lavfi'],
    ...['-i', 'testsrc2=size=1280x720:rate=30:duration=4'],
    ...['-f', 'lavfi', '-i'],
    "color=black:s=7x1:r=30:d=4,format=gray,geq=lum='if(mod(floor(N/pow(2,X)),2),235,16)'",
    '-filter_complex',
    '[1]scale=1280:120:flags=neighbor[c];[0][c]overlay=0:600,format=yuv420p',
    ...['-c:v', 'libx264', '-preset', 'veryfast', '-g', '30', file],
  ])
  video = await readFile(file)
}

interface Tile {
  x: number
  y: number
  w: number
  h: number
  times: number[]
}

/** The frame rate of the median gap between frames, 0 for fewer than two. */
function cadence(times: number[]): number {
  const gaps = times.slice(1).map((t, i) => t - times[i])
  if (gaps.length === 0) return 0
  gaps.sort((a, b) => a - b)
  const middle = gaps.length / 2
  return 2000 / (gaps[Math.ceil(middle) - 1] + gaps[Math.floor(middle)])
}

/** Opens the page and waits, up to 10 s, until it draws at the wanted rate. */
async function openTiles(d: Daemon, device: string): Promise<void> {
  const opened = await d.step(device, 'openLink', [pageURL])
  assert.equal(opened.error, undefined)
  const start = Date.now()
  const draws: number[] = []
  while (
    Date.now() - start < 10_000 &&
    (draws.length === 0 || draws[draws.length - 1] < wantFPS)
  )
    draws.push(
      await d.page<number>(
        device,
        `return await new Promise((done) => {
  let n = 0
  const start = performance.now()
  const draw = (now) => {
    if (now - start >= 1000) done(Math.round((n * 1000) / (now - start)))
    else { n++; requestAnimationFrame(draw) }
  }
  requestAnimationFrame(draw)
})`,
      ),
    )
  say(
    `waited ${((Date.now() - start) / 1000).toFixed(1)} s for the page to settle; draws a second: ${draws.join(' ')}`,
  )
}

/** Times each tile's video-frame callbacks for 6 s; answers the tiles. */
async function readCadence(
  d: Daemon,
  device: string,
): Promise<{ tiles: Tile[]; lowest: number }> {
  const tiles = await d.page<Tile[]>(
    device,
    `const videos = [...document.querySelectorAll('video')], times = videos.map(() => [])
let counting = true
videos.forEach((v, i) => {
  const frame = (now) => { if (counting) { times[i].push(now); v.requestVideoFrameCallback(frame) } }
  v.requestVideoFrameCallback(frame)
})
await new Promise((done) => setTimeout(done, 6000))
counting = false
return videos.map((v, i) => { const r = v.getBoundingClientRect(); return { x: r.x / innerWidth, y: r.y / innerHeight, w: r.width / innerWidth, h: r.height / innerHeight, times: times[i] } })`,
  )
  assert.equal(tiles.length, 4)
  const rates = tiles.map((t) => cadence(t.times))
  measured(
    `cadence by tile: ${rates.map((r) => r.toFixed(1)).join(', ')} fps (callbacks a second: ${tiles.map((t) => (t.times.length / 6).toFixed(1)).join(', ')})`,
  )
  return { tiles, lowest: Math.min(...rates) }
}

async function duration(file: string): Promise<number> {
  const args = ['-v', 'error', '-show_entries', 'format=duration']
  return Number(await must('ffprobe', [...args, '-of', 'csv=p=0', file]))
}

/**
 * The distinct pictures a second of the slowest tile in a video file: how
 * often the number in the tile changes, over the file's length.
 */
async function distinct(
  what: string,
  file: string,
  tiles: Tile[],
): Promise<number> {
  const seconds = await duration(file)
  const size = await must('ffprobe', [
    ...['-v', 'error', '-select_streams', 'v'],
    ...['-show_entries', 'stream=width,height', '-of', 'csv=p=0', file],
  ])
  const [width, height] = size.trim().split(',').map(Number)
  const rates: number[] = []
  let frames = 0
  for (const [i, t] of tiles.entries()) {
    const crop = [
      Math.floor(t.w * width),
      Math.floor((t.h * height * 80) / 720), // the strip less its edges
      Math.round(t.x * width),
      Math.round((t.y + (t.h * 620) / 720) * height),
    ].join(':')
    const raw = path.join(scratch, `strip-${process.pid}-${i}.raw`)
    await must('ffmpeg', [
      ...['-y', '-v', 'error', '-i', file, '-fps_mode', 'passthrough'],
      ...['-vf', `crop=${crop},scale=7:1:flags=area,format=gray`],
      ...['-f', 'rawvideo', raw],
    ])
    const cells = await readFile(raw)
    frames = cells.length / 7
    let changes = 0
    let last = -1
    for (let n = 0; n < frames; n++) {
      let number = 0
      for (let bit = 0; bit < 7; bit++)
        if (cells[n * 7 + bit] > 128) number |= 1 << bit
      if (n > 0 && number !== last) changes++
      last = number
    }
    rates.push(changes / seconds)
  }
  measured(
    `${what}: ${seconds.toFixed(1)} s, ${frames} frames; distinct pictures a second by tile: ${rates.map((r) => r.toFixed(1)).join(', ')}`,
  )
  return Math.min(...rates)
}

/** Records the page for some seconds; answers the file. */
async function record(
  d: Daemon,
  device: string,
  name: string,
  seconds: number,
): Promise<string> {
  assert.equal(
    (await d.step(device, 'startRecording', [name])).error,
    undefined,
  )
  await sleep(seconds * 1000)
  const stopped = await d.step(device, 'stopRecording')
  assert.equal(stopped.error, undefined)
  const data = stopped.data as { path: string }
  return path.join(d.report(device), data.path)
}

/** The highest load at which a frame rate was read since it was last reset. */
let peak = 0
function measured(line: string): void {
  peak = Math.max(peak, loadavg()[0])
  say(`${load()}; ${line}`)
}

/**
 * Runs a measurement once the Mac is quiet enough for a frame rate to say
 * something, and again when the load rose too high while it ran, whether it
 * ended or threw. The page's own videos add to the load, so nothing plays
 * while it waits.
 */
async function whenQuiet(body: () => Promise<void>): Promise<void> {
  const limit = cpus().length
  const start = Date.now()
  const before = [...failures]
  for (;;) {
    while (loadavg()[0] >= limit) {
      if (Date.now() - start > 30 * 60_000)
        throw new Blocked(
          `${load()} on ${limit} CPUs after 30 minutes: a frame rate would say nothing`,
        )
      say(`${load()} on ${limit} CPUs; waiting for less`)
      await sleep(30_000)
    }
    say(`${load()} on ${limit} CPUs`)
    peak = 0
    let thrown: unknown
    try {
      await body()
    } catch (err) {
      if (err instanceof Blocked) throw err
      peak = Math.max(peak, loadavg()[0])
      if (peak < limit) throw err
      thrown = err
      for (const d of running.splice(0)) await d.end()
    }
    if (peak < limit) return
    if (thrown !== undefined) say(`it threw: ${String(thrown)}`)
    say(
      `the load reached ${peak.toFixed(1)} during a reading: it does not count`,
    )
    failures = [...before]
  }
}

let windowsHelper = ''
/** How many windows on screen belong to a process. */
async function windowsOf(pid: number): Promise<number> {
  if (windowsHelper === '') {
    const helper = path.join(scratch, 'MaestroDWindows')
    const source = 'drivers/macos/MaestroDWindows/main.swift'
    show(`xcrun swiftc -O -o ${helper} ${source}`)
    await must('xcrun', [
      ...['swiftc', '-O', '-o', helper, path.join(engineRoot, source)],
    ])
    windowsHelper = helper
  }
  const list = JSON.parse(await must(windowsHelper, [])) as {
    displays: number
    screenLocked: boolean
    windows: Array<{ pid: number }>
  }
  if (list.screenLocked || list.displays === 0)
    throw new Blocked(
      'the screen is locked or asleep, so the window list says nothing',
    )
  return list.windows.filter((w) => w.pid === pid).length
}

// --- scenarios ---------------------------------------------------------------

/** A temporary directory with a path short enough for the sockets in it. */
let runtime = ''

const scenarios: Array<[string, string, () => Promise<void>]> = []
function scenario(id: string, title: string, body: () => Promise<void>): void {
  scenarios.push([id, title, body])
}

/** F1 and F2: one browser's frame rate, by every measure. */
async function playsAtFullRate(headed: boolean): Promise<void> {
  const d = await Daemon.start('standard')
  const { browser } = await d.attach('web', { headed })
  const count = await windowsOf(browser.pid)
  check(
    `the window list has ${count} windows of the browser`,
    headed ? count > 0 : count === 0,
  )
  const labels = await d.labels()
  check(`${labels.length} browser-job label while attached`, labels.length === 1)
  await openTiles(d, 'web')
  const { tiles, lowest } = await readCadence(d, 'web')
  check(`every tile's cadence is ${wantFPS} fps or more`, lowest >= wantFPS)
  const name = headed ? 'grid-headed' : 'grid'
  const file = await record(d, 'web', name, 6)
  await mkdir(artifacts, { recursive: true })
  await copyFile(file, path.join(artifacts, `${name}.mp4`))
  const recorded = await distinct('the recording', file, tiles)
  check(
    `the recording holds ${wantFPS} distinct pictures a second or more in every tile`,
    recorded >= wantFPS,
  )
  if (!headed) {
    const stream = path.join(d.report('web'), 'stream.mp4')
    const r = await d.mason([
      ...['stream', '--device', 'web', '--no-spawn'],
      ...['--fps', '60', '--duration', '6', '-o', stream],
    ])
    assert.equal(r.code, 0, 'the stream failed')
    const streamed = await distinct('the live stream', stream, tiles)
    check(
      `the stream holds ${wantFPS} distinct pictures a second or more in every tile`,
      streamed >= wantFPS,
    )
  }
  await d.detach('web')
  await checkSoon('no browser-job label after the detach', async () => {
    return (await d.labels()).length === 0
  })
  await checkSoon('no window of the browser after the detach', async () => {
    return (await windowsOf(browser.pid)) === 0
  })
  await d.end()
}

scenario('F1', 'headless plays at full rate', async () => {
  await whenQuiet(() => playsAtFullRate(false))
})
scenario('F2', 'headed plays at full rate', async () => {
  await whenQuiet(() => playsAtFullRate(true))
})

scenario('F3', 'nothing is left behind', async () => {
  const sentinel = `sentinel-${process.pid}-${Date.now()}`
  const env = { MASON_E2E_SENTINEL: sentinel }
  const strayBefore = await named('/tmp', 'mason-job-')

  const supervised = async (
    d: Daemon,
  ): Promise<{ browser: Browser; supervisor: number; label: string }> => {
    const { browser } = await d.attach('web', { url: `${pageURL}plain` })
    const [label] = await d.labels()
    assert.ok(label, 'the browser has no job')
    const print = await must('/bin/launchctl', ['print', `${domain}/${label}`])
    const supervisor = Number(/\bpid = (\d+)/.exec(print)?.[1])
    assert.equal(browser.parent, supervisor, "the browser is the job's child")
    return { browser, supervisor, label }
  }
  const gone = async (d: Daemon, browser: Browser): Promise<void> => {
    await checkSoon('no process of the browser is left', async () => {
      const group = await exec('/usr/bin/pgrep', ['-g', String(browser.group)])
      return (
        !(await alive(browser.pid)) &&
        group.stdout === '' &&
        (await d.browser()) === undefined
      )
    })
    check(
      'no socket directory is left',
      (await named(d.tmp, 'mason-job-')).length === 0 &&
        (await named('/tmp', 'mason-job-')).every((n) =>
          strayBefore.includes(n),
        ),
    )
  }
  const unlabelled = async (label: string): Promise<void> => {
    await checkSoon('its label is gone', async () => {
      const r = await exec('/bin/launchctl', ['print', `${domain}/${label}`])
      return r.code !== 0
    })
  }
  const profiles = async (d: Daemon, want: number): Promise<void> => {
    await checkSoon(
      `${want === 0 ? 'no profile directory is left' : 'the profile directory is left, for housekeeping'}`,
      async () => (await named(d.profiles, '')).length === want,
    )
  }

  const a = await Daemon.start('standard', { env })
  say('--- a detach')
  let s = await supervised(a)
  const print = await must('/bin/launchctl', ['print', `${domain}/${s.label}`])
  check("launchd's record has no sentinel", !print.includes(sentinel))
  const grep = await exec('/usr/bin/grep', [
    ...['-rlF', '-D', 'skip', sentinel, a.tmp],
  ])
  check('no file in the temporary directory has it', grep.stdout === '')
  check("the daemon's environment has it", await a.startedWith(sentinel))
  await a.detach('web')
  await gone(a, s.browser)
  await unlabelled(s.label)
  await profiles(a, 0)

  say('--- mason daemon stop')
  s = await supervised(a)
  const stopped = await a.mason(['daemon', 'stop'])
  check('mason daemon stop exits 0', stopped.code === 0)
  await gone(a, s.browser)
  await unlabelled(s.label)
  await profiles(a, 0)

  say('--- SIGKILL of the daemon')
  const b = await Daemon.start('standard', { env })
  s = await supervised(b)
  show(`kill -KILL ${b.pid}   # the daemon`)
  b.kill()
  await gone(b, s.browser)
  await unlabelled(s.label)
  await profiles(b, 1)

  say('--- the same of a daemon with MAESTRO_D_BROWSER_JOB=off')
  const off = await Daemon.start('standard', {
    env: { MAESTRO_D_BROWSER_JOB: 'off' },
  })
  const direct = await off.attach('web', { url: `${pageURL}plain` })
  show(`kill -KILL ${off.pid}   # the daemon`)
  off.kill()
  await gone(off, direct.browser)
  await profiles(off, 1)

  say('--- SIGKILL of the supervisor')
  const c = await Daemon.start('standard', { env })
  s = await supervised(c)
  show(`kill -KILL ${s.supervisor}   # the supervisor`)
  process.kill(s.supervisor, 'SIGKILL')
  await gone(c, s.browser)
  await unlabelled(s.label)
  await c.detach('web')
  await profiles(c, 0)

  say('--- SIGKILL of both')
  s = await supervised(c)
  // Stopped first, so that neither sees the other end.
  show(`kill -STOP ${s.supervisor} ${c.pid}; kill -KILL ${s.supervisor} ${c.pid}`)
  process.kill(s.supervisor, 'SIGSTOP')
  process.kill(c.pid, 'SIGSTOP')
  process.kill(s.supervisor, 'SIGKILL')
  c.kill()
  await gone(c, s.browser)
  await profiles(c, 1)
  const left = await labelsOf(c.pid)
  check(`its label stays, idle, until the next job`, left.length === 1)
  const next = await Daemon.start('standard')
  await supervised(next)
  await unlabelled(s.label)
})

scenario('F4', 'direct launches stay direct', async () => {
  const cases: Array<[Launch, Record<string, string>]> = [
    ['interactive', {}],
    ['standard', { MAESTRO_D_BROWSER_JOB: 'off' }],
  ]
  const run = async (
    launch: Launch,
    env: Record<string, string>,
  ): Promise<void> => {
    const d = await Daemon.start(launch, { env })
    await d.attach('web')
    check('no label is made', (await d.labels()).length === 0)
    await openTiles(d, 'web')
    const title = await d.page<string>('web', 'return document.title')
    check('it drives the page', title === 'frame rate')
    const { tiles, lowest } = await readCadence(d, 'web')
    const file = await record(d, 'web', 'grid', 6)
    const pictures = await distinct('the recording', file, tiles)
    if (launch === 'interactive')
      check(
        `both measures are ${wantFPS} or more`,
        lowest >= wantFPS && pictures >= wantFPS,
      )
    else
      check(
        `the negative control: both measures are under ${wantFPS}`,
        lowest < wantFPS && pictures < wantFPS,
      )
    check('its log has no warning', !(await d.log()).includes(warning))
    await d.detach('web')
    await d.end()
  }
  for (const [launch, env] of cases) await whenQuiet(() => run(launch, env))
})

// --- F5: what a page reaches -------------------------------------------------

const promptWait = 75_000

const askFor = (kind: 'video' | 'audio'): string => `
return await Promise.race([
  navigator.mediaDevices.getUserMedia({ ${kind}: true }).then(
    (s) => { s.getTracks().forEach((t) => t.stop()); return 'reached' },
    (e) => e.name === 'NotFoundError' ? 'no device' : 'refused (' + e.name + ')',
  ),
  new Promise((done) => setTimeout(() => done('no answer'), ${promptWait})),
])`

/** Opens a page; a certificate Chrome refuses still came from the host. */
async function reaches(d: Daemon, url: string): Promise<string> {
  const opened = await d.step('web', 'openLink', [url], {
    quiet: true,
    timeout: promptWait,
  })
  if (opened.error === undefined) return 'reached'
  const code = /net::ERR_\w+/.exec(opened.error)?.[0] ?? 'no answer'
  return code.startsWith('net::ERR_CERT_') ? 'reached' : `refused (${code})`
}

const grants = ['lan', 'camera', 'microphone', 'downloads']

/** What a page reaches: 127.0.0.1, and what each of these grants covers. */
async function reachedBy(
  d: Daemon,
  urls: { lan: string; gateway: string },
  asks: (grant: string) => boolean,
): Promise<Record<string, string>> {
  const out: Record<string, string> = {}
  const ask = async (
    what: string,
    grant: string,
    answer: () => Promise<string>,
  ): Promise<void> => {
    if (grant !== '' && !asks(grant)) {
      say(`${what}: not asked`)
      return
    }
    const since = Date.now()
    out[what] = await answer()
    say(
      `${what}: ${out[what]} (${((Date.now() - since) / 1000).toFixed(1)} s)`,
    )
  }
  await ask("this Mac's LAN address", 'lan', () => reaches(d, urls.lan))
  await ask("the LAN gateway's page", 'lan', () => reaches(d, urls.gateway))
  await ask('127.0.0.1', '', () => reaches(d, `${pageURL}plain`))
  const granted = await d.step('web', 'grantPermissions', [
    ...['--permissions', '["camera","microphone"]'],
  ])
  assert.equal(granted.error, undefined)
  const media = async (kind: 'video' | 'audio'): Promise<string> =>
    await d.page<string>('web', askFor(kind), promptWait + 10_000)
  await ask('camera', 'camera', () => media('video'))
  await ask('microphone', 'microphone', () => media('audio'))
  await ask('the Downloads folder', 'downloads', async () => {
    const opened = await reaches(d, `file://${homedir()}/Downloads/`)
    if (opened !== 'reached') return opened
    const listed = await d.page<boolean>(
      'web',
      "return document.querySelectorAll('#tbody tr').length > 0",
    )
    return listed ? 'reached' : 'refused'
  })
  return out
}

/** macOS's privacy prompts since a time: the service and who it names. */
async function promptsSince(
  since: Date,
): Promise<Array<{ service: string; name: string; pid: number }>> {
  const pad = (n: number): string => String(n).padStart(2, '0')
  const at = `${since.getFullYear()}-${pad(since.getMonth() + 1)}-${pad(since.getDate())} ${pad(since.getHours())}:${pad(since.getMinutes())}:${pad(since.getSeconds())}`
  const log = await must('/usr/bin/log', [
    ...['show', '--style', 'compact', '--start', at, '--predicate'],
    'subsystem == "com.apple.TCC" AND eventMessage BEGINSWITH "AUTHREQ_PROMPTING"',
  ])
  return [
    ...log.matchAll(
      /service=(\w+).*?Resp:\{TCCDProcess: identifier=([^,]+), pid=(\d+)/g,
    ),
  ].map((m) => ({ service: m[1], name: m[2], pid: Number(m[3]) }))
}

scenario('F5', "pages reach what they reached, in Chrome's name", async () => {
  const host = Object.values(networkInterfaces())
    .flat()
    .find((a) => a != null && a.family === 'IPv4' && !a.internal)?.address
  const route = await must('/sbin/route', ['-n', 'get', 'default'])
  const gateway = /gateway: (\S+)/.exec(route)?.[1]
  if (host == null || gateway == null) throw new Blocked('this Mac has no LAN')
  secrets.set(host, '<this Mac>').set(gateway, '<the gateway>')
  for (const grant of directAsks)
    assert.ok(grants.includes(grant), `--direct-asks: unknown ${grant}`)
  const urls = {
    lan: `http://${host}:${await listen(host)}/plain`,
    gateway: `http://${gateway}/`,
  }
  const chrome = path.basename(browserBin)
  say(
    `should macOS ask for anything in the name of ${chrome}, answer Allow; each request waits ${promptWait / 1000} s`,
  )

  const d = await Daemon.start('child')
  const since = new Date()
  const browsers: number[] = []
  const attached = async (): Promise<Record<string, string>> => {
    const { browser } = await d.attach('web')
    browsers.push(browser.pid)
    const name = await responsibleFor(browser.pid)
    say(`responsible for the browser in a job: ${name}`)
    check('it is Chrome itself', name === chrome)
    const answers = await reachedBy(d, urls, () => true)
    await d.detach('web')
    return answers
  }
  const first = await attached()
  const secondSince = new Date()
  const second = await attached()
  await d.end()

  const off = await Daemon.start('child', {
    env: { MAESTRO_D_BROWSER_JOB: 'off' },
  })
  const direct = await off.attach('web')
  const before = await responsibleFor(direct.browser.pid)
  say(`responsible for the directly launched browser: ${before}`)
  check('it is not Chrome', before !== chrome)
  const today = await reachedBy(off, urls, (g) => directAsks.has(g))
  await off.detach('web')

  for (const [what, answer] of Object.entries(today))
    check(
      `${what}: ${first[what]} in the job, ${answer} directly`,
      first[what] === answer || first[what] === 'reached',
    )
  check(
    'the second attach gives the same answers',
    JSON.stringify(first) === JSON.stringify(second),
  )
  const prompts = await promptsSince(since)
  for (const p of prompts) say(`macOS asked: ${p.service}, for ${p.name}`)
  check(
    `the job's prompts (${prompts.length} in all on this Mac) name Chrome, none mason`,
    prompts.every(
      (p) =>
        !/mason|maestro/i.test(p.name) &&
        (!browsers.includes(p.pid) || p.name === chrome),
    ),
  )
  const again = (await promptsSince(secondSince)).filter((p) =>
    browsers.includes(p.pid),
  )
  check('the second attach prompts for nothing', again.length === 0)
  // Seen on one Mac: with a microphone prompt for another program left
  // unanswered, a browser that macOS allowed got no answer. That the prompt
  // was the reason is not proven.
  const silent = Object.keys(first).filter((what) => first[what] === 'no answer')
  if (silent.length > 0)
    throw new Blocked(
      `no answer in the job for the ${silent.join(', ')}. A prompt waiting on the screen for another program may be the reason (unproven)`,
    )
})

scenario('F6', 'the fallback', async () => {
  const program = path.join(runtime, 'moved', 'mason')
  await mkdir(path.dirname(program), { recursive: true })
  await copyFile(bin, program)
  const d = await Daemon.start('standard', { program })
  show('mv <the running mason> <the running mason>.away')
  await rename(program, `${program}.away`)
  const warnings = async (): Promise<string[]> =>
    (await d.log()).split('\n').filter((line) => line.includes(warning))
  // One job that does not start may be a busy Mac; two in a row end them.
  for (const [nth, logged] of [
    ['first', 0],
    ['second', 1],
  ] as const) {
    const { seconds } = await d.attach('web', { url: `${pageURL}plain` })
    check(
      `the ${nth} attach succeeds after the 10 s bound (${seconds.toFixed(1)} s)`,
      seconds >= 10 && seconds < 40,
    )
    check(
      `the warning is logged ${logged} times`,
      (await warnings()).length === logged,
    )
    check('no label is left', (await d.labels()).length === 0)
    await d.detach('web')
  }
  for (const line of await warnings()) console.log(redact(line))
  const third = await d.attach('web', { url: `${pageURL}plain` })
  check(
    `the third attach does not wait (${third.seconds.toFixed(1)} s)`,
    third.seconds < 10,
  )
  check('the warning is still logged once', (await warnings()).length === 1)
})

scenario('F7', 'a long recording', async () => {
  const length = 120
  const d = await Daemon.start('standard')
  await d.attach('web')
  await openTiles(d, 'web')
  const frames = async (): Promise<number> => {
    let [count, bytes] = [0, 0]
    for (const dir of await named(d.tmp, 'maestro-d-web-recording-'))
      for (const file of await readdir(path.join(d.tmp, dir))) {
        count++
        bytes += (await stat(path.join(d.tmp, dir, file))).size
      }
    say(
      `${load()}; the frames' directory holds ${count} files, ${(bytes / 1e6).toFixed(0)} MB`,
    )
    return count
  }
  const bounded = (count: number, seconds: number): void => {
    check(
      `at most 30 frames a second plus two: ${count} in ${seconds.toFixed(1)} s`,
      count <= 30 * seconds + 2,
    )
  }
  const plays = async (file: string): Promise<void> => {
    const decoded = await exec('ffmpeg', [
      ...['-v', 'error', '-i', file, '-fps_mode', 'passthrough'],
      ...['-enc_time_base', 'demux', '-f', 'null', '-'],
    ])
    const seconds = await duration(file)
    check(
      `the file plays for ${seconds.toFixed(1)} s`,
      decoded.code === 0 && decoded.stderr === '' && seconds >= length - 1,
    )
  }

  let started = Date.now()
  const start = async (name: string): Promise<void> => {
    const r = await d.step('web', 'startRecording', [name])
    assert.equal(r.error, undefined)
    started = Date.now()
    await sleep(length * 1000)
  }
  await start('stopped')
  await frames()
  const stopped = await d.step('web', 'stopRecording')
  assert.equal(stopped.error, undefined)
  const data = stopped.data as {
    path: string
    frames: number
    durationMs: number
  }
  check(
    `stopRecording answers in under 30 s (${stopped.seconds.toFixed(1)} s)`,
    stopped.seconds < 30,
  )
  bounded(data.frames, data.durationMs / 1000)
  await plays(path.join(d.report('web'), data.path))

  await start('left-running')
  const count = await frames()
  bounded(count, (Date.now() - started) / 1000)
  const stop = await d.mason(['daemon', 'stop'])
  check(
    `mason daemon stop exits 0 within its 30 s (${stop.seconds.toFixed(1)} s)`,
    stop.code === 0 && stop.seconds < 30,
  )
  await plays(path.join(d.report('web'), 'recordings', 'left-running.mp4'))
  check(
    "no frames' directory is left",
    (await named(d.tmp, 'maestro-d-web-recording-')).length === 0,
  )
})

// --- the run -----------------------------------------------------------------

async function main(): Promise<void> {
  const ids = scenarios.map(([id]) => id)
  for (const id of only ?? [])
    if (!ids.includes(id))
      throw new Error(`--only ${id}: the scenarios are ${ids.join(', ')}`)
  await mkdir(scratch, { recursive: true })
  await makeVideo()
  pageURL = `http://127.0.0.1:${await listen('127.0.0.1')}/`
  runtime = await mkdtemp('/tmp/mason-fr-')
  say((await must(bin, ['--version'])).split('\n').slice(0, 2).join(','))
  say(`the browser: ${(await must(browserBin, ['--version'])).trim()}`)
  const results: Array<[string, string]> = []
  // An interrupted run ends its daemons too.
  const interrupted = async (): Promise<void> => {
    for (const d of running.splice(0)) await d.end()
    await rm(runtime, { recursive: true, force: true })
    process.exit(130)
  }
  process.once('SIGINT', () => void interrupted())
  process.once('SIGTERM', () => void interrupted())
  try {
    for (const [id, title, body] of scenarios) {
      if (only != null && !only.has(id)) continue
      console.log(`\n=== ${id} ${title}`)
      failures = []
      let blocked = ''
      try {
        await body()
      } catch (err) {
        if (err instanceof Blocked) blocked = err.message
        else failures.push(String(err instanceof Error ? err.message : err))
      }
      for (const d of running.splice(0)) await d.end()
      for (const f of failures) say(`${id} failed: ${f}`)
      if (blocked !== '') say(`${id} blocked: ${blocked}`)
      results.push([
        id,
        failures.length > 0 ? 'FAIL' : blocked !== '' ? 'BLOCKED' : 'PASS',
      ])
    }
  } finally {
    for (const d of running.splice(0)) await d.end()
    // Everything the daemons made outside MASON_SCRATCH, the profiles that
    // F3's kills left included.
    await rm(runtime, { recursive: true, force: true })
  }
  console.log('')
  for (const [id, result] of results) console.log(`${id} ${result}`)
  const has = (r: string): boolean => results.some(([, got]) => got === r)
  process.exit(has('FAIL') ? 1 : has('BLOCKED') ? 2 : 0)
}

await main()
