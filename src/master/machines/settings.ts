import type { SettingsArea, SettingValue } from '../settings.js'
import { REGION_SLUG } from './catalog.js'

/** The `testMachines` setting. */
export interface TestMachinesSetting {
  /** Preferred regions, first first: they break price ties. */
  regions?: string[]
  /** The longest TTL a request may ask for; 10080 (7 days) when absent. */
  maxTtlMinutes?: number
  /** A snapshot's TTL when it names none, read at each use; 168 (7 days) when absent. */
  snapshotTtlHours?: number
}

/** A test machine's longest TTL when the setting names none: seven days. */
export const DEFAULT_MAX_TTL_MINUTES = 10080

/** A snapshot's TTL when neither it nor the setting names one: seven days. */
export const DEFAULT_SNAPSHOT_TTL_HOURS = 168
/** The longest TTL a snapshot may have: 30 days. */
export const MAX_SNAPSHOT_TTL_HOURS = 720

/**
 * The `testMachines` settings area: the regions test machines prefer,
 * their longest TTL (5 minutes to 30 days), and a snapshot's default TTL
 * (1 to 720 hours). Where they are made is the pools': those labelled
 * `tester`. Changing it needs `testMachines.manage` besides
 * `settings.change`.
 */
export function testMachinesArea(): SettingsArea {
  return {
    permission: 'testMachines.manage',
    validate: (input): SettingValue => {
      const value = (input ?? {}) as Record<string, unknown>
      const out: TestMachinesSetting = {}
      if (value.accounts != null)
        throw new Error(
          'testMachines.accounts is not a setting: label a pool tester',
        )
      if (value.regions != null) {
        if (
          !Array.isArray(value.regions) ||
          value.regions.some(
            (entry) => typeof entry !== 'string' || !REGION_SLUG.test(entry),
          )
        )
          throw new Error('testMachines.regions is a list of region slugs')
        out.regions = [...new Set(value.regions as string[])]
      }
      if (value.maxTtlMinutes != null) {
        const ttl = value.maxTtlMinutes
        if (
          typeof ttl !== 'number' ||
          !Number.isInteger(ttl) ||
          ttl < 5 ||
          ttl > 43200
        )
          throw new Error(
            'testMachines.maxTtlMinutes is a whole number of minutes from 5 to 43200',
          )
        out.maxTtlMinutes = ttl
      }
      if (value.snapshotTtlHours != null) {
        const hours = value.snapshotTtlHours
        if (
          typeof hours !== 'number' ||
          !Number.isInteger(hours) ||
          hours < 1 ||
          hours > MAX_SNAPSHOT_TTL_HOURS
        )
          throw new Error(
            'testMachines.snapshotTtlHours is a whole number of hours from 1 to 720',
          )
        out.snapshotTtlHours = hours
      }
      return out as SettingValue
    },
  }
}
