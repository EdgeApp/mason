package hubd

// The Android address read through the real adb command line, against the
// stub phone in testdata/wifi-address.

import (
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
)

// wifiCase is one of testdata/wifi-address/cases.json: what a phone's
// commands print (nil: the command fails) and the address and MAC to read.
type wifiCase struct {
	Name   string            `json:"name"`
	Addr   []string          `json:"addr"`
	Routes []string          `json:"routes"`
	Status []string          `json:"status"`
	MACs   map[string]string `json:"macs"`
	IP     string            `json:"ip"`
	MAC    string            `json:"mac"`
}

const wifiAddressData = "testdata/wifi-address"

func wifiCases(t *testing.T) []wifiCase {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join(wifiAddressData, "cases.json"))
	if err != nil {
		t.Fatal(err)
	}
	var file struct {
		Cases []wifiCase `json:"cases"`
	}
	if err := json.Unmarshal(raw, &file); err != nil || len(file.Cases) == 0 {
		t.Fatalf("%d cases: %v", len(file.Cases), err)
	}
	return file.Cases
}

func wifiCaseNamed(t *testing.T, name string) wifiCase {
	t.Helper()
	for _, c := range wifiCases(t) {
		if c.Name == name {
			return c
		}
	}
	t.Fatalf("no case %q", name)
	return wifiCase{}
}

// stubPhone puts the stub adb first on PATH, its phone answering as the
// case last given to the returned func.
func stubPhone(t *testing.T) (answer func(c wifiCase)) {
	t.Helper()
	bin, err := filepath.Abs(filepath.Join(wifiAddressData, "bin"))
	if err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	t.Setenv("PATH", bin+string(os.PathListSeparator)+os.Getenv("PATH"))
	t.Setenv("STUB_PHONE", dir)
	return func(c wifiCase) {
		t.Helper()
		files := map[string][]string{"addr": c.Addr, "routes": c.Routes, "status": c.Status}
		for _, i := range []string{"wlan0", "wlan1", "wlan2", "wlan3"} {
			files["mac-"+i] = nil
			if mac := c.MACs[i]; mac != "" {
				files["mac-"+i] = []string{mac}
			}
		}
		for name, lines := range files {
			path := filepath.Join(dir, name)
			if lines == nil {
				if err := os.Remove(path); err != nil && !os.IsNotExist(err) {
					t.Fatal(err)
				}
				continue
			}
			if err := os.WriteFile(path, []byte(strings.Join(lines, "\n")+"\n"), 0o600); err != nil {
				t.Fatal(err)
			}
		}
	}
}

// stubbedPrepEnv is a prepEnv whose Android phone is the stub phone, read
// with the hub's own adb command.
func stubbedPrepEnv(t *testing.T) (*prepEnv, func(c wifiCase)) {
	t.Helper()
	answer := stubPhone(t)
	env := newPrepEnv(t)
	env.setADB(adbAddressShell)
	return env, answer
}

func TestPrepare_AndroidWifiInterfaces(t *testing.T) {
	env, answer := stubbedPrepEnv(t)
	answer(wifiCaseNamed(t, "no address"))
	env.waitPrep("PIXEL-1", isState(daemon.PrepReady))
	env.settled()
	read := func(t *testing.T) daemon.DeviceInfo {
		t.Helper()
		if code, e, _ := postDeviceRoute(t, env.local, "PIXEL-1", "address"); code != http.StatusOK || e != nil {
			t.Fatalf("read: %d %v", code, e)
		}
		d := env.device("PIXEL-1")
		got, _ := json.Marshal(d.Address)
		t.Logf("listed address %s reason %q", got, d.Prep.Reason)
		return d
	}
	for _, c := range wifiCases(t) {
		t.Run(c.Name, func(t *testing.T) {
			answer(c)
			d := read(t)
			if c.IP == "" {
				if d.Address != nil || d.Prep.Reason != noWiFiAddress {
					t.Fatalf("address %+v reason %q, want none", d.Address, d.Prep.Reason)
				}
				return
			}
			if d.Address == nil || d.Address.IPv4 != c.IP || d.Address.MAC != c.MAC {
				t.Fatalf("address %+v, want %s mac %q", d.Address, c.IP, c.MAC)
			}
		})
	}
	t.Run("adb fails", func(t *testing.T) {
		t.Setenv("STUB_ADB_ERROR", "adb: device offline")
		if d := read(t); d.Address != nil || d.Prep.Reason != "adb: exit status 1: adb: device offline" {
			t.Fatalf("address %+v reason %q", d.Address, d.Prep.Reason)
		}
	})
}
