import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'

/** What one of an agent's commands wrote, and its exit code. */
export interface AgentAnswer {
  stdout: string
  stderr: string
  code: number
}

const PROGRAM = fileURLToPath(import.meta.url)

/**
 * An agent as its harness runs one: a process of its own that runs each
 * command in a fresh `sh -c`, so `mason session start` watches this process
 * and not the test. A test kills it with `kill`, as a crash would.
 */
export class HolderAgent {
  private readonly waiting: Array<{
    resolve: (answer: AgentAnswer) => void
    reject: (error: Error) => void
  }> = []
  private readonly closed: Promise<void>

  private constructor(private readonly child: ChildProcess) {
    createInterface({ input: child.stdout! }).on('line', (line) => {
      this.waiting.shift()?.resolve(JSON.parse(line) as AgentAnswer)
    })
    // A write to an agent already killed fails; its `run` rejects on close.
    child.stdin!.on('error', () => undefined)
    this.closed = new Promise((resolve) => {
      child.once('close', () => {
        for (const { reject } of this.waiting.splice(0))
          reject(new Error('The agent ended before its command did'))
        resolve()
      })
    })
  }

  static start(env: NodeJS.ProcessEnv): HolderAgent {
    return new HolderAgent(
      spawn(process.execPath, [PROGRAM], {
        env,
        stdio: ['pipe', 'pipe', 'inherit'],
      }),
    )
  }

  get pid(): number {
    return this.child.pid!
  }

  /** Runs one command line; commands run one after another. */
  async run(command: string): Promise<AgentAnswer> {
    if (this.child.exitCode != null || this.child.signalCode != null)
      throw new Error('The agent has ended')
    return await new Promise((resolve, reject) => {
      this.waiting.push({ resolve, reject })
      this.child.stdin!.write(`${JSON.stringify(command)}\n`)
    })
  }

  /** `kill -9`: the agent gets no chance to end anything. */
  async kill(): Promise<void> {
    this.child.kill('SIGKILL')
    await this.closed
  }

  /** Lets the agent finish its commands and exit. */
  async end(): Promise<void> {
    this.child.stdin!.end()
    await this.closed
  }
}

/** The agent process: each line of stdin is a command, each line of stdout its answer. */
async function serve(): Promise<void> {
  for await (const line of createInterface({ input: process.stdin })) {
    const ran = spawnSync('sh', ['-c', JSON.parse(line) as string], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const answer: AgentAnswer = {
      stdout: ran.stdout,
      stderr: ran.stderr,
      code: ran.status ?? -1,
    }
    process.stdout.write(`${JSON.stringify(answer)}\n`)
  }
}

if (process.argv[1] === PROGRAM) await serve()
