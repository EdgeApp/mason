import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

// Test launchers may supply a proving-artifact root. Otherwise the test process
// creates and removes its own private scratch directory.
if (process.env.MASON_TEST_ROOT == null || process.env.MASON_TEST_ROOT === '') {
  const root = mkdtempSync(path.join(realpathSync(tmpdir()), 'mason-fixture-'))
  process.env.MASON_TEST_ROOT = root
  process.once('exit', () => {
    rmSync(root, { recursive: true, force: true })
  })
}

// A worker's scrub removes the engine's browser profile roots from the
// system's temporary directory (`scrubTargets`), and a test's workers run in
// this process: they get a temporary directory of their own, so a test run
// never removes this computer's own engine's. It is short, under /tmp, so
// the Unix sockets made in it stay within their path limit.
const temporary = realpathSync(
  mkdtempSync(path.join(existsSync('/tmp') ? '/tmp' : tmpdir(), 'mt-')),
)
process.env.TMPDIR = temporary
process.once('exit', () => {
  rmSync(temporary, { recursive: true, force: true })
})
