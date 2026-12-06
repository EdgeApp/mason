import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync } from 'node:fs'
import { hostname, networkInterfaces } from 'node:os'
import path from 'node:path'
import { describe, it } from 'mocha'
import { reachableAddresses, reachableHosts, startNode } from '../node/serve.js'
import { masonHosts } from './masonHosts.js'
import { localOperator } from './roles.js'

describe("The cluster's Mason hosts installApp always allows", function () {
  this.timeout(60_000)

  it('reads each source alone', () => {
    assert.deepEqual(masonHosts({}), [])
    assert.deepEqual(
      masonHosts({ masterOrigin: 'https://Mason.Example.test:9300' }),
      ['mason.example.test'],
    )
    assert.deepEqual(masonHosts({ ownHosts: ['kefir', '10.0.0.5'] }), [
      '10.0.0.5',
      'kefir',
    ])
    assert.deepEqual(masonHosts({ hostNodes: ['192.0.2.7'] }), ['192.0.2.7'])
    assert.deepEqual(
      masonHosts({
        cloudHosts: [
          { dns: 'builds.example.test', address: '203.0.113.9' },
          { dns: undefined, address: null },
        ],
      }),
      ['203.0.113.9', 'builds.example.test'],
    )
    assert.deepEqual(
      masonHosts({ hostOrigins: { origin: 'https://host.example.test' } }),
      ['host.example.test'],
    )
    assert.deepEqual(
      masonHosts({
        hostOrigins: { workerOrigin: 'https://[2001:db8::1]:8443' },
      }),
      ['2001:db8::1'],
    )
  })

  it('folds case and duplicates, sorts, and skips an unset origin or a host that is not one', () => {
    assert.deepEqual(
      masonHosts({
        masterOrigin: 'https://B.example.test',
        ownHosts: ['b.example.test', 'A.example.test', '[::1]'],
        hostNodes: ['a.example.test', 'bad host/', ''],
        cloudHosts: [{ dns: 'B.EXAMPLE.TEST', address: '*.example.test' }],
        hostOrigins: { origin: 'not a url', workerOrigin: '' },
      }),
      ['::1', 'a.example.test', 'b.example.test'],
    )
    assert.deepEqual(
      masonHosts({ masterOrigin: undefined, hostOrigins: { origin: 7 } }),
      [],
    )
  })

  it("the master's own names stand in for an unset origin; a --listen address is that address alone", () => {
    const all = reachableHosts()
    assert(all.includes(hostname()))
    const addresses = Object.values(networkInterfaces())
      .flatMap((list) => list ?? [])
      .filter((entry) => !entry.internal && !/^fe80:/i.test(entry.address))
      .map((entry) => entry.address)
    for (const address of addresses) assert(all.includes(address), address)
    assert(all.every((entry) => !/^fe80:/i.test(entry)))
    assert.deepEqual(reachableHosts('0.0.0.0'), all)
    assert.deepEqual(reachableHosts('::'), all)
    assert.deepEqual(reachableHosts('10.0.0.5'), ['10.0.0.5'])
    // The same names as the link's printed addresses, without their port.
    assert.deepEqual(
      reachableAddresses(9310).map((entry) =>
        entry.replace(/:9310$/, '').replace(/^\[|\]$/g, ''),
      ),
      all,
    )
    assert.deepEqual(reachableAddresses(9311, '::1'), ['[::1]:9311'])
    // With no master origin, the list still holds them.
    const listed = masonHosts({ ownHosts: all })
    assert(listed.includes(hostname().toLowerCase()))
    if (addresses[0] != null)
      assert(listed.includes(addresses[0].toLowerCase()))
    assert.deepEqual(masonHosts({ ownHosts: reachableHosts('10.0.0.5') }), [
      '10.0.0.5',
    ])
  })

  it('startNode gives the master its web listener’s names', async () => {
    const data = mkdtempSync(
      path.join(realpathSync(process.env.MASON_TEST_ROOT!), 'mason-hosts-'),
    )
    const node = await startNode(
      {
        role: 'master',
        data,
        port: 0,
        listen: '127.0.0.1',
        heartbeatMs: 0,
      },
      () => undefined,
    )
    try {
      const master = node.master!
      assert.deepEqual(master.masonHosts(), ['127.0.0.1'])
      await master.settings.set(localOperator, 'master', {
        origin: 'https://mason.example.test',
      })
      assert.deepEqual(master.masonHosts(), ['127.0.0.1', 'mason.example.test'])
    } finally {
      await node.close()
    }
  })
})
