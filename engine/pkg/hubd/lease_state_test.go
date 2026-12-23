package hubd

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/internal/daemontest"
	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
	"github.com/devicelab-dev/maestro-runner/pkg/logger"
)

func stateOnDisk(t *testing.T, s *Server) leaseFile {
	t.Helper()
	var state leaseFile
	b := mustRead(t, LeasesPath(s.cfg.Name))
	if err := json.Unmarshal(b, &state); err != nil || state.Version != 2 {
		t.Fatal(string(b), err)
	}
	return state
}

func TestLeaseStateTransitions(t *testing.T) {
	env := newHubEnv(t, daemon.Config{})
	s := env.s.Server
	ctx := t.Context()
	description := strings.Repeat("測", 205)
	req := daemon.LeaseRequest{Device: "mock-1", Description: "  \x00" + description + "  ", Holder: "A", TTLSec: 30}
	active := env.lease(env.local, req).Lease
	pending := env.mustReserve(env.local, daemon.ReservationRequest{Device: "mock-2", StartAt: env.at(time.Minute), TTLSec: 40, Holder: "B", Description: "\x01 reservation \n"})
	file := stateOnDisk(t, s)
	want := strings.Repeat("測", 200)
	if len(file.Leases) != 2 || file.Leases[0].Lease != active || file.Leases[1].Lease != pending || active.Description != want || pending.Description != "reservation" {
		t.Fatal(file)
	}
	env.clock.advance(2 * time.Second)
	renewed, err := env.local.RenewLease(ctx, active.ID, 45)
	if err != nil || renewed.Lease.StartsAt != active.StartsAt || renewed.Lease.ExpiresAt == active.ExpiresAt {
		t.Fatal(renewed, err)
	}
	if f := stateOnDisk(t, s); f.Leases[0].Lease != renewed.Lease {
		t.Fatal(f)
	}
	devices, err := env.local.Devices(ctx, "mock")
	if err != nil {
		t.Fatal(err)
	}
	for _, d := range devices {
		switch d.ID {
		case "mock-1":
			if d.Lease == nil || d.Lease.Description != want || d.Lease.StartsAt != active.StartsAt {
				t.Fatal(d)
			}
		case "mock-2":
			if len(d.Reservations) != 1 || d.Reservations[0].Description != "reservation" {
				t.Fatal(d)
			}
		}
	}
	env.clock.advance(time.Minute)
	env.sweep()
	f := stateOnDisk(t, s)
	if len(f.Leases) != 1 || f.Leases[0].ID != pending.ID || f.Leases[0].State != daemon.LeaseActive || f.Leases[0].StartsAt != pending.StartsAt {
		t.Fatal(f)
	}
	if _, err := env.local.ReleaseLease(ctx, pending.ID); err != nil {
		t.Fatal(err)
	}
	if f = stateOnDisk(t, s); len(f.Leases) != 0 {
		t.Fatal(f)
	}
}

func TestLeaseStateCoalescesConcurrentRenewals(t *testing.T) {
	env := newHubEnv(t, daemon.Config{})
	s := env.s.Server
	l := env.lease(env.local, daemon.LeaseRequest{Device: "mock-1", TTLSec: 30}).Lease
	// The renewals must find the writer busy, or each one that finds it idle
	// is written alone at once, as a lone change should be; how many do
	// depends on the scheduler (-race on a loaded VM spreads them out). So
	// the journal's own state paces the writer: the first write is held until
	// half the renewals have queued and a batch waits behind it, and the
	// gather until all of them have. Every renewal queued after the first
	// batch is taken, during its write or during the gather, must be in the
	// one batch the gather releases.
	w := &s.writer
	w.mu.Lock()
	base := w.revision
	w.mu.Unlock()
	until := func(what string, ready func() bool) {
		deadline := time.Now().Add(findingWatchdog)
		for {
			w.mu.Lock()
			ok := ready()
			w.mu.Unlock()
			if ok {
				return
			}
			if time.Now().After(deadline) {
				t.Errorf("the writer waited %v for %s", findingWatchdog, what)
				return
			}
			time.Sleep(time.Millisecond)
		}
	}
	var writes, gathers atomic.Int32
	s.writer.write = func(path string, f leaseFile) error {
		if writes.Add(1) == 1 {
			until("half the renewals and a batch behind the first", func() bool {
				return w.writing.revision-base == 100 || w.revision-base >= 50 && w.pending != nil
			})
		}
		return writeLeases(path, f)
	}
	s.writer.gather = func() {
		gathers.Add(1)
		until("every renewal", func() bool { return w.revision-base >= 100 })
	}
	var wg sync.WaitGroup
	start := make(chan struct{})
	for range 100 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-start
			r := httptest.NewRequest(http.MethodPost, "/", strings.NewReader(`{"ttlSec":90}`))
			r.SetPathValue("lid", l.ID)
			w := httptest.NewRecorder()
			s.handleRenewLease(w, r)
			if w.Code != 200 {
				t.Error(w.Body)
			}
		}()
	}
	close(start)
	wg.Wait()
	if n, g := writes.Load(), gathers.Load(); n < 1 || n > 2 || g != n-1 {
		t.Fatalf("%d writes and %d gathers for 100 renewals", n, g)
	}
	if stateOnDisk(t, s).Leases[0].ExpiresAt != env.at(90*time.Second) {
		t.Fatal("renew returned before persistence")
	}
	if err := s.stopLeases(true); err != nil {
		t.Fatal(err)
	}
	if len(stateOnDisk(t, s).Leases) != 0 {
		t.Fatal("shutdown returned before persistence")
	}
}

func TestLeaseStateExcludesCloud(t *testing.T) {
	h := newCloudHub(t, daemon.Config{})
	l, err := h.remote.AcquireLease(t.Context(), daemon.LeaseRequest{Select: cloudSel()})
	if err != nil {
		t.Fatal(err)
	}
	envLease, err := h.local.AcquireLease(t.Context(), daemon.LeaseRequest{Device: "mock-1"})
	if err != nil {
		t.Fatal(err)
	}
	f := stateOnDisk(t, h.s.Server)
	if len(f.Leases) != 1 || f.Leases[0].ID != envLease.Lease.ID {
		t.Fatal(f)
	}
	for _, r := range f.AcquisitionReplays {
		if r.LeaseID == l.Lease.ID {
			t.Fatal(r)
		}
	}
}

// A keyed acquisition whose journal write fails answers INTERNAL, and no
// client resends that, so the grant and its replay end with the answer: the
// device is free at once and the key starts over once the disk recovers.
func TestLeaseStateEndsGrantWhenItsWriteFails(t *testing.T) {
	env := newHubEnv(t, daemon.Config{})
	s := env.s.Server
	var fail atomic.Bool
	fail.Store(true)
	s.writer.write = func(path string, f leaseFile) error {
		if fail.Load() {
			return errors.New("injected write failure")
		}
		return writeLeases(path, f)
	}
	var attaches atomic.Int32
	env.onAttach = func() { attaches.Add(1) }
	key := "failed"
	post := func() *httptest.ResponseRecorder {
		r := httptest.NewRequest(http.MethodPost, "/v1/leases", strings.NewReader(`{"device":"mock-1","attach":{"platform":"mock"}}`))
		r.Header.Set(daemon.HeaderRequestID, key)
		w := httptest.NewRecorder()
		s.Handler().ServeHTTP(w, r)
		return w
	}
	for range 2 {
		if w := post(); w.Code != 500 {
			t.Fatal(w.Code, w.Body)
		}
		s.leases.mu.Lock()
		live, replays := len(s.leases.byID), len(s.leases.replays)
		s.leases.mu.Unlock()
		if live != 0 || replays != 0 {
			t.Fatalf("after a failed commit: %d grants, %d replays", live, replays)
		}
		if l, err := env.local.Leases(t.Context()); err != nil || len(l) != 0 {
			t.Fatal(l, err)
		}
	}
	// The failed key keeps its answer; a new request finds the device free.
	fail.Store(false)
	key = "original"
	w := post()
	if w.Code != 200 || w.Header().Get(daemon.HeaderReplayed) == "true" || attaches.Load() != 2 {
		t.Fatal(w.Code, w.Body, attaches.Load())
	}
	f := stateOnDisk(t, s)
	if len(f.Leases) != 1 || len(f.AcquisitionReplays) != 1 || f.AcquisitionReplays[0].LeaseID != f.Leases[0].ID {
		t.Fatal(f)
	}
	if _, err := env.local.ReleaseLease(t.Context(), f.Leases[0].ID); err != nil {
		t.Fatal(err)
	}
	f = stateOnDisk(t, s)
	if len(f.Leases) != 0 || len(f.AcquisitionReplays) != 1 || f.AcquisitionReplays[0].Device != "mock-1" {
		t.Fatal(f)
	}
	// Read a fresh table from the released revision. The exact original
	// successful response survives even though the device is free again.
	fresh := newHubEnv(t, daemon.Config{})
	path := LeasesPath(fresh.s.cfg.Name)
	if err := writeLeases(path, f); err != nil {
		t.Fatal(err)
	}
	if err := fresh.s.loadLeases(); err != nil {
		t.Fatal(err)
	}
	s = fresh.s.Server
	if w = post(); w.Code != 200 || w.Header().Get(daemon.HeaderReplayed) != "true" || len(fresh.leaseEvents()) != 0 {
		t.Fatal(w.Code, w.Body)
	}
}

func TestSelectorJournalDurability(t *testing.T) {
	s := newHubEnv(t, daemon.Config{}).s.Server
	a := daemon.SelectorAttempt{RequestID: "selector", AttemptID: "dispatch", Owner: "peer", Pass: "ready", StartedAt: time.Now(), ForwardedBody: json.RawMessage(`{"device":"one"}`)}
	if err := s.StoreSelectorAttempt(a); err != nil {
		t.Fatal(err)
	}
	f := stateOnDisk(t, s)
	if len(f.SelectorAttempts) != 1 || f.SelectorAttempts[0].Owner != "peer" {
		t.Fatal(f)
	}
	if r, p, err := s.SelectorOutcome(a.RequestID); err != nil || r != nil || p.AttemptID != "dispatch" {
		t.Fatal(r, p, err)
	}
	r := daemon.AcquisitionReplay{RequestID: a.RequestID, LeaseID: "lease@peer", Device: "one@peer", Status: 200, CompletedAt: time.Now(), Response: json.RawMessage(`{"ok":true}`)}
	if err := s.FinishSelectorAttempt(a.RequestID, &r); err != nil {
		t.Fatal(err)
	}
	f = stateOnDisk(t, s)
	if len(f.SelectorAttempts) != 0 || len(f.AcquisitionReplays) != 1 {
		t.Fatal(f)
	}
	// A full journal can evict a completed outcome, never a live dispatch.
	for i := 0; i < daemon.ReplayLimit-1; i++ {
		key := fmt.Sprint(i)
		s.leases.attempts[key] = daemon.SelectorAttempt{RequestID: key, StartedAt: time.Now()}
	}
	a.RequestID = "last"
	if err := s.StoreSelectorAttempt(a); err != nil {
		t.Fatal(err)
	} // evicts the completed replay
	if _, ok := s.leases.replays[r.RequestID]; ok {
		t.Fatal("full journal kept the completed replay")
	}
	if err := s.StoreSelectorAttempt(a); err != nil {
		t.Fatal(err)
	} // retry an existing slot
	a.RequestID = "full"
	if err := s.StoreSelectorAttempt(a); err == nil {
		t.Fatal("evicted a live attempt")
	}
	if err := s.FinishSelectorAttempt(a.RequestID, &r); err == nil {
		t.Fatal("journal overflow")
	}
	if err := s.FinishSelectorAttempt("last", nil); err != nil {
		t.Fatal(err)
	}
	// Expired attempts and released, expired outcomes free their slots.
	a.StartedAt = time.Now().Add(-2 * daemon.ReplayTTL)
	s.leases.attempts["expired"] = a
	r.CompletedAt = a.StartedAt
	s.leases.replays["expired"] = r
	if r, p, err := s.SelectorOutcome("expired"); err != nil || r != nil || p != nil {
		t.Fatal(r, p, err)
	}
}

func TestLeaseStateMigrationPrecedence(t *testing.T) {
	env := newHubEnv(t, daemon.Config{})
	path := LeasesPath(env.s.cfg.Name)
	old := filepath.Join(filepath.Dir(path), "scheduled-leases.json")
	if err := os.MkdirAll(filepath.Dir(old), 0700); err != nil {
		t.Fatal(err)
	}
	data := []byte(`{"reservations":[{"id":"old","device":"mock-1","startsAt":"` + env.at(time.Hour) + `","expiresAt":"` + env.at(2*time.Hour) + `"}]}`)
	if err := os.WriteFile(old, data, 0600); err != nil {
		t.Fatal(err)
	}
	if err := env.s.loadLeases(); err != nil {
		t.Fatal(err)
	}
	f := stateOnDisk(t, env.s.Server)
	if len(f.Leases) != 1 || f.Leases[0].State != daemon.LeaseScheduled || string(mustRead(t, old+".migrated")) != string(data) {
		t.Fatal(f)
	}
	if err := os.WriteFile(old, []byte("invalid"), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := readLeases(path); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	if err := env.s.loadLeases(); err != nil {
		t.Fatal(err)
	}
	if string(mustRead(t, old+".bad")) != "invalid" {
		t.Fatal("bad schedule not preserved")
	}
}

func TestLeaseWriterWaitsForEachRevision(t *testing.T) {
	s := newHubEnv(t, daemon.Config{}).s.Server
	writing := make(chan struct{})
	resume := make(chan struct{})
	var writes atomic.Int32
	s.writer.write = func(path string, f leaseFile) error {
		if writes.Add(1) == 1 {
			close(writing)
			<-resume
		}
		return writeLeases(path, f)
	}
	first := s.queueLeases(true)
	<-writing
	second := s.queueLeases(true)
	if first == second {
		t.Fatal("later mutation joined a snapshot already in flight")
	}
	if waiter := s.queueLeases(false); waiter != second {
		t.Fatal("flush missed the pending revision")
	}
	close(resume)
	if err := first.wait(); err != nil {
		t.Fatal(err)
	}
	if err := second.wait(); err != nil {
		t.Fatal(err)
	}
	if writes.Load() != 2 || s.writer.committed != second.revision {
		t.Fatal("revision left unwritten")
	}
}

func loadRestartState(t *testing.T, env *hubEnv, state leaseFile) {
	t.Helper()
	if err := writeLeases(LeasesPath(env.s.cfg.Name), state); err != nil {
		t.Fatal(err)
	}
	if err := env.s.loadLeases(); err != nil {
		t.Fatal(err)
	}
}

func TestLeases_RestartTransfersBootAcrossWindows(t *testing.T) {
	env := newHubEnv(t, daemon.Config{})
	a := env.lease(env.local, daemon.LeaseRequest{Select: &daemon.LeaseSelector{Name: "Spare Phone", Boot: true}, TTLSec: 60}).Lease
	successor := env.mustReserve(env.remote, daemon.ReservationRequest{Device: a.Device, StartAt: env.at(65 * time.Second), TTLSec: 180, Holder: "next"})
	env.s.Server.Server.Shutdown("stop")
	<-env.s.Done()
	if len(env.stopped) != 0 {
		t.Fatal(env.stopped)
	}
	saved := stateOnDisk(t, env.s.Server)
	env = newHubEnv(t, daemon.Config{})
	env.clock.advance(70 * time.Second)
	env.booted[a.Device] = true
	loadRestartState(t, env, saved)
	disk := stateOnDisk(t, env.s.Server)
	if len(disk.Leases) != 1 || disk.Leases[0].ID != successor.ID || !disk.Leases[0].Booted || len(disk.BootDuties) != 0 || len(env.stopped) != 0 {
		t.Fatal(disk, env.stopped)
	}
	env.remote.SetLease(a.Device, successor.ID)
	if _, err := env.remote.Attach(t.Context(), a.Device, daemon.AttachConfig{Platform: "mock"}); err != nil {
		t.Fatal(err)
	}
	if _, err := env.remote.Command(t.Context(), a.Device, "tapOn", "x", true); err != nil {
		t.Fatal(err)
	}
	if _, err := env.remote.ReleaseLease(t.Context(), successor.ID); err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(env.stopped, []string{a.Device}) {
		t.Fatal(env.stopped)
	}
}

func TestLeases_RestartVerifiesEmulatorAtUseAndCleanup(t *testing.T) {
	for _, expired := range []bool{false, true} {
		env := newHubEnv(t, daemon.Config{})
		env.emuAVD = "Replacement"
		configRequest(t, env.local, "PUT", "/avd:Original", "{}", 201)
		l := daemon.Lease{ID: "saved", Device: "emulator-5554", Holder: "Ada", Description: "original", Booted: true, State: daemon.LeaseActive, StartsAt: env.at(-time.Hour), ExpiresAt: env.at(time.Hour), TTLSec: 3600, MaxSec: 28800}
		if expired {
			l.ExpiresAt = env.at(-time.Minute)
		}
		record := leaseRecord{Lease: l, AVD: "android:original", Shared: true}
		clash := record
		clash.ID = "overlapping"
		loadRestartState(t, env, leaseFile{Version: 2, Leases: []leaseRecord{record, clash}})
		if env.s.leases.lookup(clash.ID) != nil {
			t.Fatal("overlapping entry restored")
		}
		if len(env.stopped) != 0 {
			t.Fatal("stopped replacement", env.stopped)
		}
		ctx := t.Context()
		if expired {
			if got := stateOnDisk(t, env.s.Server); len(got.BootDuties) != 1 || len(got.Leases) != 0 {
				t.Fatal(got)
			}
		} else {
			rows, err := env.local.HubDevices(ctx)
			if err != nil {
				t.Fatal(err)
			}
			i := slices.IndexFunc(rows.Devices, func(row daemon.HubConfigDevice) bool { return row.ID == "avd:Original" })
			if i < 0 || rows.Devices[i].Listed || rows.Devices[i].Lease == nil || rows.Devices[i].Lease.Holder != l.Holder {
				t.Fatalf("absent AVD config row: %+v", rows.Devices)
			}
			found, err := env.remote.Lease(ctx, l.ID)
			if err != nil || found.Lease.Device != "" || found.Lease.ID != l.ID || found.Lease.ExpiresAt != l.ExpiresAt {
				t.Fatal(found, err)
			}
			env.remote.SetLease(l.Device, l.ID)
			_, err = env.remote.Attach(ctx, l.Device, daemon.AttachConfig{Platform: "mock"})
			wantErrCode(t, err, daemon.CodeDeviceNotFound)
			_, err = env.remote.Command(ctx, l.Device, "tapOn", "x", true)
			wantErrCode(t, err, daemon.CodeDeviceNotFound)
			if _, attached := env.s.Registry().Record(l.Device); attached {
				t.Fatal("driver opened on replacement")
			}
		}
		const current = "emulator-5556"
		env.mu.Lock()
		env.phones = append(env.phones, daemon.DeviceInfo{ID: current, Platform: "android", Kind: "emulator", Ready: true, Name: "Original"})
		env.mu.Unlock()
		if expired {
			env.s.retryBootDuties()
			if err := env.s.queueLeases(false).wait(); err != nil {
				t.Fatal(err)
			}
		} else {
			found, err := env.remote.Lease(ctx, l.ID)
			if err != nil || found.Lease.Device != current || found.Lease.ID != l.ID || found.Lease.ExpiresAt != l.ExpiresAt {
				t.Fatal(found, err)
			}
			list, err := env.local.HubDevices(ctx)
			if err != nil {
				t.Fatal(err)
			}
			for _, d := range list.Devices {
				if d.ID == "avd:Original" && (!d.Listed || d.Lease == nil || d.Lease.Holder != l.Holder) {
					t.Fatalf("restored AVD config row: %+v", d)
				}
				if d.ID == l.Device && d.Lease != nil {
					t.Fatalf("replacement shows previous AVD's grant: %+v", d)
				}
			}
			_, err = env.local.AcquireLease(ctx, daemon.LeaseRequest{Device: current})
			wantErrCode(t, err, daemon.CodeDeviceInUse)
			env.remote.SetLease(current, l.ID)
			if _, err = env.remote.Attach(ctx, current, daemon.AttachConfig{Platform: "mock"}); err != nil {
				t.Fatal(err)
			}
			if _, err = env.remote.Command(ctx, current, "tapOn", "x", true); err != nil {
				t.Fatal(err)
			}
			if _, err = env.remote.ReleaseLease(ctx, l.ID); err != nil {
				t.Fatal(err)
			}
		}
		if !slices.Equal(env.stopped, []string{current}) {
			t.Fatal(env.stopped)
		}
		if got := stateOnDisk(t, env.s.Server); len(got.BootDuties) != 0 || len(got.Leases) != 0 {
			t.Fatal(got)
		}
	}
}

func TestRestoredAVDExpiresBeforeNextGrant(t *testing.T) {
	env := newHubEnv(t, daemon.Config{})
	env.emuAVD = "Pixel"
	device := daemon.DeviceInfo{ID: "emulator-5554", Name: "Pixel", Platform: "android", Kind: "emulator"}
	l := daemon.Lease{ID: "previous", Device: "emulator-5560", State: daemon.LeaseActive, StartsAt: env.at(-time.Minute), ExpiresAt: env.at(time.Minute)}
	loadRestartState(t, env, leaseFile{Version: 2, Leases: []leaseRecord{{Lease: l, AVD: avdKey(device)}}})
	env.clock.advance(2 * time.Minute)
	if !env.s.leases.releasing(device) || !env.s.leases.reserved(device) {
		t.Fatal("expired grant must reserve its discovered device until teardown")
	}
	if _, err := env.s.leases.grant(device.ID, avdKey(device), leaseOwner{holder: "next"}, time.Time{}, time.Minute, time.Hour, false); err == nil || err.Code != daemon.CodeDeviceInUse {
		t.Fatalf("unsettled grant admitted a successor: %v", err)
	}
	res, err := env.local.AcquireLease(t.Context(), daemon.LeaseRequest{Device: device.ID})
	if err != nil || env.s.leases.lookup(l.ID) != nil || env.s.leases.releasing(device) {
		t.Fatalf("successor %+v, previous grant or teardown still present: %v", res, err)
	}
}

func TestRestoreRemovedLeaseExpiry(t *testing.T) {
	env := newHubEnv(t, daemon.Config{})
	now := env.clock.now()
	loadRestartState(t, env, leaseFile{Version: 2, Removed: removedWindows{
		"ended":  {Device: "mock-1", Until: now},
		"future": {Device: "mock-1", Until: now.Add(time.Minute)},
	}})
	if disk := stateOnDisk(t, env.s.Server); len(disk.Removed) != 1 || !env.s.removedLeaseMatches("mock-1", "future") {
		t.Fatalf("unexpected restored windows: %v", disk.Removed)
	}
	env.clock.advance(time.Minute)
	env.s.sweepLeases()
	if err := env.s.saveLeases(); err != nil {
		t.Fatal(err)
	}
	if disk := stateOnDisk(t, env.s.Server); len(disk.Removed) != 0 || env.s.removedLeaseMatches("mock-1", "future") {
		t.Fatalf("retained expired credential: %v", disk.Removed)
	}
}

func TestOfflineRemovalRemembersCurrentEmulator(t *testing.T) {
	t.Setenv(daemon.EnvHome, t.TempDir())
	path := daemontest.DeviceConfig(t, "avd:Original")
	grant := leaseRecord{Lease: daemon.Lease{ID: "former", Device: "emulator-5554", Holder: "Ada", State: daemon.LeaseActive, ExpiresAt: time.Now().Add(time.Hour).Format(time.RFC3339)}, AVD: "android:original"}
	if err := writeLeases(LeasesPath("hub"), leaseFile{Version: 2, Leases: []leaseRecord{grant}}); err != nil {
		t.Fatal(err)
	}
	absent, err := OpenOfflineConfig(path, daemon.Deps{})
	if err != nil {
		t.Fatal(err)
	}
	row := absent.Listing().Devices[0]
	if row.Listed || row.Lease == nil || row.Lease.Holder != grant.Holder {
		t.Fatal(row)
	}
	f, err := OpenOfflineConfig(path, daemon.Deps{ListDevices: func(string) []daemon.DeviceInfo {
		return []daemon.DeviceInfo{
			{ID: "emulator-5554", Name: "Replacement", Platform: "android", Kind: "emulator", Ready: true},
			{ID: "emulator-5556", Name: "Original", Platform: "android", Kind: "emulator", Ready: true},
		}
	}})
	if err != nil {
		t.Fatal(err)
	}
	if err := f.Remove("avd:Original", true); err != nil {
		t.Fatal(err)
	}
	disk, err := readLeases(LeasesPath("hub"))
	if err != nil || len(disk.Leases) != 0 || disk.Removed[grant.ID].Device != "emulator-5556" {
		t.Fatal(disk, err)
	}
}

func TestOfflineBootDutyRetriedBeforeConfigRemoval(t *testing.T) {
	t.Setenv(daemon.EnvHome, t.TempDir())
	const id = "sim"
	path := daemontest.DeviceConfig(t, id)
	now := time.Now()
	grant := leaseRecord{Lease: daemon.Lease{ID: "l", Device: id, State: daemon.LeaseActive, Booted: true, StartsAt: now.Add(-time.Minute).Format(time.RFC3339), ExpiresAt: now.Add(time.Minute).Format(time.RFC3339)}}
	if err := writeLeases(LeasesPath("hub"), leaseFile{Version: 2, Leases: []leaseRecord{grant}}); err != nil {
		t.Fatal(err)
	}
	calls := 0
	deps := daemon.Deps{ListDevices: func(string) []daemon.DeviceInfo { return []daemon.DeviceInfo{{ID: id, State: "Booted"}} }, ShutdownDevice: func(info daemon.DeviceInfo) error {
		calls++
		if calls == 1 {
			return fmt.Errorf("simulator temporarily unavailable")
		}
		return nil
	}}
	for attempt := 1; attempt <= 2; attempt++ {
		f, err := OpenOfflineConfig(path, deps)
		if err != nil {
			t.Fatal(err)
		}
		if _, ok := f.config.Lookup(id); !ok {
			t.Fatal("config changed before cleanup succeeded")
		}
		err = f.Remove(id, true)
		state, readErr := readLeases(LeasesPath("hub"))
		if readErr != nil || len(state.Leases) != 0 || state.Removed[grant.ID].Device != id || calls != attempt {
			t.Fatal(state, readErr, calls)
		}
		if attempt == 1 {
			if err == nil || len(state.BootDuties) != 1 {
				t.Fatal(err, state)
			}
		} else if err != nil || len(state.BootDuties) != 0 {
			t.Fatal(err, state)
		}
	}
}

// An offline removal refused for a grant says what holds the device:
// lease for one that has started, reservation for one that has not.
func TestOfflineRemovalSaysWhatHoldsTheDevice(t *testing.T) {
	now := time.Now()
	for _, tc := range []struct {
		starts time.Time
		heldBy string
	}{{now.Add(-time.Minute), daemon.HeldByLease}, {now.Add(time.Hour), daemon.HeldByReservation}} {
		t.Run(tc.heldBy, func(t *testing.T) {
			t.Setenv(daemon.EnvHome, t.TempDir())
			path := daemontest.DeviceConfig(t, "sim")
			grant := leaseRecord{Lease: daemon.Lease{ID: "l", Device: "sim", Holder: "Ada", StartsAt: tc.starts.Format(time.RFC3339), ExpiresAt: tc.starts.Add(2 * time.Hour).Format(time.RFC3339)}}
			if err := writeLeases(LeasesPath("hub"), leaseFile{Version: 2, Leases: []leaseRecord{grant}}); err != nil {
				t.Fatal(err)
			}
			f, err := OpenOfflineConfig(path, daemon.Deps{})
			if err != nil {
				t.Fatal(err)
			}
			var de *daemon.Error
			if err := f.Remove("sim", false); !errors.As(err, &de) || de.Code != daemon.CodeDeviceInUse || de.Details["heldBy"] != tc.heldBy {
				t.Fatalf("removal: %v", err)
			}
		})
	}
}

func TestRestoreWithoutVerifiedAVDIdentity(t *testing.T) {
	env := newHubEnv(t, daemon.Config{})
	env.emuAVD = "Elsewhere"
	lease := daemon.Lease{ID: "legacy", Device: "emulator-5554", State: daemon.LeaseActive, Booted: true, StartsAt: env.at(-time.Minute), ExpiresAt: env.at(time.Hour)}
	loadRestartState(t, env, leaseFile{Version: 2, Leases: []leaseRecord{{Lease: lease, Shared: true}}})
	got, err := env.remote.Lease(t.Context(), lease.ID)
	if err != nil || got.Lease.Device != "" || got.Lease.ID != lease.ID {
		t.Fatal(got, err)
	}
	replacement := env.lease(env.local, daemon.LeaseRequest{Device: lease.Device})
	if replacement.Lease.ID == lease.ID {
		t.Fatal(replacement)
	}
	if _, err := env.remote.ReleaseLease(t.Context(), lease.ID); err != nil {
		t.Fatal(err)
	}
	if len(env.stopped) != 0 || env.s.leases.lookup(replacement.Lease.ID).booted {
		t.Fatal("used recycled serial to discharge an unknown duty")
	}
}

// A device another daemon holds is never shut down by the hub, and its
// duty is a final outcome: the first sweep while the other daemon holds it
// drops the duty, persisted, with one log line.
func TestBootDutyOwnedByAnotherDaemonIsDropped(t *testing.T) {
	for _, mode := range []string{"restart", "offline removal"} {
		t.Run(mode, func(t *testing.T) {
			env := newHubEnv(t, daemon.Config{Name: "hub", HubProcess: true})
			logged := captureLog(t)
			const id = "SIM-UP"
			owner := &daemon.Info{Name: "other", PID: os.Getpid(), APIVersion: daemon.APIVersion}
			if err := daemon.WriteInfo(owner); err != nil {
				t.Fatal(err)
			}
			if err := atomicWriteJSON(daemon.DevicesPath(owner.Name), []daemon.DeviceInfo{{ID: id, Attached: true}}); err != nil {
				t.Fatal(err)
			}
			grant := leaseRecord{Lease: daemon.Lease{ID: "boot", Device: id, State: daemon.LeaseActive, Booted: true, StartsAt: env.at(-time.Hour), ExpiresAt: env.at(-time.Minute)}}
			state := leaseFile{Version: 2, Leases: []leaseRecord{grant}}
			if mode == "offline removal" {
				if err := writeLeases(LeasesPath("hub"), state); err != nil {
					t.Fatal(err)
				}
				deps := daemon.Deps{ListDevices: env.s.Registry().Live, ShutdownDevice: env.s.stop}
				offline, err := OpenOfflineConfig(daemontest.DeviceConfig(t, id), deps)
				if err != nil {
					t.Fatal(err)
				}
				if err := offline.Remove(id, true); err != nil {
					t.Fatal(err)
				}
				state = stateOnDisk(t, env.s.Server)
				if len(state.BootDuties) != 1 || len(state.Leases) != 0 || len(env.stopped) != 0 {
					t.Fatal(state, env.stopped)
				}
			}
			loadRestartState(t, env, state)
			env.s.retryBootDuties()
			if err := env.s.queueLeases(false).wait(); err != nil {
				t.Fatal(err)
			}
			if got := stateOnDisk(t, env.s.Server); len(got.BootDuties) != 0 || len(env.stopped) != 0 {
				t.Fatal(got, env.stopped)
			}
			if n := strings.Count(logged(), "dropped the shutdown of "+id); n != 1 {
				t.Fatalf("%d drop lines:\n%s", n, logged())
			}
		})
	}
}

func TestEndLeasesStopWaitsForJournal(t *testing.T) {
	env := newHubEnv(t, daemon.Config{})
	s := env.s.Server
	lease := env.lease(env.local, daemon.LeaseRequest{Device: "mock-1"}).Lease
	fail := failLeaseWrites(s)
	for range 2 {
		if err := env.local.ShutdownHub(t.Context(), true); err == nil || !strings.Contains(err.Error(), "journal unwritable") {
			t.Fatalf("stop with failed write: %v", err)
		}
		if s.ShuttingDown() || stateOnDisk(t, s).Leases[0].ID != lease.ID {
			t.Fatal("failed stop must allow another attempt")
		}
	}
	fail.Store(false)
	if err := env.local.ShutdownHub(t.Context(), true); err != nil {
		t.Fatal(err)
	}
	<-s.Done()
	if len(stateOnDisk(t, s).Leases) != 0 {
		t.Fatal("acknowledged stop left an active lease on disk")
	}
}

func TestOrdinaryStopWaitsForJournal(t *testing.T) {
	env := newHubEnv(t, daemon.Config{})
	s := env.s.Server
	ctx := t.Context()
	released := env.lease(env.local, daemon.LeaseRequest{Device: "mock-1"}).Lease
	kept := env.lease(env.remote, daemon.LeaseRequest{Device: "mock-2", Attach: &daemon.AttachConfig{Platform: "mock"}}).Lease

	fail := failLeaseWrites(s)
	_, err := env.local.ReleaseLease(ctx, released.ID)
	_ = wantErrCode(t, err, daemon.CodeInternal)
	for range 2 {
		_ = wantErrCode(t, env.local.Shutdown(ctx), daemon.CodeInternal)
		if got := stateOnDisk(t, s).Leases; len(got) != 2 {
			t.Fatalf("expected the uncommitted release on disk, got %+v", got)
		}
		if _, err := env.remote.Command(ctx, kept.Device, "back", nil, true); err != nil {
			t.Fatalf("surviving attachment after failed stop: %v", err)
		}
	}
	fail.Store(false)
	if err := env.local.Shutdown(ctx); err != nil {
		t.Fatal(err)
	}
	if got := stateOnDisk(t, s).Leases; len(got) != 1 || got[0].ID != kept.ID {
		t.Fatalf("leases on disk when stop acknowledged: %+v", got)
	}
	<-s.Done()
}

func failLeaseWrites(s *Server) *atomic.Bool {
	var fail atomic.Bool
	fail.Store(true)
	s.writer.write = func(path string, f leaseFile) error {
		if fail.Load() {
			return errors.New("journal unwritable")
		}
		return writeLeases(path, f)
	}
	return &fail
}

func TestReleaseRetryWaitsForJournal(t *testing.T) {
	env := newHubEnv(t, daemon.Config{})
	s := env.s.Server
	lease := env.lease(env.local, daemon.LeaseRequest{Device: "mock-1"}).Lease
	fail := failLeaseWrites(s)
	for range 2 {
		if _, err := env.local.ReleaseLease(t.Context(), lease.ID); err == nil || !strings.Contains(err.Error(), "journal unwritable") {
			t.Fatalf("release with failed write: %v", err)
		}
		if stateOnDisk(t, s).Leases[0].ID != lease.ID {
			t.Fatal("expected uncommitted removal")
		}
	}
	fail.Store(false)
	_, err := env.local.ReleaseLease(t.Context(), lease.ID)
	_ = wantErrCode(t, err, daemon.CodeLeaseExpired)
	if len(stateOnDisk(t, s).Leases) != 0 {
		t.Fatal("acknowledged release left an active lease on disk")
	}
}

func TestIncompleteAVDDiscoveryRetainsBootDuty(t *testing.T) {
	env := newHubEnv(t, daemon.Config{Name: "hub", HubProcess: true})
	const serial, stable = "emulator-5556", "avd:Lab"
	duty := bootDuty{Device: "emulator-5554", AVD: "android:lab"}
	env.phones = []daemon.DeviceInfo{{ID: stable, Platform: "android", Kind: "emulator", Name: "Lab", State: "Unknown"}}
	state := leaseFile{Version: 2, BootDuties: []bootDuty{duty}}
	if err := writeLeases(LeasesPath("hub"), state); err != nil {
		t.Fatal(err)
	}
	offline, err := OpenOfflineConfig(daemontest.DeviceConfig(t, stable), daemon.Deps{ListDevices: env.s.Registry().Live, ShutdownDevice: env.s.stop})
	if err != nil {
		t.Fatal(err)
	}
	if err := offline.Remove(stable, true); err != nil {
		t.Fatal(err)
	}
	state = stateOnDisk(t, env.s.Server)
	if !slices.Equal(state.BootDuties, []bootDuty{duty}) {
		t.Fatal("offline cleanup lost duty", state)
	}
	loadRestartState(t, env, state)
	if state = stateOnDisk(t, env.s.Server); !slices.Equal(state.BootDuties, []bootDuty{duty}) {
		t.Fatal("startup cleanup lost duty", state)
	}
	env.phones = []daemon.DeviceInfo{{ID: serial, Platform: "android", Kind: "emulator", Name: "Lab", State: "device", Ready: true}}
	env.s.retryBootDuties()
	if err := env.s.queueLeases(false).wait(); err != nil {
		t.Fatal(err)
	}
	if state = stateOnDisk(t, env.s.Server); len(state.BootDuties) != 0 || !slices.Equal(env.stopped, []string{serial}) {
		t.Fatal(state, env.stopped)
	}
}

// A duty discovery cannot discharge is retried at retryDelay after each
// miss, not on every sweep, and one with nothing listed to discharge is
// dropped after bootDutyAbsentFor. A listed AVD that adb cannot identify
// keeps its duty.
func TestUndischargedBootDutiesBackOff(t *testing.T) {
	env := newHubEnv(t, daemon.Config{Name: "hub", HubProcess: true})
	gone := bootDuty{Device: "emulator-5554", AVD: "android:gone"}
	unresolved := bootDuty{Device: "emulator-5558", AVD: "android:lab"}
	env.phones = []daemon.DeviceInfo{{ID: "avd:Lab", Platform: "android", Kind: "emulator", Name: "Lab", State: "Unknown"}}
	loadRestartState(t, env, leaseFile{Version: 2, BootDuties: []bootDuty{gone, unresolved}})
	retry := func() int32 {
		t.Helper()
		before := env.lists.Load()
		env.s.retryBootDuties()
		if err := env.s.queueLeases(false).wait(); err != nil {
			t.Fatal(err)
		}
		return env.lists.Load() - before
	}
	duties := func() []bootDuty { return stateOnDisk(t, env.s.Server).BootDuties }
	if n := retry(); n != 1 {
		t.Fatal("first retry ran discoveries:", n)
	}
	waited := time.Duration(0)
	for attempts := 1; waited < bootDutyAbsentFor; attempts++ {
		delay := retryDelay(attempts)
		env.clock.advance(delay - time.Millisecond)
		if n := retry(); n != 0 {
			t.Fatal("retried before its delay after", waited, n)
		}
		env.clock.advance(time.Millisecond)
		waited += delay
		if n := retry(); n != 1 {
			t.Fatal("due retry ran discoveries after", waited, n)
		}
		if got := duties(); waited < bootDutyAbsentFor && len(got) != 2 {
			t.Fatal("dropped early after", waited, got)
		}
	}
	if got := duties(); !slices.Equal(got, []bootDuty{unresolved}) || len(env.stopped) != 0 {
		t.Fatal(got, env.stopped)
	}
}

func TestBootDiscoveryAllowsRenewalAndRechecksSuccessor(t *testing.T) {
	env := newHubEnv(t, daemon.Config{})
	booted := env.lease(env.local, daemon.LeaseRequest{Select: &daemon.LeaseSelector{Name: "Spare Phone", Boot: true}, TTLSec: 60}).Lease
	other := env.lease(env.local, daemon.LeaseRequest{Device: "mock-1", TTLSec: 600}).Lease
	successor := env.mustReserve(env.local, daemon.ReservationRequest{Device: booted.Device, StartAt: env.at(2 * time.Minute), TTLSec: 60})
	scanning, resume := make(chan struct{}), make(chan struct{})
	var started atomic.Bool
	env.mu.Lock()
	env.onList = func() {
		if started.CompareAndSwap(false, true) {
			close(scanning)
			<-resume
		}
	}
	env.mu.Unlock()
	released := make(chan error, 1)
	go func() {
		_, err := env.local.ReleaseLease(t.Context(), booted.ID)
		released <- err
	}()
	select {
	case <-scanning:
		env.clock.advance(65 * time.Second)
		ctx, cancel := context.WithTimeout(t.Context(), 2*time.Second)
		_, err := env.local.RenewLease(ctx, other.ID, 600)
		cancel()
		if err != nil {
			t.Errorf("unrelated lease renewal during discovery: %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Error("release did not reach boot discovery")
	}
	close(resume)
	if err := <-released; err != nil {
		t.Fatal(err)
	}
	state := stateOnDisk(t, env.s.Server)
	idx := slices.IndexFunc(state.Leases, func(r leaseRecord) bool { return r.ID == successor.ID })
	if idx < 0 || !state.Leases[idx].Booted || len(state.BootDuties) != 0 || len(env.stopped) != 0 {
		t.Fatalf("missing handoff after discovery: successor index %d, duties %v, stopped %v", idx, state.BootDuties, env.stopped)
	}
}

func TestRestoredGrantConfigRemovalUsesLiveIdentity(t *testing.T) {
	const former, current = "emulator-5554", "emulator-5556"
	for _, offline := range []bool{false, true} {
		t.Run(fmt.Sprintf("offline-%t", offline), func(t *testing.T) {
			path := daemontest.DeviceConfig(t, former, current, "avd:Original")
			env := newHubEnv(t, daemon.Config{Name: "hub", DeviceConfig: path})
			grant := daemon.Lease{ID: "original", Device: former, State: daemon.LeaseActive, StartsAt: env.at(-time.Minute), ExpiresAt: env.at(time.Hour)}
			saved := leaseFile{Version: 2, Leases: []leaseRecord{{Lease: grant, AVD: "android:original"}}}
			env.phones = []daemon.DeviceInfo{{ID: former, Platform: "android", State: "offline"}}
			loadRestartState(t, env, saved)
			remove := func(target string, status int) {
				t.Helper()
				if !offline {
					configRequest(t, env.local, "DELETE", "/"+target+"?endLeases=true", "", status)
					return
				}
				f, err := OpenOfflineConfig(path, daemon.Deps{ListDevices: env.s.Registry().Live})
				if err != nil {
					t.Fatal(err)
				}
				f.now = env.clock.now()
				err = f.Remove(target, true)
				if status == 200 && err != nil || status == 400 && err == nil {
					t.Fatalf("remove %s: %v", target, err)
				}
			}
			remove(former, 400)
			if len(stateOnDisk(t, env.s.Server).Leases) != 1 {
				t.Fatal("unresolved removal ended grant")
			}
			env.mu.Lock()
			env.phones = append(env.phones, daemon.DeviceInfo{ID: current, Platform: "android", Kind: "emulator", Name: "Original", Ready: true})
			env.mu.Unlock()
			remove(former, 200)
			if len(stateOnDisk(t, env.s.Server).Leases) != 1 {
				t.Fatal("removing former serial ended grant")
			}
			remove(current, 200)
			if len(stateOnDisk(t, env.s.Server).Leases) != 0 {
				t.Fatal("removing current serial kept grant")
			}
		})
	}
}

func TestRestoredGrantClosesItsAttachmentsWhileOffline(t *testing.T) {
	for _, expire := range []bool{false, true} {
		t.Run(fmt.Sprintf("expire-%t", expire), func(t *testing.T) {
			env := newHubEnv(t, daemon.Config{})
			const serial = "emulator-5556"
			device := daemon.DeviceInfo{ID: serial, Platform: "android", Kind: "emulator", Name: "Pixel", Ready: true}
			env.phones = []daemon.DeviceInfo{device}
			grant := daemon.Lease{ID: "restored", Device: "emulator-5554", State: daemon.LeaseActive, StartsAt: env.at(-time.Minute), ExpiresAt: env.at(time.Minute)}
			loadRestartState(t, env, leaseFile{Version: 2, Leases: []leaseRecord{{Lease: grant, AVD: avdKey(device), Shared: true}}})
			ctx := t.Context()
			env.local.SetLease(serial, grant.ID)
			first, err := env.local.Attach(ctx, serial, daemon.AttachConfig{Platform: "mock"})
			if err != nil {
				t.Fatal(err)
			}
			other := env.lease(env.local, daemon.LeaseRequest{Device: "mock-1", TTLSec: 300, Attach: &daemon.AttachConfig{Platform: "mock"}})
			env.mu.Lock()
			env.phones = []daemon.DeviceInfo{{ID: serial, Platform: "android", State: "offline"}}
			env.mu.Unlock()
			if expire {
				env.clock.advance(2 * time.Minute)
				env.sweep()
			} else if _, err = env.local.ReleaseLease(ctx, grant.ID); err != nil {
				t.Fatal(err)
			}
			if atomic.LoadInt32(&env.cleanups) != 1 || len(env.stopped) != 0 {
				t.Fatalf("driver cleanups %d, platform stops %v", env.cleanups, env.stopped)
			}
			if rec, ok := env.s.Registry().Record("mock-1"); !ok || !rec.Attached || !env.s.leases.isLive(other.Lease.ID) {
				t.Fatal("unrelated grant lost its attachment")
			}
			env.mu.Lock()
			env.phones = []daemon.DeviceInfo{device}
			env.mu.Unlock()
			next := env.lease(env.local, daemon.LeaseRequest{Device: serial, Attach: &daemon.AttachConfig{Platform: "mock"}})
			if next.Device.AttachReused == nil || *next.Device.AttachReused || next.Device.ReportDir == first.ReportDir {
				t.Fatalf("successor attachment reused a driver or report: %+v", next.Device)
			}
		})
	}
}

func TestOfflineRemovalLeavesOtherAVDBootDuty(t *testing.T) {
	t.Setenv(daemon.EnvHome, t.TempDir())
	const old, current = "emulator-5554", "emulator-5556"
	duty := bootDuty{Device: old, AVD: "android:original"}
	if err := writeLeases(LeasesPath("hub"), leaseFile{Version: 2, BootDuties: []bootDuty{duty}}); err != nil {
		t.Fatal(err)
	}
	f, err := OpenOfflineConfig(daemontest.DeviceConfig(t, old, "avd:Original"), daemon.Deps{
		ListDevices: func(string) []daemon.DeviceInfo {
			return []daemon.DeviceInfo{{ID: old, Platform: "android", State: "offline"}, {ID: current, Name: "Original", Platform: "android", Kind: "emulator", Ready: true}}
		},
		ShutdownDevice: func(d daemon.DeviceInfo) error { return fmt.Errorf("unexpected platform stop of %s", d.ID) },
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := f.Remove(old, true); err != nil {
		t.Fatal(err)
	}
	state, err := readLeases(LeasesPath("hub"))
	if err != nil || !slices.Equal(state.BootDuties, []bootDuty{duty}) {
		t.Fatal(state, err)
	}
}

// skipUnlessPermissionsBite skips where a mode bit does not stop the reader:
// Windows ignores it and root reads through it.
func skipUnlessPermissionsBite(t *testing.T) {
	t.Helper()
	if runtime.GOOS == "windows" || os.Geteuid() == 0 {
		t.Skip("file modes do not stop this process")
	}
}

func captureLog(t *testing.T) func() string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "hub.log")
	if err := logger.Init(path); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(logger.Close)
	return func() string { return string(mustRead(t, path)) }
}

// Content that does not parse, or names another version, goes to the first
// free .bad name, an empty v2 journal takes its place, and the hub starts
// empty. No earlier copy is overwritten.
func TestLeaseStateQuarantinesOnlyUnparseableContent(t *testing.T) {
	for _, file := range []string{"leases.json", "scheduled-leases.json"} {
		t.Run(file, func(t *testing.T) {
			env := newHubEnv(t, daemon.Config{})
			logged := captureLog(t)
			path := filepath.Join(filepath.Dir(LeasesPath(env.s.cfg.Name)), file)
			if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
				t.Fatal(err)
			}
			contents := []string{"{garbage", "{garbage2", "[3]"}
			if file == "leases.json" {
				contents[1] = `{"version":3,"leases":[]}`
			}
			journal := LeasesPath(env.s.cfg.Name)
			for i, content := range contents {
				if file == "scheduled-leases.json" {
					// The last round's empty journal would win over the
					// legacy file: remove it so this round's is read.
					if err := os.Remove(journal); err != nil && !os.IsNotExist(err) {
						t.Fatal(err)
					}
				}
				if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
					t.Fatal(err)
				}
				if err := env.s.loadLeases(); err != nil {
					t.Fatalf("%s: %v", content, err)
				}
				if file == "scheduled-leases.json" {
					if _, err := os.Stat(path); !os.IsNotExist(err) {
						t.Fatalf("%s left in place: %v", content, err)
					}
				}
				var empty leaseFile
				if err := json.Unmarshal(mustRead(t, journal), &empty); err != nil || !reflect.DeepEqual(empty, leaseFile{Version: 2, Leases: []leaseRecord{}}) {
					t.Fatalf("after %s the journal is %+v (%v), want an empty v2 journal", content, empty, err)
				}
				for j, earlier := range contents[:i+1] {
					name := path + ".bad"
					if j > 0 {
						name += fmt.Sprintf(".%d", j)
					}
					if got := string(mustRead(t, name)); got != earlier {
						t.Fatalf("%s holds %q, want %q", name, got, earlier)
					}
				}
				if ls, _ := env.local.Leases(context.Background()); len(ls) != 0 {
					t.Fatalf("leases after %s: %+v", content, ls)
				}
			}
			log := logged()
			for _, want := range []string{"moved unparseable " + path + " to " + path + ".bad: ", "to " + path + ".bad.1: ", "to " + path + ".bad.2: "} {
				if !strings.Contains(log, want) {
					t.Fatalf("log lacks %q:\n%s", want, log)
				}
			}
			if file == "leases.json" && !strings.Contains(log, "unsupported leases version 3") {
				t.Fatalf("log lacks the version:\n%s", log)
			}
		})
	}
}

// A journal the hub cannot read fails the load and stays where it is.
func TestLeaseStateUnreadableJournalStaysInPlace(t *testing.T) {
	journal := `{"version":2,"leases":[]}`
	for _, tc := range []struct {
		name, file string
		perm       bool
		make       func(t *testing.T, path string)
		want       string
	}{
		{"mode 000", "leases.json", true, func(t *testing.T, path string) { writeMode(t, path, journal, 0) }, "permission denied"},
		{"directory", "leases.json", false, func(t *testing.T, path string) {
			if err := os.Mkdir(path, 0o700); err != nil {
				t.Fatal(err)
			}
		}, "is a directory"},
		{"legacy mode 000", "scheduled-leases.json", true, func(t *testing.T, path string) { writeMode(t, path, `{"reservations":[]}`, 0) }, "permission denied"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if tc.perm {
				skipUnlessPermissionsBite(t)
			}
			env := newHubEnv(t, daemon.Config{})
			dir := filepath.Dir(LeasesPath(env.s.cfg.Name))
			path := filepath.Join(dir, tc.file)
			if err := os.MkdirAll(dir, 0o700); err != nil {
				t.Fatal(err)
			}
			tc.make(t, path)
			before, _ := os.Lstat(path)
			err := env.s.loadLeases()
			if err == nil || !strings.Contains(err.Error(), "read lease state "+path+": ") || !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("load: %v", err)
			}
			var corrupt *leaseFileCorrupt
			if errors.As(err, &corrupt) {
				t.Fatalf("an unreadable journal counted as unparseable: %v", err)
			}
			after, statErr := os.Lstat(path)
			if statErr != nil || after.Mode() != before.Mode() || after.Size() != before.Size() || !after.ModTime().Equal(before.ModTime()) {
				t.Fatalf("journal changed: %v %v %v", before, after, statErr)
			}
			if matches, _ := filepath.Glob(path + ".bad*"); len(matches) != 0 {
				t.Fatalf("quarantined: %v", matches)
			}
			if tc.perm {
				if err := os.Chmod(path, 0o600); err != nil {
					t.Fatal(err)
				}
				if err := env.s.loadLeases(); err != nil {
					t.Fatalf("readable again: %v", err)
				}
			}
		})
	}
}

// A directory that refuses the move fails the load, naming the move and
// the parse error, and keeps the original.
func TestLeaseStateQuarantineRenameFails(t *testing.T) {
	skipUnlessPermissionsBite(t)
	env := newHubEnv(t, daemon.Config{})
	path := LeasesPath(env.s.cfg.Name)
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte("{garbage"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(dir, 0o500); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(dir, 0o700) })
	err := env.s.loadLeases()
	if err == nil || !strings.Contains(err.Error(), "move unparseable "+path+" to "+path+".bad") || !strings.Contains(err.Error(), "permission denied") || !strings.Contains(err.Error(), "parse lease state "+path) {
		t.Fatalf("load: %v", err)
	}
	if got := string(mustRead(t, path)); got != "{garbage" {
		t.Fatalf("original: %q", got)
	}
	// A name that cannot be looked up is not taken to be free.
	if err := os.Chmod(dir, 0o600); err != nil {
		t.Fatal(err)
	}
	if name, err := quarantineLeases(path); err == nil || name != path+".bad" {
		t.Fatalf("quarantine in an unsearchable directory: %s %v", name, err)
	}
}

// Start fails on an unreadable journal before the hub runs its sweeper.
func TestServerStartFailsOnUnreadableJournal(t *testing.T) {
	env := newHubEnv(t, daemon.Config{})
	path := LeasesPath(env.s.cfg.Name)
	if err := os.MkdirAll(path, 0o700); err != nil {
		t.Fatal(err)
	}
	sweepers := func() int {
		buf := make([]byte, 1<<20)
		return strings.Count(string(buf[:runtime.Stack(buf, true)]), "hubd.(*Server).runLeaseSweeper")
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	running := sweepers()
	if err := env.s.Start(ctx); err == nil || !strings.Contains(err.Error(), path) || !strings.Contains(err.Error(), "is a directory") {
		t.Fatalf("start: %v", err)
	}
	time.Sleep(20 * time.Millisecond)
	if n := sweepers(); n != running {
		t.Fatalf("%d sweepers after a failed start, %d before", n, running)
	}
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	if err := env.s.Start(ctx); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(2 * time.Second)
	for sweepers() == running && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if sweepers() != running+1 {
		t.Fatal("a successful start runs the sweeper")
	}
}

func writeMode(t *testing.T, path, content string, mode os.FileMode) {
	t.Helper()
	if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(path, mode); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(path, 0o600) })
}

// Offline config edits refuse a journal that does not parse or cannot be
// read, naming it, and leave the file alone.
func TestOfflineConfigRefusesBadJournal(t *testing.T) {
	for _, tc := range []struct {
		name string
		perm bool
		make func(t *testing.T, path string)
	}{
		{"unparseable", false, func(t *testing.T, path string) { writeMode(t, path, "{garbage", 0o600) }},
		{"unreadable", true, func(t *testing.T, path string) { writeMode(t, path, `{"version":2}`, 0) }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if tc.perm {
				skipUnlessPermissionsBite(t)
			}
			t.Setenv(daemon.EnvHome, t.TempDir())
			config := daemontest.DeviceConfig(t, "mock-1")
			path := LeasesPath("hub")
			if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
				t.Fatal(err)
			}
			tc.make(t, path)
			_, err := OpenOfflineConfig(config, daemon.Deps{})
			if err == nil || codeOf(t, err) != daemon.CodeUsage || !strings.Contains(err.Error(), path) {
				t.Fatalf("open: %v", err)
			}
			if _, err := os.Lstat(path); err != nil {
				t.Fatal(err)
			}
			if matches, _ := filepath.Glob(path + ".bad*"); len(matches) != 0 {
				t.Fatalf("quarantined: %v", matches)
			}
		})
	}
}

// A lease's holder session is in the journal: the hub that restarts from
// it refuses the key's other sessions as before.
func TestLeaseState_HolderIDSurvivesARestart(t *testing.T) {
	env := frontHubEnv(t)
	ctx := t.Context()
	scoped := env.lease(env.under("key:7", holderA), daemon.LeaseRequest{Device: "mock-1"}).Lease
	open := env.lease(env.front("key:7", permsUse), daemon.LeaseRequest{Device: "mock-2"}).Lease
	saved := stateOnDisk(t, env.s.Server)
	for _, rec := range saved.Leases {
		raw, err := json.Marshal(rec)
		if err != nil {
			t.Fatal(err)
		}
		// A lease under no session is journaled as before there were any.
		if want := rec.ID == scoped.ID; strings.Contains(string(raw), `"holderId":"`+holderA+`"`) != want || strings.Contains(string(raw), "holderId") != want {
			t.Fatalf("journal record %s", raw)
		}
	}
	env = frontHubEnv(t)
	loadRestartState(t, env, saved)
	b := env.under("key:7", holderB)
	if de := wantErrCode(t, errOnly(b.RenewLease(ctx, scoped.ID, 60)), daemon.CodeForbidden); de.Details["holderId"] != holderA {
		t.Fatalf("details %v", de.Details)
	}
	if r, err := env.under("key:7", holderA).RenewLease(ctx, scoped.ID, 60); err != nil || r.Lease.HolderID != holderA {
		t.Fatalf("%+v %v", r, err)
	}
	if _, err := b.RenewLease(ctx, open.ID, 60); err != nil {
		t.Fatal(err)
	}
}
