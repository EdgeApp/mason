import type { Setup, Stage } from '@mason/types'

/** The QEMU overhead measurement: a 4 GB VM whose guest holds 3 GiB for three minutes. */
export function setup(m: Setup) {
  m.apiVersion(1)
  m.workflow('build', {}, () => {})
  m.stage('hold', { on: 'pve-overhead', run: hold })
}

export async function hold(ctx: Stage) {
  await ctx.sh('echo idle; sleep 120; free -m')
  await ctx.sh(
    "python3 -c 'import time; b = bytearray(3 * 1024 ** 3); b[::4096] = b\"x\" * len(b[::4096]); print(\"holding 3 GiB\", flush=True); time.sleep(180)'; free -m",
  )
}
