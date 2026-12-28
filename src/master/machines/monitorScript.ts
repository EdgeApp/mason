import { createHash } from 'node:crypto'

/** Where the monitor lives on a test VM. */
const DIR = '/usr/local/lib/mason-monitor'
const UNIT_FILE = '/etc/systemd/system/mason-monitor.service'
const READING = '/run/mason-monitor/reading'

/**
 * The monitor: every 30 seconds it writes one line of JSON about the VM to
 * `/run/mason-monitor/reading`, replaced by rename. It needs only a POSIX
 * `sh`, `awk`, `df`, `/proc` and `/sys`. `once` writes one reading and ends.
 * `MASON_MONITOR_ROOT`, for tests, stands before `/proc`, `/sys` and `/run`,
 * and holds `df`'s answer in a file `df`.
 */
export const MONITOR_SCRIPT = `#!/bin/sh
# Mason's test VM monitor: how busy this machine is, for the Mason master.
LC_ALL=C
export LC_ALL
root=\${MASON_MONITOR_ROOT:-}
run=$root/run/mason-monitor

disk() {
  if [ -n "$root" ]; then cat "$root/df"; else df -Pk /; fi
}

# Every interface with this entry in /sys, each between spaces.
having() {
  for entry in "$root"/sys/class/net/*/"$1"; do
    [ -e "$entry" ] || continue
    entry=\${entry%/*}
    printf ' %s ' "\${entry##*/}"
  done
}

reading() {
  disk | awk -v out="$run/reading.new" -v kept="$run/samples" -v cards="$(having device)" -v bridges="$(having bridge)" '
    f == "samples" { if (NF == 2) { at[++n] = $1; used[n] = $2 } next }
    f == "boot" { boot = $1; next }
    f == "uptime" { up = $1; next }
    f == "load" { load = $1 "," $2 "," $3; next }
    f == "stat" && $1 == "cpu" { busy = ($2 + $3 + $4 + $7 + $8) / 100; next }
    f == "stat" { if ($1 ~ /^cpu[0-9]+$/) cores++; next }
    f == "memory" { kb[$1] = $2; next }
    f == "net" {
      if (!index($0, ":")) next
      sub(":", " ")
      # A network card has a device behind it; a bridge, bond, VLAN or tunnel
      # has none, and what crosses one crosses a card too. With no card at
      # all, as in a container, the names tell.
      if (cards != "") { if (!index(cards, " " $1 " ")) next }
      else if ($1 ~ /^(lo$|docker|podman|veth|br-|virbr|vnet|lxc|lxd|cni|cali|cilium|flannel|vxlan|weave)/) next
      else if (index(bridges, " " $1 " ")) next
      received += $2; sent += $10; next
    }
    f == "df" && NF >= 5 { total = $(NF - 4); taken = $(NF - 3) }
    # The busiest window between samples about 30 seconds apart; before
    # there are two, the whole time since boot.
    END {
      if (!up || !cores || !total || !kb["MemTotal:"]) exit 1
      for (i = 1; i <= n; i++)
        if (at[i] <= up && at[i] >= up - 125) { m++; at[m] = at[i]; used[m] = used[i] }
      if (!m || up - at[m] >= 20) { m++; at[m] = up; used[m] = busy }
      peak = m < 2 ? busy / up : 0
      printf "" > kept
      for (i = 1; i <= m; i++) {
        printf "%.2f %.2f\\n", at[i], used[i] > kept
        if (i > 1 && (used[i] - used[i - 1]) / (at[i] - at[i - 1]) > peak)
          peak = (used[i] - used[i - 1]) / (at[i] - at[i - 1])
      }
      peak = peak * 100 / cores
      if (peak > 100) peak = 100
      free = "MemAvailable:" in kb ? kb["MemAvailable:"] : kb["MemFree:"] + kb["Buffers:"] + kb["Cached:"]
      printf "{\\"boot\\":\\"%s\\",\\"uptime\\":%.2f,\\"cores\\":%d,\\"busySeconds\\":%.2f,\\"cpuPeakPercent\\":%.2f,\\"load\\":[%s],", boot, up, cores, busy, peak, load > out
      printf "\\"memoryTotalBytes\\":%.0f,\\"memoryUsedBytes\\":%.0f,", kb["MemTotal:"] * 1024, (kb["MemTotal:"] - free) * 1024 > out
      printf "\\"diskTotalBytes\\":%.0f,\\"diskUsedBytes\\":%.0f,", total * 1024, taken * 1024 > out
      printf "\\"receivedBytes\\":%.0f,\\"sentBytes\\":%.0f}\\n", received, sent > out
    }' \\
    f=samples "$run/samples" \\
    f=boot "$root/proc/sys/kernel/random/boot_id" \\
    f=uptime "$root/proc/uptime" \\
    f=load "$root/proc/loadavg" \\
    f=stat "$root/proc/stat" \\
    f=memory "$root/proc/meminfo" \\
    f=net "$root/proc/net/dev" \\
    f=df - && mv "$run/reading.new" "$run/reading"
}

mkdir -p "$run" || exit 1
[ -f "$run/samples" ] || : > "$run/samples"
if [ "\${1:-}" = once ]; then
  reading
  exit
fi
while :; do
  reading
  sleep 30
done
`

/** The systemd unit that keeps the monitor running. */
export const MONITOR_UNIT = `[Unit]
Description=Mason test VM monitor

[Service]
ExecStart=/bin/sh ${DIR}/monitor
Restart=always
RestartSec=5
Nice=19
MemoryMax=32M

[Install]
WantedBy=multi-user.target
`

/** What a script and its unit are known by: 12 hex digits of their SHA-256. */
export const monitorVersion = (script: string, unit: string): string =>
  createHash('sha256').update(script).update(unit).digest('hex').slice(0, 12)

export const MONITOR_VERSION = monitorVersion(MONITOR_SCRIPT, MONITOR_UNIT)

/** The line that begins what `READ_COMMAND` prints. */
export const READ_MARK = 'mason-monitor-reading'

/**
 * Prints `READ_MARK` on a line of its own, since root's shell may print
 * anything as it starts, then three lines: the installed version, the VM's
 * uptime and the latest reading, each empty when there is none. Shell
 * built-ins only, so a visit costs the VM next to nothing.
 */
export const READ_COMMAND =
  `v=; u=; r=; { read -r v < ${DIR}/version; read -r u < /proc/uptime; ` +
  `read -r r < ${READING}; } 2>/dev/null; ` +
  `printf '\\n${READ_MARK}\\n%s\\n%s\\n%s\\n' "$v" "\${u%% *}" "$r"`

/** Runs the installer, which comes on stdin. */
export const INSTALL_COMMAND = 'sh -s mason-monitor'

/**
 * Writes the monitor and its unit and starts it, or starts it again. The
 * version is written last, so an install cut short is not taken for one.
 */
export const INSTALL_SCRIPT = `set -e
umask 022
if [ ! -d /run/systemd/system ]; then
  echo 'the machine does not run systemd' >&2
  exit 1
fi
mkdir -p ${DIR}
rm -f ${DIR}/version
cat > ${DIR}/monitor.new <<'MASON_MONITOR_END'
${MONITOR_SCRIPT}MASON_MONITOR_END
chmod 755 ${DIR}/monitor.new
mv ${DIR}/monitor.new ${DIR}/monitor
cat > ${UNIT_FILE} <<'MASON_MONITOR_END'
${MONITOR_UNIT}MASON_MONITOR_END
systemctl daemon-reload
systemctl enable --quiet mason-monitor.service
systemctl restart mason-monitor.service
echo ${MONITOR_VERSION} > ${DIR}/version
`
