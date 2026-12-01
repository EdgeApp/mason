import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, it } from 'mocha'

/**
 * Every compiled file under `<root>/lib` (`X.js` or `X.js.map`) whose source,
 * `<root>/src/X.ts` or `<root>/src/X.tsx`, is gone, as sorted paths relative to
 * `root`. `lib/web/bundles/` is esbuild's output, not tsc's, and is skipped.
 */
export function orphanedCompiledFiles(root: string): string[] {
  const lib = path.join(root, 'lib')
  const bundles = path.join(lib, 'web', 'bundles')
  const orphans: string[] = []
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        if (file !== bundles) walk(file)
        continue
      }
      const match = /^(.*)\.js(\.map)?$/.exec(entry.name)
      if (match == null) continue
      const stem = path.join(
        root,
        'src',
        path.relative(lib, path.join(dir, match[1]!)),
      )
      if (!existsSync(`${stem}.ts`) && !existsSync(`${stem}.tsx`)) {
        orphans.push(path.relative(root, file).split(path.sep).join('/'))
      }
    }
  }
  if (existsSync(lib)) walk(lib)
  return orphans.sort()
}

// src/test/ under tsx and lib/test/ compiled are both two levels below the root.
const repositoryRoot = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
)

describe('Compiled sources', () => {
  it('finds no compiled file in lib/ whose source was deleted', () => {
    const orphans = orphanedCompiledFiles(repositoryRoot)
    assert.deepEqual(
      orphans,
      [],
      `lib/ holds compiled files with no source under src/ (rebuild with npm run build): ${orphans.join(', ')}`,
    )
  })

  describe('orphanedCompiledFiles', () => {
    let root = ''
    beforeEach(() => {
      root = mkdtempSync(
        path.join(realpathSync(process.env.MASON_TEST_ROOT!), 'compiled-'),
      )
    })
    afterEach(() => {
      rmSync(root, { recursive: true, force: true })
    })

    const plant = (...files: string[]): void => {
      for (const file of files) {
        mkdirSync(path.dirname(path.join(root, file)), { recursive: true })
        writeFileSync(path.join(root, file), '')
      }
    }

    it('returns a compiled test and its map when their source is gone', () => {
      plant(
        'src/node/kept.ts',
        'lib/node/kept.js',
        'lib/node/kept.js.map',
        'lib/node/orphan.test.js',
        'lib/node/orphan.test.js.map',
      )
      assert.deepEqual(orphanedCompiledFiles(root), [
        'lib/node/orphan.test.js',
        'lib/node/orphan.test.js.map',
      ])
    })

    it('ignores lib/web/bundles/', () => {
      plant(
        'src/web/main.tsx',
        'lib/web/bundles/app-abc123.js',
        'lib/web/bundles/app-abc123.js.map',
        'lib/web/bundles/theme-boot.js',
      )
      assert.deepEqual(orphanedCompiledFiles(root), [])
    })

    it('accepts a .tsx source', () => {
      plant('src/web/App.tsx', 'lib/web/App.js', 'lib/web/App.js.map')
      assert.deepEqual(orphanedCompiledFiles(root), [])
    })

    it('returns nothing when every compiled file has its source', () => {
      plant(
        'src/cli.ts',
        'src/test/fixtureRoots.test.ts',
        'lib/cli.js',
        'lib/cli.js.map',
        'lib/test/fixtureRoots.test.js',
        'lib/test/fixtureRoots.test.js.map',
        'lib/README.md',
      )
      assert.deepEqual(orphanedCompiledFiles(root), [])
    })

    it('returns nothing when lib/ does not exist', () => {
      plant('src/cli.ts')
      assert.deepEqual(orphanedCompiledFiles(root), [])
    })

    it('finds nothing after clean-lib.mjs, which keeps every other file', () => {
      plant(
        'src/node/kept.ts',
        'src/web/App.tsx',
        'lib/node/kept.js',
        'lib/node/kept.js.map',
        'lib/node/orphan.test.js',
        'lib/node/orphan.test.js.map',
        'lib/web/App.js',
        'lib/web/bundles/app-abc123.js',
        'lib/README.md',
      )
      execFileSync(process.execPath, [
        path.join(repositoryRoot, 'scripts', 'clean-lib.mjs'),
        root,
      ])
      assert.deepEqual(orphanedCompiledFiles(root), [])
      for (const kept of [
        'lib/node/kept.js',
        'lib/node/kept.js.map',
        'lib/web/App.js',
        'lib/web/bundles/app-abc123.js',
        'lib/README.md',
      ]) {
        assert.ok(existsSync(path.join(root, kept)), kept)
      }
      assert.ok(!existsSync(path.join(root, 'lib/node/orphan.test.js')))
    })
  })
})
