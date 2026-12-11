package daemon

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/devicelab-dev/maestro-runner/pkg/netshape"
)

// ShapingBlocked names what keeps calls that need a phone's Wi-Fi address
// from shaping it: preparation under way or failed, or no IPv4 address.
func TestShapingBlocked(t *testing.T) {
	addr := &DeviceAddress{IPv4: "10.10.5.23", Source: "adb", ReadAt: "2026-12-10T00:00:00Z"}
	cases := []struct {
		name string
		prep *DevicePrep
		addr *DeviceAddress
		want string
	}{
		{"ready with an address", &DevicePrep{State: PrepReady}, addr, ""},
		{"an address and no prep", nil, addr, ""},
		{"ready without one, with the read's reason", &DevicePrep{State: PrepReady, Reason: "no Wi-Fi IPv4 address; join the test network"}, nil, "no Wi-Fi IPv4 address; join the test network"},
		{"ready without one, not read yet", &DevicePrep{State: PrepReady}, nil, NoAddressReason},
		{"neither", nil, nil, NoAddressReason},
		{"an address without IPv4", nil, &DeviceAddress{MAC: "02:00:00:aa:bb:cc", Source: "adb"}, NoAddressReason},
		{"preparing a step", &DevicePrep{State: PrepPreparing, Step: PrepStepWDA}, addr, "preparing (webdriveragent)"},
		{"preparing", &DevicePrep{State: PrepPreparing}, nil, "preparing"},
		{"failed with a reason", &DevicePrep{State: PrepFailed, Reason: "developer profile not trusted"}, addr, "not ready: developer profile not trusted"},
		{"failed", &DevicePrep{State: PrepFailed}, nil, "not ready"},
	}
	for _, c := range cases {
		if got := ShapingBlocked(c.prep, c.addr); got != c.want {
			t.Errorf("%s: %q, want %q", c.name, got, c.want)
		}
	}
}

// A device whose calls need its address (a UDM conditioner's) is
// shapeable only while it has one; one with ordinary calls is shapeable
// whatever its address. The reason is cleared when it can be shaped.
func TestServer_TrafficShapingNeedsAddress(t *testing.T) {
	ss := newShaperServer(t)
	calls := func(needsAddress bool) map[string]any {
		m := map[string]any{
			"setTrafficShape":   map[string]any{"method": "POST", "url": ss.URL + "/shape"},
			"resetTrafficShape": map[string]any{"method": "DELETE", "url": ss.URL + "/shape"},
		}
		if needsAddress {
			m["needsAddress"] = true
		}
		return m
	}
	env := newTestEnv(t, 0)
	data := hubDevicesJSON(t, map[string]any{
		"relay-ready": calls(true), "relay-none": calls(true), "relay-preparing": calls(true),
		"relay-failed": calls(true), "custom": calls(false), "emulator-5554": calls(false),
		"avd:pix": calls(true),
	})
	if err := os.WriteFile(filepath.Join(Home(), "config.json"), data, 0o600); err != nil {
		t.Fatal(err)
	}
	addr := &DeviceAddress{IPv4: "10.10.5.23", Source: "adb", ReadAt: "2026-12-10T00:00:00Z"}
	devs := []DeviceInfo{
		{ID: "relay-ready", Prep: &DevicePrep{State: PrepReady}, Address: addr, TrafficShapingReason: "stale"},
		{ID: "relay-none", Prep: &DevicePrep{State: PrepReady, Reason: "no Wi-Fi IPv4 address; join the test network"}},
		{ID: "relay-preparing", Prep: &DevicePrep{State: PrepPreparing, Step: PrepStepAddress}},
		{ID: "relay-failed", Prep: &DevicePrep{State: PrepFailed, Reason: "developer profile not trusted"}, Address: addr},
		{ID: "custom", Prep: &DevicePrep{State: PrepPreparing, Step: PrepStepWDA}},
		// Its own entry's calls are the shaper's, not its AVD's.
		{ID: "emulator-5554", Platform: "android", Kind: "emulator", Name: "pix"},
		{ID: "unconfigured", Prep: &DevicePrep{State: PrepReady}},
	}
	env.s.ApplyDeviceConfig(devs)
	want := map[string]struct {
		shaping bool
		reason  string
	}{
		"relay-ready":     {true, ""},
		"relay-none":      {false, "no Wi-Fi IPv4 address; join the test network"},
		"relay-preparing": {false, "preparing (address)"},
		"relay-failed":    {false, "not ready: developer profile not trusted"},
		"custom":          {true, ""},
		"emulator-5554":   {true, ""},
		"unconfigured":    {false, ""},
	}
	for _, d := range devs {
		w := want[d.ID]
		if d.TrafficShaping != w.shaping || d.TrafficShapingReason != w.reason {
			t.Errorf("%s: trafficShaping %v %q, want %v %q", d.ID, d.TrafficShaping, d.TrafficShapingReason, w.shaping, w.reason)
		}
	}
	b, _ := json.Marshal(devs[1])
	if !strings.Contains(string(b), `"trafficShapingReason":"no Wi-Fi IPv4 address; join the test network"`) || strings.Contains(string(b), `"trafficShaping":`) {
		t.Errorf("relay-none serialized as %s", b)
	}
	if b, _ := json.Marshal(devs[0]); strings.Contains(string(b), "trafficShapingReason") {
		t.Errorf("relay-ready serialized as %s", b)
	}
}

// fakePrepHub is a Hub that prepares phones, with a fixed device config.
type fakePrepHub struct {
	Hub
	cfg  *netshape.Config
	prep map[string]*DevicePrep
	addr map[string]*DeviceAddress
}

func (h fakePrepHub) DeviceConfig() *netshape.Config { return h.cfg }

func (h fakePrepHub) ShapingPrep(id string) (*DevicePrep, *DeviceAddress) {
	return h.prep[id], h.addr[id]
}

// An answer the hub did not annotate (attach, boot) takes the phone's prep
// and address from the hub; one that carries them keeps its own.
func TestServer_TrafficShapingAsksThePreparingHub(t *testing.T) {
	cfg, err := netshape.ParseConfig([]byte(`{"hubDevices":[` +
		`{"id":"a","trafficShaping":{"setTrafficShape":{"method":"POST","url":"http://127.0.0.1:1/s"},"resetTrafficShape":{"method":"DELETE","url":"http://127.0.0.1:1/s"},"needsAddress":true}},` +
		`{"id":"b","trafficShaping":{"setTrafficShape":{"method":"POST","url":"http://127.0.0.1:1/s"},"resetTrafficShape":{"method":"DELETE","url":"http://127.0.0.1:1/s"},"needsAddress":true}}]}`))
	if err != nil {
		t.Fatal(err)
	}
	addr := &DeviceAddress{IPv4: "10.10.5.23", Source: "adb"}
	hub := fakePrepHub{cfg: cfg,
		prep: map[string]*DevicePrep{"a": {State: PrepReady}, "b": {State: PrepPreparing, Step: PrepStepWDA}},
		addr: map[string]*DeviceAddress{"a": addr}}
	s := &Server{cfg: Config{Hub: hub}}
	if d := s.withDeviceConfig(DeviceInfo{ID: "a"}); !d.TrafficShaping || d.TrafficShapingReason != "" || d.Prep != nil || d.Address != nil {
		t.Errorf("a from the hub: %+v", d)
	}
	if d := s.withDeviceConfig(DeviceInfo{ID: "b"}); d.TrafficShaping || d.TrafficShapingReason != "preparing (webdriveragent)" {
		t.Errorf("b from the hub: %+v", d)
	}
	// Its own prep wins over the hub's.
	if d := s.withDeviceConfig(DeviceInfo{ID: "a", Prep: &DevicePrep{State: PrepFailed}}); d.TrafficShaping || d.TrafficShapingReason != "not ready" {
		t.Errorf("a with its own prep: %+v", d)
	}
}
