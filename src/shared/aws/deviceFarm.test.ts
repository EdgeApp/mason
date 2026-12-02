import assert from 'node:assert/strict'
import { after, before, describe, it } from 'mocha'
import { FakeDeviceFarm, fakeProjectArn } from '../../test/fakeDeviceFarm.js'
import {
  DEVICE_FARM_ENDPOINT,
  DeviceFarmError,
  deviceFarmCall,
  redactKey,
} from './deviceFarm.js'

// AWS's documented example key, never a real one.
const ID = 'AKIAIOSFODNN7EXAMPLE'
const SECRET = 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY'
const TOKEN = 'FwoGZXIvYXdzEXAMPLETOKEN'

describe('Device Farm calls (src/shared/aws)', function () {
  const fake = new FakeDeviceFarm({
    accessKeyId: ID,
    secretAccessKey: SECRET,
    projects: ['mason'],
    trialMinutes: { total: 1000, remaining: 250 },
  })
  const credentials = { accessKeyId: ID, secretAccessKey: SECRET }
  const call = async (
    target: string,
    body: Record<string, unknown> = {},
    key = credentials,
  ): Promise<Record<string, unknown>> =>
    await deviceFarmCall(key, target, body, { endpoint: fake.endpoint })
  const refusal = async (
    promise: Promise<unknown>,
  ): Promise<DeviceFarmError> => {
    const error = await promise.then(
      () => assert.fail('the call succeeded'),
      (reason: unknown) => reason,
    )
    assert(error instanceof DeviceFarmError, String(error))
    return error
  }

  before(async () => {
    await fake.start()
  })
  after(async () => {
    await fake.close()
  })

  it('signs each call for devicefarm in us-west-2, and the fake verifies the signature', async () => {
    const settings = (await call('GetAccountSettings')).accountSettings as {
      trialMinutes: unknown
    }
    assert.deepEqual(settings.trialMinutes, { total: 1000, remaining: 250 })
    assert.deepEqual(await call('GetProject', { arn: fakeProjectArn(1) }), {
      project: { name: 'mason', arn: fakeProjectArn(1) },
    })
    assert.deepEqual(
      fake.calls.map((one) => [one.target, one.accessKeyId]),
      [
        ['GetAccountSettings', ID],
        ['GetProject', ID],
      ],
    )
    assert.equal(
      DEVICE_FARM_ENDPOINT,
      'https://devicefarm.us-west-2.amazonaws.com/',
    )
  })

  it('sends the request Device Farm expects: awsJson 1.1, its target, the signed headers', async () => {
    let seen: { url: string; headers: Headers; body: string } | undefined
    const answer = await deviceFarmCall(
      { ...credentials, sessionToken: TOKEN },
      'ListProjects',
      { nextToken: 'n' },
      {
        fetch: (async (url: string | URL, init?: RequestInit) => {
          seen = {
            url: String(url),
            headers: new Headers(init?.headers),
            body: String(init?.body),
          }
          return new Response('')
        }) as typeof fetch,
        now: () => new Date('2026-12-01T00:00:00Z'),
      },
    )
    assert.deepEqual(answer, {})
    assert.equal(seen!.url, DEVICE_FARM_ENDPOINT)
    assert.equal(seen!.body, '{"nextToken":"n"}')
    assert.equal(
      seen!.headers.get('content-type'),
      'application/x-amz-json-1.1',
    )
    assert.equal(
      seen!.headers.get('x-amz-target'),
      'DeviceFarm_20150623.ListProjects',
    )
    assert.equal(seen!.headers.get('x-amz-security-token'), TOKEN)
    assert.match(
      seen!.headers.get('authorization')!,
      /^AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE\/20261201\/us-west-2\/devicefarm\/aws4_request, SignedHeaders=content-type;host;x-amz-content-sha256;x-amz-date;x-amz-security-token;x-amz-target, Signature=[0-9a-f]{64}$/,
    )
  })

  it('a session token is signed, and the fake accepts it only when it is the one it expects', async () => {
    const withToken = new FakeDeviceFarm({
      accessKeyId: ID,
      secretAccessKey: SECRET,
      sessionToken: TOKEN,
    })
    await withToken.start()
    try {
      const answer = await deviceFarmCall(
        { ...credentials, sessionToken: TOKEN },
        'ListProjects',
        {},
        { endpoint: withToken.endpoint },
      )
      assert.deepEqual(answer, { projects: [] })
      const missing = await refusal(
        deviceFarmCall(
          credentials,
          'ListProjects',
          {},
          {
            endpoint: withToken.endpoint,
          },
        ),
      )
      assert.equal(missing.kind, 'auth')
    } finally {
      await withToken.close()
    }
  })

  it('a wrong secret or key id is auth, an unknown ARN not-found, a throttle throttled, and no error names the key', async () => {
    const wrongSecret = await refusal(
      call(
        'GetAccountSettings',
        {},
        { ...credentials, secretAccessKey: 'x'.repeat(40) },
      ),
    )
    assert.equal(wrongSecret.kind, 'auth')
    assert.equal(wrongSecret.code, 'InvalidSignatureException')
    assert.equal(wrongSecret.status, 400)
    const other = 'AKIAEXAMPLEOTHERKEY0'
    const wrongId = await refusal(
      call('GetAccountSettings', {}, { ...credentials, accessKeyId: other }),
    )
    assert.equal(wrongId.kind, 'auth')
    assert.equal(wrongId.code, 'UnrecognizedClientException')
    for (const error of [wrongSecret, wrongId]) {
      assert(!error.message.includes(ID), error.message)
      assert(!error.message.includes(other), error.message)
      assert(error.message.includes('[redacted]'), error.message)
    }
    const unknown = await refusal(
      call('GetProject', { arn: fakeProjectArn(9) }),
    )
    assert.equal(unknown.kind, 'not-found')
    assert.equal(unknown.code, 'NotFoundException')
    fake.failNext('ListProjects', 400, 'ThrottlingException', 'Rate exceeded')
    const throttled = await refusal(call('ListProjects'))
    assert.equal(throttled.kind, 'throttled')
    assert.equal(
      throttled.message,
      'Device Farm ListProjects: ThrottlingException: Rate exceeded',
    )
    fake.failNext('ListProjects', 500, 'ServiceUnavailableException')
    const down = await refusal(call('ListProjects'))
    assert.equal(down.kind, 'other')
    assert.equal(down.status, 500)
    const unknownOperation = await refusal(call('ScheduleRun'))
    assert.equal(unknownOperation.code, 'UnknownOperationException')
  })

  it('reads the code from the body when the header is missing, and survives a body that is not JSON', async () => {
    const answering = (
      status: number,
      body: string,
      headers: Record<string, string> = {},
    ): typeof fetch =>
      (async () => new Response(body, { status, headers })) as typeof fetch
    const failing = async (fetcher: typeof fetch): Promise<DeviceFarmError> =>
      await refusal(
        deviceFarmCall(
          credentials,
          'GetAccountSettings',
          {},
          { fetch: fetcher },
        ),
      )
    const typed = await failing(
      answering(
        400,
        JSON.stringify({
          __type: 'com.amazonaws.devicefarm#LimitExceededException',
          Message: `too many for ${ID}`,
        }),
      ),
    )
    assert.equal(typed.code, 'LimitExceededException')
    assert.equal(typed.kind, 'other')
    assert.equal(
      typed.message,
      'Device Farm GetAccountSettings: LimitExceededException: too many for [redacted]',
    )
    const header = await failing(
      answering(400, '{}', {
        'x-amzn-errortype':
          'AccessDeniedException:http://internal.amazon.com/coral/',
      }),
    )
    assert.equal(header.code, 'AccessDeniedException')
    assert.equal(header.kind, 'auth')
    const page = await failing(answering(502, '<h1>Bad gateway</h1>'))
    assert.equal(page.code, 'HTTP 502')
    assert.equal(page.kind, 'other')
    assert.equal(page.message, 'Device Farm GetAccountSettings: HTTP 502')
    assert.equal((await failing(answering(403, ''))).kind, 'auth')
    assert.equal((await failing(answering(404, ''))).kind, 'not-found')
    assert.equal((await failing(answering(429, ''))).kind, 'throttled')
    assert.equal(
      (await failing(answering(400, JSON.stringify({ code: 'Odd' })))).code,
      'Odd',
    )
    // An answer that is JSON but not an object reads as empty.
    assert.deepEqual(
      await deviceFarmCall(
        credentials,
        'ListProjects',
        {},
        {
          fetch: answering(200, '[1]'),
        },
      ),
      {},
    )
  })

  it('redactKey takes out the key id, the secret and the session token', () => {
    assert.equal(
      redactKey(`${ID} ${SECRET} ${TOKEN} ok`, {
        ...credentials,
        sessionToken: TOKEN,
      }),
      '[redacted] [redacted] [redacted] ok',
    )
    assert.equal(
      redactKey('nothing', { accessKeyId: '', secretAccessKey: '' }),
      'nothing',
    )
  })
})
