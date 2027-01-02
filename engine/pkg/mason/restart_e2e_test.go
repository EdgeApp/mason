package mason

// End to end: the built mason's devices restart against the built mason-engine
// serve, whose one phone is hubd's stub adb.

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
)

const stubPhoneID = "STUB-1"

// stubTarget is a target "t" with the stub phone.
type stubTarget struct {
	*binE2E
	phone string // what the stub answers from
	url   string
}

// newStubTarget serves the stub phone, with a PIN when pin is set, and waits
// until it is ready and its passcode is read.
func newStubTarget(t *testing.T, pin bool, perms ...string) *stubTarget {
	t.Helper()
	e := &stubTarget{binE2E: newBinE2E(t)}
	e.phone = filepath.Join(e.dir, "phone")
	home := filepath.Join(e.dir, "engine-home")
	for _, dir := range []string{e.phone, home} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	stub, err := filepath.Abs(filepath.Join("..", "hubd", "testdata", "wifi-address", "bin"))
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(home, "config.json"), []byte(`{"hubDevices":[{"id":"`+stubPhoneID+`"}]}`), 0o600); err != nil {
		t.Fatal(err)
	}
	passcode := "none"
	if pin {
		passcode = "set"
		e.write("credential", "PIN")
	}
	e.url = e.serveTarget(e.buildEngine(), "scratch", []string{"PATH=" + stub + string(os.PathListSeparator) + os.Getenv("PATH"),
		"ANDROID_HOME=", "ANDROID_SDK_ROOT=", "STUB_PHONE=" + e.phone, "STUB_SERIAL=" + stubPhoneID,
		"MAESTRO_D_BROWSER_START_PROBE=off", "MASON_ENGINE_DISCOVERY=only:" + stubPhoneID, "MAESTRO_D_MOCK_DEVICES="}, nil, perms...)
	for deadline := time.Now().Add(30 * time.Second); ; time.Sleep(200 * time.Millisecond) {
		d := e.listed()
		if d.Prep != nil && d.Prep.State == daemon.PrepReady && string(d.Passcode) == passcode {
			return e
		}
		if time.Now().After(deadline) {
			t.Fatalf("the stub phone is not ready: %+v", d)
		}
	}
}

// listed is the phone as mason devices --json has it.
func (e *stubTarget) listed() daemon.DeviceInfo {
	e.t.Helper()
	var listing struct {
		Devices []daemon.DeviceInfo `json:"devices"`
	}
	if r := e.ok("devices", "--target", "t", "--json"); json.Unmarshal([]byte(r.stdout), &listing) != nil {
		e.t.Fatalf("devices --json: %s", r.stdout)
	}
	for _, d := range listing.Devices {
		if strings.HasPrefix(d.ID, stubPhoneID) {
			return d
		}
	}
	return daemon.DeviceInfo{}
}

func (e *stubTarget) write(file, content string) {
	e.t.Helper()
	if err := os.WriteFile(filepath.Join(e.phone, file), []byte(content), 0o600); err != nil {
		e.t.Fatal(err)
	}
}

// lines is how many lines the stub wrote to file.
func (e *stubTarget) lines(file string) int {
	data, _ := os.ReadFile(filepath.Join(e.phone, file))
	return strings.Count(string(data), "\n")
}

// comesBack has the phone return 6 s after its next reboot.
func (e *stubTarget) comesBack() {
	before := e.lines("reboots")
	done := make(chan struct{})
	go func() {
		defer close(done)
		for deadline := time.Now().Add(time.Minute); e.lines("reboots") == before && time.Now().Before(deadline); {
			time.Sleep(50 * time.Millisecond)
		}
		time.Sleep(6 * time.Second)
		_ = os.Remove(filepath.Join(e.phone, "state"))
		_ = os.Remove(filepath.Join(e.phone, "booting"))
	}()
	e.t.Cleanup(func() { <-done })
}

// listings runs the phone's restart by args and returns the engine's device
// listings (adb devices -l) in the 20 s from its start.
func (e *stubTarget) listings(args ...string) (binResult, int) {
	e.t.Helper()
	e.comesBack()
	before, began := e.lines("lists"), time.Now()
	r := e.run(nil, "", append([]string{"devices", "restart", stubPhoneID, "--target", "t"}, args...)...)
	time.Sleep(time.Until(began.Add(20 * time.Second)))
	return r, e.lines("lists") - before
}

func TestE2E_DevicesRestart(t *testing.T) {
	e := newStubTarget(t, false)
	e.ok("lease", "--target", "t", "--device", stubPhoneID, "--no-attach")
	before := proxyLeases(t, e.url, "e2e-key")

	r, waited := e.listings()
	want := "Restarting STUB-1\nsent: it took the restart command\nleft: it is restarting\nreturned: it is back\nprepared\nSTUB-1 is ready again\n"
	if r.code != 0 || r.stdout != want {
		t.Errorf("exit %d, %q", r.code, r.stdout)
	}
	if after := proxyLeases(t, e.url, "e2e-key"); len(before) != 1 || len(after) != 1 || after[0].ID != before[0].ID || after[0].ExpiresAt != before[0].ExpiresAt {
		t.Errorf("the lease %+v, was %+v", after, before)
	}

	e.comesBack()
	r = e.run(nil, "", "devices", "restart", stubPhoneID, "--target", "t", "--json")
	var out daemon.RestartResult
	if err := json.Unmarshal([]byte(r.stdout), &out); err != nil || r.code != 0 || !out.OK || out.Restart.Outcome != daemon.RestartOK || len(out.Restart.Seen) != 4 {
		t.Errorf("--json: exit %d, %v, %+v", r.code, err, out)
	}

	r, alone := e.listings("--no-wait")
	if r.code != 0 || r.stdout != "Restarting STUB-1\n" {
		t.Errorf("--no-wait: exit %d, %q", r.code, r.stdout)
	}
	// The engine's own look once a minute may fall into either.
	t.Logf("$ grep -c list lists\n%d in the 20 s of a restart waited for, %d in those of one left alone", waited, alone)
	if waited > alone+1 {
		t.Errorf("the wait had the engine list its devices %d times, %d without it", waited, alone)
	}

	e.comesBack()
	e.ok("devices", "restart", stubPhoneID, "--target", "t", "--no-wait")
	if r = e.ok("devices", "--target", "t"); !strings.Contains(r.stdout, "preparing (restart)") {
		t.Errorf("PREP while it restarts: %s", r.stdout)
	}
}

func TestE2E_DevicesRestartPasscode(t *testing.T) {
	e := newStubTarget(t, true, daemon.PermTestDevicesManage)
	r := e.run(nil, "", "devices", "restart", stubPhoneID, "--target", "t")
	if r.code != 2 || r.stdout != "" || !strings.Contains(r.stderr, "has a passcode; after a restart somebody must enter it on the phone") || e.lines("reboots") != 0 {
		t.Errorf("with a passcode: exit %d, %q %q, %d reboots", r.code, r.stdout, r.stderr, e.lines("reboots"))
	}
	e.comesBack()
	r = e.run(nil, "", "devices", "restart", stubPhoneID, "--target", "t", "--allow-passcode")
	if r.code != 1 || strings.Contains(r.stdout, "ready again") ||
		!strings.Contains(r.stderr, "the restart of STUB-1 ended unsure: waits for its first unlock; enter the passcode on the phone") {
		t.Errorf("locked: exit %d, %q %q", r.code, r.stdout, r.stderr)
	}
	if r = e.ok("devices", "--target", "t"); !strings.Contains(r.stdout, "failed (needs a hand)") {
		t.Errorf("PREP while it is locked: %s", r.stdout)
	}
}
