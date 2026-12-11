import type { Setup, Stage } from '@mason/types'

/** E8 of the Tart local pools plan: a stage on a VM of espresso2's Proxmox pool. */
export function setup(m: Setup) {
  m.apiVersion(1)
  m.workflow('build', {}, () => {})
  m.stage('linux', { on: 'linux-x64', run: linux })
}

export async function linux(ctx: Stage) {
  await ctx.sh('echo hello; uname -m')
  // The clone's identity, to compare a VM with the next one made from its template.
  const id = await ctx.sh(
    "echo machine-id $(cat /etc/machine-id); ip -o -4 addr show scope global | awk '{print \"ip\", $4}'; for f in /sys/class/net/e*/address; do echo mac $(cat $f); done; echo ssh $(systemctl is-active ssh 2>/dev/null) $(ls /root/.ssh/authorized_keys 2>/dev/null || echo no-root-keys)",
  )
  return { identity: id.stdout.trim() }
}
