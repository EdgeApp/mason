import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { describe, it } from 'mocha'
import { bootstrapFile } from '../../test/fakeMachine.js'
import { sshKeyPair } from '../relay/onward.js'
import { bootstrapScript, machineTags, SSHD_DROP_IN } from './bootstrap.js'

describe('The bootstrap script', () => {
  const machine = sshKeyPair('mason')
  const host = sshKeyPair('host')
  const input = {
    id: 'tm-abcdefgh23',
    machinePublicKey: machine.public,
    hostPrivateKey: host.private,
    hostPublicKey: host.public,
  }

  it('holds the keys, the id and the sshd drop-in, and nothing else, for an inbound offer', () => {
    const script = bootstrapScript(input)
    assert.equal(
      bootstrapFile(script, '/root/.ssh/authorized_keys'),
      machine.public,
    )
    assert.equal(
      bootstrapFile(script, '/etc/ssh/ssh_host_ed25519_key'),
      host.private.trimEnd(),
    )
    assert.equal(
      bootstrapFile(script, '/etc/ssh/ssh_host_ed25519_key.pub'),
      host.public,
    )
    assert.equal(bootstrapFile(script, '/etc/mason-machine'), 'tm-abcdefgh23')
    const dropIn = bootstrapFile(script, '/etc/ssh/sshd_config.d/00-mason.conf')
    assert.equal(dropIn, SSHD_DROP_IN)
    assert.deepEqual(dropIn.split('\n'), [
      'PasswordAuthentication no',
      'KbdInteractiveAuthentication no',
      'PermitRootLogin prohibit-password',
    ])
    assert(script.includes('rm -f /etc/ssh/ssh_host_*'))
    assert(
      script.includes(
        'systemctl restart ssh 2>/dev/null || systemctl restart sshd',
      ),
    )
    assert(!script.includes('/etc/mason/'))
    assert(!script.includes('machine-agent'))
    const written = [...script.matchAll(/^cat > (\S+) /gm)].map(
      (match) => match[1],
    )
    assert.deepEqual(written, [
      '/etc/ssh/sshd_config.d/00-mason.conf',
      '/etc/mason-machine',
      '/etc/ssh/ssh_host_ed25519_key',
      '/etc/ssh/ssh_host_ed25519_key.pub',
      '/root/.ssh/authorized_keys',
    ])
    assert(script.includes('passwd -l root'))
    assert(script.includes('chage -d "$(date +%Y-%m-%d)" -M -1 root'))
    const commands = script
      .replace(/cat > \S+ <<'(\w+)'\n[\s\S]*?\n\1\n/g, '')
      .split('\n')
      .filter(
        (line) =>
          line !== '' && !line.startsWith('#') && !line.startsWith('//'),
      )
    assert.deepEqual(commands, [
      'set -euo pipefail',
      'umask 077',
      'mkdir -p /etc/ssh/sshd_config.d',
      'chmod 644 /etc/ssh/sshd_config.d/00-mason.conf',
      'passwd -l root >/dev/null',
      'chage -d "$(date +%Y-%m-%d)" -M -1 root',
      'chmod 644 /etc/mason-machine',
      'rm -f /etc/ssh/ssh_host_*',
      'chmod 600 /etc/ssh/ssh_host_ed25519_key',
      'chmod 644 /etc/ssh/ssh_host_ed25519_key.pub',
      'mkdir -p /root/.ssh',
      'chmod 700 /root/.ssh',
      'chmod 600 /root/.ssh/authorized_keys',
      'systemctl restart ssh 2>/dev/null || systemctl restart sshd',
    ])
    assert.equal(spawnSync('bash', ['-n'], { input: script }).status, 0)
  })

  it('writes the reach file and the agent unit besides for an outbound offer', () => {
    const script = bootstrapScript({
      ...input,
      outbound: {
        origin: 'https://master.example:8443',
        pin: 'sha256/abc',
        token: 'tok',
      },
    })
    assert.deepEqual(
      JSON.parse(bootstrapFile(script, '/etc/mason/reach.json')),
      {
        origin: 'https://master.example:8443',
        pin: 'sha256/abc',
        id: 'tm-abcdefgh23',
        token: 'tok',
      },
    )
    assert(script.includes('chmod 600 /etc/mason/reach.json'))
    assert.match(
      bootstrapFile(script, '/etc/systemd/system/mason-machine-agent.service'),
      /ExecStart=\/usr\/bin\/env mason machine-agent --config \/etc\/mason\/reach.json/,
    )
    assert(script.includes('systemctl enable mason-machine-agent'))
    // The agent starts last, once sshd holds the pinned host key and the master's key.
    const lines = script.trimEnd().split('\n')
    assert.deepEqual(lines.slice(-2), [
      'systemctl restart ssh 2>/dev/null || systemctl restart sshd',
      'systemctl restart mason-machine-agent',
    ])
    assert.equal(spawnSync('bash', ['-n'], { input: script }).status, 0)
  })

  it('refuses an id that is not a test machine id, and a body holding its marker', () => {
    assert.throws(
      () => bootstrapScript({ ...input, id: 'tm-x; rm -rf /' }),
      /is not a test machine id/,
    )
    assert.throws(
      () =>
        bootstrapScript({ ...input, machinePublicKey: 'MASON_BOOTSTRAP_EOF' }),
      /holds MASON_BOOTSTRAP_EOF/,
    )
  })

  it('tags each machine as a test machine, as this master’s, and with its labels', () => {
    assert.deepEqual(machineTags('abc', ['ci', 'mason-tm']), [
      'mason-tm',
      'mason-tm-abc',
      'ci',
    ])
  })
})
