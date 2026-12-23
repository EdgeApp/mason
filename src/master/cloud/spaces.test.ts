import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, realpathSync } from 'node:fs'
import path from 'node:path'
import { after, before, describe, it } from 'mocha'
import type { Dispatcher } from 'undici'
import { signV4 } from '../../shared/aws/sigv4.js'
import { FakeCloud } from '../../test/fakeCloud.js'
import { FakeSpaces } from '../../test/fakeSpaces.js'
import { ProviderError } from './digitalocean.js'
import {
  isTransientFailure,
  mayHaveApplied,
  settled,
  transient,
  withSetupKey,
} from './spaceKeys.js'
import {
  isSpaceName,
  parseSpaceUrl,
  SpaceClient,
  SpaceError,
  SpaceInterrupted,
  type SpaceCredentials,
} from './spaces.js'

describe('DigitalOcean Spaces', () => {
  const spaces = new FakeSpaces()
  let full: { id: string; secret: string }
  let scoped: { id: string; secret: string }
  before(async () => {
    await spaces.start()
    full = {
      id: spaces.addKey({
        name: 'setup',
        secret: 'full-secret-1234',
        grants: 'all',
      }),
      secret: 'full-secret-1234',
    }
    scoped = {
      id: spaces.addKey({
        name: 'host',
        secret: 'scoped-secret-1234',
        grants: ['mason-e2e'],
      }),
      secret: 'scoped-secret-1234',
    }
  })
  after(async () => {
    await spaces.close()
  })
  const client = (key: { id: string; secret: string }): SpaceClient =>
    new SpaceClient(
      { endpoint: spaces.endpoint, region: 'sfo3' },
      { accessKeyId: key.id, secretAccessKey: key.secret },
      spaces.fetch,
    )
  /** The fake's dispatcher, noting the path of each verbatim DELETE it sends. */
  const recording = (paths: string[]): Dispatcher =>
    ({
      request: async (options: Dispatcher.RequestOptions) => {
        if (options.method === 'DELETE') paths.push(options.path)
        return await spaces.dispatcher!.request(options)
      },
    }) as unknown as Dispatcher

  it('U6.1 reads a Space from its URL, its region endpoint and path, or a bucket field', () => {
    const want = {
      endpoint: 'https://sfo3.digitaloceanspaces.com',
      bucket: 'mason-e2e',
      region: 'sfo3',
    }
    assert.deepEqual(
      parseSpaceUrl('https://mason-e2e.sfo3.digitaloceanspaces.com'),
      want,
    )
    assert.deepEqual(
      parseSpaceUrl(' https://sfo3.digitaloceanspaces.com/mason-e2e/ '),
      want,
    )
    assert.deepEqual(
      parseSpaceUrl('https://sfo3.digitaloceanspaces.com', 'mason-e2e'),
      want,
    )
    assert.throws(() => parseSpaceUrl(undefined), /The Space URL is required/)
    assert.throws(() => parseSpaceUrl('not a url'), /is not a URL/)
    assert.throws(
      () => parseSpaceUrl('http://mason-e2e.sfo3.digitaloceanspaces.com'),
      /A Space URL is https/,
    )
    assert.throws(
      () => parseSpaceUrl('https://example.com/bucket'),
      /A Space URL is https/,
    )
    assert.throws(
      () => parseSpaceUrl('https://sfo3.digitaloceanspaces.com'),
      /Name the Space/,
    )
  })

  it('U6.2 a check writes, reads and deletes; a wrong secret or a key without the bucket is refused', async () => {
    await client(full).create('mason-e2e')
    // A bucket this account owns already is fine.
    await client(full).create('mason-e2e')
    await client(scoped).check('mason-e2e')
    assert.deepEqual([...spaces.buckets.get('mason-e2e')!.keys()], [])
    await assert.rejects(
      client({ id: scoped.id, secret: 'wrong-secret-1234' }).check('mason-e2e'),
      (error: unknown) => error instanceof SpaceError && error.status === 403,
    )
    await assert.rejects(client(scoped).check('other'), /AccessDenied/)
    await assert.rejects(client(full).check('missing'), /NoSuchBucket/)
    await assert.rejects(
      client(scoped).create('mine'),
      /Could not make Space mine: AccessDenied/,
    )
    spaces.taken.add('popular')
    await assert.rejects(
      client(full).create('popular'),
      /The Space name popular is taken by another account/,
    )
  })

  it('stores, lists and deletes objects, and deletes a whole Space', async () => {
    const space = client(scoped)
    await space.put('mason-e2e', 'builds/one.ipa', Buffer.from('one'))
    await space.put('mason-e2e', 'builds/two.apk', Buffer.from('two'))
    assert.deepEqual(
      (await space.get('mason-e2e', 'builds/one.ipa')).toString(),
      'one',
    )
    assert.deepEqual(
      (await space.keys('mason-e2e')).map((entry) => entry.key).sort(),
      ['builds/one.ipa', 'builds/two.apk'],
    )
    await assert.rejects(
      space.get('mason-e2e', 'missing'),
      /Reading missing: NoSuchKey/,
    )
    await assert.rejects(
      client(scoped).put('other', 'x', Buffer.from('x')),
      /Writing x: AccessDenied \(the key cannot use this Space\)/,
    )
    await space.delete('mason-e2e', 'builds/one.ipa')
    await client(full).destroy('mason-e2e')
    assert.equal(spaces.buckets.has('mason-e2e'), false)
    await client(full).destroy('mason-e2e')
    await assert.rejects(client(scoped).keys('other'), /Listing Space other/)
  })

  /** A signed request the client has no method for: a multipart upload's steps, or a raw bucket call. */
  const raw = async (
    key: { id: string; secret: string },
    method: string,
    target: string,
    body = '',
    headers: Record<string, string> = {},
  ): Promise<{ status: number; text: string }> => {
    const url = new URL(`${spaces.endpoint}/${target}`)
    const auth = signV4(
      {
        method,
        url,
        headers: {},
        payloadHash: createHash('sha256').update(body).digest('hex'),
      },
      {
        accessKeyId: key.id,
        secretAccessKey: key.secret,
        region: 'sfo3',
        service: 's3',
      },
      new Date(),
    )
    const response = await spaces.fetch(url, {
      method,
      headers: { ...auth, ...headers },
      ...(method === 'POST' || method === 'PUT' ? { body } : {}),
    })
    return { status: response.status, text: await response.text() }
  }
  /** Starts a multipart upload of `key` and sends it one part; returns its id. */
  const startUpload = async (
    bucket: string,
    object: string,
    key = full,
  ): Promise<string> => {
    const started = await raw(key, 'POST', `${bucket}/${object}?uploads`)
    assert.equal(started.status, 200, started.text)
    const id = /<UploadId>([^<]+)<\/UploadId>/.exec(started.text)![1]!
    const part = await raw(
      key,
      'PUT',
      `${bucket}/${object}?partNumber=1&uploadId=${id}`,
      'part one',
    )
    assert.equal(part.status, 200, part.text)
    return id
  }

  it('U6.11 isSpaceName takes 3 to 63 lowercase letters, digits and dashes, a letter or digit at each end', () => {
    for (const name of ['abc', 'mason-ts-0123456789abcdef', 'a'.repeat(63)])
      assert.equal(isSpaceName(name), true, name)
    for (const name of [
      'ab',
      'a'.repeat(64),
      '-abc',
      'abc-',
      'ABC',
      'a_b',
      'a.b',
      undefined,
      3,
    ])
      assert.equal(isSpaceName(name), false, String(name))
  })

  it('U6.12 keys gives each object with its size, and usage totals them, over every page', async () => {
    await client(full).create('usage-e2e')
    const space = client(full)
    assert.deepEqual(await space.usage('usage-e2e'), { objects: 0, bytes: 0 })
    assert.deepEqual(await space.keys('usage-e2e'), [])
    await space.put('usage-e2e', 'one', Buffer.alloc(1))
    await space.put('usage-e2e', 'ten', Buffer.alloc(10))
    await space.put('usage-e2e', 'hundred', Buffer.alloc(100))
    assert.deepEqual(await space.usage('usage-e2e'), {
      objects: 3,
      bytes: 111,
    })
    assert.deepEqual(
      (await space.keys('usage-e2e')).sort((a, b) => a.size - b.size),
      [
        { key: 'one', size: 1 },
        { key: 'ten', size: 10 },
        { key: 'hundred', size: 100 },
      ],
    )
    await space.put('usage-e2e', 'a/four & more', Buffer.alloc(4))
    await space.put('usage-e2e', 'five<5>', Buffer.alloc(5))
    // Two objects a page: five objects take three listings.
    let listings = 0
    const counting = new SpaceClient(
      { endpoint: spaces.endpoint, region: 'sfo3' },
      { accessKeyId: full.id, secretAccessKey: full.secret },
      (async (url: string | URL, init?: RequestInit) => {
        if (String(url).includes('list-type=2')) listings++
        return await spaces.fetch(url, init)
      }) as typeof fetch,
    )
    spaces.pageSize = 2
    try {
      assert.deepEqual(await counting.usage('usage-e2e'), {
        objects: 5,
        bytes: 120,
      })
      assert.equal(listings, 3)
      // Keys that need escaping in XML and encoding in a path read back whole.
      assert.deepEqual(
        (await counting.keys('usage-e2e')).map((entry) => entry.key).sort(),
        ['a/four & more', 'five<5>', 'hundred', 'one', 'ten'],
      )
      assert.equal((await counting.get('usage-e2e', 'a/four & more')).length, 4)
    } finally {
      spaces.pageSize = 1000
    }
    await assert.rejects(client(scoped).usage('usage-e2e'), /AccessDenied/)
    await client(full).destroy('usage-e2e')
  })

  it('U6.13 destroy aborts unfinished multipart uploads, deletes the objects, then the bucket', async () => {
    const space = client(full)
    await space.create('multi-e2e')
    await space.put('multi-e2e', 'kept/one', Buffer.from('one'))
    await space.put('multi-e2e', 'kept/two', Buffer.from('two'))
    await startUpload('multi-e2e', 'big/file.bin')
    assert.equal(spaces.uploads.get('multi-e2e')!.size, 1)
    // The fake's guard: with the objects gone, the upload alone keeps the bucket.
    await space.delete('multi-e2e', 'kept/one')
    await space.delete('multi-e2e', 'kept/two')
    const refused = await raw(full, 'DELETE', 'multi-e2e')
    assert.equal(refused.status, 409)
    assert.match(refused.text, /BucketNotEmpty/)
    assert.equal(spaces.buckets.has('multi-e2e'), true)
    await space.put('multi-e2e', 'kept/one', Buffer.from('one'))
    spaces.calls.length = 0
    await space.destroy('multi-e2e')
    assert.equal(spaces.buckets.has('multi-e2e'), false)
    assert.equal(spaces.uploads.has('multi-e2e'), false)
    assert.deepEqual(spaces.calls, ['DeleteBucket multi-e2e'])
    // A bucket already gone is fine.
    await space.destroy('multi-e2e')
  })

  it('U6.14 destroy aborts more than one page of uploads, two of one key among them', async () => {
    const space = client(full)
    await space.create('pages-e2e')
    for (const object of ['a', 'b', 'b', 'c', 'd'])
      await startUpload('pages-e2e', object)
    let listings = 0
    const counting = new SpaceClient(
      { endpoint: spaces.endpoint, region: 'sfo3' },
      { accessKeyId: full.id, secretAccessKey: full.secret },
      (async (url: string | URL, init?: RequestInit) => {
        if (/\?uploads(&|$)/.test(String(url))) listings++
        return await spaces.fetch(url, init)
      }) as typeof fetch,
    )
    spaces.pageSize = 2
    try {
      assert.equal((await counting.uploads('pages-e2e')).length, 5)
      assert.equal(listings, 3)
      await counting.destroy('pages-e2e')
    } finally {
      spaces.pageSize = 1000
    }
    assert.equal(spaces.buckets.has('pages-e2e'), false)
  })

  it('U6.15 a failed abort throws SpaceError and leaves the bucket; a failed DeleteBucket likewise', async () => {
    const space = client(full)
    await space.create('fault-e2e')
    await startUpload('fault-e2e', 'stuck')
    spaces.failNext.set('AbortMultipartUpload', 1)
    await assert.rejects(
      space.destroy('fault-e2e'),
      (error: unknown) =>
        error instanceof SpaceError &&
        error.status === 500 &&
        /Stopping the upload of stuck: InternalError/.test(error.message),
    )
    assert.equal(spaces.buckets.has('fault-e2e'), true)
    assert.equal(spaces.uploads.get('fault-e2e')!.size, 1)
    spaces.failNext.set('DeleteBucket', 1)
    await assert.rejects(
      space.destroy('fault-e2e'),
      /Deleting Space fault-e2e: InternalError/,
    )
    assert.equal(spaces.buckets.has('fault-e2e'), true)
    assert.equal(spaces.uploads.get('fault-e2e')!.size, 0)
    for (const [operation, call] of [
      [
        'ListMultipartUploads',
        (): Promise<unknown> => space.uploads('fault-e2e'),
      ],
      ['ListObjectsV2', (): Promise<unknown> => space.keys('fault-e2e')],
    ] as const) {
      spaces.failNext.set(operation, 1)
      await assert.rejects(call(), /InternalError/)
    }
    await space.destroy('fault-e2e')
    assert.equal(spaces.buckets.has('fault-e2e'), false)
  })

  it('U6.16 a key limited to one bucket cannot list, start or stop uploads in another', async () => {
    await client(full).create('mason-e2e')
    await client(full).create('other-e2e')
    const id = await startUpload('other-e2e', 'theirs')
    // In its own bucket every step works.
    const mine = await startUpload('mason-e2e', 'mine', scoped)
    assert.deepEqual(await client(scoped).uploads('mason-e2e'), [
      { key: 'mine', id: mine },
    ])
    await client(scoped).abort('mason-e2e', 'mine', mine)
    assert.equal((await raw(scoped, 'GET', 'other-e2e?uploads')).status, 403)
    assert.equal((await raw(scoped, 'POST', 'other-e2e/x?uploads')).status, 403)
    assert.equal(
      (await raw(scoped, 'DELETE', `other-e2e/theirs?uploadId=${id}`)).status,
      403,
    )
    await assert.rejects(
      client(scoped).abort('other-e2e', 'theirs', id),
      /AccessDenied/,
    )
    await assert.rejects(client(scoped).uploads('other-e2e'), /AccessDenied/)
    // An unknown upload, a part of another key or a bad part number is refused; aborting an unknown upload is fine.
    assert.equal(
      (await raw(full, 'PUT', `other-e2e/else?partNumber=1&uploadId=${id}`))
        .status,
      404,
    )
    assert.equal(
      (await raw(full, 'PUT', `other-e2e/theirs?partNumber=0&uploadId=${id}`))
        .status,
      400,
    )
    await client(full).abort('other-e2e', 'theirs', 'upload-0')
    assert.equal(spaces.uploads.get('other-e2e')!.size, 1)
    // Other calls the fake does not serve.
    assert.equal((await raw(full, 'POST', 'other-e2e')).status, 405)
    assert.equal((await raw(full, 'POST', 'other-e2e/theirs')).status, 405)
    assert.equal((await raw(full, 'GET', 'missing-e2e?uploads')).status, 404)
    await client(full).destroy('other-e2e')
    await client(full).destroy('mason-e2e')
  })

  it('U6.20 destroy deletes objects a page per DeleteObjects, dot-segment keys as they are, and stops between pages when asked', async () => {
    const space = client(full)
    await space.create('dots-e2e')
    // Keys an S3 SDK writes as they are, which a URL path would resolve away.
    const objects = spaces.buckets.get('dots-e2e')!
    for (const key of ['..', '.', 'a/../b', 'a/./c', 'b', 'x & <y>'])
      objects.set(key, Buffer.from(key))
    for (let n = 0; n < 1500; n++)
      objects.set(`bulk/${String(n).padStart(4, '0')}`, Buffer.alloc(1))
    let batches = 0
    let deletes = 0
    const counting = new SpaceClient(
      { endpoint: spaces.endpoint, region: 'sfo3' },
      { accessKeyId: full.id, secretAccessKey: full.secret },
      (async (url: string | URL, init?: RequestInit) => {
        if (String(url).endsWith('?delete')) batches++
        else if (init?.method === 'DELETE') deletes++
        return await spaces.fetch(url, init)
      }) as typeof fetch,
    )
    // Stopped after the first page: that page is gone, the rest and the bucket stay.
    let pages = 0
    await assert.rejects(
      counting.destroy('dots-e2e', () => pages++ > 0),
      (error: unknown) =>
        error instanceof SpaceInterrupted &&
        error.message === 'Emptying Space dots-e2e was stopped',
    )
    assert.equal(batches, 1)
    assert.equal(objects.size, 506)
    assert(spaces.buckets.has('dots-e2e'))
    await counting.destroy('dots-e2e')
    assert.equal(spaces.buckets.has('dots-e2e'), false)
    // 1506 objects: a page of 1000, then 506, one DeleteObjects each; the only DELETE is the bucket's.
    assert.equal(batches, 2)
    assert.equal(deletes, 1)
    // The fake refuses a body whose Content-MD5 is missing or wrong, as S3 does.
    await space.create('md5-e2e')
    const body = '<Delete><Object><Key>k</Key></Object></Delete>'
    assert.match(
      (await raw(full, 'POST', 'md5-e2e?delete', body)).text,
      /MissingContentMD5/,
    )
    await space.deleteObjects('md5-e2e', [])
    await assert.rejects(
      space.deleteObjects(
        'md5-e2e',
        Array.from({ length: 1001 }, (_, n) => String(n)),
      ),
      /at most 1000 keys/,
    )
    await space.destroy('md5-e2e')
  })

  it('U6.21 a key DeleteObjects names as failed throws its code', async () => {
    const space = new SpaceClient(
      { endpoint: spaces.endpoint, region: 'sfo3' },
      { accessKeyId: full.id, secretAccessKey: full.secret },
      (async () =>
        new Response(
          '<DeleteResult><Error><Key>a/../b</Key><Code>AccessDenied</Code></Error></DeleteResult>',
          { status: 200 },
        )) as typeof fetch,
    )
    await assert.rejects(
      space.deleteObjects('any-e2e', ['a/../b']),
      (error: unknown) =>
        error instanceof SpaceError &&
        error.code === 'AccessDenied' &&
        error.message === 'Deleting a/../b: AccessDenied',
    )
  })

  it('U6.22 destroy aborts unfinished uploads under dot-segment keys at their own paths', async () => {
    const space = new SpaceClient(
      { endpoint: spaces.endpoint, region: 'sfo3' },
      { accessKeyId: full.id, secretAccessKey: full.secret },
      spaces.fetch,
      undefined,
      spaces.dispatcher,
    )
    await space.create('dot-uploads-e2e')
    // Uploads an S3 SDK starts under keys a URL path would resolve away,
    // and one under the key `a/../x` would resolve to.
    const keys = ['a/../x', '..', './y', 'b/./c', 'x']
    spaces.uploads.set(
      'dot-uploads-e2e',
      new Map(
        keys.map((key, n) => [`dots-${n}`, { key, parts: new Map() }] as const),
      ),
    )
    assert.deepEqual(
      (await space.uploads('dot-uploads-e2e')).map((upload) => upload.key),
      [...keys].sort(),
    )
    // Aborting `a/../x` leaves the upload of `x` alone.
    await space.abort('dot-uploads-e2e', 'a/../x', 'dots-0')
    assert.deepEqual(
      [...spaces.uploads.get('dot-uploads-e2e')!.keys()],
      ['dots-1', 'dots-2', 'dots-3', 'dots-4'],
    )
    await space.destroy('dot-uploads-e2e')
    assert.equal(spaces.buckets.has('dot-uploads-e2e'), false)
    assert.equal(spaces.uploads.has('dot-uploads-e2e'), false)
  })

  it('U6.23 destroy empties a Space whose keys hold control characters XML forbids, each deleted at its own path, and lists every key intact', async () => {
    const space = client(full)
    await space.create('controls-e2e')
    // Keys an S3 SDK writes as they are: S3 allows any UTF-8 in a key.
    const odd = ['a\x01b', '\x00', 'c/\x1f', 'v\x0bt', 'f\x0cf', '\uffff']
    const plain = ['plus+sign', 'two  spaces', 'tab\tand\rcr', 'é/ü', '%41']
    const objects = spaces.buckets.get('controls-e2e')!
    for (const key of [...odd, ...plain]) objects.set(key, Buffer.from('x'))
    spaces.uploads.set(
      'controls-e2e',
      new Map([['up-1', { key: 'up\x02load', parts: new Map() }]]),
    )
    // The fake answers such a key in a DeleteObjects body as S3 does.
    const body = '<Delete><Object><Key>a\x01b</Key></Object></Delete>'
    const refused = await raw(full, 'POST', 'controls-e2e?delete', body, {
      'content-md5': createHash('md5').update(body).digest('base64'),
    })
    assert.equal(refused.status, 400)
    assert.match(refused.text, /MalformedXML/)
    // Listed with encoding-type=url, every key reads back whole.
    assert.deepEqual(
      (await space.keys('controls-e2e')).map((entry) => entry.key).sort(),
      [...odd, ...plain].sort(),
    )
    assert.deepEqual(
      (await space.uploads('controls-e2e')).map((upload) => upload.key),
      ['up\x02load'],
    )
    let batches = 0
    const deletes: string[] = []
    const counting = new SpaceClient(
      { endpoint: spaces.endpoint, region: 'sfo3' },
      { accessKeyId: full.id, secretAccessKey: full.secret },
      (async (url: string | URL, init?: RequestInit) => {
        if (String(url).endsWith('?delete')) batches++
        else if (init?.method === 'DELETE')
          deletes.push(new URL(String(url)).pathname)
        return await spaces.fetch(url, init)
      }) as typeof fetch,
      undefined,
      recording(deletes),
    )
    await counting.destroy('controls-e2e')
    assert.equal(spaces.buckets.has('controls-e2e'), false)
    assert.equal(spaces.uploads.has('controls-e2e'), false)
    // One DeleteObjects for the plain keys; the six others one by one, then the bucket.
    assert.equal(batches, 1)
    assert.deepEqual(deletes.slice(1).sort(), [
      '/controls-e2e',
      '/controls-e2e/%00',
      '/controls-e2e/%EF%BF%BF',
      '/controls-e2e/a%01b',
      '/controls-e2e/c/%1F',
      '/controls-e2e/f%0Cf',
      '/controls-e2e/v%0Bt',
    ])
    // A batch of only such keys sends no DeleteObjects.
    await space.create('controls-e2e')
    spaces.buckets.get('controls-e2e')!.set('k\x01', Buffer.from('x'))
    batches = 0
    await counting.deleteObjects('controls-e2e', ['k\x01'])
    assert.equal(batches, 0)
    assert.equal(spaces.buckets.get('controls-e2e')!.size, 0)
    await space.destroy('controls-e2e')
  })

  it('U6.24 a key XML forbids with `..` segments is deleted as itself, never another key or Space', async () => {
    const space = new SpaceClient(
      { endpoint: spaces.endpoint, region: 'sfo3' },
      { accessKeyId: full.id, secretAccessKey: full.secret },
      spaces.fetch,
      undefined,
      spaces.dispatcher,
    )
    await space.create('crafted-e2e')
    await space.create('victim-e2e')
    await space.create('empty-e2e')
    await space.put('victim-e2e', 'x', Buffer.from('keep'))
    // Keys a holder of the Space's readwrite key can write, which a URL
    // would resolve to a sibling key, another Space's object and another
    // (empty) Space.
    const crafted = [
      '\x01/../other/x',
      '\x01/../../victim-e2e/x',
      '\x01/../../empty-e2e',
    ]
    const objects = spaces.buckets.get('crafted-e2e')!
    for (const key of crafted) objects.set(key, Buffer.from('x'))
    objects.set('other/x', Buffer.from('keep'))
    const deletes: string[] = []
    const watched = new SpaceClient(
      { endpoint: spaces.endpoint, region: 'sfo3' },
      { accessKeyId: full.id, secretAccessKey: full.secret },
      spaces.fetch,
      undefined,
      recording(deletes),
    )
    await watched.deleteObjects('crafted-e2e', crafted)
    // Each went out at its own path, dot segments and all.
    assert.deepEqual(deletes, [
      '/crafted-e2e/%01/../other/x',
      '/crafted-e2e/%01/../../victim-e2e/x',
      '/crafted-e2e/%01/../../empty-e2e',
    ])
    assert.deepEqual([...objects.keys()], ['other/x'])
    assert.equal((await space.get('victim-e2e', 'x')).toString(), 'keep')
    assert.equal(spaces.buckets.has('empty-e2e'), true)
    // destroy empties such a Space whole, and touches nothing else.
    for (const key of crafted) objects.set(key, Buffer.from('x'))
    await watched.destroy('crafted-e2e')
    assert.equal(spaces.buckets.has('crafted-e2e'), false)
    assert.equal(spaces.buckets.get('victim-e2e')!.size, 1)
    assert.equal(spaces.buckets.has('empty-e2e'), true)
    await space.destroy('victim-e2e')
    await space.destroy('empty-e2e')
  })

  it('U6.5 cors: putCors sends one CORSConfiguration rule with its Content-MD5, deleteCors clears it, and a scoped key is refused', async () => {
    const admin = client(full)
    await admin.create('cors-space')
    const sent: Array<{ body: string; md5: string; type: string }> = []
    const recorder = new SpaceClient(
      { endpoint: spaces.endpoint, region: 'sfo3' },
      { accessKeyId: full.id, secretAccessKey: full.secret },
      (async (url: string | URL, init?: RequestInit) => {
        if (String(url).endsWith('?cors') && init?.method === 'PUT') {
          const headers = init.headers as Record<string, string>
          sent.push({
            body: Buffer.from(init.body as Uint8Array).toString(),
            md5: headers['content-md5']!,
            type: headers['content-type']!,
          })
        }
        return await spaces.fetch(url, init)
      }) as typeof fetch,
    )
    await recorder.putCors('cors-space', {
      origins: ['https://example.com', 'http://localhost:3000'],
      methods: ['GET', 'PUT'],
    })
    assert.equal(
      sent[0]!.body,
      '<?xml version="1.0" encoding="UTF-8"?><CORSConfiguration xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><CORSRule><AllowedOrigin>https://example.com</AllowedOrigin><AllowedOrigin>http://localhost:3000</AllowedOrigin><AllowedMethod>GET</AllowedMethod><AllowedMethod>PUT</AllowedMethod><AllowedHeader>*</AllowedHeader><MaxAgeSeconds>3000</MaxAgeSeconds></CORSRule></CORSConfiguration>',
    )
    assert.equal(
      sent[0]!.md5,
      createHash('md5').update(sent[0]!.body).digest('base64'),
    )
    assert.equal(sent[0]!.type, 'application/xml')
    assert.deepEqual(spaces.corsRule('cors-space'), {
      origins: ['https://example.com', 'http://localhost:3000'],
      methods: ['GET', 'PUT'],
      headers: ['*'],
      maxAgeSeconds: 3000,
    })
    // Given headers and age, escaped as XML.
    await admin.putCors('cors-space', {
      origins: ['*'],
      methods: ['HEAD'],
      allowedHeaders: ['x-a&b', 'content-type'],
      maxAgeSeconds: 0,
    })
    assert.deepEqual(spaces.corsRule('cors-space'), {
      origins: ['*'],
      methods: ['HEAD'],
      headers: ['x-a&b', 'content-type'],
      maxAgeSeconds: 0,
    })
    // The Space's own key cannot change it, as on DigitalOcean.
    const own = {
      id: spaces.addKey({
        name: 'cors-own',
        secret: 'own-secret-1234',
        grants: ['cors-space'],
      }),
      secret: 'own-secret-1234',
    }
    await assert.rejects(
      client(own).putCors('cors-space', { origins: ['*'], methods: ['GET'] }),
      (error: unknown) =>
        error instanceof SpaceError &&
        error.status === 403 &&
        error.message ===
          'Setting the CORS of Space cors-space: AccessDenied (the key cannot use this Space)',
    )
    await assert.rejects(
      client(own).deleteCors('cors-space'),
      (error: unknown) =>
        error instanceof SpaceError &&
        error.message ===
          'Clearing the CORS of Space cors-space: AccessDenied (the key cannot use this Space)',
    )
    await admin.deleteCors('cors-space')
    assert.equal(spaces.corsRule('cors-space'), undefined)
    // None there, or no such Space: 404 is fine.
    await admin.deleteCors('cors-space')
    await admin.deleteCors('cors-nowhere')
    // A body that is not one rule is the fake's MalformedXML; a wrong MD5 its InvalidDigest.
    for (const [headers, code] of [
      [{}, 'MissingContentMD5'],
      [{ 'content-md5': 'AAAAAAAAAAAAAAAAAAAAAA==' }, 'InvalidDigest'],
    ] as Array<[Record<string, string>, string]>) {
      const body = Buffer.from('<CORSConfiguration></CORSConfiguration>')
      const url = new URL(`${spaces.endpoint}/cors-space?cors`)
      const signed = signV4(
        {
          method: 'PUT',
          url,
          headers,
          payloadHash: createHash('sha256').update(body).digest('hex'),
        },
        {
          accessKeyId: full.id,
          secretAccessKey: full.secret,
          region: 'sfo3',
          service: 's3',
        },
        new Date(),
      )
      const answer = await spaces.fetch(url, {
        method: 'PUT',
        headers: { ...headers, ...signed },
        body,
      })
      assert.equal(answer.status, 400)
      assert.match(await answer.text(), new RegExp(code))
    }
    const malformed = Buffer.from('<CORSConfiguration></CORSConfiguration>')
    const url = new URL(`${spaces.endpoint}/cors-space?cors`)
    const md5 = createHash('md5').update(malformed).digest('base64')
    const signed = signV4(
      {
        method: 'PUT',
        url,
        headers: { 'content-md5': md5 },
        payloadHash: createHash('sha256').update(malformed).digest('hex'),
      },
      {
        accessKeyId: full.id,
        secretAccessKey: full.secret,
        region: 'sfo3',
        service: 's3',
      },
      new Date(),
    )
    const answer = await spaces.fetch(url, {
      method: 'PUT',
      headers: { 'content-md5': md5, ...signed },
      body: malformed,
    })
    assert.equal(answer.status, 400)
    assert.match(await answer.text(), /MalformedXML/)
    // GetBucketCors reads it back; deleting the Space drops it.
    const read = async (): Promise<{ status: number; text: string }> => {
      const where = new URL(`${spaces.endpoint}/cors-space?cors`)
      const answer = await spaces.fetch(where, {
        method: 'GET',
        headers: signV4(
          {
            method: 'GET',
            url: where,
            headers: {},
            payloadHash: createHash('sha256').update('').digest('hex'),
          },
          {
            accessKeyId: full.id,
            secretAccessKey: full.secret,
            region: 'sfo3',
            service: 's3',
          },
          new Date(),
        ),
      })
      return { status: answer.status, text: await answer.text() }
    }
    assert.match((await read()).text, /NoSuchCORSConfiguration/)
    await admin.putCors('cors-space', { origins: ['*'], methods: ['GET'] })
    const got = await read()
    assert.equal(got.status, 200)
    assert.match(got.text, /<AllowedMethod>GET<\/AllowedMethod>/)
    assert.deepEqual(spaces.corsRule('cors-space')?.methods, ['GET'])
    await admin.destroy('cors-space')
    assert.equal(spaces.corsRule('cors-space'), undefined)
    assert.match((await read()).text, /NoSuchBucket/)
  })

  describe('setup keys', () => {
    const root = (): string =>
      mkdtempSync(
        path.join(realpathSync(process.env.MASON_TEST_ROOT!), 'keys-'),
      )

    it('U6.17 withSetupKey makes a full-access <keyName>-setup key and deletes it when use resolves and when it throws', async () => {
      const cloud = new FakeCloud(root())
      cloud.spaces = spaces
      spaces.calls.length = 0
      const at = (region: string, credentials: SpaceCredentials): SpaceClient =>
        new SpaceClient(
          { endpoint: spaces.endpoint, region },
          credentials,
          spaces.fetch,
        )
      const seen = await withSetupKey(cloud, 'mason-x', at, async (client) => {
        const held = [...spaces.keys.values()].find(
          (key) => key.name === 'mason-x-setup',
        )
        assert.equal(held?.grants, 'all')
        await client('sfo3').create('setup-e2e')
        return 'done'
      })
      assert.equal(seen, 'done')
      await assert.rejects(
        withSetupKey(cloud, 'mason-y', at, async (client) => {
          await client('sfo3').destroy('setup-e2e')
          throw new Error('use failed')
        }),
        /use failed/,
      )
      assert.deepEqual(cloud.spacesCalls, [
        'create mason-x-setup',
        'delete mason-x-setup',
        'create mason-y-setup',
        'delete mason-y-setup',
      ])
      assert.deepEqual(spaces.calls, [
        'DeleteKey mason-x-setup',
        'DeleteBucket setup-e2e',
        'DeleteKey mason-y-setup',
      ])
      assert.equal(
        [...spaces.keys.values()].some((key) => key.name.endsWith('-setup')),
        false,
      )
    })

    it('U6.17b a setup key that cannot be deleted throws, unless undeleted is given: then it is tried three times, and the result or error of use stands', async () => {
      const cloud = new FakeCloud(root())
      cloud.spaces = spaces
      const at = (region: string, credentials: SpaceCredentials): SpaceClient =>
        new SpaceClient(
          { endpoint: spaces.endpoint, region },
          credentials,
          spaces.fetch,
        )
      const remove = cloud.deleteSpacesKey.bind(cloud)
      let deletes = 0
      cloud.deleteSpacesKey = async (): Promise<void> => {
        deletes++
        throw new Error('key delete failed')
      }
      const told: unknown[] = []
      const undeleted = (error: unknown): void => {
        told.push((error as Error).message)
      }
      const waits: number[] = []
      const wait = async (ms: number): Promise<void> => {
        waits.push(ms)
      }
      try {
        await assert.rejects(
          withSetupKey(cloud, 'mason-u', at, async () => 'done'),
          /key delete failed/,
        )
        // Without undeleted, one try; with it, three, 5 s apart.
        assert.equal(deletes, 1)
        assert.equal(
          await withSetupKey(
            cloud,
            'mason-v',
            at,
            async () => 'done',
            undeleted,
            wait,
          ),
          'done',
        )
        assert.equal(deletes, 4)
        assert.deepEqual(waits, [5000, 5000])
        await assert.rejects(
          withSetupKey(
            cloud,
            'mason-w',
            at,
            async () => {
              throw new Error('use failed')
            },
            undeleted,
            wait,
          ),
          /use failed/,
        )
        assert.deepEqual(told, ['key delete failed', 'key delete failed'])
      } finally {
        cloud.deleteSpacesKey = remove
        for (const [id, key] of spaces.keys)
          if (key.name.endsWith('-setup')) await remove(id)
      }
    })

    it('U6.18 one setup key serves two regions; a bucket is reached only at its own region', async () => {
      const nyc3 = new FakeSpaces('nyc3', spaces.keys)
      await nyc3.start()
      try {
        const cloud = new FakeCloud(root())
        cloud.spaces = spaces
        cloud.otherSpaces = [nyc3]
        const route = FakeSpaces.route([spaces, nyc3])
        assert.throws(() => route.endpoint('ams3'), /No fake Spaces in ams3/)
        assert.throws(
          () => route.fetch('https://127.0.0.1:1/x'),
          /No fake Spaces serves/,
        )
        const at = (
          region: string,
          credentials: SpaceCredentials,
        ): SpaceClient =>
          new SpaceClient(
            { endpoint: route.endpoint(region), region },
            credentials,
            route.fetch,
          )
        await withSetupKey(cloud, 'mason-tsu-e2e', at, async (client) => {
          await client('sfo3').create('west-e2e')
          await client('nyc3').create('east-e2e')
          await client('sfo3').put('west-e2e', 'a', Buffer.alloc(111))
          await client('nyc3').put('east-e2e', 'b', Buffer.alloc(2048))
          assert.deepEqual(await client('sfo3').usage('west-e2e'), {
            objects: 1,
            bytes: 111,
          })
          assert.deepEqual(await client('nyc3').usage('east-e2e'), {
            objects: 1,
            bytes: 2048,
          })
          await assert.rejects(
            client('sfo3').usage('east-e2e'),
            (error: unknown) =>
              error instanceof SpaceError &&
              error.status === 404 &&
              error.code === 'NoSuchBucket',
          )
          // A key grants on a bucket in any region of the account.
          const scopedEast = await cloud.createSpacesKey('east-only', [
            { bucket: 'east-e2e', permission: 'readwrite' },
          ])
          await client('nyc3').destroy('east-e2e')
          await client('sfo3').destroy('west-e2e')
          await cloud.deleteSpacesKey(scopedEast.id)
        })
        assert.deepEqual(
          cloud.spacesCalls.filter((call) => call.startsWith('create ')),
          ['create mason-tsu-e2e-setup', 'create east-only'],
        )
        // A request signed for another region is refused.
        const key = await cloud.createSpacesKey('signed-west', [
          { bucket: '', permission: 'fullaccess' },
        ])
        await assert.rejects(
          new SpaceClient(
            { endpoint: nyc3.endpoint, region: 'sfo3' },
            { accessKeyId: key.id, secretAccessKey: key.secret },
            nyc3.fetch,
          ).keys('east-e2e'),
          /AuthorizationHeaderMalformed/,
        )
        await cloud.deleteSpacesKey(key.id)
      } finally {
        await nyc3.close()
      }
    })

    it('U6.19 settled retries a refused new key until it works, gives up after 12 tries, and rethrows anything else at once', async () => {
      const cloud = new FakeCloud(root())
      cloud.spaces = spaces
      spaces.newKeyRefusals = 2
      let waits = 0
      const wait = async (ms: number): Promise<void> => {
        assert.equal(ms, 5_000)
        waits++
      }
      try {
        const key = await cloud.createSpacesKey('fresh', [
          { bucket: '', permission: 'fullaccess' },
        ])
        const fresh = client({ id: key.id, secret: key.secret })
        await settled(async () => await fresh.create('settled-e2e'), wait)
        assert.equal(waits, 2)
        await fresh.destroy('settled-e2e')
        await cloud.deleteSpacesKey(key.id)
      } finally {
        spaces.newKeyRefusals = 0
      }
      waits = 0
      let tries = 0
      await assert.rejects(
        settled(async () => {
          tries++
          throw new SpaceError(403, 'AccessDenied', 'refused')
        }, wait),
        /refused/,
      )
      assert.deepEqual({ tries, waits }, { tries: 12, waits: 11 })
      waits = 0
      tries = 0
      await assert.rejects(
        settled(async () => {
          tries++
          throw new SpaceError(500, 'InternalError', 'broken')
        }, wait),
        /broken/,
      )
      await assert.rejects(
        settled(async () => {
          tries++
          throw new Error('plain')
        }, wait),
        /plain/,
      )
      assert.deepEqual({ tries, waits }, { tries: 2, waits: 0 })
      // Without a wait it sleeps; a request that works at once never does.
      assert.equal(await settled(async () => 7), 7)
    })

    it('U16 transient retries a dropped request, a cut-off answer, a 5xx or 429, a timeout and an unavailable or rate-limited provider at 2, 4 and 8 s, and throws anything else at once', async () => {
      const waited: number[] = []
      const wait = async (ms: number): Promise<void> => {
        waited.push(ms)
      }
      const timeout = (): Error => {
        const error = new Error('The operation was aborted due to timeout')
        error.name = 'TimeoutError'
        return error
      }
      const passing: Array<[string, Error]> = [
        ['fetch failed', new TypeError('fetch failed')],
        ['terminated', new TypeError('terminated')],
        ['500', new SpaceError(500, 'InternalError', 'broken')],
        ['503', new SpaceError(503, 'SlowDown', 'slow')],
        ['429', new SpaceError(429, 'TooManyRequests', 'busy')],
        ['cut-off 409', new SpaceError(409, '409', 'cut off', true)],
        ['timeout', new DOMException('timed out', 'TimeoutError')],
        ['timeout error', timeout()],
        [
          'unavailable',
          new ProviderError('DigitalOcean is unreachable', 'unavailable'),
        ],
        ['rate', new ProviderError('DigitalOcean: 429', 'rate')],
      ]
      for (const [what, failure] of passing) {
        waited.length = 0
        let tries = 0
        const answer = await transient(async () => {
          if (++tries < 4) throw failure
          return what
        }, wait)
        assert.equal(answer, what)
        assert.deepEqual(
          { tries, waited },
          { tries: 4, waited: [2_000, 4_000, 8_000] },
          what,
        )
        // After the 4th try, the last failure is thrown.
        tries = 0
        await assert.rejects(
          transient(async () => {
            tries++
            throw failure
          }, wait),
          (error) => {
            assert.equal(error, failure)
            return true
          },
        )
        assert.equal(tries, 4, what)
      }
      const refused: unknown[] = [
        new SpaceError(403, 'AccessDenied', 'refused'),
        new SpaceError(404, 'NoSuchBucket', 'gone'),
        new ProviderError('DigitalOcean: 403', 'auth'),
        new TypeError('x is not a function'),
        new Error('plain'),
      ]
      for (const failure of refused) {
        waited.length = 0
        let tries = 0
        await assert.rejects(
          transient(async () => {
            tries++
            throw failure
          }, wait),
          (error) => error === failure,
        )
        assert.deepEqual({ tries, waited }, { tries: 1, waited: [] })
      }
      // A hint is waited instead of the backoff, by the deadline.
      let clock = 0
      const ticking = async (ms: number): Promise<void> => {
        waited.push(ms)
        clock += ms
      }
      const rate = (ms?: number): ProviderError =>
        new ProviderError('DigitalOcean: 429', 'rate', undefined, 429, ms)
      waited.length = 0
      let tries = 0
      const told: string[] = []
      assert.equal(
        await transient(
          async () => {
            if (++tries === 1) throw rate(30_000)
            if (tries === 2) throw rate(500)
            return 'hinted'
          },
          ticking,
          {
            now: () => clock,
            deadline: 100_000,
            retrying: (error, ms) =>
              told.push(`${(error as Error).message} ${ms}`),
          },
        ),
        'hinted',
      )
      // A hint under a second is no wait: the backoff is.
      assert.deepEqual(waited, [30_000, 4_000])
      assert.deepEqual(told, [
        'DigitalOcean: 429 30000',
        'DigitalOcean: 429 4000',
      ])
      // A hint past the deadline is not waited: the backoff is.
      waited.length = 0
      clock = 0
      tries = 0
      await assert.rejects(
        transient(
          async () => {
            tries++
            throw rate(200_000)
          },
          ticking,
          { now: () => clock, deadline: 100_000 },
        ),
        /429/,
      )
      assert.deepEqual(
        { tries, waited },
        { tries: 4, waited: [2_000, 4_000, 8_000] },
      )
      // Without a deadline, so is one over 60 s, and one within it is waited.
      waited.length = 0
      tries = 0
      await assert.rejects(
        transient(async () => {
          tries++
          throw rate(tries === 2 ? 60_000 : 61_000)
        }, ticking),
        /429/,
      )
      assert.deepEqual(
        { tries, waited },
        { tries: 4, waited: [2_000, 60_000, 8_000] },
      )
      // Nor is a retry whose wait ran over it, as when the master was paused.
      clock = 0
      let overrun = 0
      await assert.rejects(
        transient(
          async () => {
            overrun += 1
            throw new TypeError('fetch failed')
          },
          async (ms) => void (clock += ms + 10_000),
          { now: () => clock, deadline: 7_000 },
        ),
        /fetch failed/,
      )
      assert.equal(overrun, 1)
      // A backoff that would end past the deadline is not started.
      waited.length = 0
      clock = 0
      tries = 0
      await assert.rejects(
        transient(
          async () => {
            tries++
            clock += 1_000
            throw new TypeError('fetch failed')
          },
          ticking,
          { now: () => clock, deadline: 7_000 },
        ),
        /fetch failed/,
      )
      // Tries end at 1 s and 4 s; a third would wait until 8 s, past 7 s.
      assert.deepEqual({ tries, waited }, { tries: 2, waited: [2_000] })
      // Without a wait it sleeps; a request that works at once never does.
      assert.equal(await transient(async () => 7), 7)
    })

    it('U16 a refusal whose body is cut off keeps its status, from a bucket PUT and from any other request, and only a 5xx but 503 may have applied', async () => {
      for (const [status, applied] of [
        [409, false],
        [429, false],
        [503, false],
        [500, true],
      ] as const) {
        const client = new SpaceClient(
          { endpoint: 'https://spaces.test', region: 'sfo3' },
          { accessKeyId: 'id', secretAccessKey: 'secret' },
          (async (): Promise<Response> =>
            new Response(
              new ReadableStream({
                start: (controller): void => {
                  controller.error(new TypeError('terminated'))
                },
              }),
              { status },
            )) as typeof fetch,
        )
        for (const [request, what] of [
          [
            async (): Promise<unknown> => await client.create('cut', false),
            'Could not make Space cut',
          ],
          [
            async (): Promise<unknown> => await client.get('cut', 'a'),
            'Reading a',
          ],
        ] as const)
          await assert.rejects(request(), (error) => {
            assert(error instanceof SpaceError)
            assert.equal(error.status, status)
            assert.equal(error.code, String(status))
            assert.equal(error.cutOff, true)
            assert.equal(
              error.message,
              `${what}: ${status} (its answer was cut off)`,
            )
            assert.equal(isTransientFailure(error), true)
            assert.equal(mayHaveApplied(error), applied, String(status))
            return true
          })
      }
    })

    it('U16 transient stops with its signal: the sleep under way ends, the last failure is thrown, and no try follows', async () => {
      const failure = new TypeError('fetch failed')
      const stop = new AbortController()
      let tries = 0
      const request = async (): Promise<never> => {
        tries++
        throw failure
      }
      const began = Date.now()
      await assert.rejects(
        // The real sleep, whose first wait is 2 s.
        transient(request, undefined, {
          signal: stop.signal,
          retrying: () => setTimeout(() => stop.abort(), 20),
        }),
        (error) => error === failure,
      )
      assert(Date.now() - began < 1_900)
      assert.equal(tries, 1)
      // Stopped before the failure: no wait at all.
      const waited: number[] = []
      await assert.rejects(
        transient(request, async (ms) => void waited.push(ms), {
          signal: stop.signal,
        }),
        (error) => error === failure,
      )
      assert.deepEqual({ tries, waited }, { tries: 2, waited: [] })
    })
  })
})
