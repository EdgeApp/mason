import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { beforeEach, describe, it } from 'mocha'
import { migrateMaster } from './schema.js'
import { stageNode, type StageNodeSources } from './stageNode.js'

describe('The stage node resolver', () => {
  let db: DatabaseSync
  let live: Map<string, { name: string; label: string }>
  let providers: Map<string, string>
  let sources: StageNodeSources
  const node = (fingerprint: string, name: string, host: string): void => {
    db.prepare(
      "INSERT INTO nodes(fingerprint,public_key,certificate_hash,role,host,port,name,added_at,removed) VALUES(?,'k','h','worker',?,0,?,0,1)",
    ).run(fingerprint, host, name)
  }
  const machine = (id: number, pool: string, fingerprint: string): void => {
    db.prepare(
      "INSERT INTO cloud_machines(id,pool,fingerprint,size,state,created_at,destroyed_at) VALUES(?,?,?,'s-1',?,0,1)",
    ).run(id, pool, fingerprint, 'destroyed')
  }
  const cloudHost = (
    name: string,
    provider: string,
    fingerprint: string,
    created: number,
  ): void => {
    db.prepare(
      "INSERT INTO cloud_hosts(name,account,provider,region,size,image,fingerprint,state,created_at,updated_at) VALUES(?,'a',?,'sfo3','s-1','i',?,'removed',?,?)",
    ).run(name, provider, fingerprint, created, created)
  }
  beforeEach(() => {
    db = new DatabaseSync(':memory:')
    migrateMaster(db)
    live = new Map()
    providers = new Map()
    sources = {
      db,
      live: (fingerprint): { name: string; label: string } | undefined =>
        live.get(fingerprint),
      machineProvider: (fingerprint): string | undefined =>
        providers.get(fingerprint),
    }
  })

  it('U1 names a live node by the registry, whatever is stored, and never gone', () => {
    live.set('fp-live', { name: 'ses_9', label: 'NoMac: ses_9' })
    node('fp-live', 'old-name', 'nomac:ses_9')
    assert.deepEqual(stageNode(sources, 'fp-live', 'stored'), {
      name: 'ses_9',
      label: 'NoMac: ses_9',
    })
    assert.deepEqual(stageNode(sources, 'fp-live', null), {
      name: 'ses_9',
      label: 'NoMac: ses_9',
    })
  })

  it('U2 names a departed node by its stored name, prefixed by its nomac address, pool machine or cloud host, gone', () => {
    node('fp-mac', 'renamed', 'nomac:ses_1')
    assert.deepEqual(stageNode(sources, 'fp-mac', 'ses_1'), {
      name: 'ses_1',
      label: 'NoMac: ses_1',
      gone: true,
    })
    machine(5, 'android', 'fp-do')
    providers.set('fp-do', 'digitalocean')
    assert.deepEqual(stageNode(sources, 'fp-do', 'box'), {
      name: 'box',
      label: 'DO: box',
      gone: true,
    })
    cloudHost('worker-sfo-1', 'digitalocean', 'fp-host', 1)
    assert.deepEqual(stageNode(sources, 'fp-host', 'worker-sfo-1'), {
      name: 'worker-sfo-1',
      label: 'DO: worker-sfo-1',
      gone: true,
    })
    // A machine row whose provider is unknown gives no prefix.
    machine(6, 'gone-pool', 'fp-unknown')
    assert.deepEqual(stageNode(sources, 'fp-unknown', 'plain'), {
      name: 'plain',
      label: 'plain',
      gone: true,
    })
    // Nothing gives a provider: the stored name alone.
    assert.deepEqual(stageNode(sources, 'fp-none', 'mac-mini-7'), {
      name: 'mac-mini-7',
      label: 'mac-mini-7',
      gone: true,
    })
  })

  it('U3 names a departed node with nothing stored by its removed nodes row, prefixed the same way', () => {
    node('fp-mac', 'ses_1', 'nomac:ses_1')
    assert.deepEqual(stageNode(sources, 'fp-mac', null), {
      name: 'ses_1',
      label: 'NoMac: ses_1',
      gone: true,
    })
    node('fp-do', 'droplet-1', '10.0.0.2')
    machine(7, 'android', 'fp-do')
    providers.set('fp-do', 'digitalocean')
    assert.deepEqual(stageNode(sources, 'fp-do', undefined), {
      name: 'droplet-1',
      label: 'DO: droplet-1',
      gone: true,
    })
    node('fp-plain', 'mini', '10.0.0.3')
    assert.deepEqual(stageNode(sources, 'fp-plain', null), {
      name: 'mini',
      label: 'mini',
      gone: true,
    })
  })

  it('U4 names a pool machine known only by its row as <pool> #<id>, the newest row for the key', () => {
    machine(3061, 'nomac', 'fp-pool')
    providers.set('fp-pool', 'nomac')
    assert.deepEqual(stageNode(sources, 'fp-pool', null), {
      name: 'nomac #3061',
      label: 'nomac #3061',
      gone: true,
    })
    machine(3070, 'nomac', 'fp-pool')
    assert.deepEqual(stageNode(sources, 'fp-pool', null), {
      name: 'nomac #3070',
      label: 'nomac #3070',
      gone: true,
    })
  })

  it('U5 names a removed cloud host by its name with its provider, the newest row for the key', () => {
    cloudHost('worker-old', 'digitalocean', 'fp-host', 1)
    cloudHost('worker-sfo-1', 'digitalocean', 'fp-host', 2)
    assert.deepEqual(stageNode(sources, 'fp-host', null), {
      name: 'worker-sfo-1',
      label: 'DO: worker-sfo-1',
      gone: true,
    })
  })

  it('U6 has no name for a key nothing matches', () => {
    assert.equal(stageNode(sources, 'fp-nothing', null), undefined)
    assert.equal(stageNode(sources, 'fp-nothing', undefined), undefined)
  })
})
