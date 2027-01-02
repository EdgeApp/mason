// The most machines a pool may have, apart from what its owner sets, so the
// master's checks and the pages' sheets read one answer.
import { MAX_MACOS_GUESTS } from '../../vmhost/capacity.js'

/** What bounds a NoMac pool. */
export interface MacLimit {
  /** The most Macs its account runs at once, once NoMac has said. */
  most?: number
  /** The stored pool's own maximum in that account, which it may keep. */
  stored?: number
}

/**
 * A hard limit on a pool's `maxNodes`: on NoMac what its account runs at
 * once, or the pool's own larger number from before that fell, and none
 * until NoMac has said; two for a Mac's macOS VMs (Apple's licence). None
 * for any other provider: its owner's own number is the limit.
 */
export function poolCap(
  provider: string,
  os: 'linux' | 'darwin',
  macs: MacLimit = {},
): number | undefined {
  if (provider === 'nomac')
    return macs.most == null ? undefined : Math.max(macs.most, macs.stored ?? 1)
  if (provider === 'tart' && os === 'darwin') return MAX_MACOS_GUESTS
  return undefined
}
