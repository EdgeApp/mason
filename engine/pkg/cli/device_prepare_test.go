package cli

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/devicelab-dev/maestro-runner/internal/daemontest"
	"github.com/devicelab-dev/maestro-runner/pkg/core"
	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
	"github.com/devicelab-dev/maestro-runner/pkg/driver/mock"
	"github.com/devicelab-dev/maestro-runner/pkg/hubd"
)

// printDevices adds PREP and ADDRESS after STATE once a listed device
// carries prep: the step while preparing, "-" and the reason for a ready
// phone without an address, and "-" in both for a device without prep.
func TestPrintDevicesPrepAndAddress(t *testing.T) {
	devs := []daemon.DeviceInfo{
		{ID: "R5CT", Platform: "android", Kind: "device", State: "connected", Available: true, MaxSec: 3600,
			Prep:    &daemon.DevicePrep{State: daemon.PrepReady},
			Address: &daemon.DeviceAddress{IPv4: "10.10.5.23", MAC: "aa:bb:cc:dd:ee:ff", Source: "adb", ReadAt: "2026-12-06T10:00:00Z"}},
		{ID: "R5CU", Platform: "android", Kind: "device", State: "connected", Available: true, MaxSec: 3600,
			Prep: &daemon.DevicePrep{State: daemon.PrepReady, Reason: "no Wi-Fi IPv4 address; join the test network", RetryAt: "2026-12-06T10:05:00Z"}},
		{ID: "00008110-A", Platform: "ios", Kind: "device", State: "connected", MaxSec: 3600,
			Prep: &daemon.DevicePrep{State: daemon.PrepPreparing, Step: daemon.PrepStepWDA}},
		{ID: "00008110-B", Platform: "ios", Kind: "device", State: "connected", MaxSec: 3600,
			Prep: &daemon.DevicePrep{State: daemon.PrepFailed, Step: daemon.PrepStepWDA, Reason: "developer profile not trusted"}},
		{ID: "sim-1", Platform: "ios", Kind: "simulator", State: "booted", Available: true, MaxSec: 3600},
	}
	var b bytes.Buffer
	printDevices(&b, devs)
	lines := strings.Split(strings.TrimRight(b.String(), "\n"), "\n")
	t.Logf("\n%s", b.String())
	head := lines[0]
	state, prep, addr, att := strings.Index(head, "STATE"), strings.Index(head, "PREP"), strings.Index(head, "ADDRESS"), strings.Index(head, "ATTACHED")
	if state < 0 || prep <= state || addr <= prep || att <= addr {
		t.Fatalf("PREP and ADDRESS do not follow STATE: %q", head)
	}
	want := map[string][2]string{
		"R5CT":       {"ready", "10.10.5.23"},
		"R5CU":       {"ready", "- no Wi-Fi IPv4 address; join the test network"},
		"00008110-A": {"preparing (webdriveragent)", "-"},
		"00008110-B": {"failed", "-"},
		"sim-1":      {"-", "-"},
	}
	for _, line := range lines[1:] {
		id := strings.Fields(line)[0]
		w, ok := want[id]
		if !ok {
			t.Fatalf("unexpected row %q", line)
		}
		if got := strings.TrimSpace(line[prep:addr]); got != w[0] {
			t.Errorf("%s PREP %q, want %q", id, got, w[0])
		}
		if got := strings.TrimSpace(line[addr:att]); got != w[1] {
			t.Errorf("%s ADDRESS %q, want %q", id, got, w[1])
		}
		if got := strings.TrimSpace(line[state:prep]); id == "R5CT" && got != "connected" {
			t.Errorf("STATE keeps the device's own state: %q", got)
		}
	}
	// Without prep the listing prints as it always has: the same bytes as
	// the same devices with prep and address taken off.
	var plain, stripped bytes.Buffer
	bare := []daemon.DeviceInfo{{ID: "mock-1", Platform: "mock", Available: true, MaxSec: 60}, {ID: "mock-2", Platform: "mock"}}
	printDevices(&plain, bare)
	if strings.Contains(plain.String(), "PREP") || strings.Contains(plain.String(), "ADDRESS") {
		t.Errorf("columns without prep:\n%s", plain.String())
	}
	addressOnly := append([]daemon.DeviceInfo(nil), bare...)
	addressOnly[0].Address = &daemon.DeviceAddress{IPv4: "10.0.0.1", Source: "mock"}
	printDevices(&stripped, addressOnly)
	if stripped.String() != plain.String() {
		t.Errorf("an address without prep changed the listing:\n%s", stripped.String())
	}
	if got, want := plain.String(), fmt.Sprintf("%-40s %-8s %-10s %-10s %-9s %-*s %-*s %s\n", "ID", "PLATFORM", "KIND", "STATE", "ATTACHED", 28, "LEASE", 24, "LOCATION", "NAME"); !strings.HasPrefix(got, want) {
		t.Errorf("the base header changed:\n%q\nwant\n%q", got, want)
	}
}

// ADDRESS is sized over every listed device, so an address on a device
// without prep, longer than every prepped row's cell, keeps ATTACHED,
// LEASE and NAME under their headers.
func TestPrintDevicesAddressWithoutPrepAligned(t *testing.T) {
	devs := []daemon.DeviceInfo{
		{ID: "udm-phoneA", Platform: "mock", Available: true, MaxSec: 60,
			Address: &daemon.DeviceAddress{IPv4: "10.10.21.250", Source: "mock"}},
		{ID: "udm-phoneB", Platform: "mock", Available: true, MaxSec: 60,
			Prep: &daemon.DevicePrep{State: daemon.PrepFailed, Step: daemon.PrepStepWDA, Reason: "x"}},
	}
	var b bytes.Buffer
	printDevices(&b, devs)
	t.Logf("\n%s", b.String())
	lines := strings.Split(strings.TrimRight(b.String(), "\n"), "\n")
	att := strings.Index(lines[0], "ATTACHED")
	for _, line := range lines[1:] {
		if len(line) <= att || line[att-1] != ' ' || !strings.HasPrefix(line[att:], "-") {
			t.Errorf("ATTACHED misaligned at %d:\n%s\n%s", att, lines[0], line)
		}
	}
	if got := strings.TrimSpace(lines[1][strings.Index(lines[0], "ADDRESS"):att]); got != "10.10.21.250" {
		t.Errorf("ADDRESS %q", got)
	}
}

// newPrepNode is newTestNode's hub as Mason's engine runs it: it prepares
// its shared phones, and its mocks carry MAESTRO_D_MOCK_DEVICE_PROPS-style
// Prep props.
func newPrepNode(t *testing.T) *testNode {
	t.Helper()
	props := map[string]daemon.MockProps{
		"mock-failed":    {Prep: &daemon.DevicePrep{State: daemon.PrepFailed, Step: daemon.PrepStepWDA, Reason: "developer profile not trusted"}},
		"mock-preparing": {Prep: &daemon.DevicePrep{State: daemon.PrepPreparing, Step: daemon.PrepStepAddress}},
		"mock-ready":     {Address: "10.10.5.10", Prep: &daemon.DevicePrep{State: daemon.PrepReady}},
	}
	deps := daemon.Deps{
		NewDriver: func(ctx context.Context, id string, cfg daemon.AttachConfig) (core.Driver, daemon.DriverInfo, func(), error) {
			return mock.New(mock.Config{Platform: "mock", DeviceID: id}), daemon.DriverInfo{DriverName: "mock", Platform: "mock"}, func() {}, nil
		},
		ListDevices: func(string) []daemon.DeviceInfo {
			var out []daemon.DeviceInfo
			for _, id := range []string{"mock-failed", "mock-preparing", "mock-ready"} {
				out = append(out, daemon.DeviceInfo{ID: id, Platform: "mock", Kind: "device", Ready: true})
			}
			return out
		},
		MockProps: func(id string) (daemon.MockProps, bool) { p, ok := props[id]; return p, ok },
	}
	s := daemon.New(daemon.Config{Name: "node", Hub: &hubd.Server{}, HubName: "node", Token: "node-key", HTTPAddr: ":7433",
		PrepareDevices: true, ReportsDir: t.TempDir(),
		DeviceConfig: daemontest.DeviceConfig(t, "mock-failed", "mock-preparing", "mock-ready")}, deps)
	t.Cleanup(func() { s.Shutdown("test done"); <-s.Done() })
	return frontDoor(t, s.TCPHandler())
}

// frontDoor serves h at nodePrefix over HTTPS, as a Mason node does,
// recording every request.
func frontDoor(t *testing.T, h http.Handler) *testNode {
	t.Helper()
	n := &testNode{}
	hs := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		n.mu.Lock()
		n.seen = append(n.seen, nodeRequest{method: r.Method, path: r.URL.Path, header: r.Header.Clone()})
		n.mu.Unlock()
		rest, ok := strings.CutPrefix(r.URL.Path, nodePrefix)
		if !ok {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		r2 := r.Clone(r.Context())
		r2.URL.Path, r2.URL.RawPath = "/v1"+rest, ""
		h.ServeHTTP(w, r2)
	}))
	t.Cleanup(hs.Close)
	n.url = hs.URL
	sum := sha256.Sum256(hs.Certificate().RawSubjectPublicKeyInfo)
	n.pin = "sha256//" + base64.StdEncoding.EncodeToString(sum[:])
	return n
}

// mason devices --target lists PREP and ADDRESS from a node that prepares
// its phones; mason lease prints a preparing or failed phone's 409 reason;
// device prepare without testDevices.manage is the node's 403.
func TestRemoteDevicesPrepAndLeaseReasons(t *testing.T) {
	brandEnv(t)
	t.Setenv("MASON_DAEMON_HOME", t.TempDir())
	n := newPrepNode(t)
	app := NewApp(hookBrand(n))
	out, _, code := runApp(t, app, "devices", "--target", "t")
	if code != 0 || !strings.Contains(out, "PREP") || !strings.Contains(out, "ADDRESS") {
		t.Fatalf("devices --target: exit %d\n%s", code, out)
	}
	for id, cells := range map[string][]string{
		"mock-failed":    {"failed", "-"},
		"mock-preparing": {"preparing (address)", "-"},
		"mock-ready":     {"ready", "10.10.5.10"},
	} {
		line := ""
		for _, l := range strings.Split(out, "\n") {
			if strings.HasPrefix(l, id+" ") {
				line = l
			}
		}
		for _, c := range cells {
			if !strings.Contains(line, " "+c+" ") {
				t.Errorf("%s: no %q in %q", id, c, line)
			}
		}
	}
	if out, _, code := runApp(t, app, "devices", "--target", "t", "--json"); code != 0 || !strings.Contains(out, `"prep": {`) || !strings.Contains(out, `"ipv4": "10.10.5.10"`) {
		t.Errorf("devices --json: exit %d\n%s", code, out)
	}
	if _, errOut, code := runApp(t, app, "lease", "--target", "t", "--device", "mock-failed"); code == 0 || !strings.Contains(errOut, "device mock-failed is not ready (no lease holds it): developer profile not trusted") {
		t.Errorf("lease mock-failed: exit %d %q", code, errOut)
	}
	if _, errOut, code := runApp(t, app, "lease", "--target", "t", "--device", "mock-preparing"); code == 0 || !strings.Contains(errOut, "device mock-preparing is preparing (address; no lease holds it)") {
		t.Errorf("lease mock-preparing: exit %d %q", code, errOut)
	}
	if _, _, code := runApp(t, app, "lease", "--target", "t", "--device", "mock-ready", "--no-attach"); code != 0 {
		t.Errorf("lease mock-ready: exit %d", code)
	}
	// A key's token carries no principal: the node's front socket refuses
	// it testDevices.manage (masond signs a manager's principal in).
	if _, errOut, code := runApp(t, app, "device", "prepare", "mock-failed", "--target", "t"); code == 0 || !strings.Contains(errOut, "preparing device mock-failed needs testDevices.manage") || !n.saw("POST", nodePrefix+"/devices/mock-failed/prepare") {
		t.Errorf("device prepare mock-failed: exit %d %q", code, errOut)
	}
}

// devices prepare sends POST <prefix>/devices/<id>/prepare and prints
// "Preparing <id>", or, for an Apple TV whose failed attach it forgot, that
// it is available again, or the node's 400, 403 or 409 message, exiting non-zero.
func TestRemoteDevicePrepare(t *testing.T) {
	brandEnv(t)
	t.Setenv("MASON_DAEMON_HOME", t.TempDir())
	answers := map[string]struct {
		status int
		body   string
	}{
		"R5CT":  {200, `{"ok":true,"device":{"id":"R5CT","platform":"android","prep":{"state":"preparing","step":"address"}}}`},
		"tv":    {200, `{"ok":true,"device":{"id":"tv","platform":"ios","kind":"tv","available":true}}`},
		"busy":  {409, `{"ok":false,"error":{"code":"DEVICE_IN_USE","message":"device busy is in use"}}`},
		"nope":  {403, `{"ok":false,"error":{"code":"FORBIDDEN","message":"preparing device nope needs testDevices.manage"}}`},
		"sim-1": {400, `{"ok":false,"error":{"code":"USAGE","message":"device sim-1 is not prepared"}}`},
	}
	n := frontDoor(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		id, ok := strings.CutSuffix(strings.TrimPrefix(r.URL.Path, "/v1/devices/"), "/prepare")
		a, known := answers[id]
		if !ok || r.Method != http.MethodPost || !known {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(a.status)
		fmt.Fprint(w, a.body)
	}))
	app := NewApp(hookBrand(n))
	if out, _, code := runApp(t, app, "device", "prepare", "R5CT", "--target", "t"); code != 0 || strings.TrimSpace(out) != "Preparing R5CT" || !n.saw("POST", nodePrefix+"/devices/R5CT/prepare") {
		t.Errorf("prepare R5CT: exit %d %q", code, out)
	}
	if out, _, code := runApp(t, app, "device", "prepare", "R5CT", "--target", "t", "--json"); code != 0 || !strings.Contains(out, `"step": "address"`) {
		t.Errorf("prepare --json: exit %d %q", code, out)
	}
	// With no prep in the answer nothing runs: an attach mark was cleared.
	if out, _, code := runApp(t, app, "device", "prepare", "tv", "--target", "t"); code != 0 || strings.TrimSpace(out) != "tv is available again; its next attach decides" {
		t.Errorf("prepare tv: exit %d %q", code, out)
	}
	for id, msg := range map[string]string{"busy": "device busy is in use", "nope": "preparing device nope needs testDevices.manage", "sim-1": "device sim-1 is not prepared"} {
		if _, errOut, code := runApp(t, app, "device", "prepare", id, "--target", "t"); code == 0 || !strings.Contains(errOut, msg) {
			t.Errorf("prepare %s: exit %d %q", id, code, errOut)
		}
	}
	if _, errOut, code := runApp(t, app, "device", "prepare", "--target", "t"); code != 2 || !strings.Contains(errOut, "usage: mason devices prepare <device-id>") {
		t.Errorf("no id: exit %d %q", code, errOut)
	}
	if out := appHelp(t, hookBrand(n), "device", "prepare"); !strings.Contains(out, "Prepare a shared phone again") || !strings.Contains(out, "An Apple TV is never prepared") || !strings.Contains(out, "--target") {
		t.Errorf("device prepare --help:\n%s", out)
	}
}
