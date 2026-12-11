import type { Setup, Stage } from '@mason/types'

/**
 * E5 of the Tart local pools plan: six stages at once on 2-vCPU Linux VMs,
 * (each with needs: [], so they start together), so five fill the host's ten cores and the sixth VM is refused.
 */
export function setup(m: Setup) {
  m.apiVersion(1)
  m.workflow('build', {}, () => {})
  for (const n of [1, 2, 3, 4, 5, 6])
    m.stage(`busy${n}`, { on: 'cores-local', needs: [], run: busy })
}

export async function busy(ctx: Stage) {
  await ctx.sh('hostname; nproc; sleep 900')
}
