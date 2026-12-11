import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { after, afterEach, before, beforeEach, describe, it } from 'mocha'
import { main, publishRelease } from './githubPublish.js'

interface Call {
  method: string
  url: string
  auth: string | undefined
  type: string | undefined
  body: Buffer
}

describe('publishRelease', () => {
  let server: Server
  let url = ''
  let calls: Call[] = []
  /** Answers a call with [status, body]; null takes the default. */
  let answer: (call: Call) => [number, string] | null = () => null
  let dir = ''

  before(async () => {
    server = createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', (chunk: Buffer) => chunks.push(chunk))
      req.on('end', () => {
        const call: Call = {
          method: req.method ?? '',
          url: req.url ?? '',
          auth: req.headers.authorization,
          type: req.headers['content-type'],
          body: Buffer.concat(chunks),
        }
        calls.push(call)
        const [status, body] = answer(call) ?? [
          call.method === 'DELETE' ? 204 : 200,
          call.method === 'DELETE'
            ? ''
            : JSON.stringify({
                id: 7,
                html_url: 'https://github.example/r/v1.2.3',
              }),
        ]
        res.writeHead(status, { 'Content-Type': 'application/json' })
        res.end(body)
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  })
  after(() => {
    server.close()
  })
  beforeEach(() => {
    calls = []
    answer = (): null => null
    dir = mkdtempSync(path.join(os.tmpdir(), 'githubPublish-'))
    writeFileSync(path.join(dir, 'a.tar.gz'), 'AAA')
    writeFileSync(path.join(dir, 'SHA256SUMS'), 'sums')
  })
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  const options = (
    over: Partial<Parameters<typeof publishRelease>[0]> = {},
  ): Parameters<typeof publishRelease>[0] => ({
    repo: 'o/r',
    tag: 'v1.2.3',
    target: 'c'.repeat(40),
    title: 'Mason 1.2.3',
    notes: 'Mason 1.2.3',
    prerelease: false,
    files: [path.join(dir, 'a.tar.gz'), path.join(dir, 'SHA256SUMS')],
    token: 'tok',
    apiUrl: url,
    uploadUrl: `${url}/`,
    ...over,
  })

  it('creates a draft at the commit, uploads every file, then publishes it as latest', async () => {
    const logged: string[] = []
    const html = await publishRelease(
      options({ log: (text) => logged.push(text) }),
    )
    assert.equal(html, 'https://github.example/r/v1.2.3')
    assert.deepEqual(
      calls.map((c) => `${c.method} ${c.url}`),
      [
        'POST /repos/o/r/releases',
        'POST /repos/o/r/releases/7/assets?name=a.tar.gz',
        'POST /repos/o/r/releases/7/assets?name=SHA256SUMS',
        'PATCH /repos/o/r/releases/7',
      ],
    )
    assert.ok(calls.every((c) => c.auth === 'Bearer tok'))
    assert.deepEqual(JSON.parse(calls[0]!.body.toString()), {
      tag_name: 'v1.2.3',
      target_commitish: 'c'.repeat(40),
      name: 'Mason 1.2.3',
      body: 'Mason 1.2.3',
      draft: true,
      prerelease: false,
    })
    assert.equal(calls[1]!.type, 'application/octet-stream')
    assert.equal(calls[1]!.body.toString(), 'AAA')
    assert.equal(calls[2]!.body.toString(), 'sums')
    assert.deepEqual(JSON.parse(calls[3]!.body.toString()), {
      draft: false,
      make_latest: 'true',
    })
    assert.equal(logged.length, 4)
  })

  it('never marks a prerelease latest', async () => {
    await publishRelease(options({ prerelease: true }))
    assert.equal(JSON.parse(calls[0]!.body.toString()).prerelease, true)
    assert.equal(JSON.parse(calls.at(-1)!.body.toString()).make_latest, 'false')
  })

  it('deletes the draft when an upload fails, and publishes nothing', async () => {
    answer = (c): [number, string] | null =>
      c.url.includes('SHA256SUMS') ? [422, 'bad'] : null
    await assert.rejects(
      publishRelease(options()),
      /Uploading SHA256SUMS answered 422: bad/,
    )
    assert.deepEqual(
      calls.map((c) => c.method),
      ['POST', 'POST', 'POST', 'DELETE'],
    )
  })

  it('fails when the release cannot be created', async () => {
    answer = (c): [number, string] | null =>
      c.method === 'POST' ? [422, 'exists'] : null
    await assert.rejects(publishRelease(options()), /answered 422: exists/)
    assert.equal(calls.length, 1)
  })

  it('refuses two files with one name', async () => {
    await assert.rejects(
      publishRelease(
        options({ files: [path.join(dir, 'a.tar.gz'), 'x/a.tar.gz'] }),
      ),
      /Two files would upload as a.tar.gz/,
    )
    assert.equal(calls.length, 0)
  })

  describe('main', () => {
    const quiet = <T>(fn: () => Promise<T>): Promise<T> => {
      const error = console.error
      console.error = (): void => {}
      return fn().finally((): void => {
        console.error = error
      })
    }
    const args = (): string[] => [
      '--repo',
      'o/r',
      '--tag',
      'v1.2.3',
      '--target',
      'c'.repeat(40),
      '--title',
      'Mason 1.2.3',
      '--notes',
      'Mason 1.2.3',
      path.join(dir, 'a.tar.gz'),
    ]

    it('publishes with GH_TOKEN', async () => {
      const code = await main(
        [...args(), '--prerelease'],
        { GH_TOKEN: 'tok' },
        { apiUrl: url, uploadUrl: url, log: () => {} },
      )
      assert.equal(code, 0)
      assert.equal(calls.length, 3)
      assert.equal(calls[0]!.auth, 'Bearer tok')
      assert.equal(JSON.parse(calls[0]!.body.toString()).prerelease, true)
    })

    it('answers 2 without a token, an option, a value or a file', async () => {
      assert.equal(await quiet(() => main(args(), {})), 2)
      assert.equal(
        await quiet(() => main(args().slice(2), { GH_TOKEN: 't' })),
        2,
      )
      assert.equal(await quiet(() => main(['--repo'], { GH_TOKEN: 't' })), 2)
      assert.equal(
        await quiet(() => main(args().slice(0, -1), { GH_TOKEN: 't' })),
        2,
      )
      assert.equal(calls.length, 0)
    })

    it('answers 1 when publishing fails', async () => {
      answer = (): [number, string] => [500, 'down']
      const code = await quiet(() =>
        main(args(), { GH_TOKEN: 'tok' }, { apiUrl: url, uploadUrl: url }),
      )
      assert.equal(code, 1)
    })
  })
})
