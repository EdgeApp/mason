import assert from 'node:assert/strict'
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import { beforeEach, describe, it } from 'mocha'
import {
  changeableByOthers,
  programChangeable,
  type FileOwner,
} from './rootOnly.js'

describe('Files that root alone can change', () => {
  let top: string
  let prefix: string
  /** The owner of a path and all below it, where it is not root. */
  let owners: Record<string, number>
  /** The files as root would have installed them, with the owners a case names. */
  const owner: FileOwner = (file) => {
    const stat = lstatSync(file, { throwIfNoEntry: false })
    if (stat == null) return undefined
    const uid = Object.entries(owners).find(
      ([dir]) => file === dir || file.startsWith(dir + path.sep),
    )?.[1]
    return {
      uid: uid ?? 0,
      // The way to the scratch directory is as safe as /opt.
      mode: file.startsWith(top) ? stat.mode : 0o755,
      isDirectory: () => stat.isDirectory(),
      isSymbolicLink: () => stat.isSymbolicLink(),
    }
  }
  const program = (): string[] => [
    path.join(prefix, 'current', 'bin', 'masond'),
  ]
  const found = (): ReturnType<typeof programChangeable> =>
    programChangeable(program(), owner)

  beforeEach(() => {
    owners = {}
    top = mkdtempSync(
      path.join(realpathSync(process.env.MASON_TEST_ROOT!), 'root-only-'),
    )
    chmodSync(top, 0o755)
    prefix = path.join(top, 'mason')
    const release = path.join(prefix, '2.18.0')
    for (const dir of [
      path.join(release, 'bin'),
      path.join(release, 'lib'),
      path.join(prefix, 'node', 'v24.24.0', 'bin'),
    ])
      mkdirSync(dir, { recursive: true, mode: 0o755 })
    for (const file of [
      path.join(release, 'bin', 'masond'),
      path.join(release, 'lib', 'cli.js'),
      path.join(prefix, 'node', 'v24.24.0', 'bin', 'node'),
    ])
      writeFileSync(file, '', { mode: 0o755 })
    symlinkSync('../node/v24.24.0', path.join(release, 'node'))
    symlinkSync('bin/masond', path.join(release, 'mason'))
    symlinkSync('nowhere', path.join(release, 'dangling'))
    symlinkSync('2.18.0', path.join(prefix, 'current'))
  })

  it('U15 accepts a release that is root’s in every part', () => {
    assert.equal(found(), undefined)
    // A program that is not there, and a word that is no path, are nothing to change.
    assert.equal(
      programChangeable([path.join(top, 'none', 'bin', 'x'), 'x'], owner),
      undefined,
    )
  })

  it('U15 finds a release unpacked with its builder’s owner, and the shared Node, which installing again replaces', () => {
    const release = path.join(prefix, '2.18.0')
    for (const file of [
      path.join(release, 'bin'),
      path.join(release, 'bin', 'masond'),
      path.join(release, 'lib', 'cli.js'),
      path.join(release, 'node'),
      path.join(prefix, 'node', 'v24.24.0'),
      path.join(prefix, 'node', 'v24.24.0', 'bin', 'node'),
    ]) {
      owners = { [file]: 501 }
      assert.deepEqual(found(), { file, uid: 501, renewable: true })
    }
    owners = {}
    // Another file of the release that others can write is as bad.
    const file = path.join(release, 'lib', 'cli.js')
    chmodSync(file, 0o775)
    assert.deepEqual(found(), { file, uid: 0, renewable: true })
  })

  it('U15 finds a prefix another account can write, its current link, a parent, and a program in another user’s home', () => {
    for (const file of [prefix, top]) {
      owners = { [file]: 502 }
      assert.deepEqual(found(), { file, uid: 502, renewable: false })
    }
    // An install makes this link, and the directory of runtimes, again.
    for (const file of [
      path.join(prefix, 'current'),
      path.join(prefix, 'node'),
    ]) {
      owners = { [file]: 502 }
      assert.deepEqual(found(), { file, uid: 502, renewable: true })
    }
    owners = {}
    chmodSync(prefix, 0o777)
    assert.deepEqual(found(), { file: prefix, uid: 0, renewable: false })
    chmodSync(prefix, 0o755)
    // Node and a script: both, and the code beside the script.
    const node = path.join(top, 'node')
    writeFileSync(node, '', { mode: 0o755 })
    owners = { [node]: 501 }
    const script = path.join(prefix, '2.18.0', 'lib', 'cli.js')
    assert.equal(programChangeable([node, script], owner)?.file, node)
  })

  it('U15 follows links, and stops at a loop', () => {
    const loop = path.join(top, 'loop')
    symlinkSync('loop', loop)
    assert.throws(() => changeableByOthers([loop], owner), /Too many links/)
    // As the files on this disk are, others can change them: the test's own,
    // or already a directory on the way, such as a /tmp all can write.
    const real = changeableByOthers([prefix])
    assert(real != null && prefix.startsWith(real.file), real?.file)
  })
})
