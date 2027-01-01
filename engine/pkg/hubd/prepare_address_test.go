package hubd

import (
	"context"
	"errors"
	"net"
	"net/http"
	"slices"
	"strings"
	"testing"

	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
	"github.com/devicelab-dev/maestro-runner/pkg/netguard"
)

// output is what adbAddressCommand prints on a phone that answers as c.
func (c wifiCase) output() string {
	lines := append([]string{}, c.Addr...)
	for _, i := range wifiInterfaces {
		if mac := c.MACs[i]; mac != "" {
			lines = append(lines, "mac "+i+" "+mac)
		}
	}
	if c.Routes != nil {
		lines = append(append(lines, c.Routes...), routesRead)
	}
	for _, l := range c.Status {
		if strings.HasPrefix(l, "WifiInfo: ") || l == "Wifi is enabled" || l == "Wifi is disabled" {
			lines = append(lines, l)
		}
	}
	return strings.Join(lines, "\n") + "\n"
}

func TestPhoneAddress(t *testing.T) {
	for _, c := range wifiCases(t) {
		if ip, mac := phoneAddress(c.output(), true); ip != c.IP || mac != c.MAC {
			t.Errorf("%s: %q mac %q, want %q mac %q", c.Name, ip, mac, c.IP, c.MAC)
		}
	}
	if ip, mac := phoneAddress("", true); ip != "" || mac != "" {
		t.Errorf("no output: %q mac %q", ip, mac)
	}
}

// A command cut short guesses nothing: what was printed may leave out that
// wlan0 is a hotspot.
func TestPhoneAddress_CutShort(t *testing.T) {
	c := wifiCaseNamed(t, "a hotspot on wlan0 beside a link on wlan1, by route")
	addrs := strings.Join(c.Addr, "\n") + "\n"
	if ip, mac := phoneAddress(addrs, false); ip != "" || mac != "" {
		t.Errorf("addresses alone: %q mac %q", ip, mac)
	}
	routes := strings.Join(c.Routes, "\n") + "\n"
	if ip, _ := phoneAddress(addrs+routes, false); ip != "" {
		t.Errorf("routes that may go on: %q", ip)
	}
	if ip, _ := phoneAddress(addrs+routes+routesRead+"\n", false); ip != c.IP {
		t.Errorf("addresses and routes: %q, want %q", ip, c.IP)
	}

	// Two links, without the line that says which is the primary: no address,
	// and the error as the reason.
	c = wifiCaseNamed(t, "two links, the primary on wlan1")
	c.Status = nil
	env, _ := stubbedPrepEnv(t)
	env.setADB(func(context.Context, string) (string, error) { return c.output(), errors.New("timed out") })
	res := env.s.prep.readAndroid(t.Context(), "PIXEL-1")
	if res.address != nil || res.reason != "adb: timed out" || len(res.guard) != 2 {
		t.Errorf("two links: %+v", res)
	}
}

// A phone in use is not read, so a record made for it, after an engine restart
// or once it is listed again, guards the addresses last read.
func TestPrepare_AndroidGuardWhileInUse(t *testing.T) {
	env, answer := stubbedPrepEnv(t)
	for _, c := range []struct {
		name string
		want []string
	}{
		{"two links, the primary on wlan1", []string{"192.0.2.10", "198.51.100.20"}},
		{"a hotspot alone on wlan0, Wi-Fi off", []string{"203.0.113.1"}},
	} {
		answer(wifiCaseNamed(t, c.name))
		if code, e, _ := postDeviceRoute(t, env.local, "PIXEL-1", "address"); code != http.StatusOK || e != nil {
			t.Fatalf("%s: %d %v", c.name, code, e)
		}
		l := env.lease(env.local, daemon.LeaseRequest{Device: "PIXEL-1", TTLSec: 3600})
		guards := func(when string) {
			t.Helper()
			env.listAll()
			env.settled()
			var got []string
			for _, ip := range env.s.prep.addresses() {
				if ip.String() != iphoneIP {
					got = append(got, ip.String())
				}
			}
			if !slices.Equal(got, c.want) {
				t.Errorf("%s, %s: guards %v, want %v", c.name, when, got, c.want)
			}
		}
		guards("leased")
		env.restarted()
		guards("after a restart")
		env.blip("PIXEL-1")
		guards("listed again")
		if _, err := env.local.ReleaseLease(t.Context(), l.Lease.ID); err != nil {
			t.Fatal(err)
		}
		env.tornDown()
	}
}

// What follows from the listed address follows the phone's link: the guard
// that keeps a remote browser off the phone, and whether it can be shaped. The
// guard holds the phone's other Wi-Fi addresses too.
func TestPrepare_AndroidAddressDependents(t *testing.T) {
	env, answer := stubbedPrepEnv(t)
	env.rewrite(`{"hubDevices": [{"id": "IPHONE-1"}, {"id": "PIXEL-1", "trafficShaping": {
		"setTrafficShape": {"method": "POST", "url": "http://127.0.0.1:1/shape"},
		"resetTrafficShape": {"method": "DELETE", "url": "http://127.0.0.1:1/shape"}, "needsAddress": true}}],
		"engine": {"wda": {"teamId": "TEAM000001"}}}`)
	guarded := func(ip string) bool {
		return errors.Is(netguard.Control("tcp", net.JoinHostPort(ip, "6790"), nil), netguard.ErrRefused)
	}
	first := wifiCaseNamed(t, "one link on wlan1")
	answer(first)
	env.waitPrep("PIXEL-1", isState(daemon.PrepReady))
	env.settled()
	const wlan0IP, wlan1IP, hotspotIP = "192.0.2.10", "198.51.100.20", "203.0.113.1"
	for _, step := range []struct {
		c             wifiCase
		guarded, open []string
		shaped        bool
		reason        string
	}{
		{first, []string{wlan1IP}, []string{wlan0IP, hotspotIP}, true, ""},
		{wifiCaseNamed(t, "two links, the primary on wlan0"), []string{wlan0IP, wlan1IP}, []string{hotspotIP}, true, ""},
		{wifiCaseNamed(t, "two links, the primary on wlan1"), []string{wlan0IP, wlan1IP}, []string{hotspotIP}, true, ""},
		{wifiCaseNamed(t, "a hotspot alone on wlan0, Wi-Fi off"), []string{hotspotIP}, []string{wlan0IP, wlan1IP}, false, noWiFiAddress},
		{wifiCaseNamed(t, "no address"), nil, []string{wlan0IP, wlan1IP, hotspotIP}, false, noWiFiAddress},
	} {
		answer(step.c)
		if code, e, _ := postDeviceRoute(t, env.local, "PIXEL-1", "address"); code != http.StatusOK || e != nil {
			t.Fatalf("%s: %d %v", step.c.Name, code, e)
		}
		if d := env.device("PIXEL-1"); d.TrafficShaping != step.shaped || d.TrafficShapingReason != step.reason {
			t.Errorf("%s: shaping %t %q", step.c.Name, d.TrafficShaping, d.TrafficShapingReason)
		}
		waitFor(t, func() bool {
			for _, ip := range step.open {
				if guarded(ip) {
					return false
				}
			}
			for _, ip := range step.guarded {
				if !guarded(ip) {
					return false
				}
			}
			return true
		})
	}
}
