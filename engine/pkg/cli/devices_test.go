package cli

import (
	"encoding/json"
	"io"
	"os"
	"strings"
	"testing"

	"github.com/urfave/cli/v2"

	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
	"github.com/devicelab-dev/maestro-runner/pkg/device"
)

func TestFormatDeviceTableGroupsByPlatform(t *testing.T) {
	entries := []DeviceEntry{
		{Platform: "android", Kind: "emulator", ID: "emulator-5554", State: "device", Ready: true},
		{Platform: "ios", Kind: "simulator", ID: "ABC-123", Name: "iPhone 16 Pro", OSVersion: "18.2", State: "Booted", Ready: true},
	}

	out := formatDeviceTable(entries, "")

	for _, want := range []string{"Android", "emulator-5554", "iOS", "iPhone 16 Pro", "Booted (iOS 18.2)"} {
		if !strings.Contains(out, want) {
			t.Errorf("table missing %q:\n%s", want, out)
		}
	}
	if android, ios := strings.Index(out, "Android"), strings.Index(out, "iOS"); android > ios {
		t.Errorf("Android group should come before iOS:\n%s", out)
	}
}

func TestFormatDeviceTableMarksOnlyReadyEntries(t *testing.T) {
	entries := []DeviceEntry{
		{Platform: "android", Kind: "device", ID: "ready-serial", State: "device", Ready: true},
		{Platform: "android", Kind: "device", ID: "offline-serial", State: "offline"},
	}

	out := formatDeviceTable(entries, "")

	for _, line := range strings.Split(out, "\n") {
		switch {
		case strings.Contains(line, "ready-serial") && !strings.Contains(line, "●"):
			t.Errorf("a ready device should be marked: %q", line)
		case strings.Contains(line, "offline-serial") && strings.Contains(line, "●"):
			t.Errorf("an offline device must not be marked ready: %q", line)
		}
	}
}

func TestNoDevicesHintIsPlatformSpecific(t *testing.T) {
	androidOnly := noDevicesHint("android")
	if !strings.Contains(androidOnly, "adb devices") {
		t.Errorf("android hint should mention adb:\n%s", androidOnly)
	}
	if strings.Contains(androidOnly, "simulator") {
		t.Errorf("--platform android should not suggest simulators:\n%s", androidOnly)
	}
	if !strings.Contains(androidOnly, "doctor") {
		t.Errorf("the hint should point at doctor:\n%s", androidOnly)
	}
}

func TestDescribeStateOmitsVersionWhenUnknown(t *testing.T) {
	if got := describeState(DeviceEntry{Platform: "android", State: "device"}); got != "device" {
		t.Errorf("got %q, want bare state when no OS version is known", got)
	}
	if got := describeState(DeviceEntry{Platform: "ios", State: "Booted", OSVersion: "18.2"}); got != "Booted (iOS 18.2)" {
		t.Errorf("got %q, want the iOS label capitalised correctly", got)
	}
}

func TestFilterByPlatform(t *testing.T) {
	entries := []DeviceEntry{
		{Platform: "android", ID: "a"},
		{Platform: "ios", ID: "b"},
		{Platform: "android", ID: "c"},
	}
	got := filterByPlatform(entries, "android")
	if len(got) != 2 || got[0].ID != "a" || got[1].ID != "c" {
		t.Errorf("got %+v, want the two android entries in order", got)
	}
}

// maestro-d: a found device's state, ready and statusMessage.

const unauthorizedMsg = "Allow USB debugging on the phone (tap Always allow)"

func notReadyAndroidFixture() []device.DeviceWithProps {
	return []device.DeviceWithProps{
		{ConnectedDevice: device.ConnectedDevice{Serial: "READY", State: "device", Type: "device"}, Name: "Lab Pixel", Model: "Pixel 8", OSVersion: "16"},
		{ConnectedDevice: device.ConnectedDevice{Serial: "UNAUTH", State: "unauthorized", Type: "device"}},
		{ConnectedDevice: device.ConnectedDevice{Serial: "OFF", State: "offline", Type: "device"}},
		{ConnectedDevice: device.ConnectedDevice{Serial: "AUTHING", State: "authorizing", Type: "device"}},
		{ConnectedDevice: device.ConnectedDevice{Serial: "emulator-5554", State: "offline", Type: "emulator"}},
	}
}

func TestAndroidEntriesCarryReadiness(t *testing.T) {
	withAndroidDevices(t, notReadyAndroidFixture(), nil)
	m := entriesByID(androidEntries())
	for id, want := range map[string]struct {
		state   string
		ready   bool
		message string
	}{
		"READY":         {"device", true, ""},
		"UNAUTH":        {"unauthorized", false, unauthorizedMsg},
		"OFF":           {"offline", false, "Offline: unplug and replug"},
		"AUTHING":       {"authorizing", false, "Connecting…"},
		"emulator-5554": {"offline", false, ""},
	} {
		e := m[id]
		if e.State != want.state || e.Ready != want.ready || e.StatusMessage != want.message {
			t.Errorf("%s: %+v, want state %q ready %v message %q", id, e, want.state, want.ready, want.message)
		}
	}
}

func TestDaemonListDevicesCarriesStatusMessage(t *testing.T) {
	withAndroidDevices(t, notReadyAndroidFixture(), nil)
	withAVDs(t, nil, nil)
	byID := map[string]daemon.DeviceInfo{}
	for _, d := range daemonListDevices("android") {
		byID[d.ID] = d
	}
	if d := byID["UNAUTH"]; d.State != "unauthorized" || d.Ready || d.StatusMessage != unauthorizedMsg {
		t.Errorf("unauthorized %+v", d)
	}
	if d := byID["READY"]; !d.Ready || d.StatusMessage != "" {
		t.Errorf("ready %+v", d)
	}
	b, _ := json.Marshal(byID["READY"])
	if strings.Contains(string(b), "statusMessage") {
		t.Errorf("a ready device carries statusMessage: %s", b)
	}
	b, _ = json.Marshal(byID["UNAUTH"])
	if !strings.Contains(string(b), `"statusMessage":"`+unauthorizedMsg+`"`) {
		t.Errorf("no statusMessage: %s", b)
	}
}

func TestMockDevicePropsState(t *testing.T) {
	t.Setenv(envMockDevices, "mock-ok,mock-unauth,mock-emu,mock-sim-off,mock-sim-on,mock-offline")
	t.Setenv("MAESTRO_D_MOCK_DEVICE_PROPS", `{"mock-unauth":{"Platform":"android","State":"unauthorized"},`+
		`"mock-emu":{"Platform":"android","Kind":"emulator","State":"offline"},`+
		`"mock-sim-off":{"Platform":"ios","Kind":"simulator","State":"Shutdown"},`+
		`"mock-sim-on":{"Platform":"ios","Kind":"simulator","State":"Booted"},`+
		`"mock-offline":{"State":"offline"}}`)
	byID := map[string]daemon.DeviceInfo{}
	for _, d := range mockDevices() {
		byID[d.ID] = d
	}
	if d := byID["mock-ok"]; d.State != "device" || !d.Ready || d.StatusMessage != "" {
		t.Errorf("mock-ok %+v", d)
	}
	if d := byID["mock-unauth"]; d.State != "unauthorized" || d.Ready || d.StatusMessage != unauthorizedMsg {
		t.Errorf("mock-unauth %+v", d)
	}
	if d := byID["mock-emu"]; d.State != "offline" || d.Ready || d.StatusMessage != "" {
		t.Errorf("mock-emu %+v", d)
	}
	// Only a known ready state is ready, as on a real device: a shut-down
	// simulator and an offline mock device are listed but not leasable.
	if d := byID["mock-sim-off"]; d.State != "Shutdown" || d.Ready {
		t.Errorf("mock-sim-off %+v", d)
	}
	if d := byID["mock-sim-on"]; d.State != "Booted" || !d.Ready {
		t.Errorf("mock-sim-on %+v", d)
	}
	if d := byID["mock-offline"]; d.State != "offline" || d.Ready {
		t.Errorf("mock-offline %+v", d)
	}
}

func TestRunDevicesJSONCarriesMockStatusMessage(t *testing.T) {
	t.Setenv(envMockDevices, "mock-unauth")
	t.Setenv("MAESTRO_D_MOCK_DEVICE_PROPS", `{"mock-unauth":{"Platform":"android","State":"unauthorized"}}`)
	app := &cli.App{Name: "test-app", Flags: GlobalFlags, Commands: []*cli.Command{devicesCommand}}
	oldStdout := os.Stdout
	reader, writer, _ := os.Pipe()
	os.Stdout = writer
	err := app.Run([]string{"test-app", "--platform", "mock", "devices", "--json"})
	writer.Close()
	os.Stdout = oldStdout
	out, _ := io.ReadAll(reader)
	reader.Close()
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(out), `"statusMessage": "`+unauthorizedMsg+`"`) {
		t.Errorf("--json has no statusMessage:\n%s", out)
	}
	var entries []DeviceEntry
	if err := json.Unmarshal(out, &entries); err != nil {
		t.Fatalf("%v: %s", err, out)
	}
	if len(entries) != 1 || entries[0].State != "unauthorized" || entries[0].Ready || entries[0].StatusMessage != unauthorizedMsg {
		t.Errorf("entries %+v", entries)
	}
}

func TestDescribeStateWithStatusMessage(t *testing.T) {
	if got := describeState(DeviceEntry{Platform: "android", State: "unauthorized", StatusMessage: unauthorizedMsg}); got != "unauthorized — "+unauthorizedMsg {
		t.Errorf("got %q", got)
	}
	if got := describeState(DeviceEntry{Platform: "android", State: "offline", StatusMessage: "Offline: unplug and replug", OSVersion: "16"}); got != "offline — Offline: unplug and replug (Android 16)" {
		t.Errorf("got %q", got)
	}
}
