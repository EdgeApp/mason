package hubd

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	goios "github.com/danielpaulus/go-ios/ios"

	"github.com/devicelab-dev/maestro-runner/pkg/audit"
	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
	"github.com/devicelab-dev/maestro-runner/pkg/netshape"
	"github.com/devicelab-dev/maestro-runner/pkg/phonerestart"
	"github.com/devicelab-dev/maestro-runner/pkg/phonestate"
)

// fakeBoot is one phone as its restart goes, each time since its command.
type fakeBoot struct {
	android            bool
	refuses            string        // the command fails so
	leaves, back, done time.Duration // leaves 0: never; back 0: never; done: its boot is complete
	unlocks            time.Duration // -1: never
	noLockState        bool          // an old Android
	lockShellFails     bool
	passcode           string // its CredentialType
	mute               bool   // its shell gives no sign of life
	hangs              chan struct{}
	sent               time.Time // zero: not restarted
	boots              int
}

// fakePhones are the ways to phones of fakeBoots, on a clock that each of the
// runner's waits moves on. A restart stops at each of its pauses until resumed.
type fakePhones struct {
	mu     sync.Mutex
	clock  time.Time
	phones map[string]*fakeBoot
	pauses []*pause
	sent   []string
	codes  []string // the phones whose passcode was asked for
	// reconnects are the phones whose adb connection was made anew; onSent
	// runs as a phone takes a restart, and onAnswer as one is asked for a sign
	// of life.
	reconnects       []string
	onSent, onAnswer func(id string)
}

type pause struct {
	at             time.Duration
	reached, go_on chan struct{}
}

func (f *fakePhones) ways() phonerestart.Ways {
	return phonerestart.Ways{
		Devicectl: func(_ context.Context, _ time.Duration, args ...string) ([]byte, error) {
			return nil, f.command(args[len(args)-1])
		},
		Relay: func(string) error { return errors.New("no relay") },
		USB: func() (goios.DeviceList, error) {
			f.mu.Lock()
			defer f.mu.Unlock()
			var l goios.DeviceList
			for id, b := range f.phones {
				if on, _ := f.state(b); on && !b.android {
					d := goios.DeviceEntry{DeviceID: 1 + b.boots}
					d.Properties.SerialNumber, d.Properties.ConnectionType = id, "USB"
					l.DeviceList = append(l.DeviceList, d)
				}
			}
			return l, nil
		},
		Lockdown: func(udid, key string) (any, error) {
			f.mu.Lock()
			b := f.phones[udid]
			_, up := f.state(b)
			if key == "PasswordProtected" {
				f.codes = append(f.codes, udid)
				hangs := b.hangs
				f.mu.Unlock()
				if hangs != nil {
					<-hangs
					return nil, errors.New("gave up")
				}
				return b.passcode == "PIN", nil
			}
			f.mu.Unlock()
			if !up {
				return nil, errors.New("lockdown does not answer")
			}
			return "26.6", nil
		},
		ADB:   f.adb,
		Now:   func() time.Time { f.mu.Lock(); defer f.mu.Unlock(); return f.clock },
		Sleep: f.sleep,
	}
}

// state is whether b is listed, and whether its boot is complete. Under mu.
func (f *fakePhones) state(b *fakeBoot) (listed, up bool) {
	if b == nil {
		return false, false
	}
	if b.sent.IsZero() || b.leaves == 0 {
		return true, true
	}
	at := f.clock.Sub(b.sent)
	if at < b.leaves {
		return true, true
	}
	return b.back > 0 && at >= b.back, b.back > 0 && at >= max(b.back, b.done)
}

func (f *fakePhones) command(id string) error {
	f.mu.Lock()
	f.sent = append(f.sent, id)
	b := f.phones[id]
	if b.refuses != "" {
		f.mu.Unlock()
		return errors.New(b.refuses)
	}
	b.sent = f.clock
	then := f.onSent
	f.mu.Unlock()
	if then != nil {
		then(id)
	}
	return nil
}

func (f *fakePhones) adb(_ context.Context, args ...string) (string, error) {
	cmd := strings.Join(args, " ")
	if cmd == "devices" {
		f.mu.Lock()
		defer f.mu.Unlock()
		out := "List of devices attached\n"
		for id, b := range f.phones {
			if on, _ := f.state(b); on && b.android {
				out += id + "\tdevice\n"
			}
		}
		return out, nil
	}
	id := args[1]
	switch strings.Join(args[2:], " ") {
	case "reboot":
		return "", f.command(id)
	case "reconnect":
		f.mu.Lock()
		defer f.mu.Unlock()
		f.reconnects = append(f.reconnects, id)
		return "", nil
	case "shell true":
		f.mu.Lock()
		then, mute := f.onAnswer, f.phones[id].mute
		f.mu.Unlock()
		if then != nil {
			then(id)
		}
		if mute {
			return "", errors.New("adb true did not answer in time")
		}
		return "", nil
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	b := f.phones[id]
	on, up := f.state(b)
	if !on {
		return "", fmt.Errorf("device '%s' not found", id)
	}
	booted := !b.sent.IsZero() && b.leaves > 0 && f.clock.Sub(b.sent) >= b.leaves
	switch {
	case strings.Contains(cmd, "boot_id"):
		c, done := "a", "1"
		if booted {
			c = "b"
		}
		if !up {
			done = ""
		}
		return strings.Repeat(c, 8) + "-aaaa-4aaa-8aaa-aaaaaaaaaaaa\n--mason--\n" + done + "\n", nil
	case strings.Contains(cmd, "am get-started-user-state"):
		switch {
		case b.lockShellFails:
			return "", errors.New("closed")
		case b.noLockState:
			return "\n--mason--\n\n", nil
		case booted && (b.unlocks < 0 || f.clock.Sub(b.sent) < b.unlocks):
			return "RUNNING_LOCKED\n--mason--\nfalse\n", nil
		}
		return "RUNNING_UNLOCKED\n--mason--\ntrue\n", nil
	case strings.Contains(cmd, "dumpsys lock_settings"):
		f.codes = append(f.codes, id)
		if b.hangs != nil {
			hangs := b.hangs
			f.mu.Unlock()
			<-hangs
			f.mu.Lock()
			return "", errors.New("gave up")
		}
		return "User State:\n  User 0\n    CredentialType: " + b.passcode + "\n", nil
	}
	return "", fmt.Errorf("unexpected adb %s", cmd)
}

func (f *fakePhones) sleep(ctx context.Context, d time.Duration) error {
	f.mu.Lock()
	f.clock = f.clock.Add(d)
	var stop *pause
	for _, b := range f.phones {
		if len(f.pauses) > 0 && !b.sent.IsZero() && f.clock.Sub(b.sent) >= f.pauses[0].at {
			stop, f.pauses = f.pauses[0], f.pauses[1:]
			break
		}
	}
	f.mu.Unlock()
	if stop != nil {
		close(stop.reached)
		select {
		case <-stop.go_on:
		case <-ctx.Done():
		}
	}
	time.Sleep(time.Microsecond)
	return ctx.Err()
}

func (f *fakePhones) set(id string, change func(*fakeBoot)) {
	f.mu.Lock()
	defer f.mu.Unlock()
	change(f.phones[id])
}

// pauseAt stops a restart's waits once they have come to at after its command.
func (f *fakePhones) pauseAt(at time.Duration) *pause {
	p := &pause{at: at, reached: make(chan struct{}), go_on: make(chan struct{})}
	f.mu.Lock()
	f.pauses = append(f.pauses, p)
	f.mu.Unlock()
	return p
}

func (p *pause) wait(t *testing.T) {
	t.Helper()
	select {
	case <-p.reached:
	case <-time.After(20 * time.Second):
		t.Fatalf("the restart never came to %v", p.at)
	}
}

func (p *pause) resume() { close(p.go_on) }

func (f *fakePhones) asked(id string) int {
	f.mu.Lock()
	defer f.mu.Unlock()
	n := 0
	for _, c := range f.codes {
		if c == id {
			n++
		}
	}
	return n
}

// restartEnv is a prepEnv whose phones restart as fakePhones says: away from 5
// to 30 s, up at 40 s, unlocked at once, and with no passcode on record.
type restartEnv struct {
	*prepEnv
	f    *fakePhones
	sink *captureSink
}

func newRestartEnv(t *testing.T, mutate ...func(*daemon.Config)) *restartEnv {
	t.Helper()
	sink := &captureSink{}
	env := newPrepEnv(t, append(mutate, func(c *daemon.Config) { c.Audit = sink })...)
	return equip(env, sink)
}

// newCDRestartEnv is newCDEnv with phones that restart.
func newCDRestartEnv(t *testing.T) (*restartEnv, *usbFake, *fakeReset) {
	t.Helper()
	sink := &captureSink{}
	env, usb, reset := newCDEnv(t, func(c *daemon.Config) { c.Audit = sink })
	return equip(env, sink), usb, reset
}

func equip(env *prepEnv, sink *captureSink) *restartEnv {
	t := env.t
	t.Helper()
	f := &fakePhones{clock: time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC), phones: map[string]*fakeBoot{}}
	e := &restartEnv{prepEnv: env, f: f, sink: sink}
	env.s.prep.phones = phonerestart.New(f.ways())
	for _, d := range []daemon.DeviceInfo{prepIPhone, prepPixel} {
		f.phones[d.ID] = &fakeBoot{android: d.Platform == "android", leaves: 5 * time.Second, back: 30 * time.Second, done: 40 * time.Second, passcode: "NONE"}
		e.code(d.ID, phonestate.PasscodeNone)
	}
	t.Cleanup(func() {
		env.s.prep.stop()
		env.s.prep.runs.wait(20 * time.Second)
	})
	return e
}

// code puts a reading of id's passcode on record.
func (e *restartEnv) code(id string, code phonestate.Passcode) {
	e.s.restarts.edit(id, func(f *phoneFacts) {
		f.Passcode, f.PasscodeAt, f.UsedSince = code, e.clock.now().UTC().Truncate(time.Second), false
	})
}

// ready lists the phones until both are prepared.
func (e *restartEnv) ready() *restartEnv {
	e.t.Helper()
	e.waitPrep("IPHONE-1", isState(daemon.PrepReady))
	e.waitPrep("PIXEL-1", isState(daemon.PrepReady))
	e.settled()
	return e
}

// unlist takes phone id off the hub's listings, list puts it back as it is now.
func (e *restartEnv) unlist(id string) {
	e.mu.Lock()
	defer e.mu.Unlock()
	e.phones = slices.DeleteFunc(slices.Clone(e.phones), func(d daemon.DeviceInfo) bool { return d.ID == id })
}

func (e *restartEnv) list(d daemon.DeviceInfo) {
	e.unlist(d.ID)
	e.mu.Lock()
	defer e.mu.Unlock()
	e.phones = append(slices.Clone(e.phones), d)
}

// call sends method to /v1/devices/<id>/restart as c, under lease.
func (e *restartEnv) call(c *daemon.Client, method, id, lease, body string, out any) (int, *daemon.Error) {
	e.t.Helper()
	req, _ := http.NewRequest(method, c.BaseURL()+"/v1/devices/"+id+"/restart", strings.NewReader(body))
	req.Header.Set("Authorization", "Bearer t")
	if lease != "" {
		req.Header.Set(daemon.HeaderLease, lease)
	}
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		e.t.Fatal(err)
	}
	defer res.Body.Close()
	var raw json.RawMessage
	_ = json.NewDecoder(res.Body).Decode(&raw)
	var env daemon.Envelope
	_ = json.Unmarshal(raw, &env)
	if env.Error != nil {
		return res.StatusCode, &daemon.Error{ErrorBody: *env.Error}
	}
	if out != nil {
		if err := json.Unmarshal(raw, out); err != nil {
			e.t.Fatalf("%s: %v", raw, err)
		}
	}
	return res.StatusCode, nil
}

// restart restarts id as the admin socket does, which must be taken.
func (e *restartEnv) restart(id string) daemon.RestartStarted {
	e.t.Helper()
	return e.restartAs(e.local, id, "")
}

func (e *restartEnv) restartAs(c *daemon.Client, id, lease string) daemon.RestartStarted {
	e.t.Helper()
	var out daemon.RestartStarted
	if code, de := e.call(c, http.MethodPost, id, lease, `{"allowPasscode": true}`, &out); code != http.StatusOK || !out.OK {
		e.t.Fatalf("restart %s: %d %v", id, code, de)
	}
	return out
}

// refused is a restart that must be refused with code.
func (e *restartEnv) refused(c *daemon.Client, id, lease, body string, code daemon.Code) *daemon.Error {
	e.t.Helper()
	before := len(e.records())
	status, de := e.call(c, http.MethodPost, id, lease, body, nil)
	if de == nil || de.Code != code || status != code.HTTPStatus() {
		e.t.Fatalf("restart %s: %d %v, want %s", id, status, de, code)
	}
	recs := e.records()
	if len(recs) != before+1 {
		e.t.Fatalf("restart %s was refused, and %d records came of it", id, len(recs)-before)
	}
	if r := recs[before]; r.Result != audit.ResultRefused || r.Name != "restartDevice" || r.Kind != audit.KindCommand || r.DeviceID != id+"@hubtest" || r.Error != de.Message {
		e.t.Fatalf("record %+v of %v", r, de)
	}
	return de
}

// records are the restartDevice records.
func (e *restartEnv) records() []audit.Record {
	e.sink.mu.Lock()
	defer e.sink.mu.Unlock()
	var out []audit.Record
	for _, r := range e.sink.recs {
		if r.Name == "restartDevice" {
			out = append(out, r)
		}
	}
	return out
}

func (e *restartEnv) progress(id string) daemon.RestartProgress {
	e.t.Helper()
	var out daemon.RestartResult
	if code, de := e.call(e.local, http.MethodGet, id, "", "", &out); code != http.StatusOK {
		e.t.Fatalf("GET restart %s: %d %v", id, code, de)
	}
	return out.Restart
}

// ended waits for id's restart to end as outcome with seen, and its record.
func (e *restartEnv) ended(id, outcome string, seen ...string) daemon.RestartProgress {
	e.t.Helper()
	var p daemon.RestartProgress
	waitFor(e.t, func() bool { p = e.progress(id); return !p.Running })
	if p.Outcome != outcome || !slices.Equal(p.Seen, seen) {
		e.t.Fatalf("restart of %s ended %+v, want %s %v", id, p, outcome, seen)
	}
	e.settled()
	recs := e.records()
	r := recs[len(recs)-1]
	want := map[string]audit.Result{"ok": audit.ResultOK, "failed": audit.ResultFailed, "unsure": audit.ResultUnsure}[outcome]
	if r.Result != want || r.DeviceID != id+"@hubtest" || outcome != daemon.RestartOK && r.Error != p.Reason {
		e.t.Fatalf("record %+v of %+v", r, p)
	}
	if r.ArgsRedacted["seen"] == nil || r.ArgsRedacted["allowPasscode"] == nil {
		e.t.Fatalf("record's args %v", r.ArgsRedacted)
	}
	return p
}

var (
	allSeen    = []string{"sent", "left", "returned", "prepared"}
	untilBack  = []string{"sent", "left", "returned"}
	wantsOne   = `{"allowPasscode": true}`
	noAllowing = `{}`
)

func wantNeeds(t *testing.T, got *daemon.NeedsHand, message string) {
	t.Helper()
	if message == "" {
		if got != nil {
			t.Fatalf("needs %+v, want nothing", got)
		}
		return
	}
	if got == nil || got.Reason != needsReason(message) || got.Message != message || got.Since == "" {
		t.Fatalf("needs %+v, want %q", got, message)
	}
}

// needsReason is the reason that goes with a NeedsHand message.
func needsReason(message string) string {
	if message == enterPasscode || message == mayAwaitPasscode {
		return daemon.NeedsPasscode
	}
	return daemon.NeedsUnreachable
}

// --- who may, and what the holder keeps

// The holder of a phone's lease restarts it and keeps the lease; its session
// is closed first, and it attaches again.
func TestRestart_HolderKeepsItsLease(t *testing.T) {
	env := newRestartEnv(t).ready()
	ctx := context.Background()
	k7 := env.front("key:7", permsUse)
	l := env.lease(k7, daemon.LeaseRequest{Device: "PIXEL-1", TTLSec: 1200}).Lease
	if _, err := k7.Attach(ctx, "PIXEL-1", daemon.AttachConfig{Platform: "mock"}); err != nil {
		t.Fatal(err)
	}
	away := env.f.pauseAt(10 * time.Second)
	out := env.restartAs(k7, "PIXEL-1", l.ID)
	if out.Restart == nil || !out.Restart.Reattach {
		t.Errorf("no reattach for a closed session: %+v", out.Restart)
	}
	if d := out.Device; d.State != daemon.StateRestarting || d.Ready || d.Available || d.Prep == nil || d.Prep.State != daemon.PrepPreparing || d.Prep.Step != daemon.PrepStepRestart {
		t.Errorf("answered %+v %+v", d, d.Prep)
	}
	if _, ok := env.s.AttachmentLease("PIXEL-1"); ok {
		t.Error("the session is still open")
	}
	away.wait(t)
	if p := env.progress("PIXEL-1"); !p.Running || p.Outcome != "" || !slices.Equal(p.Seen, []string{"sent", "left"}) || p.By != daemon.RestartByPerson {
		t.Errorf("during it: %+v", p)
	}
	// Its commands and attaches are refused, and its lease renewed.
	_, err := k7.Attach(ctx, "PIXEL-1", daemon.AttachConfig{Platform: "mock"})
	wantHeld(t, wantErrCode(t, err, daemon.CodeDeviceInUse), daemon.HeldByRestart, env.at(0))
	if de := env.refused(k7, "PIXEL-1", l.ID, wantsOne, daemon.CodeDeviceInUse); de.Details["heldBy"] != daemon.HeldByRestart {
		t.Errorf("a second restart: %v", de.Details)
	}
	if err := k7.Detach(ctx, "PIXEL-1"); err == nil {
		t.Error("a detach ran during the restart")
	}
	away.resume()
	env.ended("PIXEL-1", daemon.RestartOK, allSeen...)
	leases, err := k7.Leases(ctx)
	if err != nil || len(leases) != 1 || leases[0].ExpiresAt != l.ExpiresAt || leases[0].ID != l.ID {
		t.Errorf("the leases after it: %+v %v, was %+v", leases, err, l)
	}
	if _, err := k7.Attach(ctx, "PIXEL-1", daemon.AttachConfig{Platform: "mock"}); err != nil {
		t.Errorf("attach after it: %v", err)
	}
	recs := env.records()
	if r := recs[len(recs)-1]; r.Principal != "key:7" || r.LeaseID != l.ID+"@hubtest" {
		t.Errorf("record %+v", r)
	}
	if d := env.device("PIXEL-1"); d.Prep.Recovery == nil || d.Prep.Recovery.Restart == nil || d.Prep.Recovery.Restart.Outcome != daemon.RestartOK ||
		d.Prep.Recovery.Restart.Count != 0 || d.Prep.Recovery.Restart.By != daemon.RestartByPerson || !slices.Equal(d.Prep.Recovery.Restart.Seen, allSeen) {
		t.Errorf("listed after it: %+v", d.Prep)
	}
}

func TestRestart_WhoMay(t *testing.T) {
	env := newRestartEnv(t).ready()
	holder, other := env.front("key:7", permsUse), env.front("key:8", permsUse)
	manager, reader := env.front("key:9", permsManage), env.front("key:5", daemon.PermTestDevicesRead)
	env.refused(reader, "PIXEL-1", "", wantsOne, daemon.CodeForbidden)
	env.refused(other, "PIXEL-1", "", wantsOne, daemon.CodeForbidden)

	// A manager, when nobody holds the phone.
	env.restartAs(manager, "PIXEL-1", "")
	env.ended("PIXEL-1", daemon.RestartOK, allSeen...)

	l := env.lease(holder, daemon.LeaseRequest{Device: "PIXEL-1", TTLSec: 1200}).Lease
	de := env.refused(manager, "PIXEL-1", "", wantsOne, daemon.CodeDeviceInUse)
	if de.Details["heldBy"] != daemon.HeldByLease || de.Details["holder"] == nil {
		t.Errorf("a manager over a lease: %v", de.Details)
	}
	// Another key does not hold the lease whose id it sends.
	env.refused(other, "PIXEL-1", l.ID, wantsOne, daemon.CodeForbidden)
	// Nor does the holder who sends none.
	env.refused(holder, "PIXEL-1", "", wantsOne, daemon.CodeForbidden)
	env.refused(env.local, "PIXEL-1", "", wantsOne, daemon.CodeDeviceInUse)
	if got := env.restartAs(holder, "PIXEL-1", l.ID); got.Restart != nil {
		t.Errorf("reattach with no session open: %+v", got.Restart)
	}
	env.ended("PIXEL-1", daemon.RestartOK, allSeen...)
	env.restart("IPHONE-1") // the admin socket
	env.ended("IPHONE-1", daemon.RestartOK, allSeen...)
}

// A lease that ends during the restart is released, and nothing reads or
// prepares the phone for it.
func TestRestart_LeaseEndsDuringIt(t *testing.T) {
	env := newRestartEnv(t).ready()
	k7 := env.front("key:7", permsUse)
	l := env.lease(k7, daemon.LeaseRequest{Device: "IPHONE-1", TTLSec: 1200}).Lease
	away := env.f.pauseAt(10 * time.Second)
	env.restartAs(k7, "IPHONE-1", l.ID)
	away.wait(t)
	sessions := env.sessions.Load()
	if _, err := k7.ReleaseLease(context.Background(), l.ID); err != nil {
		t.Fatal(err)
	}
	env.tornDown0()
	if env.sessions.Load() != sessions {
		t.Error("the lease's end read the phone")
	}
	if d := env.device("IPHONE-1"); d.Lease != nil || d.Available || d.State != daemon.StateRestarting {
		t.Errorf("listed %+v", d)
	}
	away.resume()
	env.ended("IPHONE-1", daemon.RestartOK, allSeen...)
	env.lease(k7, daemon.LeaseRequest{Device: "IPHONE-1", TTLSec: 60})
}

// tornDown0 waits for the teardowns alone: a restart runs on.
func (e *restartEnv) tornDown0() {
	e.t.Helper()
	if !e.s.teardowns.wait(20 * time.Second) {
		e.t.Fatal("a lease's teardown still runs")
	}
}

// An attach under way as the restart begins is cancelled; one that lands all
// the same is closed, and the phone's preparation works.
func TestRestart_AttachInFlight(t *testing.T) {
	env := newRestartEnv(t).ready()
	k7 := env.front("key:7", permsUse)
	l := env.lease(k7, daemon.LeaseRequest{Device: "PIXEL-1", TTLSec: 1200}).Lease
	begun, land := make(chan struct{}), make(chan struct{})
	env.mu.Lock()
	env.onAttach = func() { close(begun); <-land }
	env.mu.Unlock()
	failed := make(chan error, 1)
	go func() {
		_, err := k7.Attach(context.Background(), "PIXEL-1", daemon.AttachConfig{Platform: "mock"})
		failed <- err
	}()
	<-begun
	prev := restartCloseMax
	restartCloseMax = 50 * time.Millisecond // the driver start does not obey
	t.Cleanup(func() { env.settled(); restartCloseMax = prev })
	away := env.f.pauseAt(10 * time.Second)
	env.restartAs(k7, "PIXEL-1", l.ID)
	away.wait(t)
	close(land)
	wantHeld(t, wantErrCode(t, <-failed, daemon.CodeDeviceInUse), daemon.HeldByRestart, env.at(0))
	if _, ok := env.s.AttachmentLease("PIXEL-1"); ok || env.cleanupCount() != 1 {
		t.Errorf("the late session is kept (closed %d)", env.cleanupCount())
	}
	env.mu.Lock()
	env.onAttach = nil
	env.mu.Unlock()
	away.resume()
	env.ended("PIXEL-1", daemon.RestartOK, allSeen...)
	if _, err := k7.Attach(context.Background(), "PIXEL-1", daemon.AttachConfig{Platform: "mock"}); err != nil {
		t.Errorf("attach after it: %v", err)
	}
}

func (e *hubEnv) cleanupCount() int32 { return atomic.LoadInt32(&e.cleanups) }

func TestRestart_Progress(t *testing.T) {
	env := newRestartEnv(t).ready()
	reader := env.front("key:5", daemon.PermTestDevicesRead)
	if code, de := env.call(env.local, http.MethodGet, "PIXEL-1", "", "", nil); code != http.StatusNotFound || de.Code != daemon.CodeDeviceNotFound {
		t.Errorf("no restart on record: %d %v", code, de)
	}
	env.restart("PIXEL-1")
	env.ended("PIXEL-1", daemon.RestartOK, allSeen...)
	lists := env.lists.Load()
	var out daemon.RestartResult
	if code, de := env.call(reader, http.MethodGet, "PIXEL-1", "", "", &out); code != http.StatusOK || out.Restart.Outcome != daemon.RestartOK {
		t.Errorf("a reader: %d %v %+v", code, de, out)
	}
	if env.lists.Load() != lists {
		t.Error("it ran a discovery")
	}
	env.rewrite(`{"hubDevices": [{"id": "IPHONE-1"}]}`)
	if code, _ := env.call(reader, http.MethodGet, "PIXEL-1", "", "", nil); code != http.StatusNotFound {
		t.Errorf("a phone it may not see: %d", code)
	}
	if code, _ := env.call(env.local, http.MethodGet, "PIXEL-1", "", "", nil); code != http.StatusOK {
		t.Errorf("the admin socket: %d", code)
	}
}

// The holder's forwards stay open; none is opened meanwhile.
func TestRestart_KeepsForwards(t *testing.T) {
	env := newRestartEnv(t, func(c *daemon.Config) { c.ForwardPorts = forwardRange(t, 10) }).ready()
	env.s.fwd.routeAddr = func(net.IP) (net.IP, error) { return net.IPv4(127, 0, 0, 1), nil }
	k7 := env.front("key:7", permsUse)
	l := env.lease(k7, daemon.LeaseRequest{Device: "PIXEL-1", Require: []string{daemon.RequirePortForward}, TTLSec: 7200}).Lease
	fw := addForward(t, k7, "PIXEL-1", l.ID, "metro")
	away := env.f.pauseAt(10 * time.Second)
	env.restartAs(k7, "PIXEL-1", l.ID)
	away.wait(t)
	_, de, _ := fwdCall(t, k7, http.MethodPost, "/v1/devices/PIXEL-1/forwards", l.ID, nil)
	if de == nil || de.Code != daemon.CodeDeviceInUse || de.Details["heldBy"] != daemon.HeldByRestart {
		t.Errorf("a forward opened during it: %v", de)
	}
	if d := env.device("PIXEL-1"); d.Address == nil || d.Address.IPv4 != pixelIP {
		t.Errorf("its address during it: %+v", d.Address)
	}
	away.resume()
	env.ended("PIXEL-1", daemon.RestartOK, allSeen...)
	if f := forwardOf(t, env.hubEnv, l.ID, fw.ID); f.ln.Addr() == nil {
		t.Error("the forward is gone")
	}
}

// --- refusals

func TestRestart_RefusedByKind(t *testing.T) {
	env := newRestartEnv(t)
	env.s.deps.MockProps = func(id string) (daemon.MockProps, bool) {
		return daemon.MockProps{Restart: map[string]string{"mock-2": daemon.RestartOK}[id]}, strings.HasPrefix(id, "mock-")
	}
	env.mu.Lock()
	env.tv, env.emuAVD = true, "Pixel_9"
	env.mu.Unlock()
	env.ready()
	env.refused(env.local, "NOT-THERE", "", wantsOne, daemon.CodeDeviceNotFound)
	env.rewrite(strings.Replace(prepShared, `{"id": "PIXEL-1"}, `, "", 1))
	// Not shared: before all else, whoever asks.
	env.refused(env.local, "PIXEL-1", "", wantsOne, daemon.CodeDeviceNotFound)
	env.refused(env.front("key:5", daemon.PermTestDevicesRead), "PIXEL-1", "", wantsOne, daemon.CodeDeviceNotFound)
	said := map[string]bool{}
	// The kind goes before the permission.
	reader := env.front("key:5", daemon.PermTestDevicesRead)
	for _, id := range []string{"mock-1", "TV-1", "SIM-UP", "emulator-5554"} {
		de := env.refused(reader, id, "", wantsOne, daemon.CodeCapabilityUnavailable)
		if said[strings.ReplaceAll(de.Message, id, "")] {
			t.Errorf("%s is refused as another kind is: %s", id, de.Message)
		}
		said[strings.ReplaceAll(de.Message, id, "")] = true
	}
	for why, d := range map[string]daemon.DeviceInfo{
		"cloud phone":  {ID: "aws:1", Platform: "android", Kind: "device", Provider: "aws"},
		"browser":      {ID: "browser-1", Platform: "web", Kind: "browser"},
		"the computer": macDeviceInfo,
		"emulator":     {ID: daemon.AVDPrefix + "Pixel", Platform: "android", Kind: "emulator"},
		"only a phys":  {ID: "X", Platform: "android", Kind: "watch"},
	} {
		if got := env.s.neverRestarts(d); !strings.Contains(got, why) {
			t.Errorf("%s: %q", why, got)
		}
	}
	if got := env.s.neverRestarts(prepIPhone); got != "" {
		t.Errorf("an iPhone: %q", got)
	}
}

// A mock that a test gave an outcome plays it, needing no passcode.
func TestRestart_Mock(t *testing.T) {
	env := newRestartEnv(t)
	outcome := daemon.RestartOK
	env.s.deps.MockProps = func(id string) (daemon.MockProps, bool) {
		return daemon.MockProps{Restart: outcome}, strings.HasPrefix(id, "mock-")
	}
	env.ready()
	for _, tc := range []struct {
		outcome string
		seen    []string
	}{{daemon.RestartOK, allSeen}, {daemon.RestartFailed, []string{"sent"}}, {daemon.RestartUnsure, untilBack}} {
		outcome = tc.outcome
		if code, de := env.call(env.local, http.MethodPost, "mock-1", "", "", nil); code != http.StatusOK {
			t.Fatalf("%d %v", code, de)
		}
		env.ended("mock-1", tc.outcome, tc.seen...)
		if d := env.device("mock-1"); !d.Available || d.Prep == nil || d.Prep.Recovery.Restart.Outcome != tc.outcome || d.Passcode != "" {
			t.Errorf("listed %+v %+v", d, d.Prep)
		}
	}
	if env.f.sent != nil {
		t.Errorf("phones were restarted: %v", env.f.sent)
	}
}

func TestRestart_Passcode(t *testing.T) {
	env := newRestartEnv(t).ready()
	for code, says := range map[phonestate.Passcode]string{
		phonestate.PasscodeSet:     "device PIXEL-1 has a passcode; after a restart somebody must enter it on the phone. Send allowPasscode to restart it anyway",
		phonestate.PasscodeUnknown: "device PIXEL-1 may have a passcode; after a restart somebody must enter it on the phone. Send allowPasscode to restart it anyway",
	} {
		env.code("PIXEL-1", code)
		for _, body := range []string{noAllowing, `{"allowPasscode": false}`, ""} {
			de := env.refused(env.local, "PIXEL-1", "", body, daemon.CodeUsage)
			if de.Message != says || de.Details["passcode"] != string(code) {
				t.Errorf("%s: %q %v", code, de.Message, de.Details)
			}
		}
		env.restart("PIXEL-1")
		env.ended("PIXEL-1", daemon.RestartOK, allSeen...)
		if d := env.device("PIXEL-1"); d.Passcode != code {
			t.Errorf("listed with passcode %s", d.Passcode)
		}
	}
	// None needs no flag, also once the phone was used since.
	env.code("PIXEL-1", phonestate.PasscodeNone)
	env.s.restarts.used("PIXEL-1")
	if code, de := env.call(env.local, http.MethodPost, "PIXEL-1", "", noAllowing, nil); code != http.StatusOK {
		t.Fatalf("%d %v", code, de)
	}
	env.ended("PIXEL-1", daemon.RestartOK, allSeen...)
	env.refused(env.local, "PIXEL-1", "", `{"allow": 1`, daemon.CodeUsage)
}

// The refusals for what else has the phone, each before the passcode's.
func TestRestart_RefusedInUse(t *testing.T) {
	env := newRestartEnv(t).ready()
	env.code("PIXEL-1", phonestate.PasscodeSet)
	env.code("IPHONE-1", phonestate.PasscodeSet)
	heldBy := func(id, by string) *daemon.Error {
		t.Helper()
		de := env.refused(env.local, id, "", noAllowing, daemon.CodeDeviceInUse)
		if de.Details["heldBy"] != by {
			t.Errorf("held by %v, want %s: %s", de.Details["heldBy"], by, de.Message)
		}
		return de
	}
	// A reservation that starts within 15 minutes, for the holder too.
	k7 := env.front("key:7", permsUse)
	r := env.mustReserve(k7, daemon.ReservationRequest{Device: "PIXEL-1", StartAt: env.at(16 * time.Minute), TTLSec: 600})
	env.refused(env.local, "PIXEL-1", "", noAllowing, daemon.CodeUsage) // that far away it is none of its business
	env.clock.advance(2 * time.Minute)
	if de := heldBy("PIXEL-1", daemon.HeldByReservation); de.Details["startsAt"] != r.StartsAt {
		t.Errorf("details %v, want the start %s", de.Details, r.StartsAt)
	}
	l := env.lease(k7, daemon.LeaseRequest{Device: "PIXEL-1", TTLSec: 300}).Lease
	if de := env.refused(k7, "PIXEL-1", l.ID, wantsOne, daemon.CodeDeviceInUse); de.Details["heldBy"] != daemon.HeldByReservation {
		t.Errorf("the holder before a reservation: %v", de.Details)
	}
	// The lease goes before the reservation.
	heldBy("PIXEL-1", daemon.HeldByLease)

	p := env.s.prep
	with := func(change, undo func(rec *prepState)) func() {
		p.mu.Lock()
		defer p.mu.Unlock()
		change(p.recs["IPHONE-1"])
		return func() { p.mu.Lock(); defer p.mu.Unlock(); undo(p.recs["IPHONE-1"]) }
	}
	undo := with(func(rec *prepState) {
		rec.running, rec.state, rec.step = true, daemon.PrepPreparing, daemon.PrepStepWDA
	},
		func(rec *prepState) { rec.running, rec.state, rec.step = false, daemon.PrepReady, "" })
	heldBy("IPHONE-1", daemon.HeldByPreparation)
	undo()
	undo = with(func(rec *prepState) { rec.running = true }, func(rec *prepState) { rec.running = false })
	heldBy("IPHONE-1", daemon.HeldByProbe)
	undo()
	undo = with(func(*prepState) { p.episodeLocked("IPHONE-1").inFlight = true }, func(*prepState) { delete(p.episodes, "IPHONE-1") })
	heldBy("IPHONE-1", daemon.HeldByUSBRecovery)
	undo()
	undo = with(func(*prepState) { p.cd.resetting = true }, func(*prepState) { p.cd.resetting = false })
	heldBy("IPHONE-1", daemon.HeldByCoreDeviceReset)
	undo()
	env.s.leases.mu.Lock()
	env.s.leases.ending["IPHONE-1"] = true
	env.s.leases.mu.Unlock()
	heldBy("IPHONE-1", daemon.HeldByRelease)
	env.s.leases.mu.Lock()
	delete(env.s.leases.ending, "IPHONE-1")
	env.s.leases.mu.Unlock()
	env.plant("IPHONE-1")
	heldBy("IPHONE-1", daemon.HeldByLease)
}

// A phone that is listed not ready, or that has no record, is restarted: it
// may be what heals it.
func TestRestart_NotReadyPhone(t *testing.T) {
	env := newRestartEnv(t).ready()
	offline := prepPixel
	offline.Ready, offline.State, offline.Fault = false, "offline", phonestate.FaultUnreachable
	env.list(offline)
	env.listAll()
	if r, ok := env.recOf("PIXEL-1"); ok {
		t.Fatalf("recorded %+v", r)
	}
	away := env.f.pauseAt(10 * time.Second)
	env.restart("PIXEL-1")
	away.wait(t)
	if d := env.device("PIXEL-1"); d.State != daemon.StateRestarting || d.Fault != "" {
		t.Errorf("listed %+v", d)
	}
	env.list(prepPixel)
	away.resume()
	env.ended("PIXEL-1", daemon.RestartOK, allSeen...)
	if d := env.device("PIXEL-1"); !d.Available || d.Address == nil {
		t.Errorf("listed %+v", d)
	}
}

// --- the hold

// While a phone restarts it is listed though nothing sees it, and nobody
// else's: no lease, retry, read, wake, recovery or drop of its record.
func TestRestart_HoldsThePhone(t *testing.T) {
	env := newRestartEnv(t).ready()
	rec, _ := env.recOf("IPHONE-1")
	away := env.f.pauseAt(10 * time.Second)
	since := env.at(0)
	env.restart("IPHONE-1")
	away.wait(t)
	env.unlist("IPHONE-1")
	env.clock.advance(31 * time.Minute) // its address is due, and every spell over
	sessions := env.sessions.Load()
	for range 3 {
		env.s.prep.tick()
		env.clock.advance(5 * time.Minute)
	}
	if env.sessions.Load() != sessions {
		t.Error("something ran on the phone")
	}
	if now, ok := env.recOf("IPHONE-1"); !ok || now.state != rec.state {
		t.Errorf("its record went from %+v to %+v", rec, now)
	}
	if f := env.s.restarts.of("IPHONE-1"); !f.GoneSince.IsZero() {
		t.Errorf("noted as gone since %v", f.GoneSince)
	}
	for _, c := range []*daemon.Client{env.local, env.remote} {
		devs, err := c.Devices(context.Background(), "ios")
		if err != nil {
			t.Fatal(err)
		}
		i := slices.IndexFunc(devs, func(d daemon.DeviceInfo) bool { return d.ID == "IPHONE-1" })
		if i < 0 {
			t.Fatal("it is not listed")
		}
		if d := devs[i]; d.State != daemon.StateRestarting || d.Ready || d.Available || d.Name != prepIPhone.Name || d.Prep.Step != daemon.PrepStepRestart || d.Prep.Since != since ||
			d.Prep.Recovery.Restart.Outcome != "" {
			t.Errorf("listed %+v %+v", d, d.Prep)
		}
	}
	if devs, _ := env.local.Devices(context.Background(), "android"); slices.ContainsFunc(devs, func(d daemon.DeviceInfo) bool { return d.ID == "IPHONE-1" }) {
		t.Error("it is listed as an Android phone")
	}
	var one daemon.DeviceResult
	res, err := http.Get(env.local.BaseURL() + "/v1/devices/IPHONE-1")
	if err != nil || res.StatusCode != http.StatusOK || json.NewDecoder(res.Body).Decode(&one) != nil || one.Device.State != daemon.StateRestarting {
		t.Errorf("by id: %v %v %+v", res, err, one.Device)
	}
	res.Body.Close()
	wantHeld(t, env.wantRefused("IPHONE-1", "device IPHONE-1 is restarting"), daemon.HeldByRestart, since)
	if _, de, _ := postPrepare(t, env.local, "IPHONE-1"); de == nil || de.Details["heldBy"] != daemon.HeldByRestart {
		t.Errorf("a retry: %v", de)
	}
	if env.s.prep.queueWake("IPHONE-1", "a test") {
		env.settledWakes()
	}
	if env.sessions.Load() != sessions {
		t.Error("a wake ran")
	}
	away.resume()
	env.list(prepIPhone)
	env.ended("IPHONE-1", daemon.RestartOK, allSeen...)
	if d := env.device("IPHONE-1"); !d.Available || d.Prep.State != daemon.PrepReady {
		t.Errorf("listed %+v", d)
	}
}

// settledWakes lets a queued wake come to the lane and go.
func (e *restartEnv) settledWakes() {
	l := e.s.prep.lanes["ios"]
	l.Lock()
	l.Unlock() //nolint:staticcheck // the wake was before it in line
}

// A phone under a USB episode that restarts keeps the episode, whatever the
// listings say meanwhile, and no recovery begins; a CoreDevice reset waits.
func TestRestart_KeepsEpisodesAndTheReset(t *testing.T) {
	env, usb, reset := newCDRestartEnv(t)
	exhaust(t, env.prepEnv, usb, "IPHONE-1", 6)
	env.code("IPHONE-1", phonestate.PasscodeNone)
	helped := usb.helped()
	away := env.f.pauseAt(10 * time.Second)
	env.restart("IPHONE-1")
	away.wait(t)
	env.unlist("IPHONE-1")
	for range 4 {
		env.clock.advance(time.Hour)
		env.s.prep.tick()
	}
	if ep, ok := env.episodeOf("IPHONE-1"); !ok || ep.attempts != 3 {
		t.Errorf("its episode: %+v %v", ep, ok)
	}
	if usb.helped() != helped || reset.n.Load() != 0 {
		t.Errorf("%d recoveries and %d resets during it", usb.helped()-helped, reset.n.Load())
	}
	env.s.prep.setFaults("IPHONE-1", 0)
	env.list(prepIPhone)
	away.resume()
	waitFor(t, func() bool { return !env.progress("IPHONE-1").Running })
	if p := env.progress("IPHONE-1"); p.Outcome != daemon.RestartOK {
		t.Errorf("%+v", p)
	}
	if _, ok := env.episodeOf("IPHONE-1"); ok {
		t.Error("its episode outlives a preparation that worked")
	}
}

// A listing that began during a restart and lacks its phone does not count
// against the phone once the restart has ended, and is answered with it; one
// that began later does, and is not.
func TestRestart_ListingFromBeforeItsEnd(t *testing.T) {
	for name, look := range map[string]func(*restartEnv) []daemon.DeviceInfo{
		"tick": func(env *restartEnv) []daemon.DeviceInfo { env.s.prep.tick(); return nil },
		"GET /v1/devices": func(env *restartEnv) []daemon.DeviceInfo {
			devs, _ := env.local.Devices(context.Background(), "")
			return devs
		},
	} {
		t.Run(name, func(t *testing.T) {
			env := newRestartEnv(t).ready()
			env.code("PIXEL-1", phonestate.PasscodeNone)
			away := env.f.pauseAt(10 * time.Second)
			env.restart("PIXEL-1")
			away.wait(t)
			begun, answer, looked := make(chan struct{}), make(chan struct{}), make(chan struct{})
			var first atomic.Bool
			env.mu.Lock()
			env.onList = func() {
				if first.CompareAndSwap(false, true) {
					env.unlist("PIXEL-1")
					close(begun)
					<-answer
				}
			}
			env.mu.Unlock()
			var during []daemon.DeviceInfo
			go func() { defer close(looked); during = look(env) }()
			<-begun
			away.resume()
			env.ended("PIXEL-1", daemon.RestartOK, allSeen...)
			record := func() *prepState {
				env.s.prep.mu.Lock()
				defer env.s.prep.mu.Unlock()
				return env.s.prep.recs["PIXEL-1"]
			}
			before := record()
			close(answer)
			<-looked
			if before == nil || record() != before {
				t.Error("a listing from before the restart's end dropped the phone's record")
			}
			lists := func(devs []daemon.DeviceInfo) bool {
				return slices.ContainsFunc(devs, func(d daemon.DeviceInfo) bool { return d.ID == "PIXEL-1" })
			}
			if name != "tick" && !lists(during) {
				t.Errorf("the phone is missing from %+v", during)
			}
			if later := look(env); lists(later) {
				t.Errorf("a later listing has the phone: %+v", later)
			}
			if record() != nil {
				t.Error("a later listing that lacks the phone left its record")
			}
		})
	}
}

// A session of the phone that was cut before the restart ends with it: what it
// says then is not the phone's answer.
func TestRestart_LateAnswerDuringIt(t *testing.T) {
	for name, res := range map[string]readResult{
		"worked":        {},
		"did not start": {wdaErr: startErr("IPHONE-1", realDest)},
	} {
		t.Run(name, func(t *testing.T) {
			env := newRestartEnv(t).ready()
			env.code("IPHONE-1", phonestate.PasscodeNone)
			away := env.f.pauseAt(10 * time.Second)
			env.restart("IPHONE-1")
			away.wait(t)
			p := env.s.prep
			known := func() (rec *prepState, state, reason string, episode bool) {
				p.mu.Lock()
				defer p.mu.Unlock()
				rec = p.recs["IPHONE-1"]
				return rec, rec.state, rec.reason, p.episodes["IPHONE-1"] != nil
			}
			rec, state, reason, episode := known()
			p.late("IPHONE-1", rec, false, res)
			if now, s, r, e := known(); now != rec || s != state || r != reason || e != episode {
				t.Errorf("a cut session's answer made the restarting phone %s (%q), episode %v; it was %s (%q), %v", s, r, e, state, reason, episode)
			}
			away.resume()
			env.ended("IPHONE-1", daemon.RestartOK, allSeen...)
			if d := env.device("IPHONE-1"); d.Prep.State != daemon.PrepReady {
				t.Errorf("after its restart the phone is %+v", d.Prep)
			}
		})
	}
}

func TestRestart_Failures(t *testing.T) {
	for name, tc := range map[string]struct {
		id     string
		how    func(*fakeBoot)
		code   phonestate.Passcode
		reason string
		seen   []string
		needs  string
	}{
		"not sent": {"PIXEL-1", func(b *fakeBoot) { b.refuses = "device offline" }, phonestate.PasscodeSet,
			"no restart command reached it: adb reboot: device offline", nil, unreachedMessage},
		"stays":         {"IPHONE-1", func(b *fakeBoot) { b.leaves = 0 }, phonestate.PasscodeSet, "it took the command and did not restart", []string{"sent"}, ""},
		"never back":    {"IPHONE-1", func(b *fakeBoot) { b.back = 0 }, phonestate.PasscodeUnknown, "it was not back within 5m0s: it is not listed", []string{"sent", "left"}, mayAwaitPasscode},
		"without a PIN": {"IPHONE-1", func(b *fakeBoot) { b.back = 0 }, phonestate.PasscodeNone, "it was not back within 5m0s: it is not listed", []string{"sent", "left"}, ""},
		"no boot":       {"PIXEL-1", func(b *fakeBoot) { b.done = time.Hour }, phonestate.PasscodeNone, "it was not back within 5m0s: its boot has not completed", []string{"sent", "left"}, ""},
	} {
		t.Run(name, func(t *testing.T) {
			env := newRestartEnv(t).ready()
			env.code(tc.id, tc.code)
			env.f.set(tc.id, tc.how)
			since := env.at(0)
			env.restart(tc.id)
			p := env.ended(tc.id, daemon.RestartFailed, append([]string{}, tc.seen...)...)
			if p.Reason != tc.reason {
				t.Errorf("reason %q, want %q", p.Reason, tc.reason)
			}
			wantNeeds(t, p.NeedsHand, tc.needs)
			d := env.device(tc.id)
			if d.Prep.State != daemon.PrepFailed || d.Prep.Step != daemon.PrepStepRestart || d.Prep.Reason != tc.reason || d.Available || d.Prep.Since != since {
				t.Errorf("listed %+v", d.Prep)
			}
			wantNeeds(t, d.Prep.NeedsHand, tc.needs)
			env.wantRefused(tc.id, "device "+tc.id+" is not ready (no lease holds it): "+tc.reason)
			// It works again: its next preparation ends all of it.
			env.f.set(tc.id, func(b *fakeBoot) { b.sent = time.Time{} })
			env.clock.advance(5 * time.Minute)
			env.tickSettled()
			if d := env.device(tc.id); d.Prep.State != daemon.PrepReady || d.Prep.NeedsHand != nil || !d.Available {
				t.Errorf("after its retry %+v", d.Prep)
			}
			wantNeeds(t, env.progress(tc.id).NeedsHand, "")
		})
	}
}

// A phone that its restart left for a person, and that is listed not ready,
// says so without a record.
func TestRestart_NeedsHandWithoutARecord(t *testing.T) {
	env := newRestartEnv(t).ready()
	env.code("IPHONE-1", phonestate.PasscodeUnknown)
	env.f.set("IPHONE-1", func(b *fakeBoot) { b.back = 0 })
	env.restart("IPHONE-1")
	env.ended("IPHONE-1", daemon.RestartFailed, "sent", "left")
	locked := prepIPhone
	locked.Ready, locked.State = false, "unavailable"
	env.list(locked)
	env.listAll()
	if _, ok := env.recOf("IPHONE-1"); ok {
		t.Fatal("it has a record")
	}
	d := env.device("IPHONE-1")
	if d.Prep == nil || d.Prep.State != daemon.PrepFailed || d.Prep.Step != daemon.PrepStepRestart {
		t.Fatalf("listed %+v", d.Prep)
	}
	wantNeeds(t, d.Prep.NeedsHand, mayAwaitPasscode)
	env.list(prepIPhone)
	env.waitPrep("IPHONE-1", func(p *daemon.DevicePrep) bool { return p != nil && p.State == daemon.PrepReady && p.NeedsHand == nil })
}

// An iPhone's restart ends ok only when its WebDriverAgent works again.
func TestRestart_IPhonePreparation(t *testing.T) {
	t.Run("no team", func(t *testing.T) {
		env := newRestartEnv(t)
		env.rewrite(prepNoTeam)
		env.ready()
		sessions := env.sessions.Load()
		env.restart("IPHONE-1")
		p := env.ended("IPHONE-1", daemon.RestartOK, untilBack...)
		if p.Reason != "its preparation was skipped: "+noAppleTeam || env.sessions.Load() != sessions {
			t.Errorf("%+v after %d sessions", p, env.sessions.Load()-sessions)
		}
		if d := env.device("IPHONE-1"); d.Prep.State != daemon.PrepReady || !d.Available {
			t.Errorf("listed %+v", d.Prep)
		}
	})
	t.Run("fails", func(t *testing.T) {
		env := newRestartEnv(t).ready()
		env.code("IPHONE-1", phonestate.PasscodeUnknown)
		env.setIOS(func(context.Context, string, func()) (map[string]any, error) {
			return nil, errors.New("error: it is locked")
		})
		env.restart("IPHONE-1")
		p := env.ended("IPHONE-1", daemon.RestartFailed, untilBack...)
		wantNeeds(t, p.NeedsHand, mayAwaitPasscode)
		if d := env.device("IPHONE-1"); d.Prep.State != daemon.PrepFailed || d.Prep.Step != daemon.PrepStepWDA || d.Prep.Reason != "it is locked" {
			t.Errorf("listed %+v", d.Prep)
		}
	})
	t.Run("cut", func(t *testing.T) {
		env := newRestartEnv(t).ready()
		prev := prepareMax
		prepareMax = 50 * time.Millisecond
		t.Cleanup(func() { env.settled(); prepareMax = prev })
		env.setIOS(func(ctx context.Context, _ string, _ func()) (map[string]any, error) {
			<-ctx.Done()
			return nil, ctx.Err()
		})
		env.restart("IPHONE-1")
		if p := env.ended("IPHONE-1", daemon.RestartFailed, untilBack...); p.Reason != "WebDriverAgent did not answer in time" {
			t.Errorf("%+v", p)
		}
	})
}

// An Android phone whose adb fails after its restart is failed, not ready
// without an address; outside a restart it is as it was.
func TestRestart_FailedAddressRead(t *testing.T) {
	env := newRestartEnv(t).ready()
	env.setADB(func(context.Context, string) (string, error) { return "", errors.New("closed") })
	env.restart("PIXEL-1")
	p := env.ended("PIXEL-1", daemon.RestartFailed, untilBack...)
	if d := env.device("PIXEL-1"); p.Reason != "adb: closed" || d.Prep.State != daemon.PrepFailed || d.Prep.Step != daemon.PrepStepConnection || d.Prep.Reason != "adb: closed" || d.Available {
		t.Errorf("%+v, listed %+v", p, d.Prep)
	}
	if _, de, _ := postPrepare(t, env.local, "PIXEL-1"); de != nil {
		t.Fatal(de)
	}
	env.settled()
	if d := env.device("PIXEL-1"); d.Prep.State != daemon.PrepReady || d.Prep.Reason != "adb: closed" {
		t.Errorf("with no restart, listed %+v", d.Prep)
	}
	env.setADB(func(context.Context, string) (string, error) { return wlan0NoIP, nil })
	env.restart("PIXEL-1")
	env.ended("PIXEL-1", daemon.RestartOK, allSeen...)
	if d := env.device("PIXEL-1"); d.Prep.State != daemon.PrepReady || d.Prep.Reason != noWiFiAddress {
		t.Errorf("off the network, listed %+v", d.Prep)
	}
	if res := cutRead("android", false); res.adbErr == nil {
		t.Error("a cut preparation would be ready")
	}
}

// A phone that is back before its Wi-Fi has its address read again within a
// minute, and 10 minutes after the restart began as seldom as any other.
func TestRestart_AddressSoon(t *testing.T) {
	env := newRestartEnv(t).ready()
	wifi := env.adb
	env.setADB(func(context.Context, string) (string, error) { return wlan0NoIP, nil })
	env.restart("PIXEL-1")
	env.ended("PIXEL-1", daemon.RestartOK, allSeen...)
	if d := env.device("PIXEL-1"); d.Address != nil || d.Prep.RetryAt != env.at(restartedRetry) {
		t.Fatalf("back without Wi-Fi: %+v %+v", d.Prep, d.Address)
	}
	env.clock.advance(probeTick)
	env.tickSettled()
	if d := env.device("PIXEL-1"); d.Address != nil || d.Prep.RetryAt != env.at(restartedRetry) {
		t.Fatalf("a minute later: %+v %+v", d.Prep, d.Address)
	}
	env.setADB(wifi)
	env.clock.advance(probeTick)
	env.tickSettled()
	if d := env.device("PIXEL-1"); d.Address == nil || d.Prep.RetryAt != "" || !d.Available {
		t.Fatalf("with Wi-Fi: %+v %+v", d.Prep, d.Address)
	}
	env.setADB(func(context.Context, string) (string, error) { return wlan0NoIP, nil })
	env.clock.advance(restartedFor)
	if _, de, _ := postPrepare(t, env.local, "PIXEL-1"); de != nil {
		t.Fatal(de)
	}
	env.settled()
	if d := env.device("PIXEL-1"); d.Prep.RetryAt != env.at(prepareRetry) {
		t.Errorf("long after the restart: %+v", d.Prep)
	}
}

// --- the first unlock

func TestRestart_FirstUnlock(t *testing.T) {
	for name, tc := range map[string]struct {
		how     func(*fakeBoot)
		outcome string
		reason  string
		step    string
		seen    []string
	}{
		"for a moment": {func(b *fakeBoot) { b.unlocks = 50 * time.Second }, daemon.RestartOK, "", "", allSeen},
		"old Android":  {func(b *fakeBoot) { b.noLockState = true }, daemon.RestartOK, "", "", allSeen},
		"locked":       {func(b *fakeBoot) { b.unlocks = -1 }, daemon.RestartUnsure, awaitsUnlock, daemon.PrepStepUnlock, untilBack},
		"no shell":     {func(b *fakeBoot) { b.lockShellFails = true }, daemon.RestartFailed, "adb: closed", daemon.PrepStepConnection, untilBack},
	} {
		t.Run(name, func(t *testing.T) {
			env := newRestartEnv(t).ready()
			env.f.set("PIXEL-1", tc.how)
			env.restart("PIXEL-1")
			if p := env.ended("PIXEL-1", tc.outcome, tc.seen...); p.Reason != tc.reason {
				t.Errorf("%+v", p)
			}
			d := env.device("PIXEL-1")
			if d.Prep.Step != tc.step || (tc.step == "") != d.Available {
				t.Errorf("listed %+v", d.Prep)
			}
			if f := env.s.restarts.of("PIXEL-1"); f.AwaitsUnlock != (tc.step != "") || f.ReadLocked != (tc.step == daemon.PrepStepUnlock) {
				t.Errorf("known %+v", f)
			}
		})
	}
}

// lockedPixel has PIXEL-1 wait for its first unlock after a restart.
func lockedPixel(t *testing.T) *restartEnv {
	t.Helper()
	env := newRestartEnv(t).ready()
	env.code("PIXEL-1", phonestate.PasscodeSet)
	env.f.set("PIXEL-1", func(b *fakeBoot) { b.unlocks = -1 })
	env.restart("PIXEL-1")
	wantNeeds(t, env.ended("PIXEL-1", daemon.RestartUnsure, untilBack...).NeedsHand, enterPasscode)
	env.wantLocked("as its restart ends")
	return env
}

func (e *restartEnv) wantLocked(when string) {
	e.t.Helper()
	e.settled()
	d := e.device("PIXEL-1")
	if d.Prep == nil || d.Prep.State != daemon.PrepFailed || d.Prep.Step != daemon.PrepStepUnlock || d.Prep.Reason != awaitsUnlock || d.Available || d.Prep.RetryAt == "" {
		e.t.Fatalf("%s: listed %+v", when, d.Prep)
	}
	wantNeeds(e.t, d.Prep.NeedsHand, enterPasscode)
	if f := e.s.restarts.of("PIXEL-1"); !f.UsedSince {
		e.t.Errorf("%s: whoever unlocks it may change its passcode: %+v", when, f)
	}
}

// A phone that waits for its first unlock stays so, whatever prepares it,
// until it says that it is unlocked.
func TestRestart_LockedUntilUnlocked(t *testing.T) {
	env := lockedPixel(t)
	shells := env.shells.Load()
	env.wantRefused("PIXEL-1", "device PIXEL-1 is not ready (no lease holds it): "+awaitsUnlock)
	if code, de, _ := postPrepare(t, env.local, "PIXEL-1"); code != http.StatusOK {
		t.Fatal(de)
	}
	env.wantLocked("after Retry")
	env.clock.advance(5 * time.Minute)
	env.tickSettled()
	env.wantLocked("after its retry")
	env.s.prep.askUnlocks()
	env.wantLocked("asked while it is locked")
	env.f.set("PIXEL-1", func(b *fakeBoot) { b.noLockState = true })
	env.s.prep.askUnlocks()
	env.wantLocked("with an answer that says nothing")
	if _, de, _ := postPrepare(t, env.local, "PIXEL-1"); de != nil {
		t.Fatal(de)
	}
	env.wantLocked("after a retry with such an answer")
	env.f.set("PIXEL-1", func(b *fakeBoot) { b.noLockState, b.lockShellFails = false, true })
	env.s.prep.askUnlocks()
	env.wantLocked("with a shell that fails")
	// The engine starts again: a phone it finds idle, and one in use.
	env.f.set("PIXEL-1", func(b *fakeBoot) { b.lockShellFails = false })
	env.rereadFacts()
	env.s.prep.drop("PIXEL-1", "is gone, in a test")
	env.listAll()
	env.wantLocked("after an engine restart")
	if env.shells.Load() != shells {
		t.Errorf("its address was read %d times", env.shells.Load()-shells)
	}
	env.f.set("PIXEL-1", func(b *fakeBoot) { b.unlocks = 0 })
	env.s.prep.askUnlocks()
	env.settled()
	if d := env.device("PIXEL-1"); d.Prep.State != daemon.PrepReady || d.Prep.NeedsHand != nil || !d.Available || d.Address == nil {
		t.Errorf("unlocked, it is listed %+v", d.Prep)
	}
	if f := env.s.restarts.of("PIXEL-1"); f.AwaitsUnlock || f.ReadLocked {
		t.Errorf("known %+v", f)
	}
	if ids := env.s.restarts.awaiting(); len(ids) != 0 {
		t.Errorf("still asked: %v", ids)
	}
}

// The holder of a phone that waits for its first unlock keeps its lease, and
// has its phone back once it is unlocked; the lease's end changes nothing.
func TestRestart_LockedUnderALease(t *testing.T) {
	env := newRestartEnv(t).ready()
	k7 := env.front("key:7", permsUse)
	l := env.lease(k7, daemon.LeaseRequest{Device: "PIXEL-1", TTLSec: 3000}).Lease
	env.f.set("PIXEL-1", func(b *fakeBoot) { b.unlocks = -1 })
	env.restartAs(k7, "PIXEL-1", l.ID)
	env.ended("PIXEL-1", daemon.RestartUnsure, untilBack...)
	env.wantLocked("under its lease")
	// Its record made again while it is in use.
	env.s.prep.drop("PIXEL-1", "is gone, in a test")
	env.listAll()
	env.wantLocked("listed again")
	env.f.set("PIXEL-1", func(b *fakeBoot) { b.unlocks = 0 })
	shells := env.shells.Load()
	env.s.prep.askUnlocks()
	env.settled()
	if d := env.device("PIXEL-1"); d.Prep.State != daemon.PrepReady || d.Prep.NeedsHand != nil || d.Lease == nil || env.shells.Load() != shells {
		t.Errorf("unlocked, it is listed %+v", d.Prep)
	}
	env.f.set("PIXEL-1", func(b *fakeBoot) { b.unlocks, b.sent = -1, time.Time{} })
	env.restartAs(k7, "PIXEL-1", l.ID)
	env.ended("PIXEL-1", daemon.RestartUnsure, untilBack...)
	env.clock.advance(6 * time.Minute)
	if _, err := k7.ReleaseLease(context.Background(), l.ID); err != nil {
		t.Fatal(err)
	}
	env.tornDown()
	env.wantLocked("after the lease")
}

// A phone that is asked again after its restart, and is locked by then.
func TestRestart_LockedLater(t *testing.T) {
	env := newRestartEnv(t).ready()
	env.f.set("PIXEL-1", func(b *fakeBoot) { b.lockShellFails = true })
	env.restart("PIXEL-1")
	env.ended("PIXEL-1", daemon.RestartFailed, untilBack...)
	env.f.set("PIXEL-1", func(b *fakeBoot) { b.lockShellFails, b.unlocks = false, -1 })
	env.s.prep.askUnlocks()
	env.wantLocked("once its shell answers")
}

// --- the lane

// A restarted phone is prepared next, after the one that runs and ahead of
// those that wait, and never beside one.
func TestRestart_PreparedAheadOfTheLane(t *testing.T) {
	env := newRestartEnv(t).ready()
	lane := env.s.prep.lanes["ios"]
	lane.Lock()
	order := make(chan string, 8)
	env.setIOS(func(_ context.Context, id string, attached func()) (map[string]any, error) {
		order <- id
		return statusWithIP(iphoneIP), nil
	})
	var wg sync.WaitGroup
	for i := range 3 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			lane.Lock()
			order <- fmt.Sprint("waits ", i)
			lane.Unlock()
		}()
	}
	waitFor(t, func() bool { lane.mu.Lock(); defer lane.mu.Unlock(); return len(lane.behind) == 3 })
	env.restart("IPHONE-1")
	waitFor(t, func() bool { lane.mu.Lock(); defer lane.mu.Unlock(); return len(lane.ahead) == 1 })
	if len(order) != 0 {
		t.Error("something ran beside the phone that has the lane")
	}
	if p := env.progress("IPHONE-1"); !p.Running || !slices.Equal(p.Seen, untilBack) {
		t.Errorf("while it waits: %+v", p)
	}
	lane.Unlock()
	wg.Wait()
	env.ended("IPHONE-1", daemon.RestartOK, allSeen...)
	if first := <-order; first != "IPHONE-1" {
		t.Errorf("%s went first", first)
	}
}

// Past its time in the lane's line the hold ends, unsure: an idle phone is
// prepared when its turn comes, and a leased one is its holder's again.
func TestRestart_LaneBound(t *testing.T) {
	for _, leased := range []bool{false, true} {
		t.Run(fmt.Sprint("leased ", leased), func(t *testing.T) {
			env := newRestartEnv(t).ready()
			prev := restartLaneMax
			restartLaneMax = 20 * time.Millisecond
			t.Cleanup(func() { env.settled(); restartLaneMax = prev })
			lane := env.s.prep.lanes["ios"]
			lane.Lock()
			var unlock sync.Once
			free := func() { unlock.Do(lane.Unlock) }
			t.Cleanup(free)
			k7, lease := env.front("key:7", permsUse), ""
			if leased {
				lease = env.lease(k7, daemon.LeaseRequest{Device: "IPHONE-1", TTLSec: 1200}).Lease.ID
				env.restartAs(k7, "IPHONE-1", lease)
			} else {
				env.restart("IPHONE-1")
			}
			var p daemon.RestartProgress
			waitFor(t, func() bool { p = env.progress("IPHONE-1"); return !p.Running })
			if p.Outcome != daemon.RestartUnsure || p.Reason != lateForLane || !slices.Equal(p.Seen, untilBack) {
				t.Fatalf("%+v", p)
			}
			sessions := env.sessions.Load()
			d := env.device("IPHONE-1")
			if leased {
				if d.Prep.State != daemon.PrepReady || d.State == daemon.StateRestarting {
					t.Errorf("listed %+v", d.Prep)
				}
				if _, err := k7.Attach(context.Background(), "IPHONE-1", daemon.AttachConfig{Platform: "mock"}); err != nil {
					t.Errorf("its holder's attach: %v", err)
				}
			} else if d.Prep.State != daemon.PrepPreparing || d.Prep.Step != daemon.PrepStepWDA {
				t.Errorf("listed %+v", d.Prep)
			}
			free()
			env.settled()
			if ran := env.sessions.Load() - sessions; ran != map[bool]int32{false: 1, true: 0}[leased] {
				t.Errorf("%d preparations after it", ran)
			}
			if d := env.device("IPHONE-1"); d.Prep.State != daemon.PrepReady {
				t.Errorf("listed %+v", d.Prep)
			}
			if p := env.progress("IPHONE-1"); p.Outcome != daemon.RestartUnsure || !slices.Equal(p.Seen, untilBack) {
				t.Errorf("its later preparation changed the result: %+v", p)
			}
			if n := len(env.records()); n != 1 {
				t.Errorf("%d records", n)
			}
		})
	}
}

func TestLane(t *testing.T) {
	var l lane
	l.Lock()
	if l.lockAhead(context.Background(), time.Millisecond) {
		t.Fatal("two have the lane")
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if l.lockAhead(ctx, time.Hour) {
		t.Fatal("two have the lane")
	}
	got := make(chan int, 4)
	wait := func(n int, line *[]chan struct{}, lock func()) {
		before := func() int { l.mu.Lock(); defer l.mu.Unlock(); return len(*line) }
		had := before()
		go func() { lock(); got <- n; l.Unlock() }()
		waitFor(t, func() bool { return before() == had+1 })
	}
	wait(3, &l.behind, l.Lock)
	wait(4, &l.behind, l.Lock)
	wait(1, &l.ahead, func() { l.lockAhead(context.Background(), time.Hour) })
	wait(2, &l.ahead, func() { l.lockAhead(context.Background(), time.Hour) })
	l.Unlock()
	for want := 1; want <= 4; want++ {
		if n := <-got; n != want {
			t.Errorf("%d had the lane as number %d", n, want)
		}
	}
	// Bounds that end as the turn comes lose no lane.
	for range 200 {
		l.Lock()
		done := make(chan bool)
		go func() { done <- l.lockAhead(context.Background(), 50*time.Microsecond) }()
		time.Sleep(50 * time.Microsecond)
		l.Unlock()
		if <-done {
			l.Unlock()
		}
	}
	if !l.lockAhead(context.Background(), time.Second) {
		t.Error("the lane was lost")
	}
}

// --- reservations

// A reservation made while the phone is away starts once it is ready.
func TestRestart_ReservedDuringIt(t *testing.T) {
	env := newRestartEnv(t).ready()
	away := env.f.pauseAt(10 * time.Second)
	env.restart("PIXEL-1")
	away.wait(t)
	env.unlist("PIXEL-1")
	k7 := env.front("key:7", permsUse)
	r := env.mustReserve(k7, daemon.ReservationRequest{Device: "PIXEL-1", StartAt: env.at(time.Minute), TTLSec: 1200})
	env.clock.advance(5 * time.Minute) // more than a reservation waits for a preparation
	env.sweep()
	if d := env.device("PIXEL-1"); d.Lease != nil || len(d.Reservations) != 1 || slices.Contains(env.leaseEvents(), "lease.expired:PIXEL-1") {
		t.Fatalf("reservation %s on a phone that is away: %+v %v", r.ID, d.Lease, env.leaseEvents())
	}
	env.list(prepPixel)
	away.resume()
	env.ended("PIXEL-1", daemon.RestartOK, allSeen...)
	env.sweep()
	if d := env.device("PIXEL-1"); d.Lease == nil {
		t.Errorf("it did not start: %+v", d)
	}
}

func TestRestart_ReservationOfAFailedRestart(t *testing.T) {
	env := newRestartEnv(t).ready()
	env.f.set("PIXEL-1", func(b *fakeBoot) { b.back = 0 })
	away := env.f.pauseAt(10 * time.Second)
	env.restart("PIXEL-1")
	away.wait(t)
	k7 := env.front("key:7", permsUse)
	r := env.mustReserve(k7, daemon.ReservationRequest{Device: "PIXEL-1", StartAt: env.at(time.Minute), TTLSec: 1200})
	env.clock.advance(5 * time.Minute)
	away.resume()
	env.ended("PIXEL-1", daemon.RestartFailed, "sent", "left")
	env.sweep()
	if d := env.device("PIXEL-1"); d.Lease != nil {
		t.Errorf("it started: %+v", d.Lease)
	}
	if evs := env.leaseEvents(); !slices.Contains(evs, "lease.expired:PIXEL-1") {
		t.Errorf("events %v of %s", evs, r.ID)
	}
}

// --- the engine stops

// An engine that stops in the middle of a restart records it as unsure; the
// next one settles it, prepares the phone as usual, and knows what it saw.
func TestRestart_EngineStopsDuringIt(t *testing.T) {
	env := newRestartEnv(t).ready()
	away := env.f.pauseAt(10 * time.Second)
	env.restart("PIXEL-1")
	away.wait(t)
	waitFor(t, func() bool {
		f := env.savedFacts()["PIXEL-1"]
		return f.Restart.Running && f.Restart.Seen == "left" && f.AwaitsUnlock
	})
	env.s.prep.shutdown(20 * time.Second)
	recs := env.records()
	if len(recs) != 1 || recs[0].Result != audit.ResultUnsure || recs[0].Error != restartStopped {
		t.Errorf("records %+v", recs)
	}
	if f := env.savedFacts()["PIXEL-1"]; !f.Restart.Running {
		t.Errorf("saved %+v", f.Restart)
	}
	env.rereadFacts()
	p := env.progress("PIXEL-1") // the hold went with its engine
	if p.Running || p.Outcome != daemon.RestartUnsure || p.Reason != restartStopped || !slices.Equal(p.Seen, []string{"sent", "left"}) {
		t.Errorf("the next engine: %+v", p)
	}
	if code, de := env.call(env.local, http.MethodPost, "PIXEL-1", "", wantsOne, nil); code == http.StatusOK || de == nil {
		t.Errorf("a stopping hub took a restart: %d", code)
	}
}

// --- readySince, autoRestart, passcode readings

func TestRestart_ReadySince(t *testing.T) {
	env := newRestartEnv(t).ready()
	if f := env.s.restarts.of("PIXEL-1"); !f.Restart.ReadySince.IsZero() {
		t.Errorf("a phone never restarted: %+v", f.Restart)
	}
	env.restart("PIXEL-1")
	env.ended("PIXEL-1", daemon.RestartOK, allSeen...)
	since := env.s.restarts.of("PIXEL-1").Restart.ReadySince
	if !since.Equal(env.clock.now().Truncate(time.Second)) {
		t.Fatalf("ready since %v", since)
	}
	env.clock.advance(time.Hour)
	env.listAll()
	env.settled()
	if got := env.s.restarts.of("PIXEL-1").Restart.ReadySince; !got.Equal(since) {
		t.Errorf("ready since %v, was %v", got, since)
	}
	env.f.set("PIXEL-1", func(b *fakeBoot) { b.refuses = "no" })
	env.restart("PIXEL-1")
	env.ended("PIXEL-1", daemon.RestartFailed)
	if got := env.s.restarts.of("PIXEL-1").Restart.ReadySince; !got.IsZero() {
		t.Errorf("a failed phone is ready since %v", got)
	}
}

func TestPasscodeReadings(t *testing.T) {
	env := newRestartEnv(t)
	for _, id := range []string{"IPHONE-1", "PIXEL-1"} {
		env.s.restarts.edit(id, func(f *phoneFacts) { *f = phoneFacts{} })
	}
	env.f.set("IPHONE-1", func(b *fakeBoot) { b.passcode = "PIN" })
	env.ready()
	tried := map[string]time.Time{}
	read := func() { env.s.prep.readDuePasscodes(tried) }
	wantAsked := func(when string, iphone, pixel int) {
		t.Helper()
		if a, b := env.f.asked("IPHONE-1"), env.f.asked("PIXEL-1"); a != iphone || b != pixel {
			t.Fatalf("%s: asked %d and %d times, want %d and %d", when, a, b, iphone, pixel)
		}
	}
	if d := env.device("PIXEL-1"); d.Passcode != phonestate.PasscodeUnknown {
		t.Errorf("before a reading: %q", d.Passcode)
	}
	read()
	wantAsked("prepared", 1, 1)
	if a, b := env.device("IPHONE-1").Passcode, env.device("PIXEL-1").Passcode; a != phonestate.PasscodeSet || b != phonestate.PasscodeNone {
		t.Errorf("read %q and %q", a, b)
	}
	if got := env.savedFacts()["IPHONE-1"]; got.Passcode != phonestate.PasscodeSet || got.PasscodeAt.IsZero() {
		t.Errorf("saved %+v", got)
	}
	// Prepared again, as after a CoreDevice reset: a recent one stands.
	for _, id := range []string{"IPHONE-1", "PIXEL-1"} {
		if _, de, _ := postPrepare(t, env.local, id); de != nil {
			t.Fatal(de)
		}
	}
	env.settled()
	read()
	wantAsked("prepared again", 1, 1)
	// A lease marks it at once; it is read once the lease is over.
	l := env.lease(env.remote, daemon.LeaseRequest{Device: "PIXEL-1", TTLSec: 60}).Lease
	if !env.s.restarts.of("PIXEL-1").UsedSince {
		t.Error("a lease began, and the reading counts as new")
	}
	read()
	wantAsked("leased", 1, 1)
	if _, err := env.remote.ReleaseLease(context.Background(), l.ID); err != nil {
		t.Fatal(err)
	}
	env.tornDown()
	env.settled()
	// One that fails leaves the answer, and is not tried again at once.
	hangs := make(chan struct{})
	env.f.set("PIXEL-1", func(b *fakeBoot) { b.hangs = hangs })
	done := make(chan struct{})
	go func() { read(); close(done) }()
	waitFor(t, func() bool { return env.f.asked("PIXEL-1") == 2 })
	if _, de, _ := postPrepare(t, env.local, "PIXEL-1"); de != nil {
		t.Errorf("a reading keeps a preparation off: %v", de)
	}
	env.waitPrep("PIXEL-1", isState(daemon.PrepReady))
	close(hangs)
	<-done
	env.f.set("PIXEL-1", func(b *fakeBoot) { b.hangs, b.passcode = nil, "PIN" })
	if f := env.s.restarts.of("PIXEL-1"); f.Passcode != phonestate.PasscodeNone || !f.UsedSince {
		t.Errorf("a failed reading left %+v", f)
	}
	read()
	wantAsked("just failed", 1, 2)
	env.clock.advance(5 * time.Minute)
	read()
	wantAsked("later", 1, 3)
	if f := env.s.restarts.of("PIXEL-1"); f.Passcode != phonestate.PasscodeSet || f.UsedSince {
		t.Errorf("read %+v", f)
	}
	env.clock.advance(24 * time.Hour)
	env.listAll()
	env.settled()
	read()
	wantAsked("a day later", 2, 4)
}

// A use that begins during a reading leaves the next reading due.
func TestPasscodeReading_UsedDuringIt(t *testing.T) {
	env := newRestartEnv(t).ready()
	env.s.restarts.edit("PIXEL-1", func(f *phoneFacts) { f.Passcode = "" })
	env.code("IPHONE-1", phonestate.PasscodeNone)
	env.s.prep.phones = phonerestart.New(func() phonerestart.Ways {
		w := env.f.ways()
		adb := w.ADB
		w.ADB = func(ctx context.Context, args ...string) (string, error) {
			env.s.usedPhone("PIXEL-1")
			return adb(ctx, args...)
		}
		return w
	}())
	env.s.prep.readDuePasscodes(map[string]time.Time{})
	if f := env.s.restarts.of("PIXEL-1"); f.Passcode != phonestate.PasscodeNone || !f.UsedSince {
		t.Errorf("%+v", f)
	}
}

// The watchers run until the hub stops, and read what is due when woken.
func TestPasscodeWatcher(t *testing.T) {
	env := newRestartEnv(t).ready()
	env.s.restarts.edit("PIXEL-1", func(f *phoneFacts) { *f = phoneFacts{} })
	ctx, cancel := context.WithCancel(context.Background())
	var wg sync.WaitGroup
	wg.Add(2)
	go func() { defer wg.Done(); env.s.prep.watchPasscodes(ctx) }()
	go func() { defer wg.Done(); env.s.prep.watchUnlocks(ctx) }()
	env.s.prep.passcodesSoon()
	waitFor(t, func() bool { return env.device("PIXEL-1").Passcode == phonestate.PasscodeNone })
	cancel()
	wg.Wait()
}

func TestAutoRestartConfig(t *testing.T) {
	for raw, off := range map[string]bool{"": false, `, "autoRestart": true`: false, `, "autoRestart": false`: true} {
		cfg, err := netshape.ParseConfig([]byte(`{"hubDevices": [{"id": "PIXEL-1"` + raw + `}]}`))
		if err != nil {
			t.Fatal(err)
		}
		if got := cfg.Devices["PIXEL-1"].NoAutoRestart; got != off {
			t.Errorf("%q: off %v", raw, got)
		}
	}
	if _, err := netshape.ParseConfig([]byte(`{"hubDevices": [{"id": "PIXEL-1", "autoRestart": "no"}]}`)); err == nil {
		t.Error("a string is no setting")
	}
}
