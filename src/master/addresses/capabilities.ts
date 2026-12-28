import type { MachineProvider, PlatformCatalog } from '../machines/providers.js'

/** What the wrapper asks the pool: where an account has a usable pair. */
export interface PairRegions {
  /** The regions where the pool has a pair that is not `invalid` in this account (or on this VM host). */
  usableRegions(account: string): Set<string>
}

/**
 * A DigitalOcean account's provider, or a VM host's (`host:<fingerprint>`),
 * whose offers carry `addressPair` from the pool: true in a region where
 * the account (or the host) has a pool pair that is not `invalid`, false
 * everywhere else. `publicIp` and `snapshot` pass through,
 * and everything but `platforms()` is the inner provider's.
 */
export function withAddressPairs(
  provider: MachineProvider,
  pairs: PairRegions,
): MachineProvider {
  const account = provider.account
  const out: MachineProvider = {
    ...provider,
    platforms: async (testerPools): Promise<PlatformCatalog> => {
      const catalog = await provider.platforms(testerPools)
      // Read once per listing, not once per offer.
      const usable =
        account == null ? new Set<string>() : pairs.usableRegions(account)
      return {
        ...catalog,
        offers: catalog.offers.map((offer) => ({
          ...offer,
          capabilities: {
            ...offer.capabilities,
            addressPair: usable.has(offer.region),
          },
        })),
      }
    },
  }
  if (account == null) delete out.account
  return out
}
