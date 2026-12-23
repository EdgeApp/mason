import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after, describe, it } from 'mocha'
import { bootstrapFile } from '../../test/fakeMachine.js'
import { sshKeyPair } from '../relay/onward.js'
import {
  bootstrapScript,
  machineTags,
  macosBootstrapScript,
  METADATA_IPV4_URL,
  readinessCommand,
  SSHD_DROP_IN,
} from './bootstrap.js'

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

  it('U6.9 writes a macOS VM’s keys, id and drop-in through sudo, locks root’s password and restarts sshd', () => {
    const script = macosBootstrapScript(input)
    assert.equal(spawnSync('bash', ['-n'], { input: script }).status, 0)
    /** A file the script writes through `sudo tee`, and the mode it sets. */
    const written = (target: string): [string, string] => {
      const quoted = target.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')
      const match = new RegExp(
        `sudo tee ${quoted} >/dev/null <<'MASON_BOOTSTRAP_EOF'\\n([\\s\\S]*?)\\nMASON_BOOTSTRAP_EOF\\nsudo chmod (\\d+) ${quoted}\\n`,
      ).exec(script)
      assert(match != null, `the script writes ${target}`)
      return [match[1]!, match[2]!]
    }
    assert.deepEqual(written('/var/root/.ssh/authorized_keys'), [
      machine.public.trimEnd(),
      '600',
    ])
    assert.deepEqual(written('/etc/ssh/ssh_host_ed25519_key'), [
      host.private.trimEnd(),
      '600',
    ])
    assert.deepEqual(written('/etc/ssh/ssh_host_ed25519_key.pub'), [
      host.public.trimEnd(),
      '644',
    ])
    assert.deepEqual(written('/etc/mason-machine'), ['tm-abcdefgh23', '644'])
    assert.deepEqual(written('/etc/ssh/sshd_config.d/00-mason.conf'), [
      SSHD_DROP_IN.trimEnd(),
      '644',
    ])
    const lines = script.trimEnd().split('\n')
    assert.equal(lines[0], '#!/bin/bash')
    assert.ok(lines.includes("sudo dscl . -create /Users/root Password '*'"))
    assert.ok(lines.includes('sudo chmod 700 /var/root/.ssh'))
    // The old host keys go before the pinned one is written.
    assert.ok(
      lines.indexOf('sudo rm -f /etc/ssh/ssh_host_*') <
        lines.indexOf(
          "sudo tee /etc/ssh/ssh_host_ed25519_key >/dev/null <<'MASON_BOOTSTRAP_EOF'",
        ),
    )
    assert.equal(
      lines.at(-1),
      'sudo launchctl kickstart -k system/com.openssh.sshd',
    )
    assert.throws(
      () =>
        macosBootstrapScript({
          ...input,
          outbound: { origin: 'https://m', pin: 'p', token: 't' },
        }),
      /A macOS test machine is reached inbound only/,
    )
    assert.throws(
      () => macosBootstrapScript({ ...input, id: 'tm-1' }),
      /tm-1 is not a test machine id/,
    )
    assert.throws(
      () =>
        macosBootstrapScript({
          ...input,
          machinePublicKey: 'MASON_BOOTSTRAP_EOF',
        }),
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

describe('The readiness check', () => {
  const dirs: string[] = []
  after(() => {
    for (const dir of dirs.splice(0))
      rmSync(dir, { recursive: true, force: true })
  })
  const grep = spawnSync('/bin/bash', ['-c', 'command -v grep'], {
    encoding: 'utf8',
  }).stdout.trim()

  /** Runs a check under bash with only `grep` and the given stub tools on PATH. */
  const run = (
    command: string,
    tools: Record<string, string>,
    env: Record<string, string> = {},
  ): { status: number | null; out: string; err?: string } => {
    const dir = mkdtempSync(
      path.join(
        realpathSync(process.env.MASON_TEST_ROOT ?? tmpdir()),
        'probe-',
      ),
    )
    dirs.push(dir)
    symlinkSync(grep, path.join(dir, 'grep'))
    for (const [name, body] of Object.entries(tools)) {
      writeFileSync(path.join(dir, name), `#!/bin/bash\n${body}\n`)
      chmodSync(path.join(dir, name), 0o755)
    }
    const ran = spawnSync('/bin/bash', ['-c', command], {
      env: { PATH: dir, ...env },
      encoding: 'utf8',
    })
    // The check's own words are on stdout; stderr is the tools'.
    return { status: ran.status, out: ran.stdout, err: ran.stderr }
  }
  const route = { ip: 'echo "default via 10.0.0.1 dev eth0"' }
  const noRoute = { ip: 'exit 0' }
  /** A curl that answers `address` only to the metadata request the check makes. */
  const curl = (address: string): string =>
    `[ "$*" = "-q --noproxy * -fsS --max-time 5 ${METADATA_IPV4_URL}" ] || exit 99; printf %s ${address}`
  const wget = (address: string): string =>
    `[ "$*" = "-qO- -T 5 ${METADATA_IPV4_URL}" ] && [ -z "$http_proxy" ] || exit 99; printf %s ${address}`
  const linux = readinessCommand({
    os: 'ubuntu',
    metadataAddress: '203.0.113.5',
  })

  it('U6 checks a default route on Linux and on macOS', () => {
    const plain = readinessCommand({ os: 'ubuntu' })
    assert.match(plain, /^ip -4 route show default \| grep -q \./)
    assert.doesNotMatch(plain, /169\.254/)
    assert.equal(run(plain, route).status, 0)
    assert.deepEqual(
      { ...run(plain, noRoute), err: undefined },
      { status: 1, out: 'no default route\n', err: undefined },
    )
    const mac = readinessCommand({ os: 'macos' })
    assert.match(mac, /^route -n get default /)
    const answers =
      "printf '   route to: default\\ndestination: default\\n    gateway: 192.0.2.1\\n  interface: en0\\n'"
    assert.equal(run(mac, { route: answers }).status, 0)
    // As macOS's own does with no route: it says so on stderr and exits 0.
    const none = run(mac, {
      route:
        "echo 'route: writing to routing socket: not in table' >&2; exit 0",
    })
    assert.deepEqual([none.status, none.out], [1, 'no default route\n'])
  })

  it('U6 compares the metadata service’s public IPv4 to the address, with curl', () => {
    assert.equal(run(linux, { ...route, curl: curl('203.0.113.5') }).status, 0)
    const other = run(linux, { ...route, curl: curl('198.51.100.7') })
    assert.equal(other.status, 1)
    assert.equal(
      other.out,
      'the metadata service answered 198.51.100.7, not 203.0.113.5\n',
    )
    const timedOut = run(linux, {
      ...route,
      curl: 'echo "curl: (28) Operation timed out after 5000 milliseconds" >&2; exit 28',
    })
    assert.equal(timedOut.status, 1)
    assert.match(timedOut.err!, /timed out/)
    assert.equal(
      run(linux, { ...noRoute, curl: curl('203.0.113.5') }).status,
      1,
    )
  })

  it('U6 falls back to wget, and skips the metadata step with neither tool', () => {
    assert.equal(run(linux, { ...route, wget: wget('203.0.113.5') }).status, 0)
    assert.equal(run(linux, { ...route, wget: wget('198.51.100.7') }).status, 1)
    // The image's proxy is not asked.
    const proxied = { http_proxy: 'http://192.0.2.9:3128' }
    assert.equal(
      run(linux, { ...route, wget: wget('203.0.113.5') }, proxied).status,
      0,
    )
    const neither = run(linux, route)
    assert.equal(neither.status, 0)
    assert.equal(neither.out, 'no curl or wget; metadata not checked\n')
    assert.throws(
      () =>
        readinessCommand({ os: 'ubuntu', metadataAddress: "1.2.3.4'; true" }),
      /is not an IP address/,
    )
  })
})
