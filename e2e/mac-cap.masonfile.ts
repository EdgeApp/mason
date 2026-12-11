import type { Setup, Stage } from '@mason/types'

/**
 * E5 and E6 of the Tart local pools plan: two macOS stages hold the Mac's
 * two macOS VMs while a third, on another pool, is refused one.
 */
export function setup(m: Setup) {
  m.apiVersion(1)
  m.workflow('build', {}, () => {})
  m.stage('mac1', { on: 'mac-local', needs: [], run: mac })
  m.stage('mac2', { on: 'mac-local', needs: [], run: mac })
  m.stage('mac3', { on: 'mac-extra', needs: [], run: mac })
}

export async function mac(ctx: Stage) {
  await ctx.sh('sw_vers; uname -m; sleep 600')
}
