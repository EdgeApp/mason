import assert from 'node:assert/strict'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, it } from 'mocha'
import { scrubTargets, WorkerRuntime } from './stage.js'

/** Every file and directory of the worker's data directory a scrub removes. */
const DATA_TARGETS = [
  'identity.key',
  'identity.pub',
  'tls.crt',
  'tls.key',
  'pairing.json',
  'pairing-file.json',
  'master.json',
  'assigned.json',
  'checkouts',
  'workspaces',
  'sources',
  'tmp',
  'logs',
  'keychains',
]

describe('Scrub targets', () => {
  /** A temporary machine: its HOME, its TMPDIR and the worker's data directory. */
  let home: string
  let tmp: string
  let data: string
  let saved: { HOME?: string; TMPDIR?: string }

  beforeEach(() => {
    const top = mkdtempSync(
      path.join(process.env.MASON_TEST_ROOT ?? os.tmpdir(), 'scrub-'),
    )
    home = path.join(top, 'home')
    tmp = path.join(top, 'tmp')
    data = path.join(top, 'data')
    for (const dir of [home, tmp, data]) mkdirSync(dir)
    saved = { HOME: process.env.HOME, TMPDIR: process.env.TMPDIR }
    process.env.HOME = home
    process.env.TMPDIR = tmp
  })

  afterEach(() => {
    for (const name of ['HOME', 'TMPDIR'] as const)
      if (saved[name] == null) delete process.env[name]
      else process.env[name] = saved[name]
  })

  /** Every existing target, the engine's Chromium download, and profile roots. */
  const machine = (): {
    download: string
    profileRoot: string
    marker: string
  } => {
    for (const name of DATA_TARGETS)
      if (
        [
          'checkouts',
          'workspaces',
          'sources',
          'tmp',
          'logs',
          'keychains',
        ].includes(name)
      )
        mkdirSync(path.join(data, name, 'inside'), { recursive: true })
      else writeFileSync(path.join(data, name), 'x')
    const keychains = path.join(home, 'Library', 'Keychains')
    mkdirSync(keychains, { recursive: true })
    for (const name of [
      'mason-signing.keychain-db',
      'mason-old.keychain',
      'login.keychain-db',
    ])
      writeFileSync(path.join(keychains, name), 'x')
    const download = path.join(
      home,
      '.maestro-d',
      'browsers',
      'chromium-1321438',
    )
    mkdirSync(download, { recursive: true })
    writeFileSync(path.join(download, 'chrome'), 'x')
    // The engine's own root, with a lease's profile in it, and E4's marker.
    const profileRoot = path.join(tmp, 'mason-browsers-0123456789ab')
    mkdirSync(path.join(profileRoot, 'lease-1', 'Default'), { recursive: true })
    const marker = path.join(tmp, 'mason-browsers-e4marker')
    mkdirSync(marker)
    return { download, profileRoot, marker }
  }

  it('lists every existing target, the Mason keychains and the profile roots the user owns, as full paths, and never the Chromium download', () => {
    const { profileRoot, marker } = machine()
    // Not a profile root: a file, a link and another program's directory.
    writeFileSync(path.join(tmp, 'mason-browsers-file'), 'x')
    symlinkSync(home, path.join(tmp, 'mason-browsers-link'))
    mkdirSync(path.join(tmp, 'other-browsers-0123'))
    const targets = scrubTargets({ dataDir: data, home, tmpdir: tmp })
    assert.deepEqual(
      [...targets].sort(),
      [
        ...DATA_TARGETS.map((name) => path.join(data, name)),
        path.join(home, 'Library', 'Keychains', 'mason-old.keychain'),
        path.join(home, 'Library', 'Keychains', 'mason-signing.keychain-db'),
        profileRoot,
        marker,
      ].sort(),
    )
    assert(!targets.some((target) => target.includes('.maestro-d')))
  })

  it('leaves a profile root another user owns, as in the shared /tmp', () => {
    const { profileRoot } = machine()
    const uid = (process.getuid?.() ?? 0) + 1
    const targets = scrubTargets({ dataDir: data, home, tmpdir: tmp, uid })
    assert(!targets.includes(profileRoot))
    assert(targets.includes(path.join(data, 'identity.key')))
  })

  it('reads no keychains or profile roots where HOME or TMPDIR does not exist', () => {
    const targets = scrubTargets({
      dataDir: data,
      home: path.join(home, 'missing'),
      tmpdir: path.join(tmp, 'missing'),
    })
    assert.deepEqual(
      targets,
      DATA_TARGETS.map((name) => path.join(data, name)),
    )
  })

  it("the worker's scrub removes the profile roots in its TMPDIR and every existing target, keeps the Chromium download, and names what it removed by full path", () => {
    const { download, profileRoot, marker } = machine()
    const runtime = new WorkerRuntime({
      dir: data,
      db: new DatabaseSync(path.join(data, 'worker.sqlite')),
      version: '2.11.0',
      link: (): undefined => undefined,
      assignment: (): undefined => undefined,
      helperSocket: path.join(data, 'helper.sock'),
      helperWatchMs: 60_000,
      vmHost: null,
      identityReset: (): undefined => undefined,
    })
    const answer = runtime.scrub()
    assert.deepEqual(answer.remaining, [])
    assert(answer.removed.includes(marker), answer.removed.join('\n'))
    assert(answer.removed.includes(profileRoot))
    for (const name of DATA_TARGETS) {
      assert(answer.removed.includes(path.join(data, name)), name)
      assert(!existsSync(path.join(data, name)), name)
    }
    assert(!existsSync(profileRoot))
    assert(!existsSync(marker))
    assert(
      !existsSync(
        path.join(home, 'Library', 'Keychains', 'mason-old.keychain'),
      ),
    )
    // Kept: the download, a keychain that is not Mason's, the data directory.
    assert(existsSync(path.join(download, 'chrome')))
    assert(
      existsSync(path.join(home, 'Library', 'Keychains', 'login.keychain-db')),
    )
    assert(existsSync(path.join(data, 'worker.sqlite')))
  })
})
