import { spawn as spawnChild } from 'node:child_process'
import { closeSync, existsSync, openSync } from 'node:fs'
import { baseEnvironment } from '../builder/config.js'
import type { SystemRun } from '../worker/system/index.js'
import { SOFTNET_DIR, softnetReady } from './softnet.js'

/** A VM as `tart list --format json` lists it. */
export interface TartListEntry {
  Name: string
  Source: string
  State: string
  Running?: boolean
  Disk?: number
  Size?: number
}

/** A VM's configuration as `tart get --format json` reports it. */
export interface TartVmConfig {
  CPU: number
  /** MiB. */
  Memory: number
  /** GB. */
  Disk: number
  OS: 'linux' | 'darwin'
  State: string
  Running?: boolean
}

/** A failed `tart` command: its exit code and what it printed. */
export class TartError extends Error {
  constructor(
    message: string,
    readonly code: number,
    readonly output: string,
  ) {
    super(message)
  }
}

/** Starts `tart run` apart from the worker, its output going to a file; answers its process id. */
export type SpawnDetached = (
  file: string,
  args: string[],
  options: { env: NodeJS.ProcessEnv; log: string },
) => number | undefined

const spawnDetached: SpawnDetached = (file, args, options) => {
  const out = openSync(options.log, 'a', 0o600)
  try {
    const child = spawnChild(file, args, {
      env: options.env,
      detached: true,
      stdio: ['ignore', out, out],
    })
    child.unref()
    return child.pid
  } finally {
    closeSync(out)
  }
}

/** Where Homebrew puts `tart`, then the path. */
export function tartProgram(
  candidates = ['/opt/homebrew/bin/tart', '/usr/local/bin/tart'],
): string {
  return candidates.find((file) => existsSync(file)) ?? 'tart'
}

/**
 * The VNC server `tart run --vnc-experimental` prints:
 * `VNC server is running at vnc://:<password>@127.0.0.1:<port>`.
 */
export function parseVnc(
  log: string,
): { port: number; password: string } | undefined {
  const match = [
    ...log.matchAll(/vnc:\/\/:([^@\s]*)@(?:127\.0\.0\.1|localhost):(\d+)/g),
  ].at(-1)
  if (match == null) return undefined
  return { port: Number(match[2]), password: decodeURIComponent(match[1]!) }
}

/** Whether a failure is the registry's own (a 5xx), worth a retry. */
const registryFailure = (output: string): boolean =>
  /\b5\d\d\b|Service Unavailable|Bad Gateway|Gateway Timeout|Internal Server Error/i.test(
    output,
  )

export interface TartOptions {
  /** Runs `tart`; the real program by default. */
  run: SystemRun
  /** The `tart` program; Homebrew's by default. */
  program?: () => string
  spawn?: SpawnDetached
  /** Waits between pull attempts (backoff × attempt). */
  sleep?: (ms: number) => Promise<void>
  /** The helper's softnet directory; tests give their own. */
  softnetDir?: string
  /** Whether the helper's softnet is in place; tests answer. */
  softnet?: () => boolean
  pullBackoffMs?: number
}

/**
 * The `tart` command line. Every call carries `TART_NO_AUTO_PRUNE=1`, so a
 * clone or pull on a full disk never evicts cached base images or another
 * pool's snapshot, and finds the helper's softnet before any other.
 */
export class TartCli {
  constructor(private readonly options: TartOptions) {}

  private get program(): string {
    return (this.options.program ?? ((): string => tartProgram()))()
  }

  env(): NodeJS.ProcessEnv {
    const base = baseEnvironment()
    return {
      ...base,
      PATH: [this.options.softnetDir ?? SOFTNET_DIR, base.PATH]
        .filter((part) => part != null && part !== '')
        .join(':'),
      TART_NO_AUTO_PRUNE: '1',
    }
  }

  /** Whether the helper's softnet is in place: without it, no VM runs. */
  softnet(): boolean {
    return (
      this.options.softnet ??
      ((): boolean => softnetReady(this.options.softnetDir ?? SOFTNET_DIR))
    )()
  }

  private async tart(
    args: string[],
    timeoutMs = 10 * 60_000,
    signal?: AbortSignal,
  ): Promise<string> {
    const result = await this.options.run(this.program, args, {
      env: this.env() as Record<string, string>,
      timeoutMs,
      ...(signal == null ? {} : { signal }),
    })
    if (result.code !== 0) {
      const output = `${result.stderr}\n${result.stdout}`.trim()
      throw new TartError(
        `tart ${args[0]!} failed (${result.code}): ${output.split('\n').at(-1) ?? ''}`,
        result.code,
        output,
      )
    }
    return result.stdout
  }

  /** Tart's version, or undefined when it is not installed. */
  async version(): Promise<string | undefined> {
    try {
      return (await this.tart(['--version'], 15_000)).trim() || undefined
    } catch {
      return undefined
    }
  }

  async list(): Promise<TartListEntry[]> {
    return JSON.parse(
      await this.tart(['list', '--format', 'json']),
    ) as TartListEntry[]
  }

  /** Images pulled from registries. */
  async pulled(): Promise<TartListEntry[]> {
    return JSON.parse(
      await this.tart(['list', '--source', 'oci', '--format', 'json']),
    ) as TartListEntry[]
  }

  async get(name: string): Promise<TartVmConfig> {
    return JSON.parse(
      await this.tart(['get', name, '--format', 'json']),
    ) as TartVmConfig
  }

  /** Pulls an image; a registry 5xx is retried twice more, with backoff. */
  async pull(ref: string, attempts = 3): Promise<void> {
    const sleep =
      this.options.sleep ??
      (async (ms: number): Promise<void> => {
        await new Promise((resolve) => setTimeout(resolve, ms))
      })
    for (let attempt = 1; ; attempt++) {
      try {
        await this.tart(['pull', ref], 6 * 60 * 60_000)
        return
      } catch (error) {
        if (
          attempt >= attempts ||
          !(error instanceof TartError) ||
          !registryFailure(error.output)
        )
          throw error
        await sleep((this.options.pullBackoffMs ?? 30_000) * attempt)
      }
    }
  }

  async clone(source: string, name: string): Promise<void> {
    await this.tart(['clone', source, name], 60 * 60_000)
  }

  /** CPUs, memory and disk; always a new MAC address, and a new serial number on macOS. */
  async set(
    name: string,
    spec: { cpus: number; memoryMb: number; diskGb?: number; macos: boolean },
  ): Promise<void> {
    await this.tart([
      'set',
      name,
      '--cpu',
      String(spec.cpus),
      '--memory',
      String(spec.memoryMb),
      ...(spec.diskGb == null ? [] : ['--disk-size', String(spec.diskGb)]),
      '--random-mac',
      ...(spec.macos ? ['--random-serial'] : []),
    ])
  }

  /**
   * Starts a VM headless with its VNC server, apart from the worker; its
   * output goes to `log`. Softnet keeps it from every other VM: on Tart's
   * shared network, VMs reach each other.
   */
  run(name: string, log: string): number | undefined {
    return (this.options.spawn ?? spawnDetached)(
      this.program,
      ['run', name, '--no-graphics', '--vnc-experimental', '--net-softnet'],
      { env: this.env(), log },
    )
  }

  /** A VM's address, waiting for it to have one; an abort ends the wait. */
  async ip(
    name: string,
    waitSeconds = 120,
    signal?: AbortSignal,
  ): Promise<string> {
    return (
      await this.tart(
        ['ip', name, '--wait', String(waitSeconds)],
        (waitSeconds + 15) * 1000,
        signal,
      )
    ).trim()
  }

  /** Renames a stopped local VM. */
  async rename(name: string, to: string): Promise<void> {
    await this.tart(['rename', name, to])
  }

  async stop(name: string): Promise<void> {
    await this.tart(['stop', name], 3 * 60_000)
  }

  async delete(name: string): Promise<void> {
    await this.tart(['delete', name], 10 * 60_000)
  }
}
