// The address of an Android phone's own Wi-Fi link, from what its shell
// prints: the rule of the engine's phoneAddress
// (engine/pkg/hubd/prepare_address.go), held to the same cases.

const interfaces = ['wlan0', 'wlan1', 'wlan2', 'wlan3']
const mac = '[0-9A-Fa-f]{2}(?::[0-9A-Fa-f]{2}){5}'
const wifiInfo = new RegExp(`^WifiInfo: .*?BSSID: (?:${mac}|<none>|null), MAC: [^,]*(?:, IP: ([^,]*))?, (?:Security type|Supplicant state): `, 'gm')

/**
 * The phone's Wi-Fi IPv4 address: the one the status gives its primary link,
 * else that of the first of wlan0 to wlan3 with a default route, which a
 * hotspot has not, else, with neither routes nor a status, wlan0's.
 * @param {{addr: string, routes: string, status: string}} outputs of
 *   `ip -4 -o addr show up`, `ip -4 route show table all` and
 *   `cmd wifi status`; empty for one that could not be read
 * @returns {string | undefined}
 */
export function pickWifiAddress({ addr, routes, status }) {
  const found = [...addr.matchAll(/^\d+: (\S+)\s+inet (\d+\.\d+\.\d+\.\d+)\/\d+.* scope global\b/gm)]
    .map(([, name, ip]) => ({ name, ip }))
    .filter(({ name }) => interfaces.includes(name))
    .sort((a, b) => interfaces.indexOf(a.name) - interfaces.indexOf(b.name))
  // As root, adb prints every link's line, in no set order.
  const links = [...status.matchAll(wifiInfo)].map((m) => ({
    ip: /(?:^|\/)(\d+\.\d+\.\d+\.\d+)$/.exec(m[1] ?? '')?.[1],
    primary: /^.*?, IsPrimary: (-?\d+)/.exec(status.slice(m.index + m[0].length))?.[1] === '1',
  }))
  const primary = (links.find((link) => link.primary) ?? links[0])?.ip
  if (found.some(({ ip }) => ip === primary)) return primary
  const routed = new Set([...routes.matchAll(/^default .*\bdev (\S+)/gm)].map(([, name]) => name))
  const unknown = routes.trim() === '' && status.trim() === ''
  return found.find(({ name }) => routed.has(name) || (unknown && name === 'wlan0'))?.ip
}
