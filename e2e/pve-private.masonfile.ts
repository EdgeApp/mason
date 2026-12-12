import type { Setup, Stage } from '@mason/types'

/** The Proxmox public addresses plan: a stage on a VM of the pve-private pool. */
export function setup(m: Setup) {
  m.apiVersion(1)
  m.workflow('build', {}, () => {})
  m.stage('linux', { on: 'pve-private', run: linux })
}

export async function linux(ctx: Stage) {
  // The VM's addresses, its interface's MAC, and the address it reaches the internet from.
  const addr = await ctx.sh('ip -4 -o addr show scope global')
  const link = await ctx.sh('ip -o link show eth0')
  const egress = await ctx.sh('curl -s https://ifconfig.me')
  return {
    addresses: addr.stdout.trim(),
    link: link.stdout.trim(),
    egress: egress.stdout.trim(),
  }
}
