import assert from 'node:assert/strict'
import { describe, it } from 'mocha'
import { localImports } from './localImports.js'

describe('Masonfile local imports', () => {
  it('U7.28 finds the repository files a Masonfile loads at run time, and nothing a comment, a type or a package names', () => {
    assert.deepEqual(
      localImports(`
import type { Setup, Stage } from '@mason/types'
import type { Helper } from './types.ts'
import { readFile } from 'node:fs/promises'
import cleaners from 'cleaners'
// import { gone } from './commented.ts'
/* import './block.ts' */
const url = 'https://example.com/a' // a URL is no comment start
import { a } from './a.ts'
import b, { c } from "../b.js"
import './side.ts'
export { d } from './d.ts'
export type { E } from './e.ts'
export * from './f.ts'
const g = await import('./g.ts')
const h = require('../h.cjs')
import { a as again } from './a.ts'
`),
      [
        './a.ts',
        '../b.js',
        './side.ts',
        './d.ts',
        './f.ts',
        './g.ts',
        '../h.cjs',
      ],
    )
    assert.deepEqual(
      localImports(
        `import type { Setup } from '@mason/types'\nexport function setup(m: Setup) {}\n`,
      ),
      [],
    )
  })

  it('M1 scans any text in time linear in its length', () => {
    const megabyte = 1024 * 1024
    for (const text of [
      `const s = "${'import '.repeat(megabyte / 7)}"`,
      `const s = "${'export '.repeat(megabyte / 7)}"`,
      '/*'.repeat(megabyte / 2),
      '//'.repeat(megabyte / 2),
      'import' + ' '.repeat(megabyte),
      'export' + ' '.repeat(megabyte),
      'import(' + ' '.repeat(megabyte),
    ]) {
      // The process's CPU time, not the wall clock: under load the scan waits
      // for a CPU, and only the work it does tells linear from not.
      const started = process.cpuUsage()
      localImports(text)
      const { user, system } = process.cpuUsage(started)
      assert((user + system) / 1000 < 2000, text.slice(0, 20))
    }
    // An unterminated block comment hides the rest; one ending keeps it.
    assert.deepEqual(
      localImports(`/* x */ import './a.ts'\n/* import './b.ts'`),
      ['./a.ts'],
    )
    assert.deepEqual(
      localImports(`import x from 'https://e.example/a' // './c.ts'`),
      [],
    )
    // Spaces before a type-only import still make it one.
    assert.deepEqual(
      localImports(
        `import   type { T } from './t.ts'\nimport  { a } from './a.ts'`,
      ),
      ['./a.ts'],
    )
  })
})
