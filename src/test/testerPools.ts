import { localSize } from '../master/cloud/vmhost.js'
import type { PlatformOffer, TesterPool } from '../master/machines/providers.js'

/** A tester pool of a cloud account, in nyc3 at `s-1` unless told otherwise. */
export const cloudPool = (
  name: string,
  extra: Partial<TesterPool> = {},
): TesterPool => ({
  name,
  account: 'do',
  region: 'nyc3',
  size: 's-1',
  macos: false,
  ...extra,
})

/** A tester pool for each region and size an account's offers list, so each of them can be made. */
export function poolsOver(
  account: string,
  offers: PlatformOffer[],
): TesterPool[] {
  const pools = new Map<string, TesterPool>()
  for (const { region, sizes } of offers)
    for (const { slug } of sizes) {
      const name = `${account}-${region}-${slug}`
      pools.set(name, cloudPool(name, { account, region, size: slug }))
    }
  return [...pools.values()]
}

/** A VM host's tester pool: Linux at 1 vCPU, 1 GB and 20 GB unless told otherwise. */
export function hostPool(
  name: string,
  extra: Partial<TesterPool> = {},
): TesterPool {
  const shape = { cpus: 1, memoryGb: 1, diskGb: 20, ...extra }
  return {
    name,
    account: 'host:fp',
    region: '',
    size: localSize(shape),
    macos: false,
    ...shape,
  }
}
