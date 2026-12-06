package hubd

// interleave_test.go: the boot-duty book (dutyBook, classifyDuty,
// retryBootDuties), the journal load and the journal writer, replayed as
// fixed event sequences on a fake clock and controlled channels. Every
// wait is on a channel under the findings' watchdog
// (review_findings_test.go); nothing sleeps.

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
)

// dutyStep is one attempt's verdict at a fixed offset from t0, and the
// state it must leave: the wait until the next attempt, the attempts
// counted, and the absence's start as an offset (-1 for none). dropped
// expects the duty gone.
type dutyStep struct {
	at       time.Duration
	verdict  dutyVerdict
	listed   bool
	dropped  bool
	wait     time.Duration
	attempts int
	absent   time.Duration
}

func TestInterleaveBootDuty(t *testing.T) {
	t0 := time.Date(2026, 11, 8, 12, 0, 0, 0, time.UTC)
	duty := bootDuty{Device: "emulator-5554", AVD: "android:lab"}
	s := time.Second
	// misses builds n listed misses in a row, each at the time the one
	// before it allowed.
	misses := func(n int) []dutyStep {
		var steps []dutyStep
		at := time.Duration(0)
		for i := 1; i <= n; i++ {
			wait := retryDelay(i)
			steps = append(steps, dutyStep{at: at, verdict: dutyMissed, listed: true, wait: wait, attempts: min(i, bootDutyMaxAttempts), absent: -1})
			at += wait
		}
		return steps
	}
	eight := misses(8)
	for i, want := range []time.Duration{s, 2 * s, 4 * s, 8 * s, 16 * s, 32 * s, time.Minute, time.Minute} {
		if eight[i].wait != want {
			t.Fatalf("miss %d waits %v, want %v", i+1, eight[i].wait, want)
		}
	}
	rows := []struct {
		name  string
		steps []dutyStep
		drops int // log lines naming the drop
	}{
		{name: "miss ×8: next at +1, +2, +4 … +60, +60 s", steps: eight},
		{name: "40 listed misses: 60 s from the 7th on, attempts stays 7", steps: misses(40)},
		{name: "first absent miss sets absentSince, a listed miss clears it", steps: []dutyStep{
			{at: 0, verdict: dutyMissed, wait: s, attempts: 1, absent: 0},
			{at: s, verdict: dutyMissed, wait: 2 * s, attempts: 2, absent: 0},
			{at: 3 * s, verdict: dutyMissed, listed: true, wait: 4 * s, attempts: 3, absent: -1},
			{at: 7 * s, verdict: dutyMissed, wait: 8 * s, attempts: 4, absent: 7 * s},
		}},
		{name: "ownedElsewhere drops at once", steps: []dutyStep{{verdict: dutyOwnedElsewhere, listed: true, dropped: true}}, drops: 1},
		{name: "impossible drops at once", steps: []dutyStep{{verdict: dutyImpossible, dropped: true}}, drops: 1},
		{name: "gone after misses drops with one line", steps: []dutyStep{
			{at: 0, verdict: dutyMissed, wait: s, attempts: 1, absent: 0},
			{at: bootDutyAbsentFor, verdict: dutyGone, dropped: true},
		}, drops: 1},
		{name: "discharged drops silently", steps: []dutyStep{{verdict: dutyDischarged, listed: true, dropped: true}}},
		{name: "handed off drops silently", steps: []dutyStep{{verdict: dutyHandedOff, listed: true, dropped: true}}},
		{name: "a verdict after the drop changes nothing", steps: []dutyStep{
			{verdict: dutyDischarged, listed: true, dropped: true},
			{at: s, verdict: dutyGone, dropped: true},
		}},
	}
	for _, row := range rows {
		t.Run(row.name, func(t *testing.T) {
			logged := captureLog(t)
			var b dutyBook
			b.add(duty)
			if due := b.due(t0); len(due) != 1 {
				t.Fatal("a new duty is not due at once:", due)
			}
			for i, step := range row.steps {
				now := t0.Add(step.at)
				_, had := b.state(duty.key())
				dropped := b.record(duty.key(), step.verdict, step.listed, now)
				st, ok := b.state(duty.key())
				if ok == step.dropped || dropped != (had && step.dropped) {
					t.Fatalf("step %d: kept %t, dropped %t", i, ok, dropped)
				}
				if !ok {
					continue
				}
				wantAbsent := time.Time{}
				if step.absent >= 0 {
					wantAbsent = t0.Add(step.absent)
				}
				if st.next.Sub(now) != step.wait || st.attempts != step.attempts || !st.absentSince.Equal(wantAbsent) {
					t.Fatalf("step %d: next +%v, attempts %d, absent since %v", i, st.next.Sub(now), st.attempts, st.absentSince)
				}
				if due := b.due(st.next.Add(-time.Nanosecond)); len(due) != 0 {
					t.Fatalf("step %d: due before its next attempt", i)
				}
				if due := b.due(st.next); len(due) != 1 {
					t.Fatalf("step %d: not due at its next attempt", i)
				}
			}
			if n := strings.Count(logged(), "dropped the shutdown of emulator-5554"); n != row.drops {
				t.Fatalf("%d drop lines, want %d:\n%s", n, row.drops, logged())
			}
		})
	}

	t.Run("add restarts an existing state's pacing", func(t *testing.T) {
		var b dutyBook
		b.add(duty)
		// An older duty on the AVD has missed long enough to be at the cap
		// and near its drop when a lease that booted it again ends.
		for i := range bootDutyMaxAttempts {
			b.record(duty.key(), dutyMissed, false, t0.Add(time.Duration(i)*time.Minute))
		}
		moved := bootDuty{Device: "emulator-5556", AVD: duty.AVD}
		b.add(moved)
		st, _ := b.state(duty.key())
		if st.duty != moved || st.attempts != 0 || !st.next.IsZero() || !st.absentSince.IsZero() {
			t.Fatalf("%+v", st)
		}
		if due := b.due(t0); len(due) != 1 {
			t.Fatal("the re-added duty is not due at once:", due)
		}
		later := t0.Add(bootDutyAbsentFor)
		if v, _ := classifyDuty(st, nil, func(string) bool { return false }, nil, later); v != dutyMissed {
			t.Fatalf("the re-added duty's first miss is %v, want a miss", v)
		}
		b.record(duty.key(), dutyMissed, false, later)
		if st, _ = b.state(duty.key()); st.attempts != 1 || st.next.Sub(later) != bootDutyRetryFirst || !st.absentSince.Equal(later) {
			t.Fatalf("%+v", st)
		}
		b.add(bootDuty{Device: "SIM-1"})
		if got := b.all(); !slices.Equal(got, []bootDuty{{Device: "SIM-1"}, moved}) {
			t.Fatal(got)
		}
		b.drop("SIM-1")
		if got := b.all(); !slices.Equal(got, []bootDuty{moved}) {
			t.Fatal(got)
		}
	})

	t.Run("classifyDuty", func(t *testing.T) {
		lab := daemon.DeviceInfo{ID: "emulator-5556", Platform: "android", Kind: "emulator", Name: "Lab", State: "device", Ready: true}
		unknown := daemon.DeviceInfo{ID: "avd:Lab", Platform: "android", Kind: "emulator", Name: "Lab", State: "Unknown"}
		down := daemon.DeviceInfo{ID: "avd:Lab", Platform: "android", Kind: "emulator", Name: "Lab", State: "Shutdown"}
		for _, tc := range []struct {
			name    string
			duty    bootDuty
			absent  time.Duration // -1 for none
			live    []daemon.DeviceInfo
			owned   bool
			stopErr error
			verdict dutyVerdict
			listed  bool
			stopped bool
		}{
			{name: "emulator serial with no AVD", duty: bootDuty{Device: "emulator-5554"}, absent: -1, live: []daemon.DeviceInfo{lab}, verdict: dutyImpossible},
			{name: "resolved and free: stopped", duty: duty, absent: -1, live: []daemon.DeviceInfo{lab}, verdict: dutyDischarged, listed: true, stopped: true},
			{name: "confirmed shut down: discharged unstopped", duty: duty, absent: -1, live: []daemon.DeviceInfo{down}, verdict: dutyDischarged, listed: true},
			{name: "owned by another daemon", duty: duty, absent: -1, live: []daemon.DeviceInfo{lab}, owned: true, verdict: dutyOwnedElsewhere, listed: true},
			{name: "stop fails: missed, listed", duty: duty, absent: -1, live: []daemon.DeviceInfo{lab}, stopErr: errors.New("busy"), verdict: dutyMissed, listed: true, stopped: true},
			{name: "listed but unresolved: missed", duty: duty, absent: 0, live: []daemon.DeviceInfo{unknown}, verdict: dutyMissed, listed: true},
			{name: "two matches: missed, listed", duty: duty, absent: -1, live: []daemon.DeviceInfo{lab, {ID: "emulator-5558", Platform: "android", Kind: "emulator", Name: "Lab", Ready: true}}, verdict: dutyMissed, listed: true},
			{name: "absent, first miss", duty: duty, absent: -1, verdict: dutyMissed},
			{name: "absent just under the limit", duty: duty, absent: bootDutyAbsentFor - time.Second, verdict: dutyMissed},
			{name: "absent for the limit: gone", duty: duty, absent: bootDutyAbsentFor, verdict: dutyGone},
		} {
			t.Run(tc.name, func(t *testing.T) {
				now := t0.Add(time.Hour)
				st := dutyState{duty: tc.duty}
				if tc.absent >= 0 {
					st.absentSince = now.Add(-tc.absent)
				}
				stopped := false
				verdict, listed := classifyDuty(st, tc.live, func(string) bool { return tc.owned }, func(daemon.DeviceInfo) error {
					stopped = true
					return tc.stopErr
				}, now)
				if verdict != tc.verdict || listed != tc.listed || stopped != tc.stopped {
					t.Fatalf("verdict %d listed %t stopped %t", verdict, listed, stopped)
				}
			})
		}
	})

	sweepRows := []struct {
		name string
		// duties are loaded; setup runs before the first sweep; advance
		// moves the clock before it.
		duties  []bootDuty
		setup   func(t *testing.T, env *hubEnv)
		advance time.Duration
		lists   int32
		disk    []bootDuty
		stopped []string
		drops   []string
	}{
		// Duties run in key order: SIM-UP's stop sends android:lab to a
		// fresh discovery.
		{name: "three due duties: one discovery, one more after the stop", duties: []bootDuty{{Device: "SIM-GONE"}, {Device: "emulator-5558", AVD: "android:lab"}, {Device: "SIM-UP"}},
			lists: 2, disk: []bootDuty{{Device: "SIM-GONE"}, {Device: "emulator-5558", AVD: "android:lab"}}, stopped: []string{"SIM-UP"}},
		// While the first duty's emulator shuts down, the second duty's AVD
		// goes away and another AVD boots on its serial: the second duty is
		// resolved from a fresh discovery, so the stranger is left running.
		{name: "a stop changes the list: the next duty rediscovers", duties: []bootDuty{
			{Device: "emulator-5554", AVD: "android:alpha"}, {Device: "emulator-5556", AVD: "android:beta"}},
			setup: func(t *testing.T, env *hubEnv) {
				env.mu.Lock()
				env.phones = []daemon.DeviceInfo{
					{ID: "emulator-5554", Platform: "android", Kind: "emulator", Name: "Alpha", State: "device", Ready: true},
					{ID: "emulator-5556", Platform: "android", Kind: "emulator", Name: "Beta", State: "device", Ready: true},
				}
				env.mu.Unlock()
				stop := env.s.stop
				env.s.stop = func(d daemon.DeviceInfo) error {
					err := stop(d)
					env.mu.Lock()
					env.phones = []daemon.DeviceInfo{{ID: "emulator-5556", Platform: "android", Kind: "emulator", Name: "Gamma", State: "device", Ready: true}}
					env.mu.Unlock()
					return err
				}
			}, lists: 2, disk: []bootDuty{{Device: "emulator-5556", AVD: "android:beta"}}, stopped: []string{"emulator-5554"}},
		{name: "a duty not due: no discovery", duties: []bootDuty{{Device: "SIM-GONE"}},
			setup: func(t *testing.T, env *hubEnv) {
				env.s.retryBootDuties()
				waitJournal(t, env)
			}, advance: 999 * time.Millisecond, disk: []bootDuty{{Device: "SIM-GONE"}}},
		{name: "an impossible duty: no discovery, dropped", duties: []bootDuty{{Device: "emulator-5556"}},
			drops: []string{"emulator-5556"}},
		{name: "owned elsewhere: dropped, not stopped", duties: []bootDuty{{Device: "SIM-UP"}},
			setup: func(t *testing.T, env *hubEnv) { claimByOther(t, "SIM-UP") }, lists: 1, drops: []string{"SIM-UP"}},
		{name: "a successor enters its handoff window during discovery: handed off", duties: []bootDuty{{Device: "SIM-UP"}},
			setup: func(t *testing.T, env *hubEnv) {
				env.mustReserve(env.local, daemon.ReservationRequest{Device: "SIM-UP", StartAt: env.at(2 * time.Minute), TTLSec: 60})
				env.mu.Lock()
				env.onList = func() { env.clock.advance(65 * time.Second) }
				env.mu.Unlock()
			}, lists: 1},
	}
	for _, row := range sweepRows {
		t.Run("sweep: "+row.name, func(t *testing.T) {
			env := newHubEnv(t, daemon.Config{Name: "hub", HubProcess: true})
			logged := captureLog(t)
			env.phones = []daemon.DeviceInfo{{ID: "avd:Lab", Platform: "android", Kind: "emulator", Name: "Lab", State: "Unknown"}}
			loadRestartState(t, env, leaseFile{Version: 2, BootDuties: row.duties})
			if row.setup != nil {
				row.setup(t, env)
			}
			env.clock.advance(row.advance)
			before := env.lists.Load()
			env.s.retryBootDuties()
			waitJournal(t, env)
			if n := env.lists.Load() - before; n != row.lists {
				t.Fatalf("%d discoveries, want %d", n, row.lists)
			}
			disk := stateOnDisk(t, env.s.Server)
			if !slices.Equal(disk.BootDuties, row.disk) || !slices.Equal(env.stopped, row.stopped) {
				t.Fatalf("on disk %v, stopped %v", disk.BootDuties, env.stopped)
			}
			if strings.HasPrefix(row.name, "a successor") && (len(disk.Leases) != 1 || !disk.Leases[0].Booted) {
				t.Fatalf("the successor did not take the duty: %+v", disk.Leases)
			}
			log := logged()
			if n := strings.Count(log, "dropped the shutdown of "); n != len(row.drops) {
				t.Fatalf("%d drop lines, want %d:\n%s", n, len(row.drops), log)
			}
			for _, id := range row.drops {
				if !strings.Contains(log, "dropped the shutdown of "+id) {
					t.Fatalf("no drop line for %s:\n%s", id, log)
				}
			}
		})
	}
}

func waitJournal(t *testing.T, env *hubEnv) {
	t.Helper()
	if err := env.s.queueLeases(false).wait(); err != nil {
		t.Fatal(err)
	}
}

func TestInterleaveLeaseLoad(t *testing.T) {
	emptyV2 := leaseFile{Version: 2, Leases: []leaseRecord{}}
	for _, tc := range []struct {
		name string
		// journal and legacy are written before the load ("" for none).
		journal, legacy string
		failWrite       bool
		loads           int
		wantErr         string // in the last load's error
		wantJournal     *leaseFile
		reservations    []string // ids listed after the loads
		legacyAfter     string   // "kept", "migrated" or "quarantined"
		duties          []bootDuty
	}{
		{name: "v2 only", journal: `{"version":2,"leases":[RES]}`, loads: 1, reservations: []string{"r1"}},
		{name: "legacy only: migrated and renamed", legacy: `{"reservations":[RES]}`, loads: 1, reservations: []string{"r1"}, legacyAfter: "migrated"},
		{name: "both: v2 wins", journal: `{"version":2,"leases":[]}`, legacy: `{"reservations":[RES]}`, loads: 2, legacyAfter: "kept"},
		{name: "corrupt v2 with a legacy file: quarantined, empty v2, nothing on the second load", journal: "{not json", legacy: `{"reservations":[RES]}`,
			loads: 2, wantJournal: &emptyV2, legacyAfter: "kept"},
		{name: "corrupt legacy: quarantined, empty v2", legacy: "{not json", loads: 1, wantJournal: &emptyV2, legacyAfter: "quarantined"},
		{name: "the empty v2 write fails: the start fails naming the path", journal: "{not json", failWrite: true, loads: 1, wantErr: "write an empty lease journal "},
		{name: "unreadable file: stays, the start fails", journal: "DIR", loads: 1, wantErr: "read lease state "},
		{name: "expired booted lease: duty recorded, not discharged", journal: `{"version":2,"leases":[EXPIRED]}`, loads: 1, duties: []bootDuty{{Device: "SIM-UP"}}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			env := newHubEnv(t, daemon.Config{})
			path := LeasesPath(env.s.cfg.Name)
			legacy := filepath.Join(filepath.Dir(path), "scheduled-leases.json")
			if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
				t.Fatal(err)
			}
			res := `{"id":"r1","device":"mock-1","state":"scheduled","startsAt":"` + env.at(time.Hour) + `","expiresAt":"` + env.at(2*time.Hour) + `"}`
			expired := `{"id":"x1","device":"SIM-UP","state":"active","booted":true,"startsAt":"` + env.at(-2*time.Hour) + `","expiresAt":"` + env.at(-time.Hour) + `"}`
			fill := func(s string) string {
				return strings.NewReplacer("RES", res, "EXPIRED", expired).Replace(s)
			}
			switch tc.journal {
			case "":
			case "DIR":
				if err := os.Mkdir(path, 0o700); err != nil {
					t.Fatal(err)
				}
			default:
				if err := os.WriteFile(path, []byte(fill(tc.journal)), 0o600); err != nil {
					t.Fatal(err)
				}
			}
			if tc.legacy != "" {
				if err := os.WriteFile(legacy, []byte(fill(tc.legacy)), 0o600); err != nil {
					t.Fatal(err)
				}
			}
			if tc.failWrite {
				failLeaseWrites(env.s.Server)
			}
			var err error
			for range tc.loads {
				if err = env.s.loadLeases(); err != nil {
					break
				}
			}
			if tc.wantErr != "" {
				if err == nil || !strings.Contains(err.Error(), tc.wantErr+path) {
					t.Fatalf("load: %v", err)
				}
				if tc.journal == "DIR" {
					if info, statErr := os.Stat(path); statErr != nil || !info.IsDir() {
						t.Fatal("the unreadable journal moved", statErr)
					}
				}
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			if tc.wantJournal != nil {
				var got leaseFile
				if err := json.Unmarshal(mustRead(t, path), &got); err != nil || !reflect.DeepEqual(got, *tc.wantJournal) {
					t.Fatalf("journal %+v %v", got, err)
				}
			}
			ls, err := env.local.Leases(t.Context())
			if err != nil {
				t.Fatal(err)
			}
			var ids []string
			for _, l := range ls {
				ids = append(ids, l.ID)
			}
			if !slices.Equal(ids, tc.reservations) {
				t.Fatalf("listed %v, want %v", ids, tc.reservations)
			}
			_, keptErr := os.Stat(legacy)
			_, migratedErr := os.Stat(legacy + ".migrated")
			_, badErr := os.Stat(legacy + ".bad")
			switch tc.legacyAfter {
			case "kept":
				if keptErr != nil || migratedErr == nil {
					t.Fatal("legacy file not left alone", keptErr, migratedErr)
				}
			case "migrated":
				if keptErr == nil || migratedErr != nil {
					t.Fatal("legacy file not renamed", keptErr, migratedErr)
				}
			case "quarantined":
				if keptErr == nil || badErr != nil {
					t.Fatal("legacy file not quarantined", keptErr, badErr)
				}
			}
			disk := stateOnDisk(t, env.s.Server)
			if !slices.Equal(disk.BootDuties, tc.duties) || len(env.stopped) != 0 {
				t.Fatalf("duties %v, stopped %v", disk.BootDuties, env.stopped)
			}
		})
	}
}

// writerProbe replaces a Server's journal write and gather with ones that
// report on channels; a write blocks on hold when the test set it.
type writerProbe struct {
	writes   chan int
	gathers  atomic.Int32
	gathered chan struct{}
	resume   chan struct{}
	hold     atomic.Pointer[chan struct{}]
	fail     atomic.Bool
	n        atomic.Int32
}

func probeWriter(s *Server) *writerProbe {
	p := &writerProbe{writes: make(chan int, 16), gathered: make(chan struct{}, 16), resume: make(chan struct{}, 16)}
	s.writer.write = func(string, leaseFile) error {
		n := int(p.n.Add(1))
		p.writes <- n
		if h := p.hold.Load(); h != nil {
			<-*h
		}
		if p.fail.Load() {
			return errors.New("journal unwritable")
		}
		return nil
	}
	s.writer.gather = func() {
		p.gathers.Add(1)
		p.gathered <- struct{}{}
		<-p.resume
	}
	return p
}

func TestInterleaveLeaseWriter(t *testing.T) {
	t.Run("lone write is not gathered", func(t *testing.T) {
		s := newHubEnv(t, daemon.Config{}).s.Server
		p := probeWriter(s)
		if err := s.queueLeases(true).wait(); err != nil {
			t.Fatal(err)
		}
		if p.n.Load() != 1 || p.gathers.Load() != 0 {
			t.Fatalf("%d writes, %d gathers", p.n.Load(), p.gathers.Load())
		}
		if b := s.queueLeases(false); b != nil {
			t.Fatal("a committed revision queued another batch")
		}
	})
	t.Run("burst is gathered once", func(t *testing.T) {
		s := newHubEnv(t, daemon.Config{}).s.Server
		p := probeWriter(s)
		hold := make(chan struct{})
		p.hold.Store(&hold)
		first := s.queueLeases(true)
		<-p.writes
		var burst []*leaseBatch
		for range 3 {
			burst = append(burst, s.queueLeases(true))
		}
		if burst[0] == first || burst[0] != burst[1] || burst[1] != burst[2] {
			t.Fatal("the burst is not one batch after the held one")
		}
		p.hold.Store(nil)
		close(hold)
		awaitDone(t, "the held write", first.done)
		select {
		case <-p.gathered:
		case <-time.After(findingWatchdog):
			t.Fatal("the burst was not gathered")
		}
		late := s.queueLeases(true)
		if late != burst[0] {
			t.Fatal("a change made during the gather is not in its batch")
		}
		p.resume <- struct{}{}
		for _, b := range burst {
			if err := b.wait(); err != nil {
				t.Fatal(err)
			}
		}
		if p.n.Load() != 2 || p.gathers.Load() != 1 {
			t.Fatalf("%d writes, %d gathers", p.n.Load(), p.gathers.Load())
		}
	})
	t.Run("a failed write fails its waiters, and the next change writes again", func(t *testing.T) {
		s := newHubEnv(t, daemon.Config{}).s.Server
		p := probeWriter(s)
		p.fail.Store(true)
		b := s.queueLeases(true)
		if err := b.wait(); err == nil || !strings.Contains(err.Error(), "journal unwritable") {
			t.Fatalf("waiter got %v", err)
		}
		p.fail.Store(false)
		if err := s.queueLeases(true).wait(); err != nil {
			t.Fatal(err)
		}
		if p.n.Load() != 2 || p.gathers.Load() != 0 {
			t.Fatalf("%d writes, %d gathers", p.n.Load(), p.gathers.Load())
		}
	})
}
