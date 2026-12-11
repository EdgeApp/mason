import assert from 'node:assert/strict'
import { describe, it } from 'mocha'
import {
  CapacityError,
  checkFits,
  freeCores,
  freeMemoryMb,
  Lock,
  macosGuests,
  wholeGb,
  type HostResources,
  type LedgerVm,
} from './capacity.js'

const host = (memoryGb: number, cores = 10): HostResources => ({
  cores,
  memoryMb: memoryGb * 1024,
  diskGb: 1000,
  freeDiskGb: 300,
})
const vm = (extra: Partial<LedgerVm> = {}): LedgerVm => ({
  name: 'mason-a',
  os: 'linux',
  cpus: 2,
  memoryMb: 4096,
  running: true,
  mason: true,
  ...extra,
})

describe('VM host capacity', () => {
  it('U2.1 keeps 4 GB for macOS, 1 GB for Mason and 256 MB per running VM and the new one', () => {
    // 8 GB: 8 − 5 − 0.25 = 2.75 → 2 GB with nothing running.
    assert.equal(wholeGb(freeMemoryMb(host(8), [])), 2)
    // 16 GB with one 4 GB VM: 16 − 5 − 0.5 − 4 = 6.5 → 6.
    assert.equal(wholeGb(freeMemoryMb(host(16), [vm()])), 6)
    // 64 GB: 58.75 → 58; with two VMs of 4 and 8 GB: 64 − 5 − 0.75 − 12 = 46.25 → 46.
    assert.equal(wholeGb(freeMemoryMb(host(64), [])), 58)
    assert.equal(
      wholeGb(
        freeMemoryMb(host(64), [vm(), vm({ name: 'b', memoryMb: 8192 })]),
      ),
      46,
    )
    // A stopped VM holds nothing.
    assert.equal(wholeGb(freeMemoryMb(host(64), [vm({ running: false })])), 58)
    // Never below nothing.
    assert.equal(wholeGb(freeMemoryMb(host(4), [])), 0)
  })

  it('U2.2 lets vCPUs fill the cores exactly, and refuses one more', () => {
    const ledger = [vm({ cpus: 6 }), vm({ name: 'b', cpus: 2 })]
    assert.equal(freeCores(host(64), ledger), 2)
    checkFits(
      { os: 'linux', cpus: 2, memoryMb: 1024, diskGb: 20 },
      host(64),
      ledger,
    )
    assert.throws(
      () =>
        checkFits(
          { os: 'linux', cpus: 3, memoryMb: 1024, diskGb: 20 },
          host(64),
          ledger,
        ),
      (error: Error) =>
        error instanceof CapacityError &&
        error.kind === 'capacity' &&
        /3 vCPUs do not fit: 2 of 10 cores are free/.test(error.message),
    )
  })

  it('U2.3 refuses memory one GB over, storage over the free disk, and a third macOS guest counting a foreign one', () => {
    assert.throws(
      () =>
        checkFits(
          { os: 'linux', cpus: 1, memoryMb: 59 * 1024, diskGb: 20 },
          host(64),
          [],
        ),
      /59 GB of memory does not fit: 58 GB is free/,
    )
    checkFits(
      { os: 'linux', cpus: 1, memoryMb: 58 * 1024, diskGb: 20 },
      host(64),
      [],
    )
    assert.throws(
      () =>
        checkFits(
          { os: 'linux', cpus: 1, memoryMb: 1024, diskGb: 310 },
          host(64),
          [],
        ),
      /310 GB of storage does not fit: 300 GB is free/,
    )
    const macs = [
      vm({ os: 'darwin' }),
      vm({ name: 'someone-elses', os: 'darwin', mason: false }),
    ]
    assert.equal(macosGuests(macs), 2)
    assert.throws(
      () =>
        checkFits(
          { os: 'darwin', cpus: 2, memoryMb: 4096, diskGb: 50 },
          host(64),
          macs,
        ),
      /2 macOS VMs already run on this host/,
    )
    // A Linux VM beside them still fits.
    checkFits(
      { os: 'linux', cpus: 2, memoryMb: 4096, diskGb: 20 },
      host(64),
      macs,
    )
    // A stopped macOS VM does not count.
    checkFits({ os: 'darwin', cpus: 2, memoryMb: 4096, diskGb: 50 }, host(64), [
      vm({ os: 'darwin' }),
      vm({ os: 'darwin', running: false }),
    ])
  })

  it('U2.4 runs one task at a time, and goes on after one fails', async () => {
    const lock = new Lock()
    const order: string[] = []
    const slow = lock.run(async () => {
      order.push('a start')
      await new Promise((resolve) => setTimeout(resolve, 20))
      order.push('a end')
      throw new Error('a failed')
    })
    const fast = lock.run(async () => {
      order.push('b')
      return 'b'
    })
    await assert.rejects(slow, /a failed/)
    assert.equal(await fast, 'b')
    assert.deepEqual(order, ['a start', 'a end', 'b'])
  })
})
