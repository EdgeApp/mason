import type {
  ErrorBody,
  ErrorCode,
  StepResult,
  StepsResult,
} from '@edge.app/mason-types/testing'

/** CLI exit code for each failure class (mirrors pkg/daemon Code.ExitCode). */
export const EXIT_CODES: Record<ErrorCode, number> = {
  COMMAND_FAILED: 1,
  USAGE: 2,
  DEVICE_NOT_ATTACHED: 2,
  FORBIDDEN: 2,
  UNSUPPORTED: 2,
  CAPABILITY_UNAVAILABLE: 2,
  DAEMON_UNAVAILABLE: 3,
  PEER_UNAVAILABLE: 3,
  NO_FORWARD_PORT: 3,
  // Only this client raises it: no part of the daemon answers it.
  DOWNLOAD_STALLED: 3,
  DEVICE_ERROR: 4,
  DEVICE_NOT_FOUND: 4,
  INTERNAL: 4,
  CAPTURE_UNAVAILABLE: 4,
  BUSY: 5,
  DEVICE_EXTERNAL: 5,
  DEVICE_IN_USE: 5,
  HUB_RUNNING: 2,
  HUB_NAME_TAKEN: 5,
  HUB_VERSION: 5,
  LEASE_REQUIRED: 5,
  LEASE_EXPIRED: 5,
  LEASE_NOT_STARTED: 5,
  FORWARD_LIMIT: 5,
  // The master ended the request's holder session.
  HOLDER_ENDED: 5,
  INTERRUPTED: 130,
}

/** HTTP status for each failure class (mirrors Code.HTTPStatus). */
export const HTTP_STATUS: Record<ErrorCode, number> = {
  COMMAND_FAILED: 422,
  USAGE: 400,
  DAEMON_UNAVAILABLE: 503,
  PEER_UNAVAILABLE: 503,
  CAPTURE_UNAVAILABLE: 503,
  NO_FORWARD_PORT: 503,
  // Only this client raises it: no part of the daemon answers it.
  DOWNLOAD_STALLED: 504,
  DEVICE_ERROR: 502,
  FORBIDDEN: 403,
  BUSY: 409,
  DEVICE_EXTERNAL: 409,
  DEVICE_IN_USE: 409,
  HUB_RUNNING: 409,
  HUB_NAME_TAKEN: 409,
  HUB_VERSION: 409,
  LEASE_REQUIRED: 409,
  LEASE_EXPIRED: 409,
  LEASE_NOT_STARTED: 409,
  FORWARD_LIMIT: 409,
  // The master ended the request's holder session.
  HOLDER_ENDED: 410,
  DEVICE_NOT_FOUND: 404,
  DEVICE_NOT_ATTACHED: 404,
  INTERRUPTED: 499,
  INTERNAL: 500,
  UNSUPPORTED: 501,
  CAPABILITY_UNAVAILABLE: 501,
}

/**
 * The response header that repeats an error envelope's code, so a failure
 * without a body (a HEAD's: LEASE_REQUIRED, LEASE_EXPIRED and BUSY are all
 * 409) can be told apart.
 */
export const ERROR_CODE_HEADER = 'X-Maestro-Error-Code'

/** The code a response's ERROR_CODE_HEADER names, when it is one this library knows. */
export function codeFromHeaders(
  headers: Record<string, string | string[] | undefined>,
): ErrorCode | undefined {
  const v = headers[ERROR_CODE_HEADER.toLowerCase()]
  return knownCode(Array.isArray(v) ? v[0] : v)
}

/** `code` when it is one this library knows. */
function knownCode(code: unknown): ErrorCode | undefined {
  return typeof code === 'string' &&
    Object.prototype.hasOwnProperty.call(EXIT_CODES, code)
    ? (code as ErrorCode)
    : undefined
}

/**
 * The failure class for an HTTP status whose body carries none (mirrors
 * CodeFromHTTPStatus): a proxy's error page, a 401 from the token check.
 */
export function codeFromStatus(status: number): ErrorCode {
  switch (status) {
    case 422:
      return 'COMMAND_FAILED'
    case 400:
    case 401:
      return 'USAGE'
    case 403:
      return 'FORBIDDEN'
    case 503:
      return 'DAEMON_UNAVAILABLE'
    case 502:
      return 'DEVICE_ERROR'
    case 409:
      return 'BUSY'
    case 404:
      return 'DEVICE_NOT_FOUND'
    case 501:
      return 'UNSUPPORTED'
    default:
      return 'INTERNAL'
  }
}

/**
 * The one error type the library rejects with. `code` is the failure class,
 * `exitCode`/`httpStatus` are what the CLI and REST API report for it, and
 * `result` is the step result when a command ran and failed (artifacts,
 * sub-steps, report directory).
 */
export class MasonError extends Error {
  readonly code: ErrorCode
  readonly exitCode: number
  readonly httpStatus: number
  readonly step?: string
  readonly details?: Record<string, unknown>
  /** The failed command's result, when the daemon produced one. */
  readonly result?: StepResult | StepsResult
  /** The daemon's message without the step/code decoration of `message`. */
  readonly reason: string

  constructor(
    body: ErrorBody,
    options: {
      cause?: unknown
      result?: StepResult | StepsResult
      /** The status actually answered, when it is not the code's own. */
      httpStatus?: number
    } = {},
  ) {
    super(
      body.step
        ? `${body.step}: ${body.message} (${body.code})`
        : `${body.message} (${body.code})`,
      {
        cause: options.cause,
      },
    )
    this.name = 'MasonError'
    this.reason = body.message
    this.code = body.code
    this.exitCode = EXIT_CODES[body.code] ?? 4
    this.httpStatus = options.httpStatus ?? HTTP_STATUS[body.code] ?? 500
    if (body.step !== undefined) this.step = body.step
    if (body.details !== undefined) this.details = body.details
    if (options.result !== undefined) this.result = options.result
  }

  /** Build an error from a code and message. */
  static of(
    code: ErrorCode,
    message: string,
    options: { cause?: unknown; details?: Record<string, unknown> } = {},
  ): MasonError {
    const body: ErrorBody = { code, message }
    if (options.details !== undefined) body.details = options.details
    return new MasonError(body, { cause: options.cause })
  }

  /**
   * Decode a failure response body, falling back on the code in the
   * response's ERROR_CODE_HEADER (`headerCode`), then on the HTTP status.
   */
  static fromResponse(
    status: number,
    body: string,
    result?: StepResult | StepsResult,
    headerCode?: ErrorCode,
  ): MasonError {
    try {
      const parsed = JSON.parse(body) as { error?: ErrorBody }
      if (parsed && parsed.error && parsed.error.code) {
        return new MasonError(parsed.error, { result })
      }
    } catch {
      // not JSON
    }
    return MasonError.of(
      headerCode ?? codeFromStatus(status),
      statusMessage(status, body),
    )
  }

  /**
   * Decode a failure the master answered: its own `{error: "<message>"}`,
   * whose code is its `code` field when this library knows that, else
   * follows the status, and whose other fields are the details; or a coded
   * envelope (`{error: {code, message}}`), which keeps its code, message and
   * details. `httpStatus` is the status answered, so a 401 stays 401. Below
   * 400 the body is no refusal and is never quoted: it can be a build's
   * bytes, or name the URL a redirect leads to.
   */
  static fromMaster(
    status: number,
    body: string,
    headerCode?: ErrorCode,
  ): MasonError {
    if (status < 400) body = ''
    let error: unknown
    let others: Record<string, unknown> = {}
    try {
      const parsed = JSON.parse(body) as Record<string, unknown> | null
      ;({ error, ...others } = parsed ?? {})
    } catch {
      // not JSON
    }
    const coded = error as ErrorBody | null | undefined
    if (typeof coded?.code === 'string') {
      return new MasonError(
        { ...coded, message: coded.message ?? `HTTP ${status}` },
        { httpStatus: status },
      )
    }
    // A gateway's answer, or the master's own when a peer did not answer it.
    const unavailable = status === 502 || status === 503 || status === 504
    const named = typeof error === 'string' && error !== ''
    const decoded: ErrorBody = {
      code:
        headerCode ??
        knownCode(others.code) ??
        (unavailable ? 'DAEMON_UNAVAILABLE' : codeFromStatus(status)),
      message: named ? (error as string) : statusMessage(status, body),
    }
    if (named && Object.keys(others).length > 0) decoded.details = others
    return new MasonError(decoded, { httpStatus: status })
  }

  /** The same shape the CLI prints and the REST API returns. */
  toJSON(): { ok: false; exitCode: number; error: ErrorBody } {
    const error: ErrorBody = { code: this.code, message: this.reason }
    if (this.step !== undefined) error.step = this.step
    if (this.details !== undefined) error.details = this.details
    return { ok: false, exitCode: this.exitCode, error }
  }
}

/** `HTTP <status>: ` and the first 200 characters of a body that is no envelope. */
function statusMessage(status: number, body: string): string {
  let msg = body.trim()
  if (msg === '') msg = `HTTP ${status}`
  if (msg.length > 200) msg = msg.slice(0, 200) + '…'
  return `HTTP ${status}: ${msg}`
}

/** True when `err` is a MasonError with the given code. */
export function isMasonError(
  err: unknown,
  code?: ErrorCode,
): err is MasonError {
  return err instanceof MasonError && (code === undefined || err.code === code)
}
