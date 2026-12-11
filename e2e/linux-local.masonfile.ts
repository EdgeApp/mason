import type { Setup, Stage } from '@mason/types'

/** E4 of the Tart local pools plan: a stage on a Linux VM of a Mac's pool. */
export function setup(m: Setup) {
  m.apiVersion(1)
  m.workflow('build', {}, () => {})
  m.stage('linux', { on: 'linux-local', run: linux })
}

export async function linux(ctx: Stage) {
  await ctx.sh('echo hello; uname -m')
  // The clone's identity, to compare a VM with the next one made from its snapshot.
  const id = await ctx.sh(
    "echo machine-id $(cat /etc/machine-id); ip -o -4 addr show scope global | awk '{print \"ip\", $4}'; ip -o link | awk '/ether/ {print \"mac\", $17}'",
  )
  return { identity: id.stdout.trim() }
}
