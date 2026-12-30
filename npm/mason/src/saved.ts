// The attach a client saves: its files made absolute, the ones a hub needs
// uploaded, and the copy each lease keeps in memory to attach its device
// again after a hub restart. leases.json keeps no text of an init script
// (extra.initScripts), so only the client that attached with one has it.

import * as path from 'node:path'

import { MasonError } from './errors.js'
import type { LeaseRecord } from './leasefile.js'
import type { AttachOptions, Lease } from '@edge.app/mason-types/testing'

/** How far a hub's clock may be off this machine's at a window's end. */
const CLOCK_SLACK_MS = 60_000

function isLocal(file: unknown): file is string {
  return typeof file === 'string' && file !== '' && !file.startsWith('blob:')
}

type Script = Record<string, unknown>

function isScript(v: unknown): v is Script {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function scriptsOf(cfg: AttachOptions): unknown[] {
  const scripts = cfg.extra?.initScripts
  return Array.isArray(scripts) ? scripts : []
}

/** `cfg` with each init script changed, in a copy; `cfg` when it has none. */
function mapScripts(
  cfg: AttachOptions,
  change: (script: unknown) => unknown,
): AttachOptions {
  const scripts = scriptsOf(cfg)
  if (scripts.length === 0) return cfg
  return {
    ...cfg,
    extra: { ...cfg.extra, initScripts: scripts.map(change) },
  }
}

/** The file an init script names on this machine. */
function scriptFile(script: unknown): string | undefined {
  const file = isScript(script) ? script.file : script
  return isLocal(file) ? file : undefined
}

function mapScriptFiles(
  cfg: AttachOptions,
  change: (file: string) => string,
): AttachOptions {
  return mapScripts(cfg, (script) => {
    const file = scriptFile(script)
    if (file === undefined) return script
    return isScript(script) ? { ...script, file: change(file) } : change(file)
  })
}

/**
 * A copy of a caller's attach whose files are absolute. An init script's
 * starts from `flowDir` when given, else from the working directory, as
 * `appFile` always does.
 */
export function savedAttach(config: AttachOptions): AttachOptions {
  const copy = structuredClone(config)
  if (isLocal(copy.appFile)) copy.appFile = path.resolve(copy.appFile)
  const base = copy.flowDir ?? ''
  return mapScriptFiles(copy, (file) => path.resolve(base, file))
}

/** The files of this machine an attach names, each once. */
export function localFiles(cfg: AttachOptions): string[] {
  const files = [cfg.appFile, ...scriptsOf(cfg).map(scriptFile)]
  return [...new Set(files.filter(isLocal))]
}

/** `cfg` with each local file replaced by its uploaded ref. */
export function withRefs(
  cfg: AttachOptions,
  refs: Map<string, string>,
): AttachOptions {
  const ref = (file: string): string => refs.get(file) ?? file
  const out = mapScriptFiles(cfg, ref)
  return isLocal(out.appFile) ? { ...out, appFile: ref(out.appFile) } : out
}

/** True when an init script is given as text. */
export function hasScriptText(cfg: AttachOptions): boolean {
  return scriptsOf(cfg).some((s) => isScript(s) && s.source !== undefined)
}

/** `cfg` as leases.json keeps it (the CLI's withoutScriptText). */
export function withoutScriptText(cfg: AttachOptions): AttachOptions {
  if (!hasScriptText(cfg)) return cfg
  return mapScripts(cfg, (script) => {
    if (!isScript(script) || script.source === undefined) return script
    const { source: _, ...rest } = script
    return { ...rest, sourceLeftOut: true }
  })
}

/** Refuses an attach that lost an init script's text: it would run without it. */
export function checkScriptText(cfg: AttachOptions): void {
  const left = scriptsOf(cfg).flatMap((script, i) =>
    isScript(script) && script.sourceLeftOut !== undefined
      ? [
          typeof script.name === 'string' && script.name !== ''
            ? JSON.stringify(script.name)
            : `number ${i + 1}`,
        ]
      : [],
  )
  if (left.length === 0) return
  throw MasonError.of(
    'USAGE',
    `the device must be attached again, and this handle has no text of its init scripts given as source (${left.join(', ')}): attach it again from the program that has them`,
    { details: { field: 'extra.initScripts' } },
  )
}

/**
 * What the handles of one lease attach again with. They share it, so a later
 * attach, and the end of the lease, reach all of them.
 */
export class SavedAttach {
  attach?: AttachOptions
  /** The end of the lease's window as last seen, in ms (NaN: not known). */
  expiresAt = NaN

  /** Forget the init scripts' text. */
  drop(): void {
    if (this.attach) this.attach = withoutScriptText(this.attach)
  }
}

/**
 * Each lease's SavedAttach. They are held weakly: one leaves with the last
 * handle that shares it.
 */
export class SavedAttaches {
  private readonly byLease = new Map<string, WeakRef<SavedAttach>>()

  /** The lease's, made when it has none. */
  of(lease: Pick<Lease, 'id'>): SavedAttach {
    let saved = this.byLease.get(lease.id)?.deref()
    if (!saved) {
      saved = new SavedAttach()
      this.byLease.set(lease.id, new WeakRef(saved))
    }
    return saved
  }

  /** Note the end of a lease's window. */
  seen(lease: Lease): void {
    const end = Date.parse(lease.expiresAt)
    const saved = this.byLease.get(lease.id)?.deref()
    if (saved && !Number.isNaN(end)) saved.expiresAt = end
  }

  /** Forget the text of a lease that has ended. */
  drop(lease: Pick<Lease, 'id'>): void {
    this.byLease.get(lease.id)?.deref()?.drop()
  }

  /**
   * Forget the text of every lease but `current` whose window has ended, by
   * the later of the end last seen and the one on file. `records` reads the
   * file, and is called only when there is a text to judge.
   */
  dropEnded(
    current: Pick<Lease, 'id'>,
    records: () => LeaseRecord[],
    now = Date.now(),
  ): void {
    let ends: Map<string, number> | undefined
    for (const [id, ref] of this.byLease) {
      const saved = ref.deref()
      if (!saved) this.byLease.delete(id)
      if (id === current.id || !saved?.attach || !hasScriptText(saved.attach))
        continue
      ends ??= new Map(
        records().map((r) => [r.id, Date.parse(r.expiresAt ?? '')]),
      )
      const end = Math.max(
        ...[saved.expiresAt, ends.get(id) ?? NaN].filter((t) => !isNaN(t)),
      )
      // With neither known, Math.max is -Infinity: nothing says it ended.
      if (end !== -Infinity && end + CLOCK_SLACK_MS < now) saved.drop()
    }
  }
}
