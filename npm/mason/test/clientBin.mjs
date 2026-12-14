import { execFileSync } from 'node:child_process'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'

export function testClientBin(tmp) {
  if (process.env.MASON_TEST_BIN) return process.env.MASON_TEST_BIN
  const bin = path.join(tmp, 'mason')
  execFileSync('go', ['build', '-o', bin, './cmd/mason'], {
    cwd: fileURLToPath(new URL('../../../engine/', import.meta.url)),
    stdio: 'inherit',
  })
  return bin
}
