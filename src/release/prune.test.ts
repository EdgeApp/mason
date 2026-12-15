import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import { describe, it } from 'mocha'
import {
  currentRelease,
  fileSha256,
  installTarball,
  processCommands,
  pruneReleases,
} from './install.js'

const scratch = (): string =>
  mkdtempSync(path.join(process.env.MASON_TEST_ROOT!, 'prune-'))

/** A prefix holding these release directories, oldest first, and `current`. */
function prefixWith(names: string[], current?: string): string {
  const prefix = scratch()
  names.forEach((name, i) => {
    mkdirSync(path.join(prefix, name, 'lib'), { recursive: true })
    // A release holds its launcher and digest; a failed install need not.
    if (!name.endsWith('.partial')) {
      writeFileSync(path.join(prefix, name, 'mason'), '#!/bin/sh\n')
      writeFileSync(path.join(prefix, name, '.sha256'), 'digest\n')
    }
    const at = new Date(Date.UTC(2026, 0, 1 + i))
    utimesSync(path.join(prefix, name), at, at)
  })
  if (current != null) symlinkSync(current, path.join(prefix, 'current'))
  return prefix
}
const listed = (prefix: string): string[] => readdirSync(prefix).sort()
/** No process runs a release, a year after the releases were made. */
const idle = { commands: [], now: Date.UTC(2027, 0, 1) }

describe('Pruning installed releases', () => {
  it('keeps the current release and the one before it, and removes older ones, failed installs included', () => {
    const prefix = prefixWith(
      ['0.1.0', '0.2.0-dev.3', '0.2.0', '0.3.0.partial', '0.3.0'],
      '0.3.0',
    )
    mkdirSync(path.join(prefix, 'notes'))
    writeFileSync(path.join(prefix, '0.1.9'), 'a file named like a release')
    assert.equal(currentRelease(prefix), '0.3.0')
    assert.deepEqual(pruneReleases(prefix, ['0.3.0', '0.2.0'], idle), {
      removed: ['0.1.0', '0.2.0-dev.3', '0.3.0.partial'],
      failed: [],
    })
    assert.deepEqual(listed(prefix), [
      '0.1.9',
      '0.2.0',
      '0.3.0',
      'current',
      'notes',
    ])
  })

  it('keeps the newest other release when the update changed nothing, and ignores a release that is gone', () => {
    const prefix = prefixWith(['0.1.0', '0.2.0', '0.2.1', '0.3.0'], '0.3.0')
    assert.deepEqual(
      pruneReleases(prefix, ['0.3.0', '0.3.0', '9.9.9'], idle).removed,
      ['0.1.0', '0.2.0'],
    )
    assert.deepEqual(listed(prefix), ['0.2.1', '0.3.0', 'current'])
    // Already down to two: nothing more goes.
    assert.deepEqual(pruneReleases(prefix, ['0.3.0'], idle).removed, [])
    assert.equal(currentRelease(scratch()), undefined)
  })

  it('keeps a release a process still runs, and every release when processes cannot be listed', () => {
    const prefix = prefixWith(['0.1.0', '0.2.0', '0.3.0', '0.4.0'], '0.4.0')
    const real = realpathSync(prefix)
    const commands = [
      `${real}/0.1.0/node/bin/node ${real}/0.1.0/lib/cli.js worker --data /var/lib/mason`,
      '/usr/bin/sshd',
    ]
    assert.deepEqual(
      pruneReleases(prefix, ['0.4.0', '0.3.0'], { ...idle, commands }).removed,
      ['0.2.0'],
    )
    assert.deepEqual(
      pruneReleases(prefix, ['0.4.0', '0.3.0'], {
        ...idle,
        commands: undefined,
      }).removed,
      [],
    )
    assert.deepEqual(listed(prefix), ['0.1.0', '0.3.0', '0.4.0', 'current'])
  })

  it('leaves a recent failed install, a directory that is not a release and a link named like one', () => {
    const prefix = prefixWith(['0.1.0', '0.2.0', '0.3.0'], '0.3.0')
    mkdirSync(path.join(prefix, '0.4.0.partial'))
    mkdirSync(path.join(prefix, '1.2.3'))
    symlinkSync(path.join(prefix, '0.1.0'), path.join(prefix, '0.0.9'))
    const now = Date.now()
    assert.deepEqual(
      pruneReleases(prefix, ['0.3.0', '0.2.0'], { commands: [], now }).removed,
      ['0.1.0'],
    )
    assert.deepEqual(listed(prefix), [
      '0.0.9',
      '0.2.0',
      '0.3.0',
      '0.4.0.partial',
      '1.2.3',
      'current',
    ])
    // An hour on, the failed install is no longer in progress.
    assert.deepEqual(
      pruneReleases(prefix, ['0.3.0', '0.2.0'], {
        commands: [],
        now: now + 2 * 60 * 60 * 1000,
      }).removed,
      ['0.4.0.partial'],
    )
  })

  it('lists what it cannot remove instead of throwing', function () {
    if (process.getuid?.() === 0) this.skip()
    const prefix = prefixWith(['0.1.0', '0.2.0', '0.3.0'], '0.3.0')
    chmodSync(prefix, 0o555)
    try {
      assert.deepEqual(pruneReleases(prefix, ['0.3.0', '0.2.0'], idle), {
        removed: [],
        failed: ['0.1.0'],
      })
    } finally {
      chmodSync(prefix, 0o755)
    }
    assert.deepEqual(
      pruneReleases(path.join(prefix, 'missing'), ['0.3.0'], idle),
      { removed: [], failed: [] },
    )
    assert(Array.isArray(processCommands()))
  })

  it('prunes releases of the 2.x layout (bin/masond and a root mason link) beside 1.x ones', () => {
    const prefix = prefixWith(['0.1.0', '0.2.0'], '0.2.0')
    // Newer, in the 2.x layout: no root launcher file, but bin/masond, and
    // a root mason link to bin/mason.
    for (const [i, name] of ['2.0.0', '2.0.1', '2.1.0'].entries()) {
      mkdirSync(path.join(prefix, name, 'bin'), { recursive: true })
      writeFileSync(path.join(prefix, name, 'bin', 'masond'), '#!/bin/sh\n')
      if (name !== '2.0.1')
        symlinkSync(path.join('bin', 'mason'), path.join(prefix, name, 'mason'))
      writeFileSync(path.join(prefix, name, '.sha256'), 'digest\n')
      const at = new Date(Date.UTC(2026, 1, 1 + i))
      utimesSync(path.join(prefix, name), at, at)
    }
    assert.deepEqual(pruneReleases(prefix, ['2.1.0', '2.0.1'], idle).removed, [
      '0.1.0',
      '0.2.0',
      '2.0.0',
    ])
    assert.deepEqual(listed(prefix), ['2.0.1', '2.1.0', 'current'])
  })

  it('U7.6 removes a shared Node runtime only when no kept release names it and no process runs it', function () {
    const prefix = prefixWith(['0.1.0', '0.2.0', '0.3.0', '0.4.0'], '0.4.0')
    const names: Record<string, string> = {
      '0.1.0': 'v24.1.0',
      '0.2.0': 'v24.1.0',
      '0.3.0': 'v24.2.0',
      '0.4.0': 'garbage',
    }
    for (const [release, version] of Object.entries(names)) {
      writeFileSync(path.join(prefix, release, 'node-version'), `${version}\n`)
      // Writing the file must not reorder the releases.
      const at = new Date(
        Date.UTC(2026, 0, 1 + Object.keys(names).indexOf(release)),
      )
      utimesSync(path.join(prefix, release), at, at)
    }
    for (const version of ['v24.0.0', 'v24.1.0', 'v24.2.0', 'v24.3.0'])
      mkdirSync(path.join(prefix, 'node', version, 'bin'), { recursive: true })
    // Not a runtime's name: never touched.
    mkdirSync(path.join(prefix, 'node', 'notes'))
    const runtimes = (): string[] =>
      readdirSync(path.join(prefix, 'node')).sort()
    // When the processes cannot be listed, every runtime stays.
    assert.deepEqual(
      pruneReleases(prefix, ['0.4.0', '0.3.0'], {
        ...idle,
        commands: undefined,
      }).removed,
      [],
    )
    const real = realpathSync(prefix)
    const commands = [`${real}/node/v24.3.0/bin/node ${real}/0.4.0/lib/cli.js`]
    // 0.1.0 and 0.2.0 go, and with them v24.1.0, which only they named;
    // v24.2.0 stays for 0.3.0, v24.3.0 for the process running it.
    assert.deepEqual(
      pruneReleases(prefix, ['0.4.0', '0.3.0'], { ...idle, commands }),
      {
        removed: ['0.1.0', '0.2.0', 'node/v24.0.0', 'node/v24.1.0'],
        failed: [],
      },
    )
    assert.deepEqual(runtimes(), ['notes', 'v24.2.0', 'v24.3.0'])
    // Once nothing runs it, it goes too.
    assert.deepEqual(pruneReleases(prefix, ['0.4.0', '0.3.0'], idle).removed, [
      'node/v24.3.0',
    ])
    assert.deepEqual(runtimes(), ['notes', 'v24.2.0'])
    if (process.getuid?.() === 0) this.skip()
    // One it cannot remove is listed as failed.
    mkdirSync(path.join(prefix, 'node', 'v24.4.0', 'bin'), { recursive: true })
    chmodSync(path.join(prefix, 'node'), 0o555)
    try {
      assert.deepEqual(pruneReleases(prefix, ['0.4.0', '0.3.0'], idle), {
        removed: [],
        failed: ['node/v24.4.0'],
      })
    } finally {
      chmodSync(path.join(prefix, 'node'), 0o755)
    }
  })

  it('U7.6 keeps a runtime an install shared while prune ran, though prune began before it', () => {
    const prefix = prefixWith(['0.1.0', '0.2.0', '0.3.0'], '0.3.0')
    // The processes are listed after prune read the releases: an install
    // meanwhile extracts 0.4.0 and moves its Node to node/v24.5.0.
    const options = {
      now: idle.now,
      get commands(): string[] {
        mkdirSync(path.join(prefix, '0.4.0.partial'))
        writeFileSync(
          path.join(prefix, '0.4.0.partial', 'node-version'),
          'v24.5.0\n',
        )
        mkdirSync(path.join(prefix, 'node', 'v24.5.0', 'bin'), {
          recursive: true,
        })
        return []
      },
    }
    assert.deepEqual(pruneReleases(prefix, ['0.3.0', '0.2.0'], options), {
      removed: ['0.1.0'],
      failed: [],
    })
    assert.deepEqual(readdirSync(path.join(prefix, 'node')), ['v24.5.0'])
  })

  it('U7.7 leaves the own node/ of a release without node-version (2.8.0)', () => {
    const prefix = prefixWith(['2.8.0', '2.9.0'], '2.9.0')
    mkdirSync(path.join(prefix, '2.8.0', 'node', 'bin'), { recursive: true })
    writeFileSync(path.join(prefix, '2.8.0', 'node', 'bin', 'node'), '')
    writeFileSync(path.join(prefix, '2.9.0', 'node-version'), 'v24.24.0\n')
    mkdirSync(path.join(prefix, 'node', 'v24.24.0', 'bin'), { recursive: true })
    assert.deepEqual(
      pruneReleases(prefix, ['2.9.0', '2.8.0'], idle).removed,
      [],
    )
    assert(existsSync(path.join(prefix, '2.8.0', 'node', 'bin', 'node')))
    assert.deepEqual(readdirSync(path.join(prefix, 'node')), ['v24.24.0'])
  })

  /** A release tarball holding these entries, each a small file. */
  function tarballWith(version: string, entries: string[]): string {
    const source = scratch()
    const root = path.join(source, `mason-${version}`)
    for (const entry of entries) {
      mkdirSync(path.dirname(path.join(root, entry)), { recursive: true })
      writeFileSync(path.join(root, entry), '#!/bin/sh\n', { mode: 0o755 })
    }
    if (entries.includes('bin/mason'))
      symlinkSync(path.join('bin', 'mason'), path.join(root, 'mason'))
    const tarball = path.join(source, `mason-${version}.tar.gz`)
    execFileSync('tar', ['-czf', tarball, '-C', source, `mason-${version}`])
    return tarball
  }
  const entryPoints = [
    'bin/masond',
    'bin/mason',
    'bin/mason-engine',
    'lib/cli.js',
  ]

  it('installTarball (worker updates) keeps the new release and the one that ran before it, and links mason and masond', async () => {
    const prefix = prefixWith(['0.1.0', '0.2.0', '0.3.0'], '0.3.0')
    const tarball = tarballWith('0.4.0', entryPoints)
    const bindir = path.join(scratch(), 'bin')
    await installTarball(
      tarball,
      { prefix, bindir },
      {
        version: '0.4.0',
        platform: 'darwin-arm64',
        sha256: await fileSha256(tarball),
      },
    )
    assert.equal(currentRelease(prefix), '0.4.0')
    assert.deepEqual(listed(prefix), ['0.3.0', '0.4.0', 'current'])
    assert(existsSync(path.join(prefix, '0.4.0', 'lib', 'cli.js')))
    assert.deepEqual(readdirSync(bindir).sort(), ['mason', 'masond'])
    for (const program of ['mason', 'masond'])
      assert.equal(
        readlinkSync(path.join(bindir, program)),
        path.join(prefix, 'current', 'bin', program),
      )
  })

  it('installTarball refuses a tarball missing any of the four entry points', async () => {
    const prefix = prefixWith(['0.3.0'], '0.3.0')
    for (const missing of entryPoints) {
      const tarball = tarballWith(
        '0.4.0',
        entryPoints.filter((entry) => entry !== missing),
      )
      await assert.rejects(
        installTarball(
          tarball,
          { prefix, bindir: path.join(scratch(), 'bin') },
          {
            version: '0.4.0',
            platform: 'darwin-arm64',
            sha256: await fileSha256(tarball),
          },
        ),
        new RegExp(
          `The tarball is not a Mason release: it has no ${missing.replace('/', '\\/')}$`,
        ),
        missing,
      )
      // Nothing of it is left, and the running release stays current.
      assert.deepEqual(listed(prefix), ['0.3.0', 'current'])
    }
    // A 1.x tarball (only the root launcher and lib/) names all three binaries.
    const old = tarballWith('0.4.0', ['mason', 'lib/cli.js'])
    await assert.rejects(
      installTarball(
        old,
        { prefix, bindir: path.join(scratch(), 'bin') },
        {
          version: '0.4.0',
          platform: 'darwin-arm64',
          sha256: await fileSha256(old),
        },
      ),
      /it has no bin\/masond, bin\/mason, bin\/mason-engine$/,
    )
  })
})
