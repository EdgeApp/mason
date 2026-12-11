import type { Setup, Stage } from '@mason/types'

/** E6 of the Tart local pools plan: a stage on a macOS VM of a Mac's pool. */
export function setup(m: Setup) {
  m.apiVersion(1)
  m.workflow('build', {}, () => {})
  m.stage('mac', { on: 'mac-local', run: mac })
}

export async function mac(ctx: Stage) {
  await ctx.sh('sw_vers; uname -m')
}
