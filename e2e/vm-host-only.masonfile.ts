import type { Setup, Stage } from '@mason/types'

/** E7 of the Tart local pools plan: a stage on espresso2's own type, which a --vm-host node never takes. */
export function setup(m: Setup) {
  m.apiVersion(1)
  m.workflow('build', {}, () => {})
  m.stage('vm-host', { on: 'pve-e7', run: here })
}

export async function here(ctx: Stage) {
  await ctx.sh('hostname')
}
