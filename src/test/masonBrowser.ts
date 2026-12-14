// Mason's JavaScript client (`Mason` from @edge.app/mason-cli) for the
// browser suites: browser.test.ts, uiAcceptance.test.ts, screens.test.ts,
// web/theme/bridge.test.ts and safari.test.ts. They drive Chrome (and iOS
// Safari on a simulator) through a local Mason daemon, named by
// MASON_DAEMON, with the client loaded from MASON_CLIENT_ROOT and, when
// given, the daemon's binary from MASON_BIN.
import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'

/** A node of a device's view hierarchy. */
export interface MasonNode {
  type?: string
  text?: string
  bounds?: { x: number; y: number; width: number; height: number }
  children?: MasonNode[]
}

/** The part of Mason's device handle the suites use. */
export interface MasonDevice {
  command: (name: string, value?: unknown) => Promise<unknown>
  screenshot: () => Promise<Buffer>
  hierarchy: () => Promise<MasonNode>
}

/** The part of Mason's daemon handle the suites use. */
export interface MasonDaemon {
  attach: (options: object) => Promise<MasonDevice>
  detach: (id: string) => Promise<void>
  shutdown: (options?: object) => Promise<void>
}

interface MasonClient {
  Mason: { connect: (options: object) => Promise<MasonDaemon> }
}

/**
 * The client's entry under `root`: the built npm/mason-cli package itself,
 * or a Mason checkout holding it.
 */
export function masonClientEntry(root: string): string {
  const entry = [
    path.join(root, 'dist/cjs/index.js'),
    path.join(root, 'npm/mason-cli/dist/cjs/index.js'),
  ].find((file) => existsSync(file))
  if (entry == null) throw new Error(`No Mason client under ${root}`)
  return entry
}

/**
 * Connects to the local Mason daemon `name` (started when it is not
 * running) through the client under `root`, with `bin` as its binary.
 */
export async function connectMason(options: {
  root: string
  name: string
  bin?: string
}): Promise<MasonDaemon> {
  const require = createRequire(import.meta.url)
  const { Mason } = require(masonClientEntry(options.root)) as MasonClient
  return await Mason.connect({
    name: options.name,
    ...(options.bin ? { bin: options.bin } : {}),
  })
}
