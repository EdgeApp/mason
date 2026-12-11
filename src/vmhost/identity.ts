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
 * Run as root. It exits non-zero unless the machine ID is cleared.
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
