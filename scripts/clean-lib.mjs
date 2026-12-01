// Removes every compiled file in lib/ whose source is gone before a compile.
// tsc writes its outputs over lib/ but never removes one whose source was
// deleted, so a stale compiled test would keep running in mocha and c8.
// build, test, test:lib and coverage run this first. Every other file stays
// in place for tsc to overwrite, so a server running from this checkout
// keeps loading its lazily imported modules (lib/pipeline/sourceWorker.js)
// while a test compiles.
//
// A compiled file is X.js or X.js.map under lib/; its source is src/X.ts or
// src/X.tsx. lib/web/bundles/ is esbuild's output, which bundle-web.mjs
// replaces, and is skipped. src/test/compiledSources.test.ts fails on any
// such orphan by the same rule.
//   node scripts/clean-lib.mjs [root]   (root: the repository, by default)
import { existsSync, readdirSync, rmSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root =
  process.argv[2] ??
  path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const lib = path.join(root, 'lib')
const bundles = path.join(lib, 'web', 'bundles')

const walk = (dir) => {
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
      path.relative(lib, path.join(dir, match[1])),
    )
    if (!existsSync(`${stem}.ts`) && !existsSync(`${stem}.tsx`)) {
      rmSync(file, { force: true })
    }
  }
}
if (existsSync(lib)) walk(lib)
