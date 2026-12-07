import assert from 'node:assert/strict'
import { describe, it } from 'mocha'
import { asDiscoveredDevice, asEngineDevices } from './testDevices.js'

describe('Test devices cleaners', () => {
  it('U29 keeps a listed device’s statusMessage, and leaves it out of a ready one', () => {
    const { devices } = asEngineDevices({
      ok: true,
      devices: [
        {
          id: 'RFCW208HXPL@w1',
          platform: 'android',
          kind: 'device',
          state: 'unauthorized',
          ready: false,
          statusMessage: 'Allow USB debugging on the phone (tap Always allow)',
        },
        { id: 'a-1@w1', platform: 'android', state: 'device', ready: true },
      ],
    })
    assert.equal(
      devices[0]?.statusMessage,
      'Allow USB debugging on the phone (tap Always allow)',
    )
    assert.equal(devices[0]?.ready, false)
    assert.equal(devices[1]?.statusMessage, undefined)
    assert.throws(() =>
      asEngineDevices({ devices: [{ id: 'x', statusMessage: 3 }] }),
    )
  })

  it('U28 keeps a reported device’s ready and statusMessage', () => {
    const device = asDiscoveredDevice({
      id: 'RFCW208HXPL',
      state: 'unauthorized',
      ready: false,
      statusMessage: 'Allow USB debugging on the phone (tap Always allow)',
    })
    assert.equal(device.ready, false)
    assert.equal(
      device.statusMessage,
      'Allow USB debugging on the phone (tap Always allow)',
    )
  })
})
