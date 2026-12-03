import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { after, afterEach, before, describe, it } from 'mocha'
import { FakeOpenSearch } from '../../../test/fakeOpenSearch.js'
import {
  checkOpenSearchUrl,
  isOutage,
  OpenSearchClient,
  OpenSearchError,
} from './client.js'

describe('OpenSearchClient', () => {
  let fake: FakeOpenSearch
  let client: OpenSearchClient

  before(async () => {
    fake = new FakeOpenSearch({ password: 'Pw-secret-1' })
    await fake.start()
    client = new OpenSearchClient({
      url: fake.url,
      username: fake.username,
      password: fake.password,
      caCertificate: fake.ca,
    })
  })
  after(async () => {
    await client.close()
    await fake.close()
  })
  afterEach(() => {
    fake.down = false
    fake.delayMs = 0
    fake.failNext = []
    fake.version = '2.19.0'
    fake.distribution = 'opensearch'
    fake.ism = true
  })

  async function failure(
    run: () => Promise<unknown>,
  ): Promise<OpenSearchError> {
    try {
      await run()
    } catch (error) {
      assert(error instanceof OpenSearchError, String(error))
      return error
    }
    assert.fail('expected an OpenSearchError')
  }

  it('OSC1 sends basic auth on every request and trusts the given CA', async () => {
    fake.requests.length = 0
    await client.info()
    await client.health()
    await client.count(['x-*'])
    const expected = `Basic ${Buffer.from(`admin:Pw-secret-1`).toString('base64')}`
    assert.equal(fake.requests.length, 3)
    for (const request of fake.requests)
      assert.equal(request.authorization, expected)
  })

  it('OSC2 fails as unreachable with the TLS reason when the CA is not trusted', async () => {
    const untrusting = new OpenSearchClient({
      url: fake.url,
      username: fake.username,
      password: fake.password,
    })
    try {
      const error = await failure(() => untrusting.info())
      assert.equal(error.kind, 'unreachable')
      assert.match(error.message, /certificate/i)
      assert(!error.message.includes('Pw-secret-1'))
    } finally {
      await untrusting.close()
    }
  })

  it('OSC3 refuses http:// unless allowed, and URLs with user info, a path, query or fragment', () => {
    assert.throws(
      () => checkOpenSearchUrl('http://127.0.0.1:9200'),
      /must start with https/,
    )
    assert.equal(
      checkOpenSearchUrl('http://127.0.0.1:9200', true).origin,
      'http://127.0.0.1:9200',
    )
    assert.equal(
      checkOpenSearchUrl('https://os.example.test:9200/').origin,
      'https://os.example.test:9200',
    )
    assert.throws(
      () => checkOpenSearchUrl('https://u:p@os.example.test'),
      /username or password/,
    )
    assert.throws(
      () => checkOpenSearchUrl('https://os.example.test/x'),
      /path, query or fragment/,
    )
    assert.throws(
      () => checkOpenSearchUrl('https://os.example.test/?a=1'),
      /path, query or fragment/,
    )
    assert.throws(
      () => checkOpenSearchUrl('https://os.example.test/#f'),
      /path, query or fragment/,
    )
    assert.throws(() => checkOpenSearchUrl('not a url'), /not a URL/)
    assert.throws(
      () =>
        new OpenSearchClient({
          url: 'http://127.0.0.1:1',
          username: 'a',
          password: 'b',
        }),
      (error: unknown) =>
        error instanceof OpenSearchError && error.kind === 'refused',
    )
  })

  it('OSC4 maps each status to its kind, with no password in any message', async () => {
    const cases: Array<[number, string]> = [
      [401, 'auth'],
      [403, 'auth'],
      [429, 'busy'],
      [500, 'unavailable'],
      [503, 'unavailable'],
      [400, 'refused'],
      [404, 'refused'],
    ]
    for (const [status, kind] of cases) {
      fake.failNext = [{ status }]
      const error = await failure(() => client.health())
      assert.equal(error.kind, kind, `status ${status}`)
      assert.equal(error.status, status)
      assert.match(error.message, new RegExp(`GET /_cluster/health: ${status}`))
      assert(!error.message.includes('Pw-secret-1'))
      assert.equal(isOutage(error), kind === 'busy' || kind === 'unavailable')
    }
    const wrong = new OpenSearchClient({
      url: fake.url,
      username: 'admin',
      password: 'Wrong-pw-2',
      caCertificate: fake.ca,
    })
    try {
      const error = await failure(() => wrong.info())
      assert.equal(error.kind, 'auth')
      assert(!error.message.includes('Wrong-pw-2'))
    } finally {
      await wrong.close()
    }
    fake.down = true
    const down = await failure(() => client.health())
    assert.equal(down.kind, 'unreachable')
    assert(isOutage(down))
    assert.equal(isOutage(new Error('x')), false)
  })

  it('OSC5 times out as unreachable', async () => {
    const quick = new OpenSearchClient(
      {
        url: fake.url,
        username: fake.username,
        password: fake.password,
        caCertificate: fake.ca,
      },
      { timeoutMs: 100, bulkTimeoutMs: 150 },
    )
    fake.delayMs = 400
    try {
      const error = await failure(() => quick.health())
      assert.equal(error.kind, 'unreachable')
      assert.match(error.message, /no answer within 0.1 s/)
      const bulk = await failure(() =>
        quick.bulk([{ index: { _index: 'a-1', _id: '1' } }, {}]),
      )
      assert.match(bulk.message, /no answer within 0.15 s/)
    } finally {
      await quick.close()
    }
  })

  it('OSC6 info accepts OpenSearch 2.x and refuses 1.x and Elasticsearch with the version', async () => {
    assert.deepEqual(await client.info(), {
      distribution: 'opensearch',
      version: '2.19.0',
    })
    fake.version = '1.3.20'
    let error = await failure(() => client.info())
    assert.equal(error.kind, 'refused')
    assert.equal(
      error.message,
      'Mason needs OpenSearch 2.0 or later; this cluster is opensearch 1.3.20',
    )
    fake.version = '8.15.0'
    fake.distribution = null
    error = await failure(() => client.info())
    assert.equal(
      error.message,
      'Mason needs OpenSearch 2.0 or later; this cluster is elasticsearch 8.15.0',
    )
  })

  it('OSC7 reads health, ISM availability, templates, policies and indices', async () => {
    assert.deepEqual(await client.health(), {
      status: 'green',
      clusterName: 'fake-cluster',
      nodes: 1,
    })
    assert.equal(await client.ismAvailable(), true)
    fake.ism = false
    assert.equal(await client.ismAvailable(), false)
    fake.failNext = [{ status: 503 }]
    await assert.rejects(
      client.ismAvailable(),
      (e: unknown) => e instanceof OpenSearchError && e.kind === 'unavailable',
    )
    assert.equal(await client.indexTemplate('t-none'), undefined)
    await client.putIndexTemplate('t-a', {
      index_patterns: ['t-a-*'],
      _meta: { mason: 'h' },
    })
    assert.deepEqual(await client.indexTemplate('t-a'), {
      index_patterns: ['t-a-*'],
      _meta: { mason: 'h' },
    })
    await client.deleteIndexTemplate('t-a')
    await client.deleteIndexTemplate('t-a')
    assert.equal(await client.indexTemplate('t-a'), undefined)
    assert.equal(await client.policy('p'), undefined)
    await client.putPolicy('p', { policy: { description: 'one' } })
    const stored = await client.policy('p')
    assert.equal(stored?.policy.description, 'one')
    await client.putPolicy('p', { policy: { description: 'two' } }, stored)
    assert.equal((await client.policy('p'))?.policy.description, 'two')
    await assert.rejects(client.putPolicy('p', { policy: {} }, stored), /409/)
    await client.deletePolicy('p')
    await client.deletePolicy('p')
    const items = await client.bulk([
      { index: { _index: 't-b-2026.01.01', _id: '1' } },
      { id: '1' },
      { index: { _index: 't-b-2026.01.02', _id: '2' } },
      { id: '2' },
    ])
    assert.deepEqual(
      items.map((i) => [i._id, i.status]),
      [
        ['1', 201],
        ['2', 201],
      ],
    )
    await client.refresh(['t-b-*'])
    assert.equal(await client.count(['t-b-*']), 2)
    assert.equal(await client.count(['t-b-*'], { term: { id: '2' } }), 1)
    assert.equal(await client.changePolicy(['t-b-*'], 'p'), 2)
    assert.deepEqual(await client.catIndices(['t-b-*']), [
      { index: 't-b-2026.01.01', docsCount: 1 },
      { index: 't-b-2026.01.02', docsCount: 1 },
    ])
    // One name already gone does not keep the others.
    await client.deleteIndices(['t-b-gone', 't-b-2026.01.01'])
    assert.deepEqual(fake.indexNames(), ['t-b-2026.01.02'])
    const result = await client.search<{ id: string }>(['t-b-*', 'none-*'], {
      size: 5,
    })
    assert.deepEqual(
      result.hits.hits.map((h) => h._source.id),
      ['2'],
    )
    await client.deleteIndices(['t-b-2026.01.02'])
  })

  it('OSC8 deletes indices fifty names to a request', async () => {
    fake.requests.length = 0
    await client.deleteIndices(
      Array.from({ length: 120 }, (_, i) => `gone-${i}`),
    )
    assert.equal(fake.requests.filter((r) => r.method === 'DELETE').length, 3)
  })

  describe('against a plain HTTP server', () => {
    let server: Server
    let url = ''
    let answer: (status: number) => { status: number; body: string } = (
      status,
    ) => ({ status, body: '' })
    before(async () => {
      server = createServer((req, res) => {
        const reply = answer(200)
        res.writeHead(reply.status, { 'Content-Type': 'application/json' })
        res.end(reply.body)
        req.resume()
      })
      await new Promise<void>((resolve) =>
        server.listen(0, '127.0.0.1', resolve),
      )
      url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    })
    after(async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    })

    it('OSC9 works over http:// when allowed and reads error reasons in every form', async () => {
      const plain = new OpenSearchClient(
        { url, username: 'a', password: 'b' },
        { allowHttp: true },
      )
      try {
        answer = (): { status: number; body: string } => ({
          status: 200,
          body: 'not json',
        })
        assert.equal(
          (await failure(() => plain.health())).message,
          'GET /_cluster/health: the answer is not JSON',
        )
        answer = (): { status: number; body: string } => ({
          status: 400,
          body: '{"error":"plain reason"}',
        })
        assert.equal(
          (await failure(() => plain.health())).message,
          'GET /_cluster/health: 400 plain reason',
        )
        answer = (): { status: number; body: string } => ({
          status: 400,
          body: '{"message":"a message"}',
        })
        assert.equal(
          (await failure(() => plain.health())).message,
          'GET /_cluster/health: 400 a message',
        )
        answer = (): { status: number; body: string } => ({
          status: 400,
          body: 'text reason',
        })
        assert.equal(
          (await failure(() => plain.health())).message,
          'GET /_cluster/health: 400 text reason',
        )
        answer = (): { status: number; body: string } => ({
          status: 400,
          body: '{}',
        })
        assert.equal(
          (await failure(() => plain.health())).message,
          'GET /_cluster/health: 400 {}',
        )
        answer = (): { status: number; body: string } => ({
          status: 200,
          body: '',
        })
        assert.deepEqual(await plain.bulk([]), [])
        assert.deepEqual(await plain.catIndices(['x-*']), [])
        answer = (): { status: number; body: string } => ({
          status: 200,
          body: '{"updated_indices": null}',
        })
        assert.equal(await plain.changePolicy(['x-*'], 'p'), 0)
        answer = (): { status: number; body: string } => ({
          status: 200,
          body: '[{"index":"x-1"}]',
        })
        assert.deepEqual(await plain.catIndices(['x-*']), [
          { index: 'x-1', docsCount: 0 },
        ])
        answer = (): { status: number; body: string } => ({
          status: 200,
          body: '{"index_templates":[]}',
        })
        assert.equal(await plain.indexTemplate('x'), undefined)
      } finally {
        await plain.close()
      }
    })
  })
})
