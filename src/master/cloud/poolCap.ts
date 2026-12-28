// The most machines a pool may have, apart from what its owner sets, so the
// master's checks and the pages' sheets read one answer.
import { MAX_MACOS_GUESTS } from '../../vmhost/capacity.js'
import { NOMAC_MAX_MACS } from './nomacLimits.js'

/**
 * A hard limit on a pool's `maxNodes`: two on NoMac, which runs an account
 * no more, and two for a Mac's macOS VMs (Apple's licence). None for any
 * other provider: its owner's own number is the limit.
 */
export function poolCap(
  provider: string,
  os: 'linux' | 'darwin',
): number | undefined {
  if (provider === 'nomac') return NOMAC_MAX_MACS
  if (provider === 'tart' && os === 'darwin') return MAX_MACOS_GUESTS
  return undefined
}
