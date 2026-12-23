package masonengine

// End to end: the features the built mason-engine adds to the capabilities
// config.json gives a physical phone or tablet.

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
)

func TestE2E_MasonEngineFeatures(t *testing.T) {
	e := newServeE2E(t)
	e.configured = true
	devices := []struct{ id, props, caps, want string }{
		{"iphone", `{"platform":"ios"}`, `{"class":"ios-phone","features":["gpu"]}`, `{"class":"ios-phone","features":["gpu","microphone","push"]}`},
		{"iphone-no-push", `{"platform":"ios"}`, `{"class":"ios-phone","features":["gpu"],"withoutFeatures":["push"]}`,
			`{"class":"ios-phone","features":["gpu","microphone"],"withoutFeatures":["push"]}`},
		{"ipad", `{"platform":"ios"}`, `{"class":"ipad"}`, `{"class":"ipad","features":["microphone","push"]}`},
		{"pixel", `{"platform":"android"}`, `{"class":"android-phone","features":["gpu"]}`, `{"class":"android-phone","features":["gpu","microphone"]}`},
		{"sim", `{"platform":"ios","kind":"simulator"}`, `{"class":"ios-phone","features":["gpu"]}`, `{"class":"ios-phone","features":["gpu"]}`},
		{"emu", `{"platform":"android","kind":"emulator"}`, `{"class":"android-phone","features":["gpu"]}`, `{"class":"android-phone","features":["gpu"]}`},
		{"tv", `{"platform":"ios","kind":"tv"}`, `{"class":"apple-tv","features":["gpu"]}`, `{"class":"apple-tv","features":["gpu"]}`},
		{"bare", `{"platform":"ios"}`, ``, ``},
	}
	var ids, props []string
	config := func(iPhone string) {
		var entries []string
		for _, d := range devices {
			caps := d.caps
			if d.id == "iphone" && iPhone != "" {
				caps = iPhone
			}
			entry := `{"id":"` + d.id + `"`
			if caps != "" {
				entry += `,"capabilities":` + caps
			}
			entries = append(entries, entry+"}")
		}
		if err := os.MkdirAll(e.home(), 0o700); err != nil {
			t.Fatal(err)
		}
		// Renamed into place, so the engine never reads half a file.
		path := filepath.Join(e.home(), "config.json")
		if err := os.WriteFile(path+".new", []byte(`{"hubDevices":[`+strings.Join(entries, ",")+`]}`), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.Rename(path+".new", path); err != nil {
			t.Fatal(err)
		}
	}
	for _, d := range devices {
		ids = append(ids, d.id)
		props = append(props, `"`+d.id+`":`+d.props)
	}
	list := strings.Join(ids, ",")
	// The mock mode lists devices of platform mock alone, so this engine runs
	// full discovery and keeps these mocks. It reaches no phone and no browser
	// of this computer: its adb is a stub that lists nothing (a real one could
	// start a server with a new key), and it probes no Chrome at its start.
	stubs := filepath.Join(e.dir, "stubs")
	if err := os.MkdirAll(stubs, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(stubs, "adb"), []byte("#!/bin/sh\necho 'List of devices attached'\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	// The last setting of a variable wins.
	e.env = append(e.env, "PATH="+stubs+string(os.PathListSeparator)+os.Getenv("PATH"), "MAESTRO_D_BROWSER_START_PROBE=off",
		EnvDiscovery+"=only:"+list, "MAESTRO_D_MOCK_DEVICES="+list,
		"MAESTRO_D_MOCK_DEVICE_PROPS={"+strings.Join(props, ",")+"}")
	config("")
	e.start()

	now := time.Now().Unix()
	header := SignPrincipal(e.key, daemon.Principal{Sub: "key:1", Role: "developer", Perms: []string{"testDevices.read", "testDevices.lease"},
		Node: "scratch", IssuedAt: now, Expires: now + 60})
	// capabilities is a device record's, its keys sorted; "" for none.
	capabilities := func(device any) string {
		caps, ok := device.(map[string]any)["capabilities"]
		if !ok {
			return ""
		}
		raw, err := json.Marshal(caps)
		if err != nil {
			t.Fatal(err)
		}
		return string(raw)
	}
	listing := func() map[string]string {
		code, body := e.call(e.frontSocket(), "GET", "/v1/devices", header, nil)
		if code != 200 {
			t.Fatalf("devices: %d %v", code, body)
		}
		out := map[string]string{}
		for _, d := range body["devices"].([]any) {
			out[d.(map[string]any)["id"].(string)] = capabilities(d)
		}
		return out
	}

	got := listing()
	if len(got) != len(devices) {
		t.Errorf("listed %d devices, want %d: %v", len(got), len(devices), got)
	}
	for _, d := range devices {
		caps, ok := got[d.id+"@scratch"]
		t.Logf("GET /v1/devices: %s configured %s lists %s", d.id, d.caps, caps)
		if !ok || caps != d.want {
			t.Errorf("%s: want %s", d.id, d.want)
		}
	}

	code, body := e.call(e.frontSocket(), "GET", "/v1/devices/iphone@scratch", header, nil)
	if code != 200 {
		t.Fatalf("device: %d %v", code, body)
	}
	one := capabilities(body["device"])
	t.Logf("GET /v1/devices/iphone: %s", one)
	code, body = e.call(e.frontSocket(), "POST", "/v1/leases", header, map[string]any{"device": "iphone@scratch"})
	if code != 200 {
		t.Fatalf("lease: %d %v", code, body)
	}
	leased := capabilities(body["device"])
	t.Logf("POST /v1/leases: %s", leased)
	if want := devices[0].want; one != want || leased != want {
		t.Errorf("the device and lease answers differ from the listing's %s", want)
	}

	// The override, edited in with no restart.
	const off = `{"class":"ios-phone","features":["gpu"],"withoutFeatures":["microphone","push"]}`
	config(off)
	caps := ""
	for deadline := time.Now().Add(5 * time.Second); time.Now().Before(deadline); time.Sleep(100 * time.Millisecond) {
		if caps = listing()["iphone@scratch"]; caps == off {
			break
		}
	}
	t.Logf("GET /v1/devices after the edit: iphone lists %s", caps)
	if caps != off {
		t.Errorf("want %s", off)
	}
}
