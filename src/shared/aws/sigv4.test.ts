import assert from 'node:assert/strict'
import { describe, it } from 'mocha'
import {
  canonicalQuery,
  canonicalUri,
  presignV4,
  sha256Hex,
  signV4,
  uriEncode,
} from './sigv4.js'

describe('AWS Signature V4 (src/shared/aws)', (): void => {
  it('U12.10 signV4 reproduces the AWS GET Object example', (): void => {
    // AWS docs, "Signature Calculations for the Authorization Header:
    // Transferring Payload in a Single Chunk", GET Object example.
    const headers = signV4(
      {
        method: 'GET',
        url: new URL('https://examplebucket.s3.amazonaws.com/test.txt'),
        headers: { Range: 'bytes=0-9' },
        payloadHash:
          'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
      },
      {
        accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
        secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
        region: 'us-east-1',
        service: 's3',
      },
      new Date('2013-05-24T00:00:00Z'),
    )
    assert.equal(
      headers.Authorization,
      'AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, SignedHeaders=host;range;x-amz-content-sha256;x-amz-date, Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41',
    )
    assert.equal(headers['x-amz-date'], '20130524T000000Z')
    assert.equal(
      headers['x-amz-content-sha256'],
      'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    )
  })

  it('presignV4 reproduces the AWS presigned URL example', (): void => {
    // AWS docs, "Authenticating Requests: Using Query Parameters", GET
    // Object example: test.txt for 86400 seconds.
    const url = new URL(
      presignV4(
        {
          method: 'GET',
          url: new URL('https://examplebucket.s3.amazonaws.com/test.txt'),
        },
        {
          accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
          secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
          region: 'us-east-1',
          service: 's3',
        },
        new Date('2013-05-24T00:00:00Z'),
        86400,
      ),
    )
    assert.equal(
      url.searchParams.get('X-Amz-Signature'),
      'aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404',
    )
    assert.equal(
      url.searchParams.get('X-Amz-Credential'),
      'AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request',
    )
    assert.equal(url.pathname, '/test.txt')
    for (const seconds of [0, 604801, 1.5])
      assert.throws(
        () =>
          presignV4(
            { method: 'GET', url: new URL('https://h/k') },
            {
              accessKeyId: 'a',
              secretAccessKey: 's',
              region: 'r',
              service: 's3',
            },
            new Date(0),
            seconds,
          ),
        /1 second to 7 days/,
      )
  })

  it('U12.10 signV4 canonicalises the query string and encoded path', (): void => {
    const sign = (url: string): string =>
      signV4(
        { method: 'get', url: new URL(url), headers: {}, payloadHash: 'x' },
        {
          accessKeyId: 'a',
          secretAccessKey: 's',
          region: 'r',
          service: 's3',
        },
        new Date(0),
      ).Authorization!
    // Parameter order does not change the signature; values do.
    assert.equal(
      sign('https://h/k?b=2&a=1&a=0'),
      sign('https://h/k?a=0&a=1&b=2'),
    )
    assert.notEqual(sign('https://h/k?a=1'), sign('https://h/k?a=2'))
    assert.equal(sign('https://h/a%20b'), sign('https://h/a b'))
    assert.equal(sign('https://h'), sign('https://h/'))
  })

  const example = {
    accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
    secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
    region: 'us-east-1',
    service: 's3',
  }
  const at = new Date('2013-05-24T00:00:00Z')
  const token = 'FQoGZXIvYXdzEXAMPLE//session+token=='

  it('signV4 signs a session token and returns it as x-amz-security-token', (): void => {
    const request = {
      method: 'GET',
      url: new URL('https://examplebucket.s3.amazonaws.com/test.txt'),
      headers: { Range: 'bytes=0-9' },
      payloadHash: sha256Hex(''),
    }
    const signed = signV4(request, { ...example, sessionToken: token }, at)
    assert.equal(signed['x-amz-security-token'], token)
    assert.match(
      signed.Authorization!,
      /SignedHeaders=host;range;x-amz-content-sha256;x-amz-date;x-amz-security-token,/,
    )
    // The same as signing the header by hand: the token is part of the
    // canonical request, not only sent beside it.
    const byHand = signV4(
      {
        ...request,
        headers: { ...request.headers, 'X-Amz-Security-Token': token },
      },
      example,
      at,
    )
    assert.equal(signed.Authorization, byHand.Authorization)
    const without = signV4(request, example, at)
    assert.equal(without['x-amz-security-token'], undefined)
    assert.notEqual(without.Authorization, signed.Authorization)
  })

  it('presignV4 puts a session token in the signed query as X-Amz-Security-Token', (): void => {
    const target = new URL('https://examplebucket.s3.amazonaws.com/test.txt')
    const signed = new URL(
      presignV4(
        { method: 'GET', url: target },
        { ...example, sessionToken: token },
        at,
        86400,
      ),
    )
    assert.equal(signed.searchParams.get('X-Amz-Security-Token'), token)
    const byHand = new URL(target.href)
    byHand.searchParams.set('X-Amz-Security-Token', token)
    assert.equal(
      signed.href,
      presignV4({ method: 'GET', url: byHand }, example, at, 86400),
    )
    const plain = new URL(
      presignV4({ method: 'GET', url: target }, example, at, 86400),
    )
    assert.equal(plain.searchParams.get('X-Amz-Security-Token'), null)
    assert.notEqual(
      plain.searchParams.get('X-Amz-Signature'),
      signed.searchParams.get('X-Amz-Signature'),
    )
  })

  it('encodes per RFC 3986 and canonicalises paths and queries', (): void => {
    assert.equal(uriEncode("a b!'()*~"), 'a%20b%21%27%28%29%2A~')
    assert.equal(canonicalUri(new URL('https://h')), '/')
    assert.equal(
      canonicalUri(new URL('https://h/a%20b/c(d)')),
      '/a%20b/c%28d%29',
    )
    assert.equal(
      canonicalQuery(new URL('https://h/?b=2&a=x y&a=1')),
      'a=1&a=x%20y&b=2',
    )
  })
})
