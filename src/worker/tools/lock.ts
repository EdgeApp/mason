import path from 'node:path'

/**
 * One install at a time per tools directory, across everything in this
 * masond that installs into it: a worker's `tools.install` and its node's
 * platform-tools install share `<data>/worker/tools` on a co-worker and
 * `<data>/tools` on a worker, and both run in masond's one process.
 */
const tails = new Map<string, Promise<void>>()

/** Waits for the tools directory's earlier installs, then holds it until the answer is called. */
export async function lockToolsDir(toolsDir: string): Promise<() => void> {
  const key = path.resolve(toolsDir)
  const previous = tails.get(key) ?? Promise.resolve()
  let release!: () => void
  const held = new Promise<void>((resolve) => {
    release = resolve
  })
  const tail = previous.then(async () => await held)
  tails.set(key, tail)
  await previous
  return (): void => {
    release()
    if (tails.get(key) === tail) tails.delete(key)
  }
}

/** Runs `task` while it holds the tools directory. */
export async function withToolsDir<T>(
  toolsDir: string,
  task: () => Promise<T>,
): Promise<T> {
  const release = await lockToolsDir(toolsDir)
  try {
    return await task()
  } finally {
    release()
  }
}
