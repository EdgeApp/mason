package hubd

// prepare_address.go: an Android phone's Wi-Fi address, read over adb.
//
// A phone's connection is not always on wlan0: Android can join a new
// network on wlan1 before it drops the old one, and then stays there, and a
// hotspot has an interface of its own. So one adb shell prints what wlan0 to
// wlan3 hold, and phoneAddress picks the phone's own link.

import (
	"context"
	"errors"
	"fmt"
	"net"
	"os/exec"
	"regexp"
	"slices"
	"strings"

	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
)

// wifiInterfaces are the interfaces a phone's Wi-Fi link may be on.
var wifiInterfaces = []string{"wlan0", "wlan1", "wlan2", "wlan3"}

// routesRead is the line adbAddressCommand prints after the routes, when they
// could be read.
const routesRead = "routes read"

// adbAddressCommand prints, for phoneAddress: the IPv4 addresses of the
// interfaces that are up; "mac <interface> <MAC>" for each Wi-Fi interface
// whose MAC the shell may read in sysfs (Android 11 and later keep it from
// the shell); every routing table, since Android keeps each network's
// default route in a table of its own; and whether Wi-Fi is on with the
// WifiInfo line of the phone's primary link (of every link, in no set order,
// when adb runs as root). It exits 0 unless adb itself fails, and uses
// nothing Android 5 lacks: its shell has no printf.
const adbAddressCommand = "ip -4 -o addr show up; " +
	"for i in wlan0 wlan1 wlan2 wlan3; do m=$(cat /sys/class/net/$i/address 2>/dev/null) && echo \"mac $i $m\"; done; " +
	"ip -4 route show table all 2>/dev/null && echo '" + routesRead + "'; " +
	"cmd wifi status 2>/dev/null | grep -E '^(Wifi is (enabled|disabled)|WifiInfo: )'; true"

// adbAddressShell runs adbAddressCommand on serial.
func adbAddressShell(ctx context.Context, serial string) (string, error) {
	var stderr strings.Builder
	cmd := exec.CommandContext(ctx, "adb", "-s", serial, "shell", adbAddressCommand)
	cmd.Stderr = &stderr
	out, err := cmd.Output()
	if err != nil {
		if msg := strings.TrimSpace(stderr.String()); msg != "" {
			err = fmt.Errorf("%w: %s", err, msg)
		}
		if ctx.Err() != nil {
			err = fmt.Errorf("timed out after %v", adbReadTimeout)
		}
	}
	return string(out), err
}

// readAndroid runs one adb shell, bounded by adbReadTimeout, once a phone that
// was restarted has been unlocked (askUnlock).
func (p *preparer) readAndroid(ctx context.Context, serial string) readResult {
	switch err := p.askUnlock(ctx, serial); {
	case errors.Is(err, errLocked):
		return readResult{locked: true}
	case err != nil:
		return readResult{reason: "adb: " + err.Error(), adbErr: err}
	}
	ctx, cancel := context.WithTimeout(ctx, adbReadTimeout)
	defer cancel()
	out, err := p.adbShell(ctx, serial)
	res := readResult{}
	addrs := wifiAddresses(out)
	for _, i := range wifiInterfaces {
		res.guard = append(res.guard, addrs[i]...)
	}
	ip, mac := phoneAddress(out, err == nil)
	switch {
	case ip != "":
		res.address = &daemon.DeviceAddress{IPv4: ip, MAC: mac, Source: "adb"}
	case err != nil:
		res.reason, res.adbErr = "adb: "+err.Error(), err
	default:
		res.reason = noWiFiAddress
	}
	return res
}

const macPattern = `[0-9A-Fa-f]{2}(?::[0-9A-Fa-f]{2}){5}`

var (
	// inetRe matches a line of ip -4 -o addr: the interface and the address.
	inetRe = regexp.MustCompile(`^\d+: (\S+)\s+inet (\d+\.\d+\.\d+\.\d+)/\d+.* scope global\b`)
	macRe  = regexp.MustCompile(`^mac (\S+) (` + macPattern + `)$`)
	// defaultRouteRe matches a default route, and the interface it uses.
	defaultRouteRe = regexp.MustCompile(`^default .*\bdev (\S+)`)
	// wifiInfoRe matches a WifiInfo line from its BSSID to the field after the
	// MAC and IP. The network's name comes before, and again at the line's
	// end: at most 32 bytes, too few to hold all that is matched here.
	wifiInfoRe = regexp.MustCompile(`^WifiInfo: .*?BSSID: (?:` + macPattern + `|<none>|null), MAC: ([^,]*)(?:, IP: ([^,]*))?, (?:Security type|Supplicant state): `)
	// isPrimaryRe matches, after that, whether the link is the primary one.
	isPrimaryRe = regexp.MustCompile(`, IsPrimary: (-?\d+)`)
)

// wifiAddresses are the global IPv4 addresses that adbAddressCommand's output
// shows on each of wifiInterfaces: the phone's links and its hotspot.
func wifiAddresses(out string) map[string][]string {
	addrs := map[string][]string{}
	for _, line := range strings.Split(out, "\n") {
		if m := inetRe.FindStringSubmatch(strings.TrimSpace(line)); m != nil && slices.Contains(wifiInterfaces, m[1]) {
			addrs[m[1]] = append(addrs[m[1]], m[2])
		}
	}
	return addrs
}

// wifiLink is a link of the phone's, as its WifiInfo line names it.
type wifiLink struct {
	mac string // "" when withheld
	// hasIP says the line has an IP field (Android 13 and later); ip is its
	// IPv4 address, "" when it holds none.
	hasIP   bool
	ip      string
	primary bool // the line says it is the primary one
}

// phoneAddress is the address and MAC of the phone's own Wi-Fi link in
// adbAddressCommand's output, "" for what it does not show; ended says the
// command ran to its end. The address is, first that applies:
//
//  1. the one the WifiInfo line gives the primary link;
//  2. that of the first interface with a default route, which a phone's own
//     hotspot has not;
//  3. wlan0's, when neither the routes nor the status could be read, so that
//     nothing tells a link from a hotspot.
//
// An interface with an address that is none of these is a hotspot's. In the
// output of a command cut short before the WifiInfo line, which comes last,
// the second rule needs every route read and one interface alone with a
// default route: of two links, nothing there says which is the primary.
func phoneAddress(out string, ended bool) (ip, mac string) {
	addrs := wifiAddresses(out)
	macs := map[string]string{}
	routed := map[string]bool{}
	var link *wifiLink
	told := false      // the routes or the Wi-Fi status could be read
	allRoutes := false // the routes were read to their end
	for _, line := range strings.Split(out, "\n") {
		line = strings.TrimSpace(line)
		if m := macRe.FindStringSubmatch(line); m != nil {
			macs[m[1]] = readableMAC(m[2])
		} else if m := defaultRouteRe.FindStringSubmatch(line); m != nil && slices.Contains(wifiInterfaces, m[1]) {
			routed[m[1]] = true
		} else if m := wifiInfoRe.FindStringSubmatchIndex(line); m != nil {
			told = true
			l := &wifiLink{mac: readableMAC(line[m[2]:m[3]]), hasIP: m[4] >= 0}
			if l.hasIP {
				l.ip = ipv4Of(line[m[4]:m[5]])
			}
			if p := isPrimaryRe.FindStringSubmatch(line[m[1]:]); p != nil {
				l.primary = p[1] == "1"
			}
			if link == nil || l.primary && !link.primary {
				link = l
			}
		} else if line == routesRead {
			told, allRoutes = true, true
		} else if strings.HasPrefix(line, "Wifi is ") {
			told = true
		}
	}

	chosen := ""
	if link != nil && link.ip != "" {
		for _, i := range wifiInterfaces {
			if slices.Contains(addrs[i], link.ip) {
				chosen, ip = i, link.ip
				break
			}
		}
	}
	if chosen == "" {
		byRoute := ended || link != nil || allRoutes && len(routed) == 1
		for _, i := range wifiInterfaces {
			if len(addrs[i]) > 0 && (byRoute && routed[i] || !told && ended && i == "wlan0") {
				chosen, ip = i, addrs[i][0]
				break
			}
		}
	}
	if chosen == "" {
		return "", ""
	}
	switch {
	case macs[chosen] != "":
		mac = macs[chosen]
	case link == nil:
	case link.hasIP && link.ip == ip:
		mac = link.mac
	case !link.hasIP && routed[chosen] && len(routed) == 1 && len(addrs) == 1:
		// Android 12 and earlier do not say which link the line is: it is
		// this one while no other interface has an address or a route.
		mac = link.mac
	}
	return ip, mac
}

// readableMAC is mac in lower case; "" for anything else, and for the
// placeholder Android shows for a MAC it withholds.
func readableMAC(mac string) string {
	hw, err := net.ParseMAC(strings.TrimSpace(mac))
	if err != nil || hw.String() == "02:00:00:00:00:00" {
		return ""
	}
	return hw.String()
}

// ipv4Of is the IPv4 address in a WifiInfo IP field ("/192.0.2.10"), ""
// when it holds none.
func ipv4Of(field string) string {
	ip := net.ParseIP(field[strings.LastIndex(field, "/")+1:]).To4()
	if ip == nil {
		return ""
	}
	return ip.String()
}
