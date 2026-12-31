/**
 * A test machine's first-boot script, which a provider runs as root (a
 * droplet's user data; the fixture provider's `bootstrap` command on
 * stdin). It gives the machine what the master's onward connection
 * checks: the master's per-machine key as root's only authorized key, the
 * host key the master pinned, the machine's id, an sshd drop-in that
 * keeps passwords off SSH, and root's password locked and unexpired. For
 * an outbound reach it also writes the agent's reach file and enables its
 * unit.
 */

/** What the user data of one machine holds. */
export interface BootstrapInput {
  /** The machine's id, `tm-…`. */
  id: string
  /** The master's key for this machine: its OpenSSH public line. */
  machinePublicKey: string
  /** The host key the master pins, in OpenSSH private-key form. */
  hostPrivateKey: string
  /** Its OpenSSH public line. */
  hostPublicKey: string
  /** Set for an outbound reach (the resolved offer's): how the agent dials the master. */
  outbound?: {
    /** The master's origin, `https://…`. */
    origin: string
    /** The master's certificate pin. */
    pin: string
    /** The reach token, whose SHA-256 the master keeps. */
    token: string
  }
}

/** The sshd drop-in, first in the `Include` order so it wins over a provider's. */
export const SSHD_DROP_IN = [
  'PasswordAuthentication no',
  'KbdInteractiveAuthentication no',
  'PermitRootLogin prohibit-password',
].join('\n')

/** The agent's unit; the provider puts `mason` on the machine's path. */
const AGENT_UNIT = `[Unit]
Description=Mason machine agent
After=network-online.target
Wants=network-online.target

[Service]
ExecStart=/usr/bin/env mason machine-agent --config /etc/mason/reach.json
Restart=always
RestartSec=1

[Install]
WantedBy=multi-user.target`

/** A heredoc whose body is written as is; its end marker never occurs in a key or JSON. */
function file(target: string, body: string, mode: string): string {
  const marker = 'MASON_BOOTSTRAP_EOF'
  if (body.includes(marker)) throw new Error(`${target} holds ${marker}`)
  return `cat > ${target} <<'${marker}'\n${body.trimEnd()}\n${marker}\nchmod ${mode} ${target}`
}

/** The user data: a bash script, and nothing else. */
export function bootstrapScript(input: BootstrapInput): string {
  if (!/^tm-[a-z2-7]{10}$/.test(input.id))
    throw new Error(`${input.id} is not a test machine id`)
  const lines = [
    '#!/bin/bash',
    'set -euo pipefail',
    'umask 077',
    'mkdir -p /etc/ssh/sshd_config.d',
    file('/etc/ssh/sshd_config.d/00-mason.conf', SSHD_DROP_IN, '644'),
    // A droplet made with no SSH key gets a root password that must be
    // changed at first login, which fails every command over SSH: the
    // password is locked and no longer expired.
    'passwd -l root >/dev/null',
    'chage -d "$(date +%Y-%m-%d)" -M -1 root',
    file('/etc/mason-machine', input.id, '644'),
    // sshd reads the host key and authorized keys per connection, so the
    // master's first login succeeds only once everything above is done.
    'rm -f /etc/ssh/ssh_host_*',
    file('/etc/ssh/ssh_host_ed25519_key', input.hostPrivateKey, '600'),
    file('/etc/ssh/ssh_host_ed25519_key.pub', input.hostPublicKey, '644'),
    'mkdir -p /root/.ssh',
    'chmod 700 /root/.ssh',
  ]
  if (input.outbound != null)
    lines.push(
      'mkdir -p /etc/mason',
      file(
        '/etc/mason/reach.json',
        JSON.stringify({
          origin: input.outbound.origin,
          pin: input.outbound.pin,
          id: input.id,
          token: input.outbound.token,
        }),
        '600',
      ),
      file(
        '/etc/systemd/system/mason-machine-agent.service',
        AGENT_UNIT,
        '644',
      ),
      'systemctl daemon-reload',
      'systemctl enable mason-machine-agent',
    )
  lines.push(
    file('/root/.ssh/authorized_keys', input.machinePublicKey, '600'),
    // Debian and Ubuntu name the unit ssh; Fedora and the RHEL family sshd.
    'systemctl restart ssh 2>/dev/null || systemctl restart sshd',
  )
  if (input.outbound != null)
    lines.push('systemctl restart mason-machine-agent')
  return `${lines.join('\n')}\n`
}

/** A heredoc written as root through sudo, for an account that is not root. */
function sudoFile(target: string, body: string, mode: string): string {
  const marker = 'MASON_BOOTSTRAP_EOF'
  if (body.includes(marker)) throw new Error(`${target} holds ${marker}`)
  return `sudo tee ${target} >/dev/null <<'${marker}'\n${body.trimEnd()}\n${marker}\nsudo chmod ${mode} ${target}`
}

/**
 * The first-boot script of a macOS VM on a Mac, which runs as the image's
 * `admin` account (passwordless sudo in Cirrus Labs' images) rather than
 * root: the same keys and machine id as `bootstrapScript`, root's
 * authorized key in /var/root/.ssh, an sshd drop-in that keeps passwords
 * off SSH (the image's own 100-macos.conf allows them), root's password
 * locked with `*`, and sshd restarted. An outbound reach needs Linux's
 * agent unit, so it is refused here.
 */
export function macosBootstrapScript(input: BootstrapInput): string {
  if (!/^tm-[a-z2-7]{10}$/.test(input.id))
    throw new Error(`${input.id} is not a test machine id`)
  if (input.outbound != null)
    throw new Error('A macOS test machine is reached inbound only')
  const lines = [
    '#!/bin/bash',
    'set -euo pipefail',
    'sudo mkdir -p /etc/ssh/sshd_config.d',
    sudoFile('/etc/ssh/sshd_config.d/00-mason.conf', SSHD_DROP_IN, '644'),
    sudoFile('/etc/mason-machine', input.id, '644'),
    "sudo dscl . -create /Users/root Password '*'",
    'sudo rm -f /etc/ssh/ssh_host_*',
    sudoFile('/etc/ssh/ssh_host_ed25519_key', input.hostPrivateKey, '600'),
    sudoFile('/etc/ssh/ssh_host_ed25519_key.pub', input.hostPublicKey, '644'),
    'sudo mkdir -p /var/root/.ssh',
    'sudo chmod 700 /var/root/.ssh',
    sudoFile('/var/root/.ssh/authorized_keys', input.machinePublicKey, '600'),
    'sudo launchctl kickstart -k system/com.openssh.sshd',
  ]
  return `${lines.join('\n')}\n`
}

/** DigitalOcean's tag rule: letters, digits, `:`, `-` and `_`, 1–255 long. */
export const LABEL = /^[A-Za-z0-9:_-]{1,60}$/

/**
 * A request's `labels`, as a test machine's and a test Space's take them:
 * up to 10, each matching `LABEL` and none starting with `mason-`, which
 * Mason keeps for its own tags. Duplicates are dropped.
 */
export function asLabels(input: unknown): string[] {
  if (
    !Array.isArray(input) ||
    input.length > 10 ||
    input.some((label) => typeof label !== 'string' || !LABEL.test(label))
  )
    throw new Error(
      'labels are at most 10, each 1 to 60 letters, digits, colons, hyphens or underscores',
    )
  const labels = input as string[]
  const reserved = labels.find((label) => /^mason-/i.test(label))
  if (reserved != null)
    throw new Error(
      `The label ${reserved} starts with mason-, which Mason keeps for its own tags`,
    )
  return [...new Set(labels)]
}

/** A test machine's tags: every machine's, this master's, then the request's labels. */
export function machineTags(masterId: string, labels: string[]): string[] {
  return [...new Set(['mason-tm', `mason-tm-${masterId}`, ...labels])]
}

/** Where a droplet's metadata service answers its own public IPv4. */
export const METADATA_IPV4_URL =
  'http://169.254.169.254/metadata/v1/interfaces/public/0/ipv4/address'

/**
 * A test machine's readiness check, which the master runs on each fresh
 * onward connection before it calls the machine ready: a default route
 * (`ip` on Linux, `route` on macOS, both read by their output: macOS's
 * `route` exits 0 with no route), then, with `metadataAddress`, the
 * metadata service's public IPv4 (curl, else wget), which must be that
 * address. That request passes by the image's proxy, from `.curlrc` or the
 * environment, which cannot reach a link-local address. An image with
 * neither tool skips that step and says so.
 */
export function readinessCommand(input: {
  os: string
  metadataAddress?: string
}): string {
  const route =
    input.os === 'macos'
      ? "route -n get default 2>/dev/null | grep -q 'interface:' || { echo 'no default route'; exit 1; }"
      : "ip -4 route show default | grep -q . || { echo 'no default route'; exit 1; }"
  if (input.metadataAddress == null) return route
  if (!/^[0-9a-fA-F.:]+$/.test(input.metadataAddress))
    throw new Error(`${input.metadataAddress} is not an IP address`)
  const want = input.metadataAddress
  return [
    route,
    `if command -v curl >/dev/null 2>&1; then got=$(curl -q --noproxy '*' -fsS --max-time 5 ${METADATA_IPV4_URL}) || exit 1`,
    `elif command -v wget >/dev/null 2>&1; then got=$(http_proxy= wget -qO- -T 5 ${METADATA_IPV4_URL}) || exit 1`,
    "else echo 'no curl or wget; metadata not checked'; exit 0; fi",
    `[ "$got" = '${want}' ] || { echo "the metadata service answered $got, not ${want}"; exit 1; }`,
  ].join('\n')
}
