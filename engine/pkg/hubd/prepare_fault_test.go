package hubd

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
)

// injectedReason is the one line a listing shows for an injected fault.
const injectedReason = "Unable to find a destination matching the provided destination specifier (injected test fault)"

// faultCall sends method to /v1/devices/<id>/prepare/fault on c's daemon,
// with body when it is not empty, and decodes the answer.
func faultCall(t *testing.T, c *daemon.Client, method, id, body string) (int, *daemon.Error, map[string]any) {
	t.Helper()
	req, _ := http.NewRequest(method, c.BaseURL()+"/v1/devices/"+id+"/prepare/fault", strings.NewReader(body))
	req.Header.Set("Authorization", "Bearer t")
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	var out map[string]any
	_ = json.NewDecoder(res.Body).Decode(&out)
	if eb, ok := out["error"].(map[string]any); ok {
		msg, _ := eb["message"].(string)
		code, _ := eb["code"].(string)
		return res.StatusCode, &daemon.Error{ErrorBody: daemon.ErrorBody{Code: daemon.Code(code), Message: msg}}, out
	}
	return res.StatusCode, nil, out
}

// faultsLeft is how many faults the preparer holds for id.
func (e *prepEnv) faultsLeft(id string) int {
	e.s.prep.mu.Lock()
	defer e.s.prep.mu.Unlock()
	return e.s.prep.faults[id]
}

// arm arms n faults on id through the admin socket.
func (e *prepEnv) arm(id string, n int) {
	e.t.Helper()
	code, de, out := faultCall(e.t, e.local, http.MethodPost, id, `{"count": `+itoa(n)+`}`)
	if code != http.StatusOK || de != nil || out["ok"] != true || out["device"] != id || out["faults"] != float64(n) {
		e.t.Fatalf("arm %d on %s: %d %v %v", n, id, code, de, out)
	}
	e.t.Logf("POST /v1/devices/%s/prepare/fault {\"count\": %d}: %d %v", id, n, code, out)
}

func itoa(n int) string {
	b, _ := json.Marshal(n)
	return string(b)
}

// prepareOnce prepares IPHONE-1 again on the admin socket and waits for it
// to settle; it answers the record as listed.
func (e *prepEnv) prepareOnce() daemon.DeviceInfo {
	e.t.Helper()
	if code, de, _ := postPrepare(e.t, e.local, "IPHONE-1"); code != http.StatusOK {
		e.t.Fatalf("prepare: %d %v", code, de)
	}
	e.settled()
	return e.device("IPHONE-1")
}

// readyIPhone is a prepEnv whose iPhone was prepared and nothing runs.
func readyIPhone(t *testing.T, mutate ...func(*daemon.Config)) *prepEnv {
	env := newPrepEnv(t, mutate...)
	env.waitPrep("IPHONE-1", isState(daemon.PrepReady))
	env.waitPrep("PIXEL-1", isState(daemon.PrepReady))
	env.settled()
	return env
}

func TestPrepareFault_TwoFaultsThenTheRealSession(t *testing.T) {
	env := readyIPhone(t)
	env.arm("IPHONE-1", 2)
	sessions := env.sessions.Load()
	for i := 1; i <= 2; i++ {
		d := env.prepareOnce()
		if d.Prep == nil || d.Prep.State != daemon.PrepFailed || d.Prep.Step != daemon.PrepStepWDA || d.Prep.Reason != injectedReason ||
			d.Prep.RetryAt != env.at(5*time.Minute) || d.Address != nil || d.Available {
			t.Fatalf("preparation %d: %+v %+v", i, d.Prep, d.Address)
		}
		if env.sessions.Load() != sessions {
			t.Fatalf("preparation %d started a maintenance session", i)
		}
		if r, _ := env.recOf("IPHONE-1"); !r.destination || !r.failedAt.Equal(env.clock.now()) {
			t.Fatalf("preparation %d is not recorded as a destination failure: %+v", i, r)
		}
		if left := env.faultsLeft("IPHONE-1"); left != 2-i {
			t.Fatalf("after preparation %d: %d faults left", i, left)
		}
		env.logPrep("injected fault "+itoa(i), "IPHONE-1")
	}
	env.wantRefused("IPHONE-1", "device IPHONE-1 is not ready (no lease holds it): "+injectedReason)
	if saved := env.savedPreps()["IPHONE-1"]; saved.State != daemon.PrepFailed || saved.Reason != injectedReason {
		t.Fatalf("saved %+v", saved)
	}
	d := env.prepareOnce()
	if env.sessions.Load() != sessions+1 {
		t.Fatal("the third preparation did not run the maintenance session")
	}
	if d.Prep.State != daemon.PrepReady || d.Address == nil || d.Address.IPv4 != iphoneIP {
		t.Fatalf("third preparation %+v %+v", d.Prep, d.Address)
	}
	env.logPrep("third preparation, no fault left", "IPHONE-1")
}

func TestPrepareFault_DeleteClearsTheRest(t *testing.T) {
	env := readyIPhone(t)
	env.arm("IPHONE-1", 3)
	sessions := env.sessions.Load()
	if d := env.prepareOnce(); d.Prep.Reason != injectedReason || env.faultsLeft("IPHONE-1") != 2 {
		t.Fatalf("first: %+v, %d left", d.Prep, env.faultsLeft("IPHONE-1"))
	}
	code, de, out := faultCall(t, env.local, http.MethodDelete, "IPHONE-1", "")
	if code != http.StatusOK || de != nil || out["ok"] != true || out["device"] != "IPHONE-1" || out["faults"] != float64(0) {
		t.Fatalf("delete: %d %v %v", code, de, out)
	}
	t.Logf("DELETE /v1/devices/IPHONE-1/prepare/fault: %d %v", code, out)
	if env.faultsLeft("IPHONE-1") != 0 {
		t.Fatal("faults left after DELETE")
	}
	if d := env.prepareOnce(); d.Prep.State != daemon.PrepReady || env.sessions.Load() != sessions+1 {
		t.Fatalf("after DELETE: %+v, %d sessions", d.Prep, env.sessions.Load()-sessions)
	}
	// Clearing nothing is fine too.
	if code, de, _ := faultCall(t, env.local, http.MethodDelete, "IPHONE-1", ""); code != http.StatusOK {
		t.Fatalf("delete again: %d %v", code, de)
	}
	// Arming again replaces the count.
	env.arm("IPHONE-1", 5)
	env.arm("IPHONE-1", 1)
	if env.faultsLeft("IPHONE-1") != 1 {
		t.Fatalf("re-armed: %d", env.faultsLeft("IPHONE-1"))
	}
}

func TestPrepareFault_Refusals(t *testing.T) {
	env := readyIPhone(t)
	// An iPhone plugged in but not shared.
	env.mu.Lock()
	env.phones = append(env.phones, daemon.DeviceInfo{ID: "IPHONE-2", Platform: "ios", Kind: "device", State: "connected", Ready: true})
	env.mu.Unlock()
	env.device("IPHONE-2")
	front := env.front("admin", permsManage)
	for _, method := range []string{http.MethodPost, http.MethodDelete} {
		if code, de, _ := faultCall(t, front, method, "IPHONE-1", `{"count": 1}`); code != http.StatusForbidden || de.Code != daemon.CodeForbidden {
			t.Fatalf("%s front: %d %v", method, code, de)
		}
		for _, id := range []string{"PIXEL-1", "SIM-UP", "IPHONE-2"} {
			code, de, _ := faultCall(t, env.local, method, id, `{"count": 1}`)
			want := "is not a shared physical iPhone"
			if method == http.MethodDelete {
				want = "is not a shared Apple device"
			}
			if code != http.StatusBadRequest || de.Code != daemon.CodeUsage || !strings.Contains(de.Message, want) {
				t.Fatalf("%s %s: %d %v", method, id, code, de)
			}
		}
		if code, de, _ := faultCall(t, env.local, method, "NOPE", `{"count": 1}`); code != http.StatusNotFound || de.Code != daemon.CodeDeviceNotFound {
			t.Fatalf("%s unknown: %d %v", method, code, de)
		}
	}
	t.Log("front socket: 403 on POST and DELETE; Android, simulator, unshared iPhone: 400; unknown: 404")
	for _, body := range []string{`{"count": 0}`, `{"count": 11}`, `{"count": -1}`, ``, `{"count": "two"}`} {
		if code, de, _ := faultCall(t, env.local, http.MethodPost, "IPHONE-1", body); code != http.StatusBadRequest || de.Code != daemon.CodeUsage {
			t.Fatalf("body %q: %d %v", body, code, de)
		}
	}
	env.arm("IPHONE-1", 10)
	if env.faultsLeft("IPHONE-1") != 10 || env.faultsLeft("PIXEL-1") != 0 || env.faultsLeft("IPHONE-2") != 0 {
		t.Fatal("a refused call armed a fault")
	}
}

func TestPrepareFault_NoRouteWithoutPreparation(t *testing.T) {
	env := newPrepEnv(t, func(c *daemon.Config) { c.PrepareDevices = false })
	for _, method := range []string{http.MethodPost, http.MethodDelete} {
		code, de, _ := faultCall(t, env.local, method, "IPHONE-1", `{"count": 1}`)
		if code != http.StatusNotFound || de == nil || de.Message != daemon.NoRouteMessage(method, "/v1/devices/IPHONE-1/prepare/fault") {
			t.Fatalf("%s without PrepareDevices: %d %v", method, code, de)
		}
	}
}

func TestPrepareFault_RestartClearsFaults(t *testing.T) {
	env := readyIPhone(t)
	env.arm("IPHONE-1", 4)
	p := newPreparer(env.s.Server)
	defer p.stop()
	if left, ok := p.takeFault("IPHONE-1"); ok || left != 0 || len(p.faults) != 0 {
		t.Fatalf("a new preparer has faults: %v %d %v", ok, left, p.faults)
	}
}

// A wake and a stale-address read are reads under a probe hold: neither
// spends a fault, and each runs the real session.
func TestPrepareFault_WakeAndProbeReadSpendNone(t *testing.T) {
	env := readyIPhone(t)
	env.arm("IPHONE-1", 1)
	sessions := env.sessions.Load()
	// At 29 minutes the idle tick wakes the iPhone.
	env.clock.advance(29 * time.Minute)
	env.s.prep.tick()
	env.settled()
	if env.sessions.Load() != sessions+1 || env.faultsLeft("IPHONE-1") != 1 {
		t.Fatalf("wake: %d sessions, %d faults left", env.sessions.Load()-sessions, env.faultsLeft("IPHONE-1"))
	}
	// At 30 its address is due: the tick reads it under a probe hold.
	env.clock.advance(time.Minute)
	env.s.prep.tick()
	env.settled()
	if env.sessions.Load() != sessions+2 || env.faultsLeft("IPHONE-1") != 1 {
		t.Fatalf("probe read: %d sessions, %d faults left", env.sessions.Load()-sessions, env.faultsLeft("IPHONE-1"))
	}
	if d := env.device("IPHONE-1"); d.Prep.State != daemon.PrepReady || d.Address == nil || d.Address.ReadAt != env.at(0) {
		t.Fatalf("after the probe read %+v %+v", d.Prep, d.Address)
	}
	t.Logf("wake and stale-address read: %d maintenance sessions, fault still armed", env.sessions.Load()-sessions)
	// read itself: a probe spends none, a preparation spends it.
	if res := env.s.prep.read(context.Background(), "IPHONE-1", "ios", true, func() {}, func(readResult) {}); res.wdaErr != nil || env.faultsLeft("IPHONE-1") != 1 {
		t.Fatalf("probe read: %v, %d left", res.wdaErr, env.faultsLeft("IPHONE-1"))
	}
	if res := env.s.prep.read(context.Background(), "IPHONE-1", "ios", false, func() {}, func(readResult) {}); res.wdaErr == nil || res.wdaErr.Error() != injectedDestinationFault || env.faultsLeft("IPHONE-1") != 0 {
		t.Fatalf("preparation: %v, %d left", res.wdaErr, env.faultsLeft("IPHONE-1"))
	}
}

// The fault route does not shadow /prepare: each reaches its own handler.
func TestPrepareFault_PrepareRouteStillPrepares(t *testing.T) {
	env := readyIPhone(t)
	sessions := env.sessions.Load()
	code, de, d := postPrepare(t, env.local, "IPHONE-1")
	if code != http.StatusOK || de != nil || d.ID != "IPHONE-1" || d.Prep == nil {
		t.Fatalf("prepare: %d %v %+v", code, de, d)
	}
	env.settled()
	if env.sessions.Load() != sessions+1 {
		t.Fatal("prepare ran no preparation")
	}
	t.Logf("POST /v1/devices/IPHONE-1/prepare: %d, preparation started (%s)", code, d.Prep.State)
	code, de, out := faultCall(t, env.local, http.MethodPost, "IPHONE-1", `{"count": 1}`)
	if code != http.StatusOK || de != nil || out["faults"] != float64(1) || out["device"] != "IPHONE-1" {
		t.Fatalf("fault: %d %v %v", code, de, out)
	}
	env.settled()
	if env.sessions.Load() != sessions+1 || env.faultsLeft("IPHONE-1") != 1 {
		t.Fatal("the fault route prepared the phone")
	}
	t.Logf("POST /v1/devices/IPHONE-1/prepare/fault: %d %v", code, out)
}

// {"count": 2, "attach": true} on a shared Apple TV arms its next two
// attaches: each fails with the injected destination failure, with no
// driver started, and the third runs the (fake) driver. DELETE clears
// both counts. A preparation fault on a TV, and an attach fault on an
// Android phone, are 400; the front socket is 403.
func TestPrepareFault_AttachFaults(t *testing.T) {
	env, _, _ := newWedgeEnv(t)
	ctx := context.Background()
	code, de, out := faultCall(t, env.local, http.MethodPost, "TV-1", `{"count": 2, "attach": true}`)
	if code != http.StatusOK || de != nil || out["ok"] != true || out["device"] != "TV-1" || out["attachFaults"] != float64(2) || out["faults"] != float64(0) {
		t.Fatalf("arm: %d %v %v", code, de, out)
	}
	t.Logf("POST /v1/devices/TV-1/prepare/fault {\"count\": 2, \"attach\": true}: %d %v", code, out)
	l := env.lease(env.local, daemon.LeaseRequest{Device: "TV-1", TTLSec: 600})
	var started int
	env.mu.Lock()
	env.onAttach = func() { started++ }
	env.mu.Unlock()
	for i := 1; i <= 2; i++ {
		// The first marks TV-1; the lease taken before still attaches.
		_, err := env.local.Attach(ctx, "TV-1", *attachCfg)
		de := wantErrCode(t, err, daemon.CodeDeviceError)
		if want := "attach TV-1: WDA failed to start: xcodebuild: error: " + injectedAttachReason; de.Message != want {
			t.Fatalf("attach %d: %q", i, de.Message)
		}
		t.Logf("attach %d: %d %s", i, daemon.CodeDeviceError.HTTPStatus(), de.Message)
	}
	if _, err := env.local.Attach(ctx, "TV-1", *attachCfg); err != nil {
		t.Fatalf("third attach: %v", err)
	}
	env.mu.Lock()
	n := started
	env.mu.Unlock()
	if n != 1 {
		t.Fatalf("%d driver starts", n)
	}
	if _, err := env.local.ReleaseLease(ctx, l.Lease.ID); err != nil {
		t.Fatal(err)
	}
	env.tornDown()
	// DELETE clears both, on an iPhone too.
	faultCall(t, env.local, http.MethodPost, "IPHONE-1", `{"count": 3}`)
	faultCall(t, env.local, http.MethodPost, "IPHONE-1", `{"count": 4, "attach": true}`)
	code, de, out = faultCall(t, env.local, http.MethodDelete, "IPHONE-1", "")
	if code != http.StatusOK || de != nil || out["faults"] != float64(0) || out["attachFaults"] != float64(0) {
		t.Fatalf("delete: %d %v %v", code, de, out)
	}
	if f, a := env.s.prep.faultCounts("IPHONE-1"); f != 0 || a != 0 {
		t.Fatalf("after DELETE: %d %d", f, a)
	}
	env.armAttach("TV-1", 1)
	if code, _, out := faultCall(t, env.local, http.MethodDelete, "TV-1", ""); code != http.StatusOK || out["attachFaults"] != float64(0) {
		t.Fatalf("delete on the TV: %d %v", code, out)
	}
	// Refusals.
	if code, de, _ := faultCall(t, env.local, http.MethodPost, "TV-1", `{"count": 1}`); code != http.StatusBadRequest || !strings.Contains(de.Message, "is not a shared physical iPhone") {
		t.Fatalf("preparation fault on a TV: %d %v", code, de)
	}
	for _, id := range []string{"PIXEL-1", "SIM-UP", "mock-1"} {
		if code, de, _ := faultCall(t, env.local, http.MethodPost, id, `{"count": 1, "attach": true}`); code != http.StatusBadRequest || !strings.Contains(de.Message, "is not a shared Apple device") {
			t.Fatalf("attach fault on %s: %d %v", id, code, de)
		}
	}
	for _, body := range []string{`{"count": 0, "attach": true}`, `{"count": 11, "attach": true}`} {
		if code, de, _ := faultCall(t, env.local, http.MethodPost, "TV-1", body); code != http.StatusBadRequest || de.Code != daemon.CodeUsage {
			t.Fatalf("body %q: %d %v", body, code, de)
		}
	}
	front := env.front("admin", permsManage)
	if code, de, _ := faultCall(t, front, http.MethodPost, "TV-1", `{"count": 1, "attach": true}`); code != http.StatusForbidden || de.Code != daemon.CodeForbidden {
		t.Fatalf("front: %d %v", code, de)
	}
	if _, a := env.s.prep.faultCounts("TV-1"); a != 0 {
		t.Fatalf("a refused call armed %d", a)
	}
}
