package masonengine

// End to end: the built mason-engine reads an Android phone's Wi-Fi address
// from whichever interface holds its link. The phone is hubd's stub adb.

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestE2E_AndroidWifiAddress(t *testing.T) {
	e := newServeE2E(t)
	e.configured = true
	const serial = "STUB-1"
	data, err := filepath.Abs(filepath.Join("..", "hubd", "testdata", "wifi-address"))
	if err != nil {
		t.Fatal(err)
	}
	raw, err := os.ReadFile(filepath.Join(data, "cases.json"))
	if err != nil {
		t.Fatal(err)
	}
	type wifiCase struct {
		Name                 string
		Addr, Routes, Status []string
		MACs                 map[string]string
		IP, MAC              string
	}
	var file struct{ Cases []wifiCase }
	if err := json.Unmarshal(raw, &file); err != nil {
		t.Fatal(err)
	}
	phone := filepath.Join(e.dir, "phone")
	for _, dir := range []string{phone, e.home()} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	// answer makes the phone print the named case's outputs.
	answer := func(name string) wifiCase {
		t.Helper()
		for _, c := range file.Cases {
			if c.Name != name {
				continue
			}
			files := map[string][]string{"addr": c.Addr, "routes": c.Routes, "status": c.Status}
			for _, i := range []string{"wlan0", "wlan1", "wlan2", "wlan3"} {
				files["mac-"+i] = nil
				if mac := c.MACs[i]; mac != "" {
					files["mac-"+i] = []string{mac}
				}
			}
			for file, lines := range files {
				path := filepath.Join(phone, file)
				if lines == nil {
					_ = os.Remove(path)
				} else if err := os.WriteFile(path, []byte(strings.Join(lines, "\n")+"\n"), 0o600); err != nil {
					t.Fatal(err)
				}
			}
			return c
		}
		t.Fatalf("no case %q", name)
		return wifiCase{}
	}
	if err := os.WriteFile(filepath.Join(e.home(), "config.json"), []byte(`{"hubDevices":[{"id":"`+serial+`"}]}`), 0o600); err != nil {
		t.Fatal(err)
	}
	e.env = append(e.env, "PATH="+filepath.Join(data, "bin")+string(os.PathListSeparator)+os.Getenv("PATH"),
		"ANDROID_HOME=", "ANDROID_SDK_ROOT=", "STUB_PHONE="+phone, "STUB_SERIAL="+serial,
		"MAESTRO_D_BROWSER_START_PROBE=off", EnvDiscovery+"=only:"+serial, "MAESTRO_D_MOCK_DEVICES=")

	// check holds a device answer to the case: its address and MAC, or none
	// with the reason.
	check := func(request string, device any, c wifiCase) {
		t.Helper()
		d, _ := device.(map[string]any)
		prep, _ := d["prep"].(map[string]any)
		shown, _ := json.Marshal(map[string]any{"address": d["address"], "prep": prep})
		t.Logf("%q: %s: %s", c.Name, request, shown)
		address, _ := d["address"].(map[string]any)
		if c.IP == "" {
			if address != nil || prep["reason"] != "no Wi-Fi IPv4 address; join the test network" {
				t.Errorf("%s: %s, want no address", request, shown)
			}
			return
		}
		mac, _ := address["mac"].(string)
		if address["ipv4"] != c.IP || mac != c.MAC {
			t.Errorf("%s: %s, want %s mac %s", request, shown, c.IP, c.MAC)
		}
	}
	listed := func() map[string]any {
		t.Helper()
		code, body := e.call(e.adminSocket(), "GET", "/v1/devices", "", nil)
		if code != 200 {
			t.Fatalf("devices: %d %v", code, body)
		}
		devices, _ := body["devices"].([]any)
		for _, d := range devices {
			if id, _ := d.(map[string]any)["id"].(string); strings.HasPrefix(id, serial) {
				return d.(map[string]any)
			}
		}
		return nil
	}

	c := answer("one link on wlan1")
	e.start()
	var d map[string]any
	for deadline := time.Now().Add(20 * time.Second); time.Now().Before(deadline); time.Sleep(50 * time.Millisecond) {
		d = listed()
		if prep, _ := d["prep"].(map[string]any); prep["state"] == "ready" {
			break
		}
	}
	check("GET /v1/devices once it is ready", d, c)

	if code, body := e.call(e.adminSocket(), "POST", "/v1/leases", "", map[string]any{"device": serial, "holder": "e2e"}); code != 200 {
		t.Fatalf("lease: %d %v", code, body)
	}
	for _, name := range []string{"two links, the primary on wlan0", "a hotspot alone on wlan0, Wi-Fi off"} {
		c = answer(name)
		code, body := e.call(e.adminSocket(), "POST", "/v1/devices/"+serial+"/address", "", nil)
		if code != 200 {
			t.Fatalf("read now: %d %v", code, body)
		}
		check("POST /v1/devices/"+serial+"/address during a lease", body["device"], c)
		check("GET /v1/devices after it", listed(), c)
	}
}
