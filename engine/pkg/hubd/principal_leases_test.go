package hubd

import (
	"bytes"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
	"github.com/devicelab-dev/maestro-runner/pkg/logger"
)

// testPrincipal accepts "p|<sub>|<perm>,<perm>…", with "|<holder id>" after
// it for a request under a holder session, signed for any node, as
// masond's signed X-Mason-Principal would name that caller.
func testPrincipal(_ []byte, node, header string, now time.Time) (*daemon.Principal, error) {
	parts := strings.Split(header, "|")
	if len(parts) != 3 && len(parts) != 4 || parts[0] != "p" {
		return nil, errors.New("the signature does not match")
	}
	perms := []string{}
	if parts[2] != "" {
		perms = strings.Split(parts[2], ",")
	}
	p := &daemon.Principal{Sub: parts[1], Role: "developer", Perms: perms, Node: node, IssuedAt: now.Unix(), Expires: now.Unix() + 60}
	if len(parts) == 4 {
		p.HolderID = parts[3]
	}
	return p, nil
}

const (
	permsUse    = daemon.PermTestDevicesRead + "," + daemon.PermTestDevicesLease
	permsManage = daemon.PermTestDevicesRead + "," + daemon.PermTestDevicesManage
)

// frontHubEnv is a hubEnv whose front socket names its callers.
func frontHubEnv(t *testing.T) *hubEnv {
	t.Helper()
	return newHubEnv(t, daemon.Config{PrincipalKey: []byte("k"), VerifyPrincipal: testPrincipal})
}

// signed is the front socket with every request from sub holding perms.
func (e *hubEnv) signed(sub, perms string) http.Handler {
	h := e.s.FrontHandler()
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		r.Header.Set(daemon.HeaderPrincipal, "p|"+sub+"|"+perms)
		h.ServeHTTP(w, r)
	})
}

// front is a client of the front socket as sub with perms.
func (e *hubEnv) front(sub, perms string) *daemon.Client {
	e.t.Helper()
	hs := httptest.NewServer(e.signed(sub, perms))
	e.t.Cleanup(hs.Close)
	return daemon.NewHTTPClient(hs.URL, "", nil)
}

func wantHeldBy(t *testing.T, err error, lease, holder string) {
	t.Helper()
	de := wantErrCode(t, err, daemon.CodeForbidden)
	if want := "lease " + lease + " is held by " + holder; de.Message != want {
		t.Fatalf("message %q, want %q", de.Message, want)
	}
}

func TestFrontLeaseHolderIsThePrincipal(t *testing.T) {
	env := frontHubEnv(t)
	ctx := t.Context()
	k7 := env.front("key:7", permsUse)
	// The request's holder text is the label; the principal holds it.
	res, err := k7.AcquireLease(ctx, daemon.LeaseRequest{Device: "mock-1", Holder: "ci run 42", Description: "nightly"})
	if err != nil {
		t.Fatal(err)
	}
	l := res.Lease
	if l.Holder != "key:7" || l.Label != "ci run 42" || l.Description != "nightly" {
		t.Fatalf("lease %+v", l)
	}
	if res.Device == nil || res.Device.Lease == nil || res.Device.Lease.Holder != "key:7" || res.Device.Lease.Label != "ci run 42" {
		t.Fatalf("device %+v", res.Device)
	}
	leases, err := k7.Leases(ctx)
	if err != nil || len(leases) != 1 || leases[0].Holder != "key:7" || leases[0].Label != "ci run 42" {
		t.Fatalf("listing %+v %v", leases, err)
	}
	// The journal holds the label.
	if f := stateOnDisk(t, env.s.Server); len(f.Leases) != 1 || f.Leases[0].Holder != "key:7" || f.Leases[0].Label != "ci run 42" {
		t.Fatalf("journal %+v", f.Leases)
	}
	if _, err := k7.ReleaseLease(ctx, l.ID); err != nil {
		t.Fatal(err)
	}
	// No holder text: no label. Another principal's name as text is only a label.
	for text, want := range map[string]string{
		"":                                 "",
		"key:8":                            "key:8",
		"\x01 " + strings.Repeat("é", 300): strings.Repeat("é", 64),
		" a\tb\nc ":                        "abc",
	} {
		res, err := k7.AcquireLease(ctx, daemon.LeaseRequest{Device: "mock-1", Holder: text})
		if err != nil {
			t.Fatal(err)
		}
		if res.Lease.Holder != "key:7" || res.Lease.Label != want {
			t.Fatalf("holder text %q: %+v", text, res.Lease)
		}
		if _, err := k7.ReleaseLease(ctx, res.Lease.ID); err != nil {
			t.Fatal(err)
		}
	}
	// A unix and a TCP caller keep today's holder, with no label.
	for name, c := range map[string]struct {
		client     *daemon.Client
		text, want string
	}{
		"unix named":   {env.local, "A", "A"},
		"unix unnamed": {env.local, "", "unix socket"},
		"tcp named":    {env.remote, "lab", "lab"},
	} {
		res, err := c.client.AcquireLease(ctx, daemon.LeaseRequest{Device: "mock-2", Holder: c.text})
		if err != nil {
			t.Fatal(err)
		}
		if res.Lease.Holder != c.want || res.Lease.Label != "" {
			t.Fatalf("%s: %+v", name, res.Lease)
		}
		if _, err := c.client.ReleaseLease(ctx, res.Lease.ID); err != nil {
			t.Fatal(err)
		}
	}
}

func TestFrontReservationHolderAndLabelSurviveARestart(t *testing.T) {
	env := frontHubEnv(t)
	ctx := t.Context()
	k7 := env.front("key:7", permsUse)
	r, err := k7.Reserve(ctx, daemon.ReservationRequest{Device: "mock-2", Holder: "e3 run", StartAt: env.at(time.Minute), ClientTime: env.at(0)})
	if err != nil {
		t.Fatal(err)
	}
	if r.Lease.Holder != "key:7" || r.Lease.Label != "e3 run" {
		t.Fatalf("reservation %+v", r.Lease)
	}
	devs, err := k7.Devices(ctx, "mock")
	if err != nil {
		t.Fatal(err)
	}
	for _, d := range devs {
		if d.ID == "mock-2" && (len(d.Reservations) != 1 || d.Reservations[0].Holder != "key:7" || d.Reservations[0].Label != "e3 run") {
			t.Fatalf("reservations %+v", d.Reservations)
		}
	}
	unlabelled := env.mustReserve(env.local, daemon.ReservationRequest{Device: "mock-1", StartAt: env.at(2 * time.Minute), Holder: "B"})
	env.s.Server.Server.Shutdown("stop")
	<-env.s.Done()
	saved := stateOnDisk(t, env.s.Server)
	// The unix caller's record is as a journal written before labels: it
	// has no label field.
	for _, rec := range saved.Leases {
		raw, err := json.Marshal(rec)
		if err != nil {
			t.Fatal(err)
		}
		if want := rec.ID == r.Lease.ID; bytes.Contains(raw, []byte(`"label":"e3 run"`)) != want || bytes.Contains(raw, []byte(`"label"`)) != want {
			t.Fatalf("journal record %s", raw)
		}
	}
	env = frontHubEnv(t)
	loadRestartState(t, env, saved)
	leases, err := env.local.Leases(ctx)
	if err != nil || len(leases) != 2 {
		t.Fatalf("%+v %v", leases, err)
	}
	for _, l := range leases {
		switch l.ID {
		case r.Lease.ID:
			if l.Holder != "key:7" || l.Label != "e3 run" {
				t.Fatalf("restored %+v", l)
			}
		case unlabelled.ID:
			if l.Holder != "B" || l.Label != "" {
				t.Fatalf("restored %+v", l)
			}
		default:
			t.Fatalf("unknown %+v", l)
		}
	}
	// The restarted hub keeps the principal's ownership.
	wantHeldBy(t, errOnly(env.front("key:8", permsUse).ReleaseLease(ctx, r.Lease.ID)), r.Lease.ID, "key:7")
	if _, err := env.front("key:7", permsUse).ReleaseLease(ctx, r.Lease.ID); err != nil {
		t.Fatal(err)
	}
}

// errOnly drops a result.
func errOnly[T any](_ T, err error) error { return err }

func TestFrontLeaseOwnership(t *testing.T) {
	env := frontHubEnv(t)
	ctx := t.Context()
	logPath := filepath.Join(t.TempDir(), "engine.log")
	if err := logger.Init(logPath); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(logger.Close)
	k7, k8, k9 := env.front("key:7", permsUse), env.front("key:8", permsUse), env.front("key:9", permsManage)
	lease := env.lease(k7, daemon.LeaseRequest{Device: "mock-1", Holder: "mine", Attach: &daemon.AttachConfig{Platform: "mock"}}).Lease
	k7.SetLease("mock-1", lease.ID)
	if _, err := k7.Command(ctx, "mock-1", "tapOn", "X", true); err != nil {
		t.Fatal(err)
	}
	// Another principal cannot renew, release or use it, even with its id.
	k8.SetLease("mock-1", lease.ID)
	wantHeldBy(t, errOnly(k8.RenewLease(ctx, lease.ID, 60)), lease.ID, "key:7")
	wantHeldBy(t, errOnly(k8.ReleaseLease(ctx, lease.ID)), lease.ID, "key:7")
	wantHeldBy(t, errOnly(k8.Command(ctx, "mock-1", "tapOn", "X", true)), lease.ID, "key:7")
	wantHeldBy(t, errOnly(k8.Screenshot(ctx, "mock-1")), lease.ID, "key:7")
	wantHeldBy(t, errOnly(k8.Attach(ctx, "mock-1", daemon.AttachConfig{Platform: "mock"})), lease.ID, "key:7")
	// It still sees it: reads are open to every principal.
	if l, err := k8.Lease(ctx, lease.ID); err != nil || l.Lease.Holder != "key:7" {
		t.Fatalf("read: %+v %v", l, err)
	}
	// testDevices.manage ends it, and does nothing else with it.
	k9.SetLease("mock-1", lease.ID)
	wantHeldBy(t, errOnly(k9.RenewLease(ctx, lease.ID, 60)), lease.ID, "key:7")
	wantHeldBy(t, errOnly(k9.Command(ctx, "mock-1", "tapOn", "X", true)), lease.ID, "key:7")
	if _, err := k9.ReleaseLease(ctx, lease.ID); err != nil {
		t.Fatal(err)
	}
	wantErrCode(t, errOnly(k7.Command(ctx, "mock-1", "tapOn", "X", true)), daemon.CodeLeaseExpired)
	// A reservation: only its holder claims it; manage cancels it.
	r := env.mustReserve(k7, daemon.ReservationRequest{Device: "mock-2", StartAt: env.at(time.Minute), Holder: "later"})
	env.clock.advance(time.Minute)
	env.sweep()
	k8.SetLease("mock-2", r.ID)
	wantHeldBy(t, errOnly(k8.Attach(ctx, "mock-2", daemon.AttachConfig{Platform: "mock"})), r.ID, "key:7")
	k7.SetLease("mock-2", r.ID)
	if _, err := k7.Attach(ctx, "mock-2", daemon.AttachConfig{Platform: "mock"}); err != nil {
		t.Fatal(err)
	}
	if _, err := k7.ReleaseLease(ctx, r.ID); err != nil {
		t.Fatal(err)
	}
	pending := env.mustReserve(k7, daemon.ReservationRequest{Device: "mock-2", StartAt: env.at(time.Minute), Holder: "later"})
	wantHeldBy(t, errOnly(k8.ReleaseLease(ctx, pending.ID)), pending.ID, "key:7")
	if _, err := k9.ReleaseLease(ctx, pending.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := k7.Lease(ctx, pending.ID); err == nil {
		t.Fatal("the cancelled reservation is still there")
	}
	logger.Close()
	log, err := os.ReadFile(logPath)
	if err != nil {
		t.Fatal(err)
	}
	for _, id := range []string{lease.ID, pending.ID} {
		if want := "lease " + id + ": released by key:9 (testDevices.manage) for key:7"; !strings.Contains(string(log), want) {
			t.Fatalf("log lacks %q:\n%s", want, log)
		}
	}
	// A TCP caller's lease keeps its id as the capability.
	tcp := env.lease(env.remote, daemon.LeaseRequest{Device: "mock-1", Holder: "lab"}).Lease
	if _, err := k8.RenewLease(ctx, tcp.ID, 60); err != nil {
		t.Fatalf("renew a TCP caller's lease: %v", err)
	}
	if _, err := k8.ReleaseLease(ctx, tcp.ID); err != nil {
		t.Fatal(err)
	}
}

// acquire posts a lease for device with a request id over h.
func acquire(t *testing.T, h http.Handler, id, device string) (int, http.Header, daemon.LeaseResult, string) {
	t.Helper()
	body := `{"device":"` + device + `","holder":"retry"}`
	req := httptest.NewRequest(http.MethodPost, "/v1/leases", strings.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set(daemon.HeaderRequestID, id)
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	var res daemon.LeaseResult
	_ = json.Unmarshal(rec.Body.Bytes(), &res)
	var env struct {
		Error struct {
			Code, Message string
		} `json:"error"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &env)
	return rec.Code, rec.Header(), res, env.Error.Code + " " + env.Error.Message
}

func TestFrontRequestIDsArePerPrincipal(t *testing.T) {
	env := frontHubEnv(t)
	k7, k8 := env.signed("key:7", permsUse), env.signed("key:8", permsUse)
	code, h, first, _ := acquire(t, k7, "same", "mock-1")
	if code != 200 || first.Lease.Holder != "key:7" || h.Get(daemon.HeaderReplayed) != "" {
		t.Fatalf("first: %d %+v", code, first)
	}
	// key:8's same id is its own request: the device is in use, never key:7's lease.
	code, h, other, msg := acquire(t, k8, "same", "mock-1")
	if code == 200 || other.Lease.ID != "" || h.Get(daemon.HeaderReplayed) != "" || !strings.HasPrefix(msg, string(daemon.CodeDeviceInUse)) || !strings.Contains(msg, "key:7") {
		t.Fatalf("other: %d %q %+v", code, msg, other)
	}
	// key:7's retry replays its own lease.
	code, h, again, _ := acquire(t, k7, "same", "mock-1")
	if code != 200 || again.Lease.ID != first.Lease.ID || h.Get(daemon.HeaderReplayed) != "true" {
		t.Fatalf("again: %d %v %+v", code, h, again)
	}
	// key:9 leases another device under the same id: a new lease.
	code, _, second, _ := acquire(t, env.signed("key:9", permsUse), "same", "mock-2")
	if code != 200 || second.Lease.Holder != "key:9" || second.Lease.ID == first.Lease.ID {
		t.Fatalf("second: %d %+v", code, second)
	}
	// The replays are keyed by principal; a unix caller's id is its own.
	if code, _, _, _ := acquire(t, env.s.Handler(), "same", "SIM-UP"); code != 200 {
		t.Fatalf("unix: %d", code)
	}
	env.s.leases.mu.Lock()
	keys := map[string]bool{}
	for k := range env.s.leases.replays {
		keys[k] = true
	}
	env.s.leases.mu.Unlock()
	if len(keys) != 3 || !keys["key:7/same"] || !keys["key:9/same"] || !keys["same"] {
		t.Fatalf("replay keys %v", keys)
	}
}
