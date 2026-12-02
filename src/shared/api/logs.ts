// The log records Mason keeps for 30 days, as P7's "Interface for P8" states
// them. The same JSON travels on every hop: the engine's spool, the outbox's
// `data`, the link, the store and the API.

/** One device step: a command, a flow step, a flow, an install or a lease. */
export interface DeviceCommandRecord {
  /** `<spool id>:<seq>`, unique in the cluster. */
  id: string
  /** ISO 8601 UTC with milliseconds: when the step started. */
  at: string
  /** The owning node's mesh name at the time. */
  node: string
  /** The node the client entered, when not `node`. */
  entryNode?: string
  /** `<device>@<mesh name>`. */
  deviceId: string
  /** Empty when unknown. */
  deviceModel: string
  /** `android`, `ios`, `web`, `computer`, `cloud`, … */
  platform: string
  leaseId?: string
  /** `key:<id>` or `account:<id>`; the holder for engine-made lease records. */
  principal: string
  /** At most 64 characters. */
  clientLabel?: string
  /** An IP address, no port. */
  clientAddress?: string
  kind: 'command' | 'step' | 'flow' | 'install' | 'lease'
  name: string
  /**
   * The step's arguments. Typed text and script bodies are kept; only values
   * whose names mark them as secrets are `{redacted: N}`, the entries of env,
   * `--env` and `vars` included, whose other values are kept; a string over
   * 4,096 characters is cut. (P7 D1.) Arguments still over 64 KiB as JSON
   * are `{truncated: <bytes>}`. (P7 D9.)
   */
  argsRedacted: Record<string, unknown>
  result: 'ok' | 'failed' | 'unsure' | 'refused'
  /** The engine's error text, at most 1,000 characters, each secret-named variable's value as `[redacted]`. (P7 D2.) */
  error?: string
  durationMs: number
  flowId?: string
  /** AI checks only. */
  costUsd?: number
  /** Records the engine's spool dropped before this one. */
  spoolDropped?: number
}

/** One SSH session through the master's relay. */
export interface SshSessionRecord {
  /** The relay's session id. */
  id: string
  /** The master's mesh name. */
  node: string
  /** `key:<id>` or `stage:<run>/<stage>`. */
  principal: string
  /** The test machine id. */
  machine: string
  transport: 'websocket' | 'host' | 'stage' | 'local'
  address?: string
  /** ISO 8601. */
  start: string
  /** Absent while the session is open. */
  end?: string
  /** `client`, `machine`, `revoked` or `error`. */
  endReason?: string
  bytesIn: number
  bytesOut: number
  forwards: Array<{ host: string; port: number; bytes: number }>
}

/** One line of a node's masond or engine log. */
export interface SystemLogLine {
  /** `<node>:<source>:<offset or counter>`. */
  id: string
  at: string
  node: string
  role: 'master' | 'worker' | 'host'
  source: 'masond' | 'engine'
  level?: 'debug' | 'info' | 'warn' | 'error'
  text: string
}
