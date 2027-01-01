package hubd

import (
	"context"
	"fmt"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
)

// wakeEnv is a hub that prepares n iPhones (IPHONE-1 … IPHONE-n) and an
// Android phone, with a fake maintenance session that records, in order,
// the iPhones it ran on and whether s.leaseMu was held as it ran.
type wakeEnv struct {
	*hubEnv
	mu    sync.Mutex
	ran   []string
	delay time.Duration
	// gate, when set, is waited on by each session after it is counted.
	gate chan struct{}
	// started is told each session's iPhone, when set.
	started chan string
	// underLock counts sessions run by a caller holding s.leaseMu.
	underLock atomic.Int32
	shells    atomic.Int32
}

func newWakeEnv(t *testing.T, n int, team bool) *wakeEnv {
	t.Helper()
	ids := []string{`{"id": "PIXEL-1"}`}
	phones := []daemon.DeviceInfo{prepPixel}
	for i := 1; i <= n; i++ {
		id := fmt.Sprintf("IPHONE-%d", i)
		ids = append(ids, fmt.Sprintf(`{"id": %q}`, id))
		phones = append(phones, daemon.DeviceInfo{ID: id, Platform: "ios", Kind: "device", Name: id, State: "connected", Ready: true})
	}
	cfg := `{"hubDevices": [` + strings.Join(ids, ", ") + `]`
	if team {
		cfg += `, "engine": {"wda": {"teamId": "TEAM000001", "bundleId": "com.example.mason.wda"}}`
	}
	cfg += `}`
	env := configuredEnv(t, cfg, func(c *daemon.Config) {
		c.PrepareDevices = true
		c.PrincipalKey, c.VerifyPrincipal = []byte("k"), testPrincipal
	})
	we := &wakeEnv{hubEnv: env}
	env.s.prep.iosStatus = func(ctx context.Context, id string, attached func()) (map[string]any, error) {
		// The session takes leaseMu itself: if its caller held it, the
		// caller (blocked on this session) never lets it go.
		got := make(chan struct{})
		go func() {
			env.s.leaseMu.Lock()
			close(got)
			env.s.leaseMu.Unlock()
		}()
		select {
		case <-got:
		case <-time.After(2 * time.Second):
			we.underLock.Add(1)
		}
		we.mu.Lock()
		we.ran = append(we.ran, id)
		delay, gate, started := we.delay, we.gate, we.started
		we.mu.Unlock()
		if started != nil {
			started <- id
		}
		if gate != nil {
			<-gate
		}
		time.Sleep(delay)
		attached()
		return statusWithIP(iphoneIP), nil
	}
	env.s.prep.adbShell = func(ctx context.Context, serial string) (string, error) {
		we.shells.Add(1)
		return wlan0Out, nil
	}
	env.mu.Lock()
	env.phones = phones
	env.mu.Unlock()
	pe := &prepEnv{hubEnv: env}
	for _, d := range phones {
		pe.waitPrep(d.ID, isState(daemon.PrepReady))
	}
	pe.settled()
	we.reset()
	return we
}

// reset forgets the sessions run so far.
func (e *wakeEnv) reset() {
	e.mu.Lock()
	e.ran = nil
	e.mu.Unlock()
}

func (e *wakeEnv) sessions() []string {
	e.mu.Lock()
	defer e.mu.Unlock()
	return append([]string(nil), e.ran...)
}

func (e *wakeEnv) set(delay time.Duration, gate chan struct{}, started chan string) {
	e.mu.Lock()
	e.delay, e.gate, e.started = delay, gate, started
	e.mu.Unlock()
}

// settled waits until no preparation, read or wake runs. The end of a lease
// starts its own from a teardown that outlasts the release's answer.
func (e *wakeEnv) settled() {
	e.t.Helper()
	if !e.s.teardowns.wait(20 * time.Second) {
		e.t.Fatal("a teardown still runs")
	}
	if !e.s.prep.runs.wait(20 * time.Second) {
		e.t.Fatal("reads still run")
	}
}

func (e *wakeEnv) acquire(id string) (*daemon.LeaseResult, time.Duration, error) {
	start := time.Now()
	l, err := e.remote.AcquireLease(context.Background(), daemon.LeaseRequest{Device: id, TTLSec: 600})
	return l, time.Since(start), err
}

// A release and an expiry each wake the iPhone once the teardown is done,
// never with s.leaseMu held; the address is not read again.
func TestWake_AtReleaseAndExpiry(t *testing.T) {
	env := newWakeEnv(t, 1, true)
	l := env.lease(env.remote, daemon.LeaseRequest{Device: "IPHONE-1", TTLSec: 600})
	if _, err := env.remote.ReleaseLease(context.Background(), l.Lease.ID); err != nil {
		t.Fatal(err)
	}
	env.settled()
	if got := env.sessions(); len(got) != 1 || got[0] != "IPHONE-1" {
		t.Fatalf("sessions at the release %v", got)
	}
	env.reset()
	env.lease(env.remote, daemon.LeaseRequest{Device: "IPHONE-1", TTLSec: 600})
	env.clock.advance(601 * time.Second)
	env.sweep()
	env.settled()
	if got := env.sessions(); len(got) != 1 {
		t.Fatalf("sessions at the expiry %v", got)
	}
	if env.underLock.Load() != 0 {
		t.Fatal("a wake ran under leaseMu")
	}
	if d := (&prepEnv{hubEnv: env.hubEnv}).device("IPHONE-1"); !d.Available || d.Prep.State != daemon.PrepReady {
		t.Fatalf("after the wakes %+v", d.Prep)
	}
}

// A released iPhone stays leasable while its wake waits for the lane (no
// hold), and a lease request then cancels the wake; once a wake has the
// lane it holds the phone, and a lease waits for that one wake only.
func TestWake_LeaseEndHoldOnlyDuringItsWake(t *testing.T) {
	env := newWakeEnv(t, 1, true)
	lane := env.s.prep.lanes["ios"]
	l := env.lease(env.remote, daemon.LeaseRequest{Device: "IPHONE-1", TTLSec: 600})
	lane.Lock()
	if _, err := env.remote.ReleaseLease(context.Background(), l.Lease.ID); err != nil {
		lane.Unlock()
		t.Fatal(err)
	}
	waitFor(t, func() bool {
		env.s.prep.mu.Lock()
		defer env.s.prep.mu.Unlock()
		return env.s.prep.recs["IPHONE-1"].wakeQueued
	})
	if env.s.prep.hold("IPHONE-1") != nil {
		lane.Unlock()
		t.Fatal("held while its wake waits for the lane")
	}
	l2, took, err := env.acquire("IPHONE-1")
	lane.Unlock()
	if err != nil || took > time.Second {
		t.Fatalf("lease during a queued wake: %v after %v", err, took)
	}
	env.settled()
	if got := env.sessions(); len(got) != 0 {
		t.Fatalf("a cancelled wake ran: %v", got)
	}
	// A wake that has the lane holds the phone; the lease waits for it.
	gate, started := make(chan struct{}), make(chan string, 1)
	env.set(0, gate, started)
	if _, err := env.remote.ReleaseLease(context.Background(), l2.Lease.ID); err != nil {
		t.Fatal(err)
	}
	<-started
	if env.s.prep.hold("IPHONE-1") == nil {
		close(gate)
		t.Fatal("no hold during the wake")
	}
	go func() {
		time.Sleep(200 * time.Millisecond)
		close(gate)
	}()
	if _, took, err := env.acquire("IPHONE-1"); err != nil || took < 150*time.Millisecond {
		t.Fatalf("lease during the wake: %v after %v", err, took)
	}
	env.settled()
}

// A wake whose session fails is only logged: the iPhone stays ready, with
// its address, and leasable.
func TestWake_FailureKeepsThePhoneReady(t *testing.T) {
	env := newWakeEnv(t, 1, true)
	env.s.prep.iosStatus = func(ctx context.Context, id string, attached func()) (map[string]any, error) {
		return nil, fmt.Errorf("WebDriverAgent did not answer")
	}
	env.s.prep.tick()
	env.settled()
	d := (&prepEnv{hubEnv: env.hubEnv}).device("IPHONE-1")
	if d.Prep.State != daemon.PrepReady || !d.Available || d.Address == nil {
		t.Fatalf("after a failed wake %+v %+v", d.Prep, d.Address)
	}
}

// A wake that overruns its share of the tick counts as one that failed: the
// ticks that pass over the iPhone double up to wakeBackoffMax, so a slow phone
// does not keep the lane, and a wake within its share ends it.
func TestWake_FailingWakesBackOff(t *testing.T) {
	env := newWakeEnv(t, 1, true)
	tickWakeShare = 50 * time.Millisecond
	t.Cleanup(func() { tickWakeShare = 20 * time.Second })
	var sessions atomic.Int32
	var delay atomic.Int64
	delay.Store(int64(80 * time.Millisecond))
	env.s.prep.mu.Lock()
	env.s.prep.iosStatus = func(ctx context.Context, id string, attached func()) (map[string]any, error) {
		sessions.Add(1)
		time.Sleep(time.Duration(delay.Load()))
		attached()
		return statusWithIP(iphoneIP), nil
	}
	env.s.prep.mu.Unlock()
	// Each tick's sessions: 1 for a wake, 0 for a tick that skips it.
	ticks := func(n int) []int {
		var out []int
		for i := 0; i < n; i++ {
			before := sessions.Load()
			env.s.prep.tick()
			env.settled()
			out = append(out, int(sessions.Load()-before))
		}
		return out
	}
	want := []int{1, 0, 1, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1}
	if got := ticks(len(want)); fmt.Sprint(got) != fmt.Sprint(want) {
		t.Fatalf("overrunning wakes per tick %v, want %v", got, want)
	}
	pe := &prepEnv{hubEnv: env.hubEnv}
	if d := pe.device("IPHONE-1"); d.Prep.State != daemon.PrepReady || !d.Available {
		t.Fatalf("after overrunning wakes %+v", d.Prep)
	}
	// Once its back-off has run out, a wake that works ends it.
	tickWakeShare = 20 * time.Second
	delay.Store(0)
	ticks(10)
	if got := ticks(3); fmt.Sprint(got) != "[1 1 1]" {
		t.Fatalf("wakes per tick after one worked %v, want one each", got)
	}
}

// A wake whose session fails has the next tick read the iPhone, and that read
// decides: a driver that does not start takes it out until its retry.
func TestWake_AFailedSessionIsReadAtTheNextTick(t *testing.T) {
	env := newWakeEnv(t, 1, true)
	pe := &prepEnv{hubEnv: env.hubEnv}
	var sessions atomic.Int32
	env.s.prep.mu.Lock()
	env.s.prep.iosStatus = func(context.Context, string, func()) (map[string]any, error) {
		sessions.Add(1)
		return nil, startErr("IPHONE-1", notAnswering)
	}
	env.s.prep.mu.Unlock()
	for i, want := range []struct {
		sessions int32
		ready    bool
	}{{1, true}, {2, false}, {2, false}} {
		env.s.prep.tick()
		env.settled()
		if d := pe.device("IPHONE-1"); sessions.Load() != want.sessions || d.Ready != want.ready {
			t.Fatalf("after tick %d: %d sessions, %+v %+v", i+1, sessions.Load(), d.Ready, d.Prep)
		}
	}
}

// Wakes whose sessions fail, on an iPhone whose reads work, back off: each has
// the next tick read the phone, and then 1, 2, 4 ticks pass over it.
func TestWake_FailingSessionsBackOff(t *testing.T) {
	env := newWakeEnv(t, 1, true)
	p := env.s.prep
	var sessions atomic.Int32
	p.mu.Lock()
	rec := p.recs["IPHONE-1"]
	p.iosStatus = func(_ context.Context, _ string, attached func()) (map[string]any, error) {
		sessions.Add(1)
		p.mu.Lock()
		wake := rec.retryAt.IsZero()
		p.mu.Unlock()
		if wake {
			return nil, startErr("IPHONE-1", notAnswering)
		}
		attached()
		return statusWithIP(iphoneIP), nil
	}
	p.mu.Unlock()
	var got []int
	for range 13 {
		before := sessions.Load()
		p.tick()
		env.settled()
		got = append(got, int(sessions.Load()-before))
	}
	if want := "[1 1 0 1 1 0 0 1 1 0 0 0 0]"; fmt.Sprint(got) != want {
		t.Fatalf("sessions per tick %v, want %s", got, want)
	}
}

// A wake whose session works but whose wake fails (a passcode) backs off
// as a failed session does, and the address that session read is kept:
// such an iPhone is not attached and held every tick.
func TestWake_FailedWakeInAWorkingSessionBacksOff(t *testing.T) {
	env := newWakeEnv(t, 1, true)
	var sessions atomic.Int32
	env.s.prep.mu.Lock()
	env.s.prep.iosStatus = func(ctx context.Context, id string, attached func()) (map[string]any, error) {
		sessions.Add(1)
		attached()
		return statusWithIP(iphoneIP), &daemon.WakeError{Err: fmt.Errorf("device has a passcode")}
	}
	env.s.prep.mu.Unlock()
	var got []int
	for i := 0; i < 6; i++ {
		before := sessions.Load()
		env.s.prep.tick()
		env.settled()
		got = append(got, int(sessions.Load()-before))
	}
	if fmt.Sprint(got) != "[1 0 1 0 0 1]" {
		t.Fatalf("failing wakes per tick %v, want [1 0 1 0 0 1]", got)
	}
	// A due read whose wake fails keeps the address it read.
	readAt := (&prepEnv{hubEnv: env.hubEnv}).device("IPHONE-1").Address.ReadAt
	env.clock.advance(31 * time.Minute)
	env.s.prep.mu.Lock()
	env.s.prep.recs["IPHONE-1"].wakeSkips = 0
	env.s.prep.mu.Unlock()
	env.s.prep.tick()
	env.settled()
	d := (&prepEnv{hubEnv: env.hubEnv}).device("IPHONE-1")
	if d.Prep.State != daemon.PrepReady || !d.Available || d.Address == nil || d.Address.IPv4 != iphoneIP || d.Address.ReadAt == readAt {
		t.Fatalf("after failed wakes %+v %+v (read at %s before)", d.Prep, d.Address, readAt)
	}
}

// A wake whose address read fell due while it waited for the lane, and
// whose session fails, is logged too: the iPhone is not marked failed, and
// the address stays due for the tick's own read, which does mark a
// WebDriverAgent that does not work.
func TestWake_DueFailureKeepsThePhoneReady(t *testing.T) {
	env := newWakeEnv(t, 1, true)
	lane := env.s.prep.lanes["ios"]
	l := env.lease(env.remote, daemon.LeaseRequest{Device: "IPHONE-1", TTLSec: 6000})
	lane.Lock()
	if _, err := env.remote.ReleaseLease(context.Background(), l.Lease.ID); err != nil {
		lane.Unlock()
		t.Fatal(err)
	}
	waitFor(t, func() bool {
		env.s.prep.mu.Lock()
		defer env.s.prep.mu.Unlock()
		return env.s.prep.recs["IPHONE-1"].wakeQueued
	})
	env.clock.advance(31 * time.Minute)
	env.s.prep.mu.Lock()
	env.s.prep.iosStatus = func(ctx context.Context, id string, attached func()) (map[string]any, error) {
		return nil, fmt.Errorf("WebDriverAgent did not answer")
	}
	env.s.prep.mu.Unlock()
	lane.Unlock()
	env.settled()
	pe := &prepEnv{hubEnv: env.hubEnv}
	if d := pe.device("IPHONE-1"); d.Prep.State != daemon.PrepReady || !d.Available {
		t.Fatalf("after a failed due wake %+v", d.Prep)
	}
	env.s.prep.mu.Lock()
	due := env.s.prep.dueLocked(env.s.prep.recs["IPHONE-1"], env.s.prep.now())
	env.s.prep.mu.Unlock()
	if !due {
		t.Fatal("the address is no longer due after a failed wake")
	}
	env.s.prep.tick()
	env.settled()
	if d := pe.device("IPHONE-1"); d.Prep.State != daemon.PrepFailed {
		t.Fatalf("the tick's due read of a failing WebDriverAgent %+v", d.Prep)
	}
}

// Ends other than a release or expiry, Android phones, and a hub with no
// WebDriverAgent team never wake.
func TestWake_NotForOtherEndsAndroidOrNoTeam(t *testing.T) {
	env := newWakeEnv(t, 1, true)
	for _, reason := range []string{endRemoved, endHubStopped, endAttachFailed, endDeleted} {
		res := env.lease(env.remote, daemon.LeaseRequest{Device: "IPHONE-1", TTLSec: 600})
		e := env.s.leases.lookup(res.Lease.ID)
		env.s.leaseMu.Lock()
		td := env.s.endLeaseLocked(e, reason)
		env.s.leaseMu.Unlock()
		td()
		env.settled()
		if got := env.sessions(); len(got) != 0 {
			t.Fatalf("%s woke it: %v", reason, got)
		}
	}
	shells := env.shells.Load()
	l := env.lease(env.remote, daemon.LeaseRequest{Device: "PIXEL-1", TTLSec: 600})
	if _, err := env.remote.ReleaseLease(context.Background(), l.Lease.ID); err != nil {
		t.Fatal(err)
	}
	env.settled()
	if env.shells.Load() != shells || len(env.sessions()) != 0 {
		t.Fatal("an Android release was woken")
	}

	noTeam := newWakeEnv(t, 1, false)
	l = noTeam.lease(noTeam.remote, daemon.LeaseRequest{Device: "IPHONE-1", TTLSec: 600})
	if _, err := noTeam.remote.ReleaseLease(context.Background(), l.Lease.ID); err != nil {
		t.Fatal(err)
	}
	noTeam.s.prep.tick()
	noTeam.settled()
	if got := noTeam.sessions(); len(got) != 0 {
		t.Fatalf("woken with no team: %v", got)
	}
}

// Each idle tick wakes every idle iPhone, one at a time, never under
// leaseMu, and holds none while they wait; a leased one is skipped, as is
// one already being read.
func TestWake_IdleTickWakesEachIdleIPhone(t *testing.T) {
	env := newWakeEnv(t, 3, true)
	env.lease(env.remote, daemon.LeaseRequest{Device: "IPHONE-2", TTLSec: 600})
	env.reset()
	lane := env.s.prep.lanes["ios"]
	lane.Lock()
	env.s.prep.tick()
	for _, id := range []string{"IPHONE-1", "IPHONE-2", "IPHONE-3"} {
		if env.s.prep.hold(id) != nil {
			lane.Unlock()
			t.Fatalf("the tick holds %s while its wake waits", id)
		}
	}
	// A phone being read when its turn comes is skipped.
	env.s.prep.mu.Lock()
	env.s.prep.recs["IPHONE-3"].running = true
	env.s.prep.mu.Unlock()
	lane.Unlock()
	env.settled()
	if got := env.sessions(); len(got) != 1 || got[0] != "IPHONE-1" {
		t.Fatalf("tick sessions %v, want IPHONE-1 alone", got)
	}
	env.s.prep.mu.Lock()
	env.s.prep.recs["IPHONE-3"].running = false
	env.s.prep.mu.Unlock()
	env.reset()
	env.s.prep.tick()
	env.settled()
	if got := env.sessions(); len(got) != 2 || got[0] != "IPHONE-1" || got[1] != "IPHONE-3" {
		t.Fatalf("second tick sessions %v", got)
	}
	if env.underLock.Load() != 0 {
		t.Fatal("a wake ran under leaseMu")
	}
	// A phone whose address is due is read (its session wakes it too),
	// not woken a second time.
	env.reset()
	env.clock.advance(31 * time.Minute)
	env.s.prep.tick()
	env.settled()
	if got := env.sessions(); len(got) != 2 {
		t.Fatalf("due tick sessions %v", got)
	}
}

// The tick's wakes stop once its lane share is spent; the iPhones not
// reached are woken first at the next tick.
func TestWake_IdleTickShare(t *testing.T) {
	env := newWakeEnv(t, 3, true)
	tickWakeShare = 150 * time.Millisecond
	t.Cleanup(func() { tickWakeShare = 20 * time.Second })
	env.s.prep.mu.Lock()
	env.s.prep.lastWake = 0
	env.s.prep.mu.Unlock()
	env.set(100*time.Millisecond, nil, nil)
	env.s.prep.tick()
	env.settled()
	first := env.sessions()
	if len(first) != 1 || first[0] != "IPHONE-1" {
		t.Fatalf("first tick %v, want IPHONE-1 alone", first)
	}
	env.s.prep.mu.Lock()
	missed := env.s.prep.recs["IPHONE-2"].wakeFirst && env.s.prep.recs["IPHONE-3"].wakeFirst
	env.s.prep.mu.Unlock()
	if !missed {
		t.Fatal("the iPhones not reached are not marked first")
	}
	env.reset()
	env.s.prep.tick()
	env.settled()
	if got := env.sessions(); len(got) != 1 || got[0] != "IPHONE-2" {
		t.Fatalf("second tick %v, want IPHONE-2 first", got)
	}
}

// One slow wake (lastWake past the share) never stops later ticks: each
// tick's first wake still runs, and the normal wakes after it then fit.
func TestWake_IdleTickAfterASlowWake(t *testing.T) {
	env := newWakeEnv(t, 3, true)
	tickWakeShare = 150 * time.Millisecond
	t.Cleanup(func() { tickWakeShare = 20 * time.Second })
	env.s.prep.mu.Lock()
	env.s.prep.lastWake = probeHoldMax
	env.s.prep.mu.Unlock()
	env.set(10*time.Millisecond, nil, nil)
	env.s.prep.tick()
	env.settled()
	if got := env.sessions(); len(got) != 3 || got[0] != "IPHONE-1" || got[1] != "IPHONE-2" || got[2] != "IPHONE-3" {
		t.Fatalf("tick after a slow wake %v, want every iPhone in order", got)
	}
	env.s.prep.mu.Lock()
	last := env.s.prep.lastWake
	env.s.prep.mu.Unlock()
	if last >= tickWakeShare {
		t.Fatalf("lastWake %v after normal wakes", last)
	}
	// A tick whose first wake is itself slow wakes only that one; the
	// next tick starts again with the iPhones it did not reach.
	env.reset()
	env.set(200*time.Millisecond, nil, nil)
	env.s.prep.tick()
	env.settled()
	if got := env.sessions(); len(got) != 1 || got[0] != "IPHONE-1" {
		t.Fatalf("tick with a slow first wake %v, want IPHONE-1 alone", got)
	}
	env.reset()
	env.set(10*time.Millisecond, nil, nil)
	env.s.prep.tick()
	env.settled()
	if got := env.sessions(); len(got) == 0 || got[0] != "IPHONE-2" {
		t.Fatalf("tick after the slow one %v, want IPHONE-2 first", got)
	}
}

// A lease request on an idle iPhone during a tick waits at most for the
// one wake that holds that phone, never for the walk.
func TestWake_LeaseDuringTickWaitsOneWake(t *testing.T) {
	env := newWakeEnv(t, 3, true)
	env.set(300*time.Millisecond, nil, nil)
	started := make(chan string, 3)
	env.mu.Lock()
	env.started = started
	env.mu.Unlock()
	env.s.prep.tick()
	if id := <-started; id != "IPHONE-1" {
		t.Fatalf("first wake on %s", id)
	}
	// IPHONE-3's wake is still queued behind IPHONE-1 and IPHONE-2.
	_, took, err := env.acquire("IPHONE-3")
	if err != nil || took > 200*time.Millisecond {
		t.Fatalf("lease while its wake is queued: %v after %v", err, took)
	}
	// IPHONE-1 is being woken: the lease waits for that one wake.
	_, took, err = env.acquire("IPHONE-1")
	if err != nil || took > 600*time.Millisecond {
		t.Fatalf("lease during its wake: %v after %v", err, took)
	}
	go func() {
		for range started {
		}
	}()
	env.settled()
	for _, id := range env.sessions() {
		if id == "IPHONE-3" {
			t.Fatal("a leased iPhone's queued wake ran")
		}
	}
	close(started)
}

// A selector lease that matches only an iPhone an idle tick is waking
// waits for that wake, as a lease by id does, instead of answering
// DEVICE_IN_USE; the maintenance session's attachment does not count
// against it. With the wake bound spent it gives up and answers 409.
func TestWake_SelectorLeaseWaitsForTheTicksWake(t *testing.T) {
	env := newWakeEnv(t, 1, true)
	inner := env.s.prep.iosStatus
	env.s.prep.iosStatus = func(ctx context.Context, id string, attached func()) (map[string]any, error) {
		env.s.Registry().MarkAttached(daemon.DeviceInfo{ID: id, Platform: "ios", Kind: "device"})
		defer env.s.Registry().MarkDetached(id)
		return inner(ctx, id, attached)
	}
	sel := daemon.LeaseRequest{Select: &daemon.LeaseSelector{Platform: "ios"}, TTLSec: 600}
	gate, started := make(chan struct{}), make(chan string, 1)
	env.set(0, gate, started)
	env.s.prep.tick()
	<-started
	if env.s.prep.hold("IPHONE-1") == nil {
		close(gate)
		t.Fatal("no hold during the tick's wake")
	}
	go func() {
		time.Sleep(200 * time.Millisecond)
		close(gate)
	}()
	start := time.Now()
	l, err := env.remote.AcquireLease(context.Background(), sel)
	if took := time.Since(start); err != nil || took < 150*time.Millisecond {
		t.Fatalf("selector lease during the wake: %v after %v", err, took)
	}
	if l.Lease.Device != "IPHONE-1" {
		t.Fatalf("leased %s", l.Lease.Device)
	}
	env.settled()
	if _, err := env.remote.ReleaseLease(context.Background(), l.Lease.ID); err != nil {
		t.Fatal(err)
	}
	env.settled()

	// A hold that outlasts the wait is passed over: 409.
	probeHoldMax = 200 * time.Millisecond
	t.Cleanup(func() { probeHoldMax = 60 * time.Second })
	gate, started = make(chan struct{}), make(chan string, 1)
	env.set(0, gate, started)
	env.s.prep.tick()
	<-started
	start = time.Now()
	_, err = env.remote.AcquireLease(context.Background(), sel)
	took := time.Since(start)
	close(gate)
	env.settled()
	if err == nil || codeOf(t, err) != daemon.CodeDeviceInUse || took < 200*time.Millisecond {
		t.Fatalf("selector lease past the wait: %v after %v", err, took)
	}
}

// A selector lease whose listing showed the iPhone busy with a wake that
// ended before the lease looked at its hold is granted: there is nothing
// left to wait for, and the phone is free. Here the test holds the lease
// lock while the wake ends, as a slow listing or another lease call does.
func TestWake_SelectorLeaseAfterAWakeThatEndedSinceItsListing(t *testing.T) {
	env := newWakeEnv(t, 1, true)
	inner := env.s.prep.iosStatus
	env.s.prep.iosStatus = func(ctx context.Context, id string, attached func()) (map[string]any, error) {
		env.s.Registry().MarkAttached(daemon.DeviceInfo{ID: id, Platform: "ios", Kind: "device"})
		defer env.s.Registry().MarkDetached(id)
		return inner(ctx, id, attached)
	}
	gate, started := make(chan struct{}), make(chan string, 1)
	env.set(0, gate, started)
	env.s.prep.tick()
	<-started
	for !env.s.leaseMu.TryLock() {
		time.Sleep(time.Millisecond)
	}
	got := make(chan error, 1)
	go func() {
		l, err := env.remote.AcquireLease(context.Background(), daemon.LeaseRequest{Select: &daemon.LeaseSelector{Platform: "ios"}, TTLSec: 600})
		if err == nil && l.Lease.Device != "IPHONE-1" {
			err = fmt.Errorf("leased %s", l.Lease.Device)
		}
		got <- err
	}()
	// The request lists the devices and then waits for the lock. Were this
	// too short, it would list the phone free, which is granted as well.
	time.Sleep(300 * time.Millisecond)
	close(gate)
	env.settled()
	env.s.leaseMu.Unlock()
	if err := <-got; err != nil {
		t.Fatalf("selector lease after the wake: %v", err)
	}
}

// teardownHold has nothing to do for a device with no record, and a due
// read whose record was dropped before it ran returns at once.
func TestWake_TeardownHoldNoRecordOrDropped(t *testing.T) {
	env := newWakeEnv(t, 1, true)
	p := env.s.prep
	if p.teardownHold("NOT-PREPARED", nil, true) != nil {
		t.Fatal("a device with no record got a teardown read")
	}
	env.clock.advance(31 * time.Minute)
	read := p.teardownHold("IPHONE-1", nil, true)
	if read == nil || p.hold("IPHONE-1") == nil {
		t.Fatal("no held read for a due address")
	}
	p.drop("IPHONE-1", "is gone")
	done := make(chan struct{})
	go func() {
		read()
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("the read of a dropped record did not return")
	}
	if got := env.sessions(); len(got) != 0 {
		t.Fatalf("a dropped record was read: %v", got)
	}
}
