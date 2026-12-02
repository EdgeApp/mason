import { createHash, timingSafeEqual } from 'node:crypto'
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http'
import type { AddressInfo } from 'node:net'
import { DEVICE_FARM_TARGET } from '../shared/aws/deviceFarm.js'
import { signV4 } from '../shared/aws/sigv4.js'

/** The key and account the fake Device Farm accepts. */
export interface FakeDeviceFarmOptions {
  accessKeyId: string
  secretAccessKey: string
  /** When set, a call must carry this session token. */
  sessionToken?: string
  /** Projects that exist; more are made with `addProject`. */
  projects?: string[]
  /** The account's free trial, or none. */
  trialMinutes?: { total: number; remaining: number }
  /** ListProjects answers this many projects a page. */
  pageSize?: number
}

/** One call the fake received, with the key id it was signed with. */
export interface FakeDeviceFarmCall {
  target: string
  accessKeyId: string
  body: Record<string, unknown>
}

const authPattern =
  /^AWS4-HMAC-SHA256 Credential=([^/,]+)\/(\d{8})\/([^/,]+)\/devicefarm\/aws4_request, ?SignedHeaders=([a-z0-9;-]+), ?Signature=([0-9a-f]{64})$/

function header(value: string | string[] | undefined): string {
  return (Array.isArray(value) ? value.join(',') : value) ?? ''
}

function parseAmzDate(value: string): Date | undefined {
  const match = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(value)
  if (match == null) return undefined
  const [, y, mo, d, h, mi, s] = match.map(Number) as number[]
  return new Date(Date.UTC(y!, mo! - 1, d, h, mi, s))
}

/** A project's ARN in the fake's made-up account. */
export function fakeProjectArn(n: number): string {
  return `arn:aws:devicefarm:us-west-2:111122223333:project:00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
}

/**
 * AWS Device Farm's API on 127.0.0.1, as far as Mason's master calls it:
 * GetAccountSettings, ListProjects (paged) and GetProject. Every call's
 * SigV4 signature is verified with the shared signer, as fakeS3.ts does for
 * S3, so a wrong secret is refused as Device Farm refuses it.
 */
export class FakeDeviceFarm {
  endpoint = ''
  readonly calls: FakeDeviceFarmCall[] = []
  private readonly projects: Array<{ name: string; arn: string }> = []
  private readonly failures = new Map<
    string,
    { status: number; code: string; message: string }
  >()
  private server: Server | undefined

  constructor(private readonly options: FakeDeviceFarmOptions) {
    for (const name of options.projects ?? []) this.addProject(name)
  }

  /** Makes a project and answers its ARN. */
  addProject(name: string): string {
    const arn = fakeProjectArn(this.projects.length + 1)
    this.projects.push({ name, arn })
    return arn
  }

  /** The next call of `target` fails with this AWS error. */
  failNext(target: string, status: number, code: string, message = code): void {
    this.failures.set(target, { status, code, message })
  }

  async start(port = 0): Promise<void> {
    const server = createServer((req, res): void => {
      this.handle(req, res).catch((): void => {
        if (!res.headersSent)
          this.error(res, 500, 'InternalServiceException', 'fake failed')
        else res.destroy()
      })
    })
    await new Promise<void>((resolve, reject): void => {
      server.once('error', reject)
      server.listen(port, '127.0.0.1', (): void => resolve())
    })
    this.server = server
    this.endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`
  }

  async close(): Promise<void> {
    const server = this.server
    if (server == null) return
    this.server = undefined
    server.closeAllConnections()
    await new Promise<void>((resolve): void => {
      server.close((): void => resolve())
    })
  }

  private error(
    res: ServerResponse,
    status: number,
    code: string,
    message: string,
  ): void {
    const body = JSON.stringify({ __type: code, message })
    res.writeHead(status, {
      'content-type': 'application/x-amz-json-1.1',
      'x-amzn-errortype': code,
      'content-length': Buffer.byteLength(body),
    })
    res.end(body)
  }

  private answer(res: ServerResponse, value: unknown): void {
    const body = JSON.stringify(value)
    res.writeHead(200, {
      'content-type': 'application/x-amz-json-1.1',
      'content-length': Buffer.byteLength(body),
    })
    res.end(body)
  }

  /** The call's key id when its signature verifies, else the refusal sent. */
  private verify(
    req: IncomingMessage,
    res: ServerResponse,
    raw: Buffer,
  ): string | undefined {
    const authorization = header(req.headers.authorization)
    const match = authPattern.exec(authorization)
    const amzDate = header(req.headers['x-amz-date'])
    const when = parseAmzDate(amzDate)
    if (match == null || when == null) {
      this.error(
        res,
        400,
        'MissingAuthenticationTokenException',
        'Missing Authentication Token',
      )
      return undefined
    }
    const [, accessKeyId, date, region, signedList] =
      match as unknown as string[]
    if (accessKeyId !== this.options.accessKeyId) {
      // Real AWS names the key it does not know; callers must redact it.
      this.error(
        res,
        400,
        'UnrecognizedClientException',
        `The security token included in the request is invalid (key ${accessKeyId})`,
      )
      return undefined
    }
    const token = header(req.headers['x-amz-security-token'])
    if ((this.options.sessionToken ?? '') !== token) {
      this.error(
        res,
        400,
        'UnrecognizedClientException',
        'The security token included in the request is invalid',
      )
      return undefined
    }
    const payloadHash = header(req.headers['x-amz-content-sha256'])
    const signedNames = signedList!.split(';')
    const headers: Record<string, string> = {}
    for (const name of signedNames)
      if (!['host', 'x-amz-date', 'x-amz-content-sha256'].includes(name))
        headers[name] = header(req.headers[name])
    delete headers['x-amz-security-token']
    const expected = signV4(
      {
        method: req.method ?? '',
        url: new URL(req.url ?? '/', `http://${header(req.headers.host)}`),
        headers,
        payloadHash,
      },
      {
        accessKeyId: this.options.accessKeyId,
        secretAccessKey: this.options.secretAccessKey,
        ...(token === '' ? {} : { sessionToken: token }),
        region: 'us-west-2',
        service: 'devicefarm',
      },
      when,
    ).Authorization!
    const given = Buffer.from(authorization)
    const wanted = Buffer.from(expected)
    if (
      date !== amzDate.slice(0, 8) ||
      region !== 'us-west-2' ||
      !signedNames.includes('x-amz-target') ||
      createHash('sha256').update(raw).digest('hex') !== payloadHash ||
      given.length !== wanted.length ||
      !timingSafeEqual(given, wanted)
    ) {
      this.error(
        res,
        400,
        'InvalidSignatureException',
        `The request signature we calculated does not match the signature you provided (Credential=${accessKeyId})`,
      )
      return undefined
    }
    return accessKeyId
  }

  private async handle(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk as Buffer)
    const raw = Buffer.concat(chunks)
    const target = header(req.headers['x-amz-target'])
    if (req.method !== 'POST' || !target.startsWith(DEVICE_FARM_TARGET)) {
      this.error(res, 400, 'UnknownOperationException', 'Unknown operation')
      return
    }
    const accessKeyId = this.verify(req, res, raw)
    if (accessKeyId == null) return
    const operation = target.slice(DEVICE_FARM_TARGET.length)
    const body = JSON.parse(raw.toString() || '{}') as Record<string, unknown>
    this.calls.push({ target: operation, accessKeyId, body })
    const failure = this.failures.get(operation)
    if (failure != null) {
      this.failures.delete(operation)
      this.error(res, failure.status, failure.code, failure.message)
      return
    }
    switch (operation) {
      case 'GetAccountSettings':
        this.answer(res, {
          accountSettings: {
            awsAccountNumber: '111122223333',
            ...(this.options.trialMinutes == null
              ? {}
              : { trialMinutes: this.options.trialMinutes }),
            unmeteredDevices: { ANDROID: 0, IOS: 0 },
            unmeteredRemoteAccessDevices: { ANDROID: 0, IOS: 0 },
            maxJobTimeoutMinutes: 150,
            defaultJobTimeoutMinutes: 150,
          },
        })
        return
      case 'ListProjects': {
        const size = this.options.pageSize ?? 100
        const start = Number(body.nextToken ?? 0)
        const page = this.projects.slice(start, start + size)
        const next = start + size
        this.answer(res, {
          projects: page,
          ...(next < this.projects.length ? { nextToken: String(next) } : {}),
        })
        return
      }
      case 'GetProject': {
        const project = this.projects.find((one) => one.arn === body.arn)
        if (project == null) {
          this.error(
            res,
            400,
            'NotFoundException',
            `No project with ARN ${String(body.arn)}`,
          )
          return
        }
        this.answer(res, { project })
        return
      }
    }
    this.error(res, 400, 'UnknownOperationException', `Unknown ${operation}`)
  }
}
