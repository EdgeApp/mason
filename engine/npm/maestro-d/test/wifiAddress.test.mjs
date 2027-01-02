// engine/e2e/trafficShape.e2e.ts finds the phone by the hub's own cases.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

import { pickWifiAddress } from '../../../e2e/wifiAddress.mjs'

const { cases } = JSON.parse(readFileSync(new URL('../../../pkg/hubd/testdata/wifi-address/cases.json', import.meta.url), 'utf8'))
const text = (lines) => (lines ?? []).join('\n')

assert(cases.length > 0)
for (const c of cases) {
  test(c.name, () => {
    const ip = pickWifiAddress({ addr: text(c.addr), routes: text(c.routes), status: text(c.status) })
    assert.equal(ip ?? '', c.ip)
  })
}
