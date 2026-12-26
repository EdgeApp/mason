import { createHash, createHmac, hkdfSync } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { setImmediate } from 'node:timers/promises'
import type { VmHostFacts } from '../shared/api/vmHosts.js'

/**
 * A backup is a set of parts: the database's schema, and each table's rows
 * in one part or, where the table is large, in one part per range of rowids.
 * This file makes parts of a snapshot and a database of parts; `backup.ts`
 * seals, pushes and fetches them.
 */

/** The most digested bytes a part holds, unless it is a single row. */
export const PART_BYTES = 64 * 1024
/** The part that makes the tables and indexes. */
export const SCHEMA_PART = 'schema.enc'
/** The file beside the parts that says when they were made and what they are. */
export const MANIFEST_FILE = 'manifest.enc'
/** The newest manifest format this version reads. */
const FORMAT = 2

/**
 * What a backup leaves out.
 *
 * `tables` have no rows in any backup: the backup's own record, what a
 * restore clears (sessions and lockouts belong to the master that made
 * them), and what a master makes again: the log of changes its hosts follow,
 * and the runs' Masonfiles, which the repositories hold.
 *
 * `rows`, an SQL condition per table, are in no backup either: the backup's
 * bookkeeping in `meta`, the removed log's sequence, and what a worker
 * reports of itself, which it reports again on its next connect. A
 * quarantine is an administrator's, so its row stays; so does the row of
 * every node that reports `vmHost`, even one with no VM: a restored master
 * without it would take a VM host that has not linked yet for one that
 * holds nothing, and destroy or free what its VMs use.
 *
 * `columns` are in the backup, but the digest does not see them, so a part
 * holds the values they had when it was last sealed. They only record when
 * something was last looked at, or what a worker reports of itself, and an
 * idle master rewrites them.
 */
export const BACKUP_LEAVES_OUT: {
  tables: readonly string[]
  rows: Readonly<Record<string, string>>
  columns: Readonly<Record<string, readonly string[]>>
} = {
  tables: [
    'backup_runs',
    'backup_parts',
    'master_sessions',
    'sign_in_failures',
    'change_log',
    'masonfiles',
  ],
  rows: {
    meta: "key IN ('backup_reminded_at','backup_due_at','backup_untried_key')",
    sqlite_sequence: "name='change_log'",
    worker_inventory:
      "quarantine IS NULL AND CASE WHEN json_valid(inventory) THEN json_extract(inventory,'$.vmHost') END IS NULL",
  },
  columns: {
    // Written on every repository poll.
    automatic_branches: ['last_checked'],
    // Written on every reconnect.
    nodes: ['last_seen'],
    // Rewritten whole on every connect and report; `vmHostDigest` is what
    // the digest sees of a VM host's.
    worker_inventory: ['inventory', 'updated'],
    // A test Space's size, measured every hour; a restored master measures
    // again on its first pass.
    test_storage: ['bytes', 'measured_at'],
    // What a UDM conditioner's 60 s health poll rewrites.
    conditioners: ['last_seen', 'version', 'interfaces', 'last_error'],
  },
}

/** One part of a snapshot. */
export interface BackupPart {
  /** Its file under `latest/` and each day's directory. */
  path: string
  /** Changes exactly when the part must be sealed again. */
  digest: string
  plain: Buffer
}

/** A sealed part; `sha256` is the sealed file's. */
export interface SealedFile {
  path: string
  sha256: string
}
/**
 * One size however many parts there are, since every backup writes it again.
 */
export interface BackupManifest {
  /** When the backup started. */
  createdAt: number
  /** `filesDigest` of the backup's other files. */
  sha256: string
}

/** Says that a backup is bad, whatever machine restores it: damaged, or under another key. */
export class BadBackup extends Error {}

/**
 * SQLite's result codes that a backup's own contents cause: an error in its
 * SQL (as a table or column that is not there), a row its schema refuses,
 * and a damaged file.
 */
const BAD_BACKUP_CODES: ReadonlySet<number> = new Set([
  1, // SQLITE_ERROR
  11, // SQLITE_CORRUPT
  19, // SQLITE_CONSTRAINT
  20, // SQLITE_MISMATCH
  26, // SQLITE_NOTADB
])
/** An extended result code holds its primary one in the low byte. */
const isBadBackupCode = (code: number): boolean =>
  BAD_BACKUP_CODES.has(code & 0xff)

/**
 * Whether an error of a restore says that the backup is bad. Any other, as
 * a full disk, too little memory or a file that cannot be read, may be this
 * machine's, and says nothing of the backup.
 */
export function isBadBackup(error: unknown): boolean {
  const { errcode } = error as { errcode?: unknown }
  return (
    error instanceof BadBackup ||
    (typeof errcode === 'number' && isBadBackupCode(errcode))
  )
}

/**
 * The error for what `PRAGMA integrity_check` reports. It reports a page it
 * could not read as it does a damaged one, with SQLite's result code or as
 * `failed to get page`: that is this machine's failure.
 */
export function integrityError(report: string): Error {
  const codes = [...report.matchAll(/error code[= ](\d+)/g)]
  return report.includes('failed to get page') ||
    codes.some(([, code]) => !isBadBackupCode(Number(code)))
    ? new Error(`The restored database could not be checked: ${report}`)
    : new BadBackup('The restored database is damaged')
}

const quoted = (name: string): string => `"${name.replaceAll('"', '""')}"`

/** The types of encoded values, by their first byte. */
const NULL = 0
const INTEGER = 1
const REAL = 2
const TEXT = 3
const BLOB = 4
/** Ends a part's rows, so one cut short between two rows is found. */
const END = 5
/** A value's type byte and the length of its bytes. */
const HEAD = 5

/** Appends values, each as a type byte, a length and its bytes. */
class Encoder {
  private buffer = Buffer.allocUnsafe(64 * 1024)
  length = 0
  private room(bytes: number): void {
    if (this.length + bytes <= this.buffer.length) return
    const larger = Buffer.allocUnsafe(
      Math.max(this.buffer.length * 2, this.length + bytes),
    )
    this.buffer.copy(larger, 0, 0, this.length)
    this.clear()
    this.buffer = larger
  }
  private bytes(type: number, bytes: Uint8Array): void {
    this.room(HEAD + bytes.length)
    this.buffer.set(bytes, this.length + HEAD)
    this.head(type, bytes.length)
  }
  private head(type: number, length: number): void {
    this.buffer[this.length] = type
    this.buffer.writeUInt32BE(length, this.length + 1)
    this.length += HEAD + length
  }
  text(value: string, type = TEXT): void {
    // Three bytes hold any UTF-16 unit; a long text is measured instead.
    this.room(
      HEAD +
        (value.length > 4096 ? Buffer.byteLength(value) : value.length * 3),
    )
    this.head(type, this.buffer.write(value, this.length + HEAD, 'utf8'))
  }
  value(value: unknown): void {
    if (value == null) this.head0(NULL)
    else if (typeof value === 'bigint') this.text(value.toString(), INTEGER)
    else if (typeof value === 'number') {
      const real = Buffer.alloc(8)
      real.writeDoubleBE(value)
      this.bytes(REAL, real)
    } else if (typeof value === 'string') this.text(value)
    else this.bytes(BLOB, value as Uint8Array)
  }
  end(): void {
    this.head0(END)
  }
  private head0(type: number): void {
    this.room(HEAD)
    this.head(type, 0)
  }
  /** The encoded bytes from `from` to `to`, not copied. */
  view(from = 0, to = this.length): Buffer {
    return this.buffer.subarray(from, to)
  }
  /** Overwrites what was encoded: it is the database in the clear. */
  clear(): void {
    this.buffer.fill(0, 0, this.length)
  }
}

/** Reads what `Encoder` wrote; anything else is a damaged part. */
class Decoder {
  private at = 0
  constructor(
    private readonly path: string,
    private readonly buffer: Buffer,
  ) {}
  damaged(): Error {
    return new BadBackup(`${this.path} is damaged`)
  }
  /** The next value, or `END` for the end of the rows. */
  next(): { type: number; bytes: Buffer } {
    if (this.at + HEAD > this.buffer.length) throw this.damaged()
    const type = this.buffer[this.at]!
    const start = this.at + HEAD
    const end = start + this.buffer.readUInt32BE(this.at + 1)
    if (type > END || end > this.buffer.length) throw this.damaged()
    this.at = end
    if (type === END && end !== this.buffer.length) throw this.damaged()
    return { type, bytes: this.buffer.subarray(start, end) }
  }
  value(
    { type, bytes }: { type: number; bytes: Buffer } = this.next(),
  ): null | bigint | number | string | Uint8Array {
    switch (type) {
      case NULL:
        return null
      case INTEGER: {
        const digits = bytes.toString('latin1')
        if (!/^-?\d+$/.test(digits)) throw this.damaged()
        const value = BigInt(digits)
        if (BigInt.asIntN(64, value) !== value) throw this.damaged()
        return value
      }
      case REAL:
        if (bytes.length !== 8) throw this.damaged()
        return bytes.readDoubleBE()
      case TEXT:
        return bytes.toString('utf8')
      case BLOB:
        return bytes
      default:
        throw this.damaged()
    }
  }
  text(): string {
    const value = this.value()
    if (typeof value !== 'string') throw this.damaged()
    return value
  }
  integer(): bigint {
    const value = this.value()
    if (typeof value !== 'bigint') throw this.damaged()
    return value
  }
}

/** The key of every digest, derived from the backup key so a digest tells nothing about the data. */
const digestKey = (key: Buffer): Buffer =>
  Buffer.from(
    hkdfSync('sha256', key, Buffer.alloc(0), 'mason-backup-digest-v2', 32),
  )

/**
 * What the digest sees of a worker's inventory: of a VM host's, the facts a
 * restored master acts on before the host has linked (its VMs, the
 * addresses each holds, and the node's own addresses), and nothing of any
 * other's. Free room, a VM's size and whether it runs change on every
 * report, and nothing is placed or freed by them. Nothing checks what a
 * worker reports, so facts of another shape are digested as they are.
 */
function vmHostDigest(inventory: unknown): string | null {
  let facts: VmHostFacts | null | undefined
  try {
    facts = (
      JSON.parse(String(inventory)) as { vmHost?: VmHostFacts | null } | null
    )?.vmHost
  } catch {
    return null
  }
  if (facts == null) return null
  if (!hasVmHostShape(facts)) return JSON.stringify(facts)
  const vms = (facts.vms ?? [])
    .map((vm) => [vm.name, vm.vmid ?? null, vm.wanIps ?? []] as const)
    .sort(([a, x], [b, y]) => (a === b ? (x ?? 0) - (y ?? 0) : a < b ? -1 : 1))
  return JSON.stringify([
    facts.backend,
    vms,
    facts.backend === 'proxmox' ? (facts.wan ?? null) : null,
  ])
}

/** Whether reported facts have what `vmHostDigest` reads, as it reads it. */
function hasVmHostShape(facts: unknown): boolean {
  const { backend, vms } = facts as { backend?: unknown; vms?: unknown }
  return (
    typeof backend === 'string' &&
    (vms == null ||
      (Array.isArray(vms) &&
        vms.every(
          (vm: { name?: unknown; vmid?: unknown } | null) =>
            typeof vm?.name === 'string' &&
            (vm.vmid == null || typeof vm.vmid === 'number'),
        )))
  )
}

/** The schema part's contents. */
interface Schema {
  userVersion: number
  /** Each table's SQL, in name order. */
  tables: Array<{ name: string; sql: string }>
  /** The indexes', and any view's or trigger's, made after the rows. */
  others: Array<{ name: string; sql: string }>
}

function readSchema(db: DatabaseSync): Schema {
  const listed = (condition: string): Schema['tables'] =>
    db
      .prepare(
        `SELECT name,sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' AND ${condition}`,
      )
      .all() as unknown as Schema['tables']
  return {
    userVersion: Number(db.prepare('PRAGMA user_version').get()!.user_version),
    tables: listed("type='table' ORDER BY name"),
    others: listed("type<>'table' ORDER BY type='trigger',name"),
  }
}

/** The smallest and largest rowids. */
const FIRST_ROWID = -(2n ** 63n)
const LAST_ROWID = 2n ** 63n - 1n

/**
 * The rowids, as powers of two, that each directory above a large table's
 * file spans. A push sends the whole listing of every directory it changes,
 * so none of these holds more than 32 entries.
 */
const DIRECTORY_BITS = [20n, 15n, 10n, 5n]

/**
 * The file of a table's rows in the rowids `first` to `last`: the table's
 * one file where that is every rowid, and otherwise a file in the
 * `DIRECTORY_BITS` ranges larger than its own. It follows from the range
 * alone, so a file keeps its path however large the table gets.
 */
export function partPath(table: string, first: bigint, last: bigint): string {
  if (first === FIRST_ROWID && last === LAST_ROWID) return `tables/${table}.enc`
  const above = DIRECTORY_BITS.map((bits) => {
    const start = (first >> bits) << bits
    return { start, end: start + (1n << bits) - 1n }
  }).filter(({ start, end }) => end - start > last - first)
  return [
    `tables/${table}`,
    ...above.map(({ start, end }) => `${start}-${end}`),
    `${first}-${last}.enc`,
  ].join('/')
}

/** Rows `from` to `to` (exclusive) of a table, in the rowids `first` to `last`. */
interface Range {
  first: bigint
  last: bigint
  from: number
  to: number
}

/**
 * Halves the rowid space until each range holds at most `PART_BYTES` or one
 * row; ranges with no rows are not returned. The boundaries follow from the
 * rows alone, so a table's older ranges stay as they are while it grows.
 * `ends[i]` is the size of the first `i` rows.
 */
function ranges(rowids: readonly bigint[], ends: readonly number[]): Range[] {
  const found: Range[] = []
  const halve = (range: Range): void => {
    const { first, last, from, to } = range
    if (from === to) return
    if (to - from === 1 || ends[to]! - ends[from]! <= PART_BYTES) {
      found.push(range)
      return
    }
    const middle = first + (last - first) / 2n
    let low = from
    let high = to
    while (low < high) {
      const at = (low + high) >>> 1
      if (rowids[at]! <= middle) low = at + 1
      else high = at
    }
    halve({ first, last: middle, from, to: low })
    halve({ first: middle + 1n, last, from: low, to })
  }
  halve({ first: FIRST_ROWID, last: LAST_ROWID, from: 0, to: rowids.length })
  return found
}

/**
 * The parts of the snapshot `file`: the schema, then every table's rows in
 * name order. A part's digest covers its path, its table's SQL and its rows
 * without the `columns` left out. A migration can rewrite a value of those
 * columns, which the digest does not see, so their tables' digests cover
 * both schema versions too; any other table's part is the same file as long
 * as its SQL and rows are. The event loop runs between tables; nothing else
 * writes the file meanwhile.
 */
export async function* splitSnapshot(
  file: string,
  key: Buffer,
): AsyncGenerator<BackupPart, void, undefined> {
  const secret = digestKey(key)
  const db = new DatabaseSync(file, { readOnly: true })
  try {
    const schema = readSchema(db)
    const plain = Buffer.from(JSON.stringify(schema))
    yield {
      path: SCHEMA_PART,
      digest: createHmac('sha256', secret)
        .update(`${SCHEMA_PART}\0`)
        .update(plain)
        .digest('hex'),
      plain,
    }
    const tables = db
      .prepare(
        "SELECT t.name,t.wr,m.sql FROM pragma_table_list t JOIN sqlite_master m ON m.name=t.name AND m.type='table' WHERE t.schema='main' ORDER BY t.name",
      )
      .all() as Array<{ name: string; wr: number; sql: string }>
    const master = tables.some((table) => table.name === 'meta')
      ? db.prepare("SELECT value FROM meta WHERE key='master_schema'").get()
      : undefined
    for (const { name, wr, sql } of tables) {
      if (BACKUP_LEAVES_OUT.tables.includes(name)) continue
      // `sqlite_sequence` is SQLite's own and still the master's; the
      // others (`sqlite_stat1`) are made again by SQLite.
      if (name.startsWith('sqlite_') && name !== 'sqlite_sequence') continue
      if (wr !== 0)
        throw new Error(
          `The table ${name} is WITHOUT ROWID, which a backup cannot split`,
        )
      if (!/^\w+$/.test(name))
        throw new Error(`The table name ${name} cannot name a backup file`)
      await setImmediate()
      const version = new Encoder()
      version.text(sql)
      if (BACKUP_LEAVES_OUT.columns[name] != null) {
        version.value(master?.value ?? null)
        version.value(BigInt(schema.userVersion))
      }
      yield* tableParts(db, name, secret, version.view())
    }
  } finally {
    db.close()
  }
}

/** One table's parts, read with one query. */
function tableParts(
  db: DatabaseSync,
  table: string,
  secret: Buffer,
  version: Buffer,
): BackupPart[] {
  const columns = db
    .prepare(`PRAGMA table_info(${quoted(table)})`)
    .all()
    .map((column) => String(column.name))
  const leftOut = BACKUP_LEAVES_OUT.columns[table] ?? []
  const digested = columns.map((column) => !leftOut.includes(column))
  const inventory =
    table === 'worker_inventory' ? columns.indexOf('inventory') : -1
  const condition = BACKUP_LEAVES_OUT.rows[table]
  const select = db.prepare(
    `SELECT rowid,${columns.map(quoted).join(',')} FROM ${quoted(table)}` +
      (condition == null ? '' : ` WHERE (${condition}) IS NOT TRUE`) +
      ' ORDER BY rowid',
  )
  select.setReadBigInts(true)
  select.setReturnArrays(true)
  const rows = new Encoder()
  // What the digest reads, where that is not the rows as they are.
  const seen = leftOut.length === 0 ? rows : new Encoder()
  const rowids: bigint[] = []
  const rowEnds = [0]
  const seenEnds = [0]
  try {
    for (const row of select.iterate() as Iterable<unknown>) {
      const values = row as unknown[]
      rowids.push(values[0] as bigint)
      for (const value of values) rows.value(value)
      rowEnds.push(rows.length)
      if (seen !== rows) {
        seen.value(values[0])
        for (let i = 0; i < columns.length; i++)
          if (digested[i]) seen.value(values[i + 1])
        if (inventory >= 0) seen.value(vmHostDigest(values[inventory + 1]))
      }
      seenEnds.push(seen.length)
    }
    const head = new Encoder()
    head.text(table)
    head.value(BigInt(columns.length))
    for (const column of columns) head.text(column)
    const tail = new Encoder()
    tail.end()
    return ranges(rowids, seenEnds).map(({ first, last, from, to }) => {
      const path = partPath(table, first, last)
      return {
        path,
        digest: createHmac('sha256', secret)
          .update(`${path}\0`)
          .update(version)
          .update(seen.view(seenEnds[from], seenEnds[to]))
          .digest('hex'),
        plain: Buffer.concat([
          head.view(),
          rows.view(rowEnds[from], rowEnds[to]),
          tail.view(),
        ]),
      }
    })
  } finally {
    rows.clear()
    seen.clear()
  }
}

/** The digest of a whole backup: of every part's path and digest, in order. */
export function runDigest(
  parts: ReadonlyArray<Pick<BackupPart, 'path' | 'digest'>>,
  key: Buffer,
): string {
  const hmac = createHmac('sha256', digestKey(key))
  for (const part of parts) hmac.update(`${part.path}\0${part.digest}\n`)
  return hmac.digest('hex')
}

/**
 * The digest of what a backup of the snapshot `file` holds. Two snapshots
 * with one digest restore alike, but for the `columns` left out of it.
 */
export async function contentDigest(
  file: string,
  key: Buffer,
): Promise<string> {
  const parts: Array<Pick<BackupPart, 'path' | 'digest'>> = []
  for await (const { path, digest, plain } of splitSnapshot(file, key)) {
    plain.fill(0)
    parts.push({ path, digest })
  }
  return runDigest(parts, key)
}

/** The table a part's path names, in any number of directories; undefined for a path no backup has. */
const tableOf = (path: string): string | undefined =>
  /^tables\/(\w+)(?:\/-?\d+--?\d+)*\.enc$/.exec(path)?.[1]

/**
 * One digest over a backup's sealed files, in any order: a file missing,
 * added, changed or under another's name gives another.
 */
export function filesDigest(files: Iterable<SealedFile>): string {
  const hash = createHash('sha256')
  for (const { path, sha256 } of [...files].sort((a, b) =>
    a.path < b.path ? -1 : 1,
  ))
    hash.update(`${path}\0${sha256}\n`)
  return hash.digest('hex')
}

export const encodeManifest = (manifest: BackupManifest): Buffer =>
  Buffer.from(JSON.stringify({ format: FORMAT, ...manifest }))

/**
 * Reads an opened manifest. Format 1 lists every file instead of their one
 * digest, which is made of that list.
 */
export function decodeManifest(plain: Buffer): BackupManifest {
  const damaged = new BadBackup("The backup's manifest is damaged")
  let manifest: Partial<BackupManifest> & {
    format?: unknown
    parts?: Array<Partial<SealedFile> | null>
  }
  try {
    manifest = JSON.parse(plain.toString('utf8')) as typeof manifest
  } catch {
    throw damaged
  }
  // A newer format may hold anything else, so it is read first.
  if (typeof manifest?.format !== 'number') throw damaged
  if (manifest.format > FORMAT)
    throw new Error('The backup is from a newer Mason version')
  const { createdAt, parts } = manifest
  let { sha256 } = manifest
  if (manifest.format === 1) {
    if (
      !Array.isArray(parts) ||
      !parts.every(
        (part): part is SealedFile =>
          typeof part?.path === 'string' && typeof part.sha256 === 'string',
      )
    )
      throw damaged
    sha256 = filesDigest(parts)
  }
  if (!Number.isSafeInteger(createdAt) || typeof sha256 !== 'string')
    throw damaged
  return { createdAt: createdAt!, sha256 }
}

/**
 * Makes the database `target` of a backup's parts, the schema first: the
 * tables, their rows with the rowids they had, then the indexes. The tables
 * a backup leaves out are there and empty. Each part is read whole before
 * the next is asked for.
 */
export function assembleParts(
  parts: Iterable<Pick<BackupPart, 'path' | 'plain'>>,
  target: string,
): void {
  const db = new DatabaseSync(target, { enableForeignKeyConstraints: false })
  try {
    // A failed restore starts over with another file.
    db.exec('PRAGMA journal_mode=MEMORY; PRAGMA synchronous=OFF; BEGIN')
    let schema: Schema | undefined
    // SQLite counts the inserts itself, so its counters are written last.
    let sequence: Array<{ sql: string; values: SqlValue[] }> = []
    for (const { path, plain } of parts) {
      if (path === SCHEMA_PART) {
        schema = decodeSchema(path, plain)
        for (const { sql } of schema.tables) naming(path, () => db.exec(sql))
        continue
      }
      if (schema == null) throw new BadBackup(`${path} comes before the schema`)
      const { table, sql, rows } = decodeRows(db, path, plain)
      naming(path, () => {
        if (table === 'sqlite_sequence')
          sequence = [...rows].map((values) => ({ sql, values }))
        else {
          const insert = db.prepare(sql)
          for (const values of rows) insert.run(...values)
        }
      })
    }
    if (schema == null)
      throw new BadBackup(`The backup is missing ${SCHEMA_PART}`)
    if (
      db
        .prepare("SELECT 1 FROM sqlite_master WHERE name='sqlite_sequence'")
        .get() != null
    )
      db.exec('DELETE FROM sqlite_sequence')
    for (const { sql, values } of sequence) db.prepare(sql).run(...values)
    for (const { sql } of schema.others) naming(SCHEMA_PART, () => db.exec(sql))
    db.exec(`PRAGMA user_version=${schema.userVersion}; COMMIT`)
  } finally {
    db.close()
  }
}

type SqlValue = null | bigint | number | string | Uint8Array

/** Runs `work`, naming the part in what SQLite refuses of it. */
function naming(path: string, work: () => void): void {
  try {
    work()
  } catch (error) {
    throw error instanceof BadBackup || !isBadBackup(error)
      ? error
      : new BadBackup(
          `${path} does not fit the database: ${(error as Error).message}`,
        )
  }
}

function decodeSchema(path: string, plain: Buffer): Schema {
  const damaged = new BadBackup(`${path} is damaged`)
  let schema: Schema
  try {
    schema = JSON.parse(plain.toString('utf8')) as Schema
  } catch {
    throw damaged
  }
  const listed = (list: unknown): boolean =>
    Array.isArray(list) &&
    list.every(
      (entry) => typeof (entry as { sql?: unknown } | null)?.sql === 'string',
    )
  if (
    !Number.isInteger(schema?.userVersion) ||
    !listed(schema.tables) ||
    !listed(schema.others)
  )
    throw damaged
  return schema
}

/** A part's rows, and the statement that inserts one. */
function decodeRows(
  db: DatabaseSync,
  path: string,
  plain: Buffer,
): { table: string; sql: string; rows: Iterable<SqlValue[]> } {
  const decoder = new Decoder(path, plain)
  const table = decoder.text()
  if (table !== tableOf(path)) throw decoder.damaged()
  const has = new Set(
    db
      .prepare(`PRAGMA table_info(${quoted(table)})`)
      .all()
      .map((column) => String(column.name)),
  )
  if (has.size === 0)
    throw new BadBackup(`${path} holds ${table}, which the schema lacks`)
  const count = Number(decoder.integer())
  const columns: string[] = []
  while (columns.length < count) {
    const column = decoder.text()
    if (!has.has(column))
      throw new BadBackup(
        `${path} holds ${table}.${column}, which the schema lacks`,
      )
    columns.push(column)
  }
  return {
    table,
    // An INTEGER PRIMARY KEY is the rowid, so naming both sets one value.
    sql: `INSERT INTO ${quoted(table)}(rowid,${columns.map(quoted).join(',')}) VALUES(${'?,'.repeat(columns.length)}?)`,
    rows: decodedRows(decoder, columns.length),
  }
}

/** The rowid and values of each row to the end of the part. */
function* decodedRows(
  decoder: Decoder,
  columns: number,
): Generator<SqlValue[], void, undefined> {
  for (;;) {
    const first = decoder.next()
    if (first.type === END) return
    const values: SqlValue[] = [decoder.value(first)]
    while (values.length <= columns) values.push(decoder.value())
    yield values
  }
}
