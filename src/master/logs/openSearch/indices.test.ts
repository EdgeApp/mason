import assert from 'node:assert/strict'
import { after, before, beforeEach, describe, it } from 'mocha'
import { FakeOpenSearch } from '../../../test/fakeOpenSearch.js'
import { OpenSearchClient, OpenSearchError } from './client.js'
import {
  checkIndexPrefix,
  dayOf,
  firstKeptDay,
  indexName,
  indexTemplates,
  installIndices,
  parseIndexName,
  policyName,
  retentionPolicy,
  STREAM_INDEX,
  streamPatterns,
} from './indices.js'

// Request bodies are read field by field in assertions.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any

/** Whether an index pattern `<p>-*`-style glob matches a name. */
function globMatches(pattern: string, name: string): boolean {
  return new RegExp(
    `^${pattern
      .split('*')
      .map((s) => s.replace(/[.+?^${}()|[\]\\-]/g, '\\$&'))
      .join('.*')}$`,
  ).test(name)
}

describe('OpenSearch indices', () => {
  let fake: FakeOpenSearch
  let client: OpenSearchClient

  before(async () => {
    fake = new FakeOpenSearch()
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
  beforeEach(() => {
    fake.templates.clear()
    fake.policies.clear()
    fake.indices.clear()
    fake.changePolicies.length = 0
    fake.requests.length = 0
    fake.refusePolicy = undefined
    fake.ism = true
  })

  it('OSI1 the prefix rule refuses stream words and malformed prefixes, and accepts the rest', () => {
    for (const bad of ['mason-ssh', 'a-system-b', 'x-device', 'rejected'])
      assert.throws(
        () => checkIndexPrefix(bad),
        /cannot contain the word (ssh|system|device|rejected)$/,
        bad,
      )
    for (const bad of [
      '-a',
      'a--b',
      'a-',
      'a'.repeat(32),
      'Mason',
      '1a',
      'a_b',
      '',
    ])
      assert.throws(() => checkIndexPrefix(bad), /hyphen-separated words/, bad)
    for (const good of [
      'mason',
      'mason-b',
      'devices',
      'a'.repeat(31),
      'e1-ab12',
    ])
      assert.equal(checkIndexPrefix(good), good)
  })

  it('OSI2 names indices by UTC day, around midnight UTC', () => {
    const midnight = Date.UTC(2026, 11, 2)
    assert.equal(
      indexName('mason', 'device-commands', midnight - 1),
      'mason-device-commands-2026.12.01',
    )
    assert.equal(
      indexName('mason', 'device-commands', midnight),
      'mason-device-commands-2026.12.02',
    )
    assert.equal(
      indexName('mason', 'system', Date.UTC(2027, 0, 1, 23, 59, 59, 999)),
      'mason-system-2027.01.01',
    )
    assert.equal(dayOf(Date.parse('2026-12-02T23:30:00-08:00')), '2026.12.03')
    assert.deepEqual(STREAM_INDEX, {
      device_command: 'device-commands',
      ssh_session: 'ssh',
      system: 'system',
    })
    assert.deepEqual(parseIndexName('mason', 'mason-ssh-2026.12.02'), {
      stream: 'ssh',
      day: midnight,
    })
    assert.equal(parseIndexName('mason', 'mason-b-ssh-2026.12.02'), undefined)
    assert.equal(parseIndexName('mason', 'other-ssh-2026.12.02'), undefined)
    assert.equal(parseIndexName('mason', 'mason-ssh-2026.02.31'), undefined)
    assert.equal(parseIndexName('mason', 'mason-logs-2026.12.02'), undefined)
    assert.equal(firstKeptDay(midnight + 5000, 30), midnight - 30 * 86_400_000)
  })

  it('OSI3 the four templates map every field, with dynamic false, unindexed objects and no policy_id setting', () => {
    const templates = indexTemplates('mason')
    assert.deepEqual(
      templates.map((t) => t.name),
      ['mason-device-commands', 'mason-ssh', 'mason-system', 'mason-rejected'],
    )
    for (const { name, body } of templates as Json[]) {
      assert.deepEqual(body.index_patterns, [`${name}-*`])
      assert.equal(body.priority, 100)
      assert.deepEqual(body.template.settings, {
        number_of_shards: 1,
        auto_expand_replicas: '0-1',
        refresh_interval: '5s',
      })
      assert.equal(body.template.mappings.dynamic, false)
      assert.match(body._meta.mason, /^[0-9a-f]{16}$/)
      assert(!JSON.stringify(body).includes('policy_id'))
    }
    const [commands, ssh, system, rejected] = templates.map(
      (t) => (t.body as Json).template.mappings.properties,
    )
    assert.deepEqual(Object.keys(commands).sort(), [
      'argsRedacted',
      'at',
      'clientAddress',
      'clientLabel',
      'costUsd',
      'deviceId',
      'deviceModel',
      'durationMs',
      'entryNode',
      'error',
      'flowId',
      'id',
      'kind',
      'leaseId',
      'name',
      'node',
      'platform',
      'principal',
      'result',
      'spoolDropped',
    ])
    assert.deepEqual(commands.argsRedacted, { type: 'object', enabled: false })
    assert.deepEqual(commands.error, { type: 'text' })
    assert.deepEqual(commands.at, { type: 'date' })
    assert.deepEqual(commands.durationMs, { type: 'long' })
    assert.deepEqual(commands.costUsd, { type: 'double' })
    assert.deepEqual(commands.deviceId, { type: 'keyword' })
    assert.deepEqual(ssh.forwards, { type: 'object', enabled: false })
    assert.deepEqual(ssh.start, { type: 'date' })
    assert.deepEqual(ssh.end, { type: 'date' })
    assert.deepEqual(system.text, {
      type: 'text',
      fields: { raw: { type: 'keyword', ignore_above: 8191 } },
    })
    assert.deepEqual(rejected.data, {
      type: 'keyword',
      index: false,
      doc_values: false,
    })
    assert.deepEqual(Object.keys(rejected).sort(), [
      'at',
      'data',
      'id',
      'reason',
      'stream',
    ])
  })

  it('OSI4 the policy deletes at retentionDays + 1 and its ism_template lists exactly the four stream patterns', () => {
    for (const [days, age] of [
      [30, '31d'],
      [90, '91d'],
      [365, '366d'],
    ] as const) {
      const { policy } = retentionPolicy('mason', days) as Json
      assert.equal(policy.default_state, 'hot')
      assert.deepEqual(policy.states[0].transitions, [
        { state_name: 'delete', conditions: { min_index_age: age } },
      ])
      assert.deepEqual(policy.states[1], {
        name: 'delete',
        actions: [{ delete: {} }],
        transitions: [],
      })
      assert.deepEqual(policy.ism_template, [
        {
          index_patterns: [
            'mason-device-commands-*',
            'mason-ssh-*',
            'mason-system-*',
            'mason-rejected-*',
          ],
          priority: 100,
        },
      ])
      assert.match(policy.description, /\[mason:[0-9a-f]{16}\]$/)
    }
    assert.equal(policyName('mason-b'), 'mason-b-logs')
  })

  it('OSI5 installs the templates and the policy, and installing twice sends no second write', async () => {
    const first = await installIndices(client, 'mason', 30)
    assert.deepEqual(first, {
      templatesWritten: 4,
      retention: 'ism',
      policyWritten: true,
    })
    assert.deepEqual([...fake.templates.keys()].sort(), [
      'mason-device-commands',
      'mason-rejected',
      'mason-ssh',
      'mason-system',
    ])
    assert.equal(
      (fake.policies.get('mason-logs')!.policy as Json).states[0].transitions[0]
        .conditions.min_index_age,
      '31d',
    )
    assert.deepEqual(fake.changePolicies, [])
    fake.requests.length = 0
    const second = await installIndices(client, 'mason', 30)
    assert.deepEqual(second, {
      templatesWritten: 0,
      retention: 'ism',
      policyWritten: false,
    })
    assert.deepEqual(
      fake.requests.filter((r) => r.method !== 'GET').map((r) => r.path),
      [],
    )
  })

  it('OSI6 a changed policy is replaced at its seq_no and followed by change_policy on the four patterns', async () => {
    await installIndices(client, 'mason', 30)
    // With no index yet, a changed policy moves nothing: OpenSearch refuses change_policy then.
    assert.equal(
      (await installIndices(client, 'mason', 60)).policyWritten,
      true,
    )
    assert.deepEqual(fake.changePolicies, [])
    fake.indices.set('mason-ssh-2026.12.02', new Map())
    fake.indices.set('mason-b-ssh-2026.12.02', new Map())
    const seqNo = fake.policies.get('mason-logs')!.seqNo
    fake.requests.length = 0
    const result = await installIndices(client, 'mason', 90)
    assert.deepEqual(result, {
      templatesWritten: 0,
      retention: 'ism',
      policyWritten: true,
    })
    const put = fake.requests.find((r) => r.method === 'PUT')!
    assert.equal(
      put.path,
      `/_plugins/_ism/policies/mason-logs?if_seq_no=${seqNo}&if_primary_term=1`,
    )
    assert.equal(
      (fake.policies.get('mason-logs')!.policy as Json).states[0].transitions[0]
        .conditions.min_index_age,
      '91d',
    )
    assert.deepEqual(fake.changePolicies, [
      {
        indices:
          'mason-device-commands-*,mason-ssh-*,mason-system-*,mason-rejected-*',
        policyId: 'mason-logs',
      },
    ])
  })

  it('OSI6b a refused change_policy keeps the new policy and says the existing indices did not move', async () => {
    await installIndices(client, 'mason', 30)
    fake.indices.set('mason-system-2026.12.02', new Map())
    const original = client.changePolicy.bind(client)
    client.changePolicy = async (): Promise<number> => {
      throw new OpenSearchError(
        'refused',
        'POST /_plugins/_ism/change_policy: 400 nope',
        400,
      )
    }
    try {
      const result = await installIndices(client, 'mason', 45)
      assert.equal(result.policyWritten, true)
      assert.equal(result.retention, 'ism')
      assert.match(
        result.message!,
        /did not move the existing indices onto the new policy \(.*400 nope\)/,
      )
      client.changePolicy = async (): Promise<number> => {
        throw new OpenSearchError('unavailable', '503', 503)
      }
      await assert.rejects(installIndices(client, 'mason', 46), /503/)
    } finally {
      client.changePolicy = original
    }
  })

  it('OSI7 a refused policy or a cluster without ISM leaves retention to the master, with the message', async () => {
    fake.refusePolicy =
      'New policy mason-logs has an ISM template with index pattern [mason-ssh-*] matching existing policy templates'
    const refused = await installIndices(client, 'mason', 30)
    assert.equal(refused.retention, 'master')
    assert.equal(refused.templatesWritten, 4)
    assert.match(
      refused.message!,
      /OpenSearch refused the retention policy \(.*matching existing policy templates\)/,
    )
    fake.refusePolicy = undefined
    fake.ism = false
    const noIsm = await installIndices(client, 'mason', 30)
    assert.equal(noIsm.retention, 'master')
    assert.match(noIsm.message!, /no Index State Management/)
    fake.ism = true
    const originalPut = client.putPolicy.bind(client)
    client.putPolicy = async (): Promise<void> => {
      throw new OpenSearchError(
        'unavailable',
        'PUT /_plugins/_ism/policies/mason-logs: 503 busy',
        503,
      )
    }
    try {
      await assert.rejects(installIndices(client, 'mason', 30), /503 busy/)
    } finally {
      client.putPolicy = originalPut
    }
    await assert.rejects(installIndices(client, 'Bad', 30), /hyphen-separated/)
  })

  it("OSI8 two prefixes on one cluster: neither prefix's templates, policy or change_policy touch the other's indices", async () => {
    await installIndices(client, 'mason', 30)
    await installIndices(client, 'mason-b', 30)
    fake.indices.set('mason-ssh-2026.12.02', new Map())
    fake.indices.set('mason-b-ssh-2026.12.02', new Map())
    await installIndices(client, 'mason', 90)
    assert.equal(fake.changePolicies.length, 1)
    const names = (prefix: string): string[] =>
      ['device-commands', 'ssh', 'system', 'rejected'].map(
        (s) => `${prefix}-${s}-2026.12.02`,
      )
    const patterns = (prefix: string): string[] => [
      ...indexTemplates(prefix).flatMap(
        (t) => (t.body as Json).index_patterns as string[],
      ),
      ...((retentionPolicy(prefix, 30) as Json).policy.ism_template[0]
        .index_patterns as string[]),
      ...streamPatterns(prefix),
    ]
    for (const [mine, theirs] of [
      ['mason', 'mason-b'],
      ['mason-b', 'mason'],
    ]) {
      for (const pattern of patterns(mine!))
        for (const name of names(theirs!))
          assert(!globMatches(pattern, name), `${pattern} matches ${name}`)
      for (const name of names(mine!))
        assert(patterns(mine!).some((p) => globMatches(p, name)))
    }
    for (const call of fake.changePolicies)
      for (const pattern of call.indices.split(','))
        for (const name of names('mason-b')) assert(!globMatches(pattern, name))
  })
})
