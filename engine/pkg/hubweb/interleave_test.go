package hubweb

// interleave_test.go: the dashboard push's coalescing replayed as fixed
// event sequences, first on pushState itself, then through feed.run with a
// controlled source, polls, gap timer and clock. Nothing sleeps: the test
// waits only on channels, under findingWatchdog.

import (
	"context"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
)

// pushOp is one input to pushState and what it must return.
type pushOp struct {
	name    string
	apply   func(s *pushState, t0 time.Time) any
	returns any
}

func pushRequest(at time.Duration, snapshot bool, clients int, want pushAction) pushOp {
	return pushOp{"request", func(s *pushState, t0 time.Time) any { return s.request(t0.Add(at), snapshot, clients) }, want}
}

func pushScanDone(epoch uint64, current bool) pushOp {
	return pushOp{"scanDone", func(s *pushState, _ time.Time) any { return s.scanDone(epoch) }, current}
}

func pushGapElapsed() pushOp {
	return pushOp{"gapElapsed", func(s *pushState, _ time.Time) any { s.gapElapsed(); return nil }, nil}
}

func pushLastClientLeft() pushOp {
	return pushOp{"lastClientLeft", func(s *pushState, _ time.Time) any { s.lastClientLeft(); return nil }, nil}
}

func TestInterleavePush(t *testing.T) {
	const gap = 2 * time.Second
	t0 := time.Date(2026, 11, 29, 12, 0, 0, 0, time.UTC)
	scan := pushAction{scan: true}
	none := pushAction{}
	for _, tc := range []struct {
		name  string
		from  pushState
		ops   []pushOp
		state pushState
	}{
		{"idle, no browser: nothing", pushState{},
			[]pushOp{pushRequest(0, false, 0, none), pushRequest(0, true, 0, none)},
			pushState{}},
		{"idle, first browser: scan at once", pushState{started: t0},
			[]pushOp{pushRequest(0, false, 1, scan)},
			pushState{phase: pushScanning, started: t0}},
		{"idle past the gap: scan", pushState{started: t0},
			[]pushOp{pushRequest(gap, true, 1, scan)},
			pushState{phase: pushScanning, started: t0.Add(gap)}},
		{"idle within the gap: arm the rest of it", pushState{started: t0},
			[]pushOp{pushRequest(500*time.Millisecond, true, 1, pushAction{wait: 1500 * time.Millisecond})},
			pushState{phase: pushGap, started: t0}},
		{"scanning: a request is wanted", pushState{phase: pushScanning, started: t0},
			[]pushOp{pushRequest(time.Hour, true, 1, none), pushRequest(time.Hour, false, 3, none)},
			pushState{phase: pushScanning, wanted: true, started: t0}},
		{"scanning, no browser: nothing wanted", pushState{phase: pushScanning, started: t0},
			[]pushOp{pushRequest(0, true, 0, none)},
			pushState{phase: pushScanning, started: t0}},
		{"gap: a request is wanted, the gap's end scans", pushState{phase: pushGap, started: t0},
			[]pushOp{pushRequest(time.Second, true, 1, none), pushGapElapsed(), pushRequest(gap, true, 1, scan)},
			pushState{phase: pushScanning, started: t0.Add(gap)}},
		{"gapElapsed outside the gap changes nothing", pushState{phase: pushScanning, started: t0, wanted: true},
			[]pushOp{pushGapElapsed()},
			pushState{phase: pushScanning, started: t0, wanted: true}},
		{"current result: idle", pushState{phase: pushScanning, started: t0, epoch: 3},
			[]pushOp{pushScanDone(3, true)},
			pushState{started: t0, epoch: 3}},
		{"current result with a wanted request: idle, still wanted", pushState{phase: pushScanning, started: t0, wanted: true},
			[]pushOp{pushScanDone(0, true)},
			pushState{started: t0, wanted: true}},
		{"leave while scanning: the scan is stale", pushState{phase: pushScanning, started: t0, wanted: true},
			[]pushOp{pushLastClientLeft()},
			pushState{started: t0, epoch: 1, stale: 1}},
		{"leave in the gap: idle, the next browser scans at once", pushState{phase: pushGap, started: t0, wanted: true},
			[]pushOp{pushLastClientLeft(), pushRequest(time.Millisecond, false, 1, scan)},
			pushState{phase: pushScanning, started: t0.Add(time.Millisecond), epoch: 1}},
		{"leave while idle: only the epoch moves", pushState{started: t0, epoch: 4},
			[]pushOp{pushLastClientLeft()},
			pushState{started: t0, epoch: 5}},
		{"a stale result is dropped and uncounted, the scan in flight stays", pushState{phase: pushScanning, started: t0, epoch: 1, stale: 1},
			[]pushOp{pushScanDone(0, false)},
			pushState{phase: pushScanning, started: t0, epoch: 1}},
		{"two stale scans: a request is only wanted", pushState{started: t0, epoch: 2, stale: 2},
			[]pushOp{pushRequest(time.Hour, false, 1, none)},
			pushState{started: t0, epoch: 2, stale: 2, wanted: true}},
		{"leave and reconnect during a slow scan: at most two in flight", pushState{},
			[]pushOp{
				pushRequest(0, false, 1, scan), pushLastClientLeft(),
				pushRequest(0, false, 1, scan), pushLastClientLeft(),
				pushRequest(0, false, 1, none), pushLastClientLeft(),
				pushRequest(0, false, 1, none),
				pushScanDone(0, false), pushRequest(0, false, 1, scan),
				pushScanDone(1, false),
				pushScanDone(3, true),
			},
			pushState{started: t0, epoch: 3}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s := tc.from
			s.gap = gap
			for i, op := range tc.ops {
				if got := op.apply(&s, t0); got != op.returns {
					t.Fatalf("op %d %s returned %+v, want %+v (state %+v)", i, op.name, got, op.returns, s)
				}
			}
			want := tc.state
			want.gap = gap
			if s != want {
				t.Fatalf("state %+v, want %+v", s, want)
			}
		})
	}

	for _, tc := range []struct {
		name  string
		steps []pushStep
	}{
		{"first browser: scan at once", []pushStep{
			connect(1), started(1), release(1), frameFrom(1, 1),
		}},
		{"polls during a scan: one scan after", []pushStep{
			connect(1), started(1), poll(), poll(), deviceEvent(), advance(3 * time.Second), release(1), frameFrom(1, 1),
			started(2), release(2), frameFrom(1, 2), noScan(), noTimer(),
		}},
		{"polls within the gap: one timer, one scan", []pushStep{
			connect(1), started(1), release(1), frameFrom(1, 1),
			advance(500 * time.Millisecond), poll(), armed(1500 * time.Millisecond), poll(), poll(), noTimer(), noScan(),
			advance(1500 * time.Millisecond), fire(), started(2), release(2), frameFrom(1, 2), noScan(), noTimer(),
		}},
		{"device events during the gap: no extra scan", []pushStep{
			connect(1), started(1), release(1), frameFrom(1, 1),
			poll(), armed(2 * time.Second), deviceEvent(), deviceEvent(), noTimer(), noScan(),
			advance(2 * time.Second), fire(), started(2), release(2), frameFrom(1, 2), noScan(), noTimer(),
		}},
		{"polls and device events with no browser: no scan", []pushStep{
			poll(), deviceEvent(), leaseEvent(), noScan(), noTimer(), connect(1), started(1), release(1), frameFrom(1, 1),
		}},
		{"last browser leaves in the gap: the next browser's snapshot is sent at once", []pushStep{
			connect(1), started(1), release(1), frameFrom(1, 1), poll(), armed(2 * time.Second),
			leave(1), connect(2), started(2), release(2), frameFrom(2, 2),
			fire(), noScan(), noTimer(),
		}},
		{"last browser leaves mid-scan, the stale result arrives, then the next browser", []pushStep{
			connect(1), started(1), leave(1), release(1), connect(2), started(2), release(2), frameFrom(2, 2), noScan(),
		}},
		{"last browser leaves mid-scan, the next browser arrives before the stale result", []pushStep{
			connect(1), started(1), leave(1), connect(2), started(2), release(1), noFrame(2),
			// Still scanning: a poll is only wanted.
			poll(), noTimer(),
			release(2), frameFrom(2, 2), armed(2 * time.Second), mostInFlight(2),
		}},
		{"leave and reconnect three times during one slow scan", []pushStep{
			connect(1), started(1), leave(1), connect(2), started(2),
			leave(2), connect(3), noScan(), leave(3), connect(4), noScan(), noTimer(),
			release(1), started(3), release(2), noFrame(4), release(3), frameFrom(4, 3), mostInFlight(2),
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			r := newPushRig(t)
			for _, step := range tc.steps {
				step(r)
			}
		})
	}

	t.Run("scanInto with a full results channel returns once the hub stops", func(t *testing.T) {
		ctx, cancel := context.WithCancel(t.Context())
		cancel()
		results := make(chan scanResult, 1)
		results <- scanResult{epoch: 1}
		done := make(chan struct{})
		go func() {
			defer close(done)
			scanInto(ctx, source{scan: func(context.Context) inventory { return inventory{} }}, 7, results)
		}()
		awaitReceive(t, "scanInto's return", done)
		if len(results) != 1 || (<-results).epoch != 1 {
			t.Fatal("scanInto sent after the hub stopped")
		}
	})
}

// pushRig runs a feed on controlled channels: the test sends its polls and
// events, moves its clock, releases each scan and fires each gap timer.
type pushRig struct {
	t       *testing.T
	f       *feed
	events  chan daemon.Event
	polls   chan time.Time
	clock   *findingClock
	scans   *indexedScans
	timers  chan armedTimer
	timer   chan time.Time
	clients map[int]chan []byte
}

type armedTimer struct {
	wait time.Duration
	fire chan time.Time
}

type pushStep func(r *pushRig)

func newPushRig(t *testing.T) *pushRig {
	r := &pushRig{t: t, events: make(chan daemon.Event), polls: make(chan time.Time), clock: newFindingClock(),
		scans: newIndexedScans(8), timers: make(chan armedTimer, 16), clients: map[int]chan []byte{}}
	r.f = newFeed(r.scans.source())
	r.f.after = func(d time.Duration) <-chan time.Time {
		c := make(chan time.Time, 1)
		r.timers <- armedTimer{d, c}
		return c
	}
	ctx, cancel := context.WithCancel(t.Context())
	go r.f.run(ctx, r.events, r.polls, r.clock.Now)
	t.Cleanup(func() { cancel(); <-r.f.done })
	return r
}

// sync returns once the loop has finished with every input sent before:
// it takes an ignored event only from its select.
func (r *pushRig) sync() { r.events <- daemon.Event{Type: "step"} }

func connect(i int) pushStep {
	return func(r *pushRig) {
		r.clients[i] = make(chan []byte, 1)
		r.f.add <- r.clients[i]
	}
}

func leave(i int) pushStep { return func(r *pushRig) { r.f.remove <- r.clients[i] } }

func poll() pushStep { return func(r *pushRig) { r.polls <- r.clock.Now() } }

func deviceEvent() pushStep {
	return func(r *pushRig) { r.events <- daemon.Event{Type: "device.booted"} }
}

func leaseEvent() pushStep {
	return func(r *pushRig) { r.events <- daemon.Event{Type: "lease.granted"} }
}

func advance(d time.Duration) pushStep { return func(r *pushRig) { r.clock.Advance(d) } }

func release(n int) pushStep { return func(r *pushRig) { close(r.scans.release[n]) } }

func started(n int) pushStep {
	return func(r *pushRig) {
		r.t.Helper()
		if got := awaitReceive(r.t, "a scan", r.scans.started); got != n {
			r.t.Fatalf("scan %d started, want %d", got, n)
		}
	}
}

func frameFrom(client, n int) pushStep {
	return func(r *pushRig) {
		r.t.Helper()
		if got := frame(r.t, r.clients[client]); got != n {
			r.t.Fatalf("browser %d got frame %d, want %d", client, got, n)
		}
	}
}

func noFrame(client int) pushStep {
	return func(r *pushRig) {
		r.t.Helper()
		r.sync()
		select {
		case body := <-r.clients[client]:
			r.t.Fatalf("browser %d got %s", client, body)
		default:
		}
	}
}

func noScan() pushStep {
	return func(r *pushRig) {
		r.t.Helper()
		r.sync()
		select {
		case n := <-r.scans.started:
			r.t.Fatalf("scan %d started", n)
		default:
		}
	}
}

func armed(wait time.Duration) pushStep {
	return func(r *pushRig) {
		r.t.Helper()
		r.sync()
		select {
		case a := <-r.timers:
			if a.wait != wait {
				r.t.Fatalf("gap timer armed for %v, want %v", a.wait, wait)
			}
			r.timer = a.fire
		default:
			r.t.Fatal("no gap timer armed")
		}
	}
}

func noTimer() pushStep {
	return func(r *pushRig) {
		r.t.Helper()
		r.sync()
		select {
		case a := <-r.timers:
			r.t.Fatalf("gap timer armed for %v", a.wait)
		default:
		}
	}
}

// fire fires the last armed gap timer; a dropped one is never read again.
func fire() pushStep { return func(r *pushRig) { r.timer <- r.clock.Now() } }

func mostInFlight(n int32) pushStep {
	return func(r *pushRig) {
		r.t.Helper()
		if got := r.scans.most.Load(); got != n {
			r.t.Fatalf("%d scans ran at once, want %d", got, n)
		}
	}
}
