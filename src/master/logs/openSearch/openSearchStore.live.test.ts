import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { after, before, describe, it } from 'mocha'
import type {
  DeviceCommandRecord,
  SshSessionRecord,
  SystemLogLine,
} from '../../../shared/api/logs.js'
import { LogReadError } from '../store.js'
import type { OutboxRow } from '../types.js'
import { OpenSearchClient } from './client.js'
import {
  indexTemplates,
  installIndices,
  policyName,
  streamPatterns,
} from './indices.js'
import {
  OpenSearchLogStore,
  OpenSearchSystemSource,
} from './openSearchStore.js'

// The store against a real OpenSearch, under a random prefix it deletes
// afterwards. Runs only with MASON_TEST_OPENSEARCH_URL, _USER, _PASSWORD_FILE
// and _CA set (E1 and E5); skips otherwise, so CI and the full gate skip it.

// Policies and templates are read field by field in assertions.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any

const env = process.env
const configured =
  env.MASON_TEST_OPENSEARCH_URL != null &&
  env.MASON_TEST_OPENSEARCH_USER != null &&
  env.MASON_TEST_OPENSEARCH_PASSWORD_FILE != null &&
  env.MASON_TEST_OPENSEARCH_CA != null

const DAY = 86_400_000

describe('OpenSearchLogStore against a real OpenSearch', function () {
  this.timeout(120_000)
  const tag = randomBytes(4).toString('hex')
  const prefix = `live-${tag}`
  const prefixB = `live-${tag}-b`
  let client: OpenSearchClient
  let store: OpenSearchLogStore
  let retention = 30
  let seq = 0
  const row = (
    stream: OutboxRow['stream'],
    record: { id: string },
    at: number,
  ): OutboxRow => ({
    seq: ++seq,
    stream,
    id: record.id,
    at,
    data: JSON.stringify(record),
  })

  before(function () {
    if (!configured) this.skip()
    client = new OpenSearchClient({
      url: env.MASON_TEST_OPENSEARCH_URL!,
      username: env.MASON_TEST_OPENSEARCH_USER!,
      password: readFileSync(
        env.MASON_TEST_OPENSEARCH_PASSWORD_FILE!,
        'utf8',
      ).replace(/\r?\n$/, ''),
      caCertificate: readFileSync(env.MASON_TEST_OPENSEARCH_CA!, 'utf8'),
    })
    store = new OpenSearchLogStore({
      client,
      prefix,
      retentionDays: (): number => retention,
    })
  })
  after(async function () {
    if (!configured) return
    for (const p of [prefix, prefixB]) {
      const indices = await client.catIndices(streamPatterns(p))
      await client.deleteIndices(indices.map((i) => i.index))
      for (const { name } of indexTemplates(p))
        await client.deleteIndexTemplate(name)
      await client.deletePolicy(policyName(p))
    }
    await store.close()
  })

  it('OSL1 the cluster is OpenSearch 2.x and takes the templates and the 31-day policy, once', async () => {
    const info = await client.info()
    assert.equal(info.distribution, 'opensearch')
    const first = await installIndices(client, prefix, 30)
    assert.deepEqual(first, {
      templatesWritten: 4,
      retention: 'ism',
      policyWritten: true,
    })
    const again = await installIndices(client, prefix, 30)
    assert.deepEqual(again, {
      templatesWritten: 0,
      retention: 'ism',
      policyWritten: false,
    })
    const template = (await client.indexTemplate(
      `${prefix}-device-commands`,
    )) as Json
    assert.deepEqual(template.index_patterns, [`${prefix}-device-commands-*`])
    assert.equal(String(template.template.mappings.dynamic), 'false')
    assert.equal(
      template.template.mappings.properties.argsRedacted.enabled,
      false,
    )
    const policy = (await client.policy(policyName(prefix)))!.policy as Json
    assert.equal(
      policy.states[0].transitions[0].conditions.min_index_age,
      '31d',
    )
    assert.deepEqual(
      policy.ism_template[0].index_patterns,
      streamPatterns(prefix),
    )
  })

  it('OSL2 device commands with typed text, redacted values, a 4,096-character string and a 1,000-character error read back unchanged', async () => {
    const now = Date.now()
    const records: DeviceCommandRecord[] = Array.from(
      { length: 5 },
      (_, n) => ({
        id: `${tag}:dc:${n}`,
        at: new Date(now - n * 1000).toISOString(),
        node: 'w1',
        deviceId: 'pixel-1@w1',
        deviceModel: 'Pixel 8',
        platform: 'android',
        principal: 'key:k1',
        kind: 'step',
        name: 'inputText',
        argsRedacted: {
          text: `typed-${n}`,
          password: { redacted: 12 },
          long: 'y'.repeat(4096),
          nested: {
            env: { API_HOST: 'api.example.test', API_TOKEN: { redacted: 40 } },
            list: [1, 'two', { three: 3 }],
          },
        },
        result: 'failed',
        error: `plain error ${n} `.padEnd(1000, 'x'),
        durationMs: 12,
      }),
    )
    // The same key with another shape is accepted: argsRedacted is not indexed.
    records.push({
      ...records[0]!,
      id: `${tag}:dc:shape`,
      at: new Date(now - 10_000).toISOString(),
      argsRedacted: { text: { redacted: 9 }, long: 42, nested: 'flat' },
    })
    await store.write(
      records.map((r) => row('device_command', r, Date.parse(r.at))),
    )
    await client.refresh(streamPatterns(prefix))
    const page = await store.deviceCommands({
      device: 'pixel-1@w1',
      limit: 100,
    })
    assert.deepEqual(page.records, records)
    assert.equal(page.records[0]!.error!.length, 1000)
    assert.equal((page.records[0]!.argsRedacted.long as string).length, 4096)
    assert.equal(await store.rejectedCount(), 0)
  })

  it("OSL3 a malformed row, an id over 512 bytes and a command under another id are dropped and counted, the write resolving (D8, D10), and kept in -rejected- with the reason; an SSH session's end replaces its start", async () => {
    const now = Date.now()
    const bad = {
      id: `${tag}:bad`,
      at: new Date(now).toISOString(),
      node: 'w1',
      durationMs: 'slow',
    }
    const start = now - 60_000
    const session: SshSessionRecord = {
      id: `${tag}:ssh`,
      node: 'm',
      principal: 'key:k1',
      machine: 'machine-1',
      transport: 'websocket',
      start: new Date(start).toISOString(),
      bytesIn: 0,
      bytesOut: 0,
      forwards: [],
    }
    const ended: SshSessionRecord = {
      ...session,
      end: new Date(now).toISOString(),
      endReason: 'client',
      bytesIn: 5,
      bytesOut: 6,
      forwards: [{ host: '127.0.0.1', port: 22, bytes: 11 }],
    }
    // OpenSearch fails a whole _bulk request over one _id past 512 bytes:
    // the store never sends one, so the rows beside it are still indexed.
    const long = { ...bad, id: `${tag}:${'x'.repeat(600)}`, durationMs: 1 }
    const other = { ...bad, id: `${tag}:other`, durationMs: 1 }
    const before = store.rejectedRows
    await store.write([
      row('device_command', bad, now),
      row('device_command', long, now),
      { ...row('device_command', other, now), id: `${tag}:row` },
      row('ssh_session', session, start),
    ])
    assert.equal(store.rejectedRows - before, 3)
    await store.write([row('ssh_session', ended, now)])
    await client.refresh(streamPatterns(prefix))
    const rejected = await client.search<Json>([`${prefix}-rejected-*`], {
      size: 10,
      sort: [{ id: 'asc' }],
    })
    assert.deepEqual(
      rejected.hits.hits.map((hit) => [hit._source.id, hit._source.reason]),
      [
        [`${tag}:bad`, rejected.hits.hits[0]!._source.reason],
        [`${tag}:row`, "the record's id is not the row's id"],
        [long.id, 'the id is 609 bytes, not 1 to 512'],
      ],
    )
    assert.match(
      rejected.hits.hits[0]!._source.reason,
      /^400 mapper_parsing_exception/,
    )
    assert.deepEqual((await store.sshSessions({ limit: 10 })).records, [ended])
    assert.deepEqual(
      (await store.sshSessions({ open: true, limit: 10 })).records,
      [],
    )
  })

  it('OSL4 system lines through OpenSearchSystemSource: node, source, q with wildcards escaped, and the cursor', async () => {
    const now = Date.now()
    const lines: SystemLogLine[] = Array.from({ length: 12 }, (_, j) => ({
      // The same byte offsets in two files: j and j + 6 share one.
      id: `w${(j % 2) + 1}:engine:${j < 6 ? 'file-a' : 'file-b'}:${120 + 1000 * (j % 6)}`,
      at: new Date(now - j * 1000).toISOString(),
      node: `w${(j % 2) + 1}`,
      role: 'worker',
      source: j % 3 === 0 ? 'masond' : 'engine',
      text:
        j === 2
          ? 'restart [a*b?] done'
          : j === 4
            ? 'restart [axxb!] done'
            : `request ${j}`,
    }))
    await store.write(lines.map((l) => row('system', l, Date.parse(l.at))))
    await client.refresh(streamPatterns(prefix))
    const source = new OpenSearchSystemSource(client, prefix)
    const w1 = await source.lines({ node: 'w1', limit: 4 })
    assert.equal(w1.records.length, 4)
    const rest = await source.lines({ node: 'w1', limit: 4, before: w1.next! })
    assert.equal(rest.records.length, 2)
    assert.equal(rest.next, undefined)
    assert.deepEqual(
      (await source.lines({ node: 'w1', q: '[a*b?]', limit: 10 })).records.map(
        (l) => l.text,
      ),
      ['restart [a*b?] done'],
    )
    assert.equal(
      (await source.lines({ node: 'w1', source: 'masond', limit: 10 })).records
        .length,
      2,
    )
    assert.deepEqual(await source.lines({ node: 'never-seen', limit: 10 }), {
      records: [],
    })
    const unreachable = new OpenSearchClient({
      url: 'https://127.0.0.1:1',
      username: 'a',
      password: 'b',
    })
    await assert.rejects(
      new OpenSearchSystemSource(unreachable, prefix).lines({
        node: 'w1',
        limit: 1,
      }),
      (e: unknown) => e instanceof LogReadError && e.status === 503,
    )
    await unreachable.close()
  })

  it('OSL5 prune deletes only past the retention and only this prefix; 90 days moves the policy to 91', async () => {
    await installIndices(client, prefixB, 30)
    const storeB = new OpenSearchLogStore({
      client,
      prefix: prefixB,
      retentionDays: (): number => 30,
    })
    const now = Date.now()
    const old = now - 3 * DAY
    const record = (id: string, at: number): DeviceCommandRecord => ({
      id,
      at: new Date(at).toISOString(),
      node: 'w1',
      deviceId: 'old@w1',
      deviceModel: '',
      platform: 'android',
      principal: 'key:k1',
      kind: 'command',
      name: 'tapOn',
      argsRedacted: {},
      result: 'ok',
      durationMs: 1,
    })
    await store.write([row('device_command', record(`${tag}:old`, old), old)])
    await storeB.write([
      row('device_command', record(`${tag}:b-old`, old), old),
    ])
    await client.refresh([
      ...streamPatterns(prefix),
      ...streamPatterns(prefixB),
    ])
    const before = await client.catIndices(streamPatterns(prefix))
    retention = 90
    assert.equal(await store.prune(now + 31 * DAY), 0)
    retention = 30
    const total = before.reduce((sum, i) => sum + i.docsCount, 0)
    assert.equal(await store.prune(now + 31 * DAY), total)
    assert.deepEqual(await client.catIndices(streamPatterns(prefix)), [])
    assert.equal((await client.catIndices(streamPatterns(prefixB))).length, 1)
    const moved = await installIndices(client, prefix, 90)
    assert.equal(moved.policyWritten, true)
    assert.equal(
      ((await client.policy(policyName(prefix)))!.policy as Json).states[0]
        .transitions[0].conditions.min_index_age,
      '91d',
    )
    const status = await store.status()
    assert.equal(status.store, 'opensearch')
  })
})
