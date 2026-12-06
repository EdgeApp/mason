import type { DatabaseSync } from 'node:sqlite'
import type { MasterDatabase } from './database.js'
import { allow, type Action } from './permissions.js'
import type { Actor } from './roles.js'
import { publishedSettings } from './changes.js'

/** A setting value is a JSON object. */
export type SettingValue = Record<string, unknown>

export interface SettingsArea {
  /**
   * Validates a new value. `previous` is the stored value, so a write-only
   * field sent as `{ keep: true }` can reuse what is stored.
   */
  validate(
    input: unknown,
    previous: SettingValue | undefined,
    context: { actor: Actor; now: number },
  ): SettingValue | Promise<SettingValue>
  /** Top-level fields that are secrets: never returned, only set or unset. */
  secrets?: string[] | ((value: SettingValue | undefined) => string[])
  /** Called after a change commits, for areas published to the host or nodes. */
  /** After a save: the new value, and the one it replaced. */
  changed?(value: SettingValue): void
  /** What an administrator sees, for secrets nested below the top level. */
  redact?(value: SettingValue): SettingValue
  /** A permission changing it needs besides `settings.change`. */
  permission?: Action
  /** What the area reads as before anything is stored. */
  defaults?: SettingValue
  /**
   * Other published areas whose projection to the host reads this one: a
   * write records a change for each of them too.
   */
  publishes?: string[]
  /**
   * Checked again in the write's transaction, against the value stored
   * then: what `validate` checked may have changed while it was awaited.
   */
  check?(
    value: SettingValue,
    current: SettingValue | undefined,
    actor: Actor,
  ): void
}

export class UnknownArea extends Error {
  constructor(area: string) {
    super(`No settings area named ${area}`)
  }
}

/** Settings areas share one API; each area validates its own values. */
export class Settings {
  private areas = new Map<string, SettingsArea>()
  constructor(readonly master: MasterDatabase) {}

  register(name: string, area: SettingsArea): void {
    if (!/^[a-z][a-zA-Z0-9]*$/.test(name)) throw new Error('Invalid area name')
    this.areas.set(name, area)
  }
  names(): string[] {
    return [...this.areas.keys()].sort()
  }
  private area(name: string): SettingsArea {
    const area = this.areas.get(name)
    if (area == null) throw new UnknownArea(name)
    return area
  }

  /**
   * The stored value, for code on the master that uses it; with none
   * stored, the area's defaults.
   */
  value(name: string): SettingValue | undefined {
    const row = this.master.db
      .prepare('SELECT value FROM settings WHERE area=?')
      .get(name) as { value: string } | undefined
    if (row != null) return JSON.parse(row.value) as SettingValue
    const defaults = this.areas.get(name)?.defaults
    return defaults == null ? undefined : { ...defaults }
  }

  /** What an administrator sees: secret fields as `{ set: true }`. */
  get(actor: Actor, name: string): SettingValue {
    allow(actor, 'settings.read')
    const area = this.area(name)
    const value = this.value(name) ?? {}
    const out: SettingValue = { ...value }
    const secrets =
      typeof area.secrets === 'function'
        ? area.secrets(value)
        : (area.secrets ?? [])
    for (const field of secrets) out[field] = { set: value[field] != null }
    return area.redact == null ? out : area.redact(out)
  }

  async set(actor: Actor, name: string, input: unknown): Promise<SettingValue> {
    allow(actor, 'settings.change')
    const area = this.area(name)
    if (area.permission != null) allow(actor, area.permission)
    const previous = this.value(name)
    const value = await area.validate(input, previous, {
      actor,
      now: this.master.now(),
    })
    this.master.transaction(() => {
      area.check?.(value, this.value(name), actor)
      this.master.db
        .prepare(
          'INSERT INTO settings(area,value,updated_at,updated_by) VALUES(?,?,?,?) ON CONFLICT(area) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at,updated_by=excluded.updated_by',
        )
        .run(name, JSON.stringify(value), this.master.now(), actor.label)
      this.master.audit(actor, 'settings.set', name)
      // Areas the host holds reach it through the change log, and so do
      // the published areas whose projection reads this one.
      for (const published of [name, ...(area.publishes ?? [])])
        if ((publishedSettings as readonly string[]).includes(published))
          this.master.change('setting', published)
    })
    area.changed?.(value)
    return this.get(actor, name)
  }
}

/**
 * Removes an area's value, for code on the master that owns it (a cloud host
 * that set the `host` area and is removed): reads fall back to nothing set.
 */
export function clearSetting(
  settings: Settings,
  actor: Actor,
  name: string,
): void {
  allow(actor, 'settings.change')
  const master = settings.master
  master.transaction(() => {
    master.db.prepare('DELETE FROM settings WHERE area=?').run(name)
    master.audit(actor, 'settings.clear', name)
    if ((publishedSettings as readonly string[]).includes(name))
      master.change('setting', name, 'delete')
  })
}

/** For a write-only field: `{ keep: true }` reuses the stored value. */
export function keepSecret(
  input: unknown,
  previous: unknown,
  clean: (value: unknown) => string,
): string | undefined {
  if (input == null) return undefined
  if (
    typeof input === 'object' &&
    (input as { keep?: unknown }).keep === true
  ) {
    if (typeof previous !== 'string') throw new Error('No stored value to keep')
    return previous
  }
  return clean(input)
}

/**
 * The master's own write of an area it owns (the SSH CA): one upsert into
 * `settings` and its `<area>.create` audit row, on the database handle it
 * is given (a backup's snapshot copy, then the live database), with no
 * `validate` and no permission check. `Settings.set`, the API's only write
 * path, still refuses such an area.
 */
export function storeSetting(
  db: DatabaseSync,
  name: string,
  value: SettingValue,
  actor: Actor,
  now: number = Date.now(),
): void {
  db.prepare(
    'INSERT INTO settings(area,value,updated_at,updated_by) VALUES(?,?,?,?) ON CONFLICT(area) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at,updated_by=excluded.updated_by',
  ).run(name, JSON.stringify(value), now, actor.label)
  db.prepare(
    'INSERT INTO audit(actor,action,target,at,via) VALUES(?,?,?,?,?)',
  ).run(actor.accountId ?? null, `${name}.create`, name, now, actor.label)
}
