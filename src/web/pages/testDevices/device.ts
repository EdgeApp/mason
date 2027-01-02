// What a shared device is, as the Test devices page and a worker's own page
// say it: its node, its type, whether it is a phone that can be restarted, and
// whether it can be leased now. One function
// (`leaseState`) decides the last, so the Current lease cell, the Lease
// button and the filter cannot disagree.
import type { EngineDevice } from '../../../shared/api/testDevices.js'

/** The device's node: the part of its id after the last `@`. */
export const nodeOf = (device: Pick<EngineDevice, 'id' | 'hub'>): string => {
  const at = device.id.lastIndexOf('@')
  return device.hub ?? (at < 0 ? '' : device.id.slice(at + 1))
}

/** A device's type: its platform and kind (`Android device`, `iOS simulator`). */
export function typeOf(device: EngineDevice): string {
  const platform =
    {
      android: 'Android',
      ios: 'iOS',
      ipados: 'iPadOS',
      tvos: 'tvOS',
      web: 'Web',
      macos: 'macOS',
      mock: 'Mock',
    }[device.platform] ?? device.platform
  return device.kind == null || device.kind === ''
    ? platform
    : `${platform} ${device.kind}`
}

/** Whether a device is a physical iPhone, iPad or Android phone: what Mason restarts. */
export const isPhone = (device: {
  platform?: string
  kind?: string
  provider?: string
}): boolean =>
  (device.platform === 'ios' || device.platform === 'android') &&
  device.kind === 'device' &&
  (device.provider ?? '') === ''

/** Whether a restart of the phone runs now. */
export const isRestarting = (device: Pick<EngineDevice, 'prep'>): boolean =>
  device.prep?.state === 'preparing' && device.prep.step === 'restart'

/** Whether a phone's own address has been read. */
export const hasAddress = (device: Pick<EngineDevice, 'address'>): boolean =>
  device.address?.ipv4 != null && device.address.ipv4 !== ''

/** Whether a device is leased or can be, and what keeps it from being leased. */
export type LeaseState =
  | 'taken'
  | 'offline'
  | 'preparing'
  | 'notReady'
  | 'busy'
  | 'noAddress'
  | 'free'

/** What a node calls a phone or an Apple TV that is connected and trusted. */
const CONNECTED = new Set(['device', 'connected', 'paired'])

/**
 * Whether the device is there, and not off or not trusted. One whose
 * preparation has not worked is listed `ready: false` as well; `state` tells
 * them apart.
 */
export const isConnected = (
  device: Pick<EngineDevice, 'ready' | 'state'>,
): boolean =>
  device.state !== 'offline' &&
  (device.ready !== false || CONNECTED.has(device.state ?? ''))

/**
 * A device's lease state: a current lease first, whatever else is wrong with
 * the device; then what keeps it from being leased on this page; else free.
 * A phone that restarts is being prepared, not offline, though it is away.
 * A device the engine does not prepare (no `prep`) needs no address.
 */
export function leaseState(device: EngineDevice): LeaseState {
  if (device.lease != null) return 'taken'
  if (isRestarting(device)) return 'preparing'
  if (!isConnected(device)) return 'offline'
  if (device.prep?.state === 'preparing') return 'preparing'
  if (device.prep?.state === 'failed') return 'notReady'
  if (device.ready === false) return 'offline'
  if (device.available === false) return 'busy'
  if (device.prep != null && !hasAddress(device)) return 'noAddress'
  return 'free'
}

/** The three classes the Devices tab filters by; every device is in exactly one. */
export type LeaseClass = 'free' | 'taken' | 'unavailable'

/** A device's lease class: taken, free, or unavailable for any other reason. */
export function leaseClass(device: EngineDevice): LeaseClass {
  const state = leaseState(device)
  return state === 'taken' || state === 'free' ? state : 'unavailable'
}
