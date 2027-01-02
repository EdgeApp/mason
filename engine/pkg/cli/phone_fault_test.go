package cli

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	goios "github.com/danielpaulus/go-ios/ios"
	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
	"github.com/devicelab-dev/maestro-runner/pkg/device"
	"github.com/devicelab-dev/maestro-runner/pkg/phonestate"
)

// listedPhones is the daemon's listing of platform by id.
func listedPhones(platform string) map[string]daemon.DeviceInfo {
	out := map[string]daemon.DeviceInfo{}
	for _, d := range daemonListDevices(platform) {
		out[d.ID] = d
	}
	return out
}

// Each error lockdown gives is listed as what it is: only a phone without a
// pair record is asked to be trusted, and every other one shows its error.
func TestPhysicalIOSEntries_ListEachFaultAsWhatItIs(t *testing.T) {
	data, err := os.ReadFile(filepath.Join("..", "phonestate", "testdata", "lockdown_errors.txt"))
	if err != nil {
		t.Fatal(err)
	}
	seen := map[phonestate.Fault]int{}
	for _, line := range strings.Split(string(data), "\n") {
		kind, text, ok := strings.Cut(line, "\t")
		if !ok || strings.HasPrefix(line, "#") {
			continue
		}
		fault := phonestate.Fault(kind)
		seen[fault]++
		want := map[phonestate.Fault]string{
			phonestate.FaultUntrusted:   "connected (not paired — unlock the device and trust this computer)",
			phonestate.FaultUnreachable: "connected (not answering: " + text + ")",
			phonestate.FaultOther:       "connected (" + text + ")",
		}[fault]
		withLockdown(t, []string{phoneUDID}, map[string]goios.AllValuesType{phoneUDID: {}},
			errors.New(strings.TrimPrefix(text, "failed to get device info: ")))
		entries := physicalIOSEntries()
		if len(entries) != 1 {
			t.Fatalf("%s: entries %+v", text, entries)
		}
		if e := entries[0]; e.Ready || e.Fault != fault || e.State != want || e.Name != "" || e.Model != "" {
			t.Errorf("%s: listed as %+v, want %s %q", text, e, fault, want)
		}
	}
	for _, fault := range []phonestate.Fault{phonestate.FaultUntrusted, phonestate.FaultUnreachable, phonestate.FaultOther} {
		if seen[fault] == 0 {
			t.Errorf("no fixture is %s", fault)
		}
	}
}

// An error of several lines stays one row of the table.
func TestListIOSFault_OneLine(t *testing.T) {
	e := DeviceEntry{Platform: "ios", Kind: "device", ID: phoneUDID, State: "connected", Ready: true}
	listIOSFault(&e, errors.New("devicectl: timed out\n  after 5 s\n"))
	if e.State != "connected (devicectl: timed out after 5 s)" || e.Fault != phonestate.FaultOther || e.Ready {
		t.Errorf("listed as %+v", e)
	}
}

// The daemon's listing and `devices --json` carry an Android phone's fault, and
// nothing for one that works or for an emulator, which boots offline.
func TestAndroidEntries_Fault(t *testing.T) {
	phone := func(serial, state, kind string) device.DeviceWithProps {
		return device.DeviceWithProps{ConnectedDevice: device.ConnectedDevice{Serial: serial, State: state, Type: kind}}
	}
	withAndroidDevices(t, []device.DeviceWithProps{
		phone("WORKS", "device", "device"), phone("OFF", "offline", "device"), phone("ASKS", "unauthorized", "device"),
		phone("RECOVERY", "recovery", "device"), phone("emulator-5554", "offline", "emulator"),
	}, nil)
	withAVDs(t, nil, nil)
	got := listedPhones("android")
	for id, want := range map[string]phonestate.Fault{
		"WORKS": "", "OFF": phonestate.FaultUnreachable, "ASKS": phonestate.FaultUntrusted,
		"RECOVERY": phonestate.FaultOther, "emulator-5554": "",
	} {
		d, ok := got[id]
		if !ok || d.Fault != want || d.Ready != (id == "WORKS") {
			t.Errorf("%s listed as %+v, want fault %q", id, d, want)
		}
		b, err := json.Marshal(d)
		if err != nil {
			t.Fatal(err)
		}
		if has := strings.Contains(string(b), `"fault":"`+string(want)+`"`); has != (want != "") {
			t.Errorf("%s: JSON %s", id, b)
		}
	}
}
