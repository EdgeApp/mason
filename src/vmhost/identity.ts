/**
 * Clears a Linux guest's machine identity before it is snapshotted, so each
 * clone of it starts as a new machine: systemd makes a new machine ID on the
 * next boot, so the clone's DHCP client ID (derived from it) and its journal
 * identity are new.
 *
 * - With cloud-init, `cloud-init clean --logs --machine-id` (the clone's
 *   first boot is cloud-init's first again), and the SSH host keys go, since
 *   cloud-init makes new ones on that boot.
 * - Without it, `/etc/machine-id` is emptied and the host keys stay.
 * - `/var/lib/dbus/machine-id` goes in both cases.
 *
 * Run as root. It exits non-zero unless the machine ID is cleared, and
 * syncs, since the VM is powered off right after (a hard stop on Proxmox).
 * `MASON_IDENTITY_ROOT` prefixes every path, for tests.
 */
export const LINUX_IDENTITY_RESET = `set -eu
R="\${MASON_IDENTITY_ROOT:-}"
if command -v cloud-init >/dev/null 2>&1; then
  cloud-init clean --logs --machine-id
  rm -f "$R"/etc/ssh/ssh_host_*
else
  : > "$R/etc/machine-id"
fi
rm -f "$R/var/lib/dbus/machine-id"
id=$(cat "$R/etc/machine-id" 2>/dev/null || true)
if [ -n "$id" ] && [ "$id" != uninitialized ]; then
  echo "The machine ID is still set" >&2
  exit 1
fi
sync
`

/**
 * Clears only a Linux guest's machine ID, before a test machine's snapshot:
 * the machine and every clone of the snapshot make a new one on their next
 * boot (so a new DHCP client ID), while the SSH host keys, which Mason pins,
 * stay. Run as root; it syncs, since the VM is stopped right after.
 */
export const LINUX_MACHINE_ID_RESET = `set -eu
R="\${MASON_IDENTITY_ROOT:-}"
: > "$R/etc/machine-id"
rm -f "$R/var/lib/dbus/machine-id"
sync
`

/**
 * Gives a VM cloned on a Tart host an identity of its own, before its
 * first-boot script runs: a clone of a base image boots with the image's
 * machine ID and host name, so machines up at once would share them.
 *
 * - Linux (run as root): a new random `/etc/machine-id` (D-Bus reads it
 *   once its own copy is gone), and the VM's name as its host name, in
 *   `/etc/hostname` and on `/etc/hosts`' `127.0.1.1` line, so `sudo` still
 *   resolves it.
 * - macOS (run as the image's admin, with `sudo`): the VM's name as its
 *   host, local host and computer name.
 *
 * The name is cut to 63 characters, a host name's limit. A name that is
 * not letters, digits and dashes changes no host name. `MASON_IDENTITY_ROOT`
 * prefixes every Linux path and leaves the running host name alone, for
 * tests.
 */
export function cloneIdentity(os: 'linux' | 'darwin', name: string): string {
  const host = /^[A-Za-z0-9-]+$/.test(name)
    ? name.slice(0, 63).replace(/-+$/, '')
    : undefined
  if (os === 'darwin')
    return host == null
      ? 'true\n'
      : `set -eu
for key in HostName LocalHostName ComputerName; do
  sudo -n scutil --set "$key" '${host}'
done
`
  const naming =
    host == null
      ? ''
      : `printf '%s\\n' '${host}' > "$R/etc/hostname"
if [ -f "$R/etc/hosts" ]; then
  awk -v n='${host}' '$1 == "127.0.1.1" { next } { print } END { print "127.0.1.1 " n }' "$R/etc/hosts" > "$R/etc/hosts.mason"
  cat "$R/etc/hosts.mason" > "$R/etc/hosts"
  rm -f "$R/etc/hosts.mason"
fi
if [ -z "$R" ]; then
  hostnamectl set-hostname '${host}' 2>/dev/null || hostname '${host}'
fi
`
  return `set -eu
R="\${MASON_IDENTITY_ROOT:-}"
od -An -N16 -tx1 /dev/urandom | tr -d ' \\n' > "$R/etc/machine-id.mason"
echo >> "$R/etc/machine-id.mason"
mv "$R/etc/machine-id.mason" "$R/etc/machine-id"
rm -f "$R/var/lib/dbus/machine-id"
${naming}`
}

/**
 * Keeps Setup Assistant's update pane off a macOS VM's screen at first boot,
 * run as the image's admin (with `sudo` for the system setting). Once
 * Software Update has found an update, macOS sets the admin's
 * `MiniBuddyLaunch`, and every login then opens Setup Assistant's
 * full-screen update pane over the desktop screen sharing shows. This clears
 * that setting and stops updates downloading on their own. A pane already
 * open stays until Continue: quitting Setup Assistant while it runs as part
 * of the login logs the user out. Each step may fail without failing the
 * script.
 */
export const MACOS_UPDATE_PROMPTS_OFF = `sudo -n defaults write /Library/Preferences/com.apple.SoftwareUpdate AutomaticDownload -bool false || true
defaults delete com.apple.loginwindow MiniBuddyLaunch 2>/dev/null || true
`

/**
 * Runs on a macOS VM just before it is powered off and copied, so each clone
 * logs in to its desktop. Besides {@link MACOS_UPDATE_PROMPTS_OFF}, it quits
 * an open Setup Assistant, which loginwindow would otherwise reopen at every
 * clone's login from its list of the apps running at shutdown, and removes
 * that list. A logout this causes does not matter: the VM is stopping. It
 * syncs, since the VM is stopped right after.
 */
export const MACOS_BEFORE_COPY = `${MACOS_UPDATE_PROMPTS_OFF}if pkill -x 'Setup Assistant' 2>/dev/null; then
  for i in 1 2 3 4 5; do pgrep -x 'Setup Assistant' >/dev/null || break; sleep 1; done
fi
rm -f "$HOME/Library/Group Containers/group.com.apple.loginwindow.persistent-apps/persistantApps"
sync
`
