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
    // The process's CPU time, not the wall clock: under load the scan waits
    // for a CPU, and only the work it does tells linear from not. Two
    // lengths, not a limit: a shared core does the same work more slowly.
    const spent = (text: string): number => {
      const started = process.cpuUsage()
      localImports(text)
      const { user, system } = process.cpuUsage(started)
      return (user + system) / 1000
    }
    const whole = 512 * 1024
    for (const text of [
      (size: number): string => `const s = "${'import '.repeat(size / 7)}"`,
      (size: number): string => `const s = "${'export '.repeat(size / 7)}"`,
      (size: number): string => '/*'.repeat(size / 2),
      (size: number): string => '//'.repeat(size / 2),
      (size: number): string => 'import' + ' '.repeat(size),
      (size: number): string => 'export' + ' '.repeat(size),
      (size: number): string => 'import(' + ' '.repeat(size),
    ]) {
      spent(text(whole / 8))
      const quarterMs = spent(text(whole / 4))
      const wholeMs = spent(text(whole))
      // Linear is 4 times the quarter's, quadratic 16. Under 100 ms it is
      // linear whatever the clock's grain makes of the quarter.
      assert(
        wholeMs < 100 || wholeMs < 8 * quarterMs,
        `${text(8)}: ${quarterMs} ms, then ${wholeMs} ms`,
      )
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
