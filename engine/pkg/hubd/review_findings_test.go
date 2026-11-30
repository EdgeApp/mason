package hubd

// review_findings_test.go: one test per finding of P1's code review in this
// package, each named for its finding. The file uses only identifiers and
// helpers that also exist before the boot-duty refactor, so it can run
// against that code to show which findings it fixes.

import (
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/internal/daemontest"
	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
	"github.com/devicelab-dev/maestro-runner/pkg/netshape"
)

// findingWatchdog bounds every wait in these tests: it only turns a hang
// into a failure, and nothing is asserted on how long a wait took.
const findingWatchdog = 10 * time.Second

// awaitDone waits for done to close, failing after the watchdog.
func awaitDone(t *testing.T, what string, done <-chan struct{}) {
	t.Helper()
	select {
	case <-done:
	case <-time.After(findingWatchdog):
		t.Fatalf("timed out waiting for %s", what)
	}
}

// dutyRetrier runs one sweep's boot-duty retry and its journal write, and
// reports how many discoveries the sweep ran.
func dutyRetrier(t *testing.T, env *hubEnv) func() int32 {
	return func() int32 {
		t.Helper()
		before := env.lists.Load()
		env.s.retryBootDuties()
		if err := env.s.queueLeases(false).wait(); err != nil {
			t.Fatal(err)
		}
		return env.lists.Load() - before
	}
}

// claimByOther makes a live daemon named other hold id attached.
func claimByOther(t *testing.T, id string) {
	t.Helper()
	owner := &daemon.Info{Name: "other", PID: os.Getpid(), APIVersion: daemon.APIVersion}
	if err := daemon.WriteInfo(owner); err != nil {
		t.Fatal(err)
	}
	if err := atomicWriteJSON(daemon.DevicesPath(owner.Name), []daemon.DeviceInfo{{ID: id, Attached: true}}); err != nil {
		t.Fatal(err)
	}
}

// A duty discovery cannot discharge is retried 1 s after its first miss,
// then at doubling delays up to one minute; a duty that can never be
// discharged is dropped with one log line, and every drop reaches the
// journal. One sweep runs discovery once for all of its due duties.
func TestReviewFinding4HR1_UndischargeableDutiesBackOffAndDrop(t *testing.T) {
	// An installed AVD that adb cannot identify: listed, never resolved.
	unresolved := bootDuty{Device: "emulator-5558", AVD: "android:lab"}
	listUnresolved := func(env *hubEnv) {
		env.phones = []daemon.DeviceInfo{{ID: "avd:Lab", Platform: "android", Kind: "emulator", Name: "Lab", State: "Unknown"}}
	}
	backOff := func(t *testing.T, delays []time.Duration) {
		env := newHubEnv(t, daemon.Config{Name: "hub", HubProcess: true})
		listUnresolved(env)
		loadRestartState(t, env, leaseFile{Version: 2, BootDuties: []bootDuty{unresolved}})
		retry := dutyRetrier(t, env)
		if n := retry(); n != 1 {
			t.Fatalf("first sweep ran %d discoveries", n)
		}
		for i, delay := range delays {
			env.clock.advance(delay - time.Millisecond)
			if n := retry(); n != 0 {
				t.Fatalf("miss %d: retried %v early (%d discoveries)", i+1, time.Millisecond, n)
			}
			env.clock.advance(time.Millisecond)
			if n := retry(); n != 1 {
				t.Fatalf("miss %d: %d discoveries %v after it, want 1", i+1, n, delay)
			}
		}
		if got := stateOnDisk(t, env.s.Server).BootDuties; !slices.Equal(got, []bootDuty{unresolved}) || len(env.stopped) != 0 {
			t.Fatal(got, env.stopped)
		}
	}
	t.Run("first retry after 1 s", func(t *testing.T) {
		backOff(t, []time.Duration{time.Second})
	})
	t.Run("backoff doubles to 1 min", func(t *testing.T) {
		s := time.Second
		backOff(t, []time.Duration{s, 2 * s, 4 * s, 8 * s, 16 * s, 32 * s, time.Minute, time.Minute, time.Minute})
	})
	t.Run("impossible duty dropped on its first sweep with one log line", func(t *testing.T) {
		env := newHubEnv(t, daemon.Config{Name: "hub", HubProcess: true})
		logged := captureLog(t)
		unnamed := bootDuty{Device: "emulator-5556"}
		loadRestartState(t, env, leaseFile{Version: 2, BootDuties: []bootDuty{unnamed}})
		retry := dutyRetrier(t, env)
		if n := retry(); n != 0 {
			t.Fatalf("an impossible duty ran %d discoveries", n)
		}
		env.clock.advance(time.Hour)
		retry()
		if got := stateOnDisk(t, env.s.Server).BootDuties; len(got) != 0 || len(env.stopped) != 0 {
			t.Fatal(got, env.stopped)
		}
		if n := strings.Count(logged(), "dropped the shutdown of emulator-5556"); n != 1 {
			t.Fatalf("%d drop lines:\n%s", n, logged())
		}
	})
	t.Run("owned by another daemon dropped", func(t *testing.T) {
		env := newHubEnv(t, daemon.Config{Name: "hub", HubProcess: true})
		logged := captureLog(t)
		claimByOther(t, "SIM-UP")
		loadRestartState(t, env, leaseFile{Version: 2, BootDuties: []bootDuty{{Device: "SIM-UP"}}})
		retry := dutyRetrier(t, env)
		retry()
		if got := stateOnDisk(t, env.s.Server).BootDuties; len(got) != 0 || len(env.stopped) != 0 {
			t.Fatal(got, env.stopped)
		}
		env.clock.advance(time.Hour)
		if n := retry(); n != 0 {
			t.Fatalf("a dropped duty ran %d discoveries", n)
		}
		if n := strings.Count(logged(), "dropped the shutdown of SIM-UP"); n != 1 {
			t.Fatalf("%d drop lines:\n%s", n, logged())
		}
	})
	t.Run("gone after 15 min", func(t *testing.T) {
		env := newHubEnv(t, daemon.Config{Name: "hub", HubProcess: true})
		logged := captureLog(t)
		gone := bootDuty{Device: "emulator-5554", AVD: "android:gone"}
		loadRestartState(t, env, leaseFile{Version: 2, BootDuties: []bootDuty{gone}})
		retry := dutyRetrier(t, env)
		retry()
		for minute := 1; minute < 15; minute++ {
			env.clock.advance(time.Minute)
			if n := retry(); n != 1 {
				t.Fatalf("minute %d: %d discoveries", minute, n)
			}
			if got := stateOnDisk(t, env.s.Server).BootDuties; !slices.Equal(got, []bootDuty{gone}) {
				t.Fatalf("dropped after %d min: %v", minute, got)
			}
		}
		env.clock.advance(time.Minute)
		retry()
		if got := stateOnDisk(t, env.s.Server).BootDuties; len(got) != 0 || len(env.stopped) != 0 {
			t.Fatal(got, env.stopped)
		}
		if n := strings.Count(logged(), "dropped the shutdown of emulator-5554"); n != 1 {
			t.Fatalf("%d drop lines:\n%s", n, logged())
		}
	})
	t.Run("one discovery for three due duties", func(t *testing.T) {
		env := newHubEnv(t, daemon.Config{Name: "hub", HubProcess: true})
		listUnresolved(env)
		duties := []bootDuty{{Device: "SIM-GONE"}, unresolved, {Device: "emulator-5554", AVD: "android:gone"}}
		loadRestartState(t, env, leaseFile{Version: 2, BootDuties: duties})
		if n := dutyRetrier(t, env)(); n != 1 {
			t.Fatalf("three due duties ran %d discoveries", n)
		}
		if got := stateOnDisk(t, env.s.Server).BootDuties; !slices.Equal(got, duties) {
			t.Fatal(got)
		}
	})
	t.Run("each drop on disk", func(t *testing.T) {
		env := newHubEnv(t, daemon.Config{Name: "hub", HubProcess: true})
		logged := captureLog(t)
		listUnresolved(env)
		claimByOther(t, "SIM-UP")
		loadRestartState(t, env, leaseFile{Version: 2, BootDuties: []bootDuty{{Device: "SIM-UP"}, unresolved, {Device: "emulator-5556"}}})
		dutyRetrier(t, env)()
		if got := stateOnDisk(t, env.s.Server).BootDuties; !slices.Equal(got, []bootDuty{unresolved}) || len(env.stopped) != 0 {
			t.Fatal(got, env.stopped)
		}
		for _, id := range []string{"SIM-UP", "emulator-5556"} {
			if n := strings.Count(logged(), "dropped the shutdown of "+id); n != 1 {
				t.Fatalf("%d drop lines for %s:\n%s", n, id, logged())
			}
		}
	})
}

// A restart never waits on a recorded boot's teardown: loading the journal
// keeps the duty, and the sweeper's retry discharges it once the hub serves.
func TestReviewFinding1HR2_StartDischargesNothing(t *testing.T) {
	env := newHubEnv(t, daemon.Config{Name: "hub", HubProcess: true})
	const serial = "emulator-5554"
	duty := bootDuty{Device: serial, AVD: "android:lab"}
	env.phones = []daemon.DeviceInfo{{ID: serial, Platform: "android", Kind: "emulator", Name: "Lab", State: "device", Ready: true}}
	loadRestartState(t, env, leaseFile{Version: 2, BootDuties: []bootDuty{duty}})
	if state := stateOnDisk(t, env.s.Server); !slices.Equal(state.BootDuties, []bootDuty{duty}) || len(env.stopped) != 0 {
		t.Fatal("startup discharged a boot duty", state, env.stopped)
	}
	env.s.retryBootDuties()
	if err := env.s.queueLeases(false).wait(); err != nil {
		t.Fatal(err)
	}
	if state := stateOnDisk(t, env.s.Server); len(state.BootDuties) != 0 || !slices.Equal(env.stopped, []string{serial}) {
		t.Fatal(state, env.stopped)
	}
}

// The journal load and the sweeper's duty retry touch the same duties under
// one lock: run side by side under -race, neither races the other, and a
// last sweep discharges what the loads recorded.
func TestReviewFinding1HR8_LoadAndSweepShareOneOwner(t *testing.T) {
	env := newHubEnv(t, daemon.Config{Name: "hub", HubProcess: true})
	expired := leaseRecord{Lease: daemon.Lease{ID: "over", Device: "SIM-DOWN", State: daemon.LeaseActive, Booted: true, StartsAt: env.at(-2 * time.Hour), ExpiresAt: env.at(-time.Hour)}}
	state := leaseFile{Version: 2, Leases: []leaseRecord{expired}, BootDuties: []bootDuty{{Device: "SIM-UP"}}}
	for round := range 20 {
		if err := writeLeases(LeasesPath(env.s.cfg.Name), state); err != nil {
			t.Fatal(err)
		}
		start := make(chan struct{})
		loaded, swept := make(chan struct{}), make(chan struct{})
		var loadErr error
		go func() {
			defer close(loaded)
			<-start
			loadErr = env.s.loadLeases()
		}()
		go func() {
			defer close(swept)
			<-start
			env.s.retryBootDuties()
		}()
		close(start)
		awaitDone(t, "the load", loaded)
		awaitDone(t, "the sweep", swept)
		if loadErr != nil {
			t.Fatalf("round %d: %v", round, loadErr)
		}
		if err := env.s.queueLeases(false).wait(); err != nil {
			t.Fatal(err)
		}
	}
	env.s.retryBootDuties()
	if err := env.s.queueLeases(false).wait(); err != nil {
		t.Fatal(err)
	}
	if got := stateOnDisk(t, env.s.Server); len(got.BootDuties) != 0 || len(got.Leases) != 0 {
		t.Fatal(got)
	}
}

// A corrupt leases.json beside a legacy scheduled-leases.json (a crash
// between the migration's write and its rename) starts empty, and the next
// start does not migrate the stale reservation back.
func TestReviewFinding5HR2_QuarantineKeepsStaleLegacyReservationsOut(t *testing.T) {
	env := newHubEnv(t, daemon.Config{})
	path := LeasesPath(env.s.cfg.Name)
	legacy := filepath.Join(filepath.Dir(path), "scheduled-leases.json")
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte("{not json"), 0o600); err != nil {
		t.Fatal(err)
	}
	stale := `{"reservations":[{"id":"stale-1","device":"mock-1","startsAt":"` + env.at(time.Hour) + `","expiresAt":"` + env.at(2*time.Hour) + `"}]}`
	if err := os.WriteFile(legacy, []byte(stale), 0o600); err != nil {
		t.Fatal(err)
	}
	for start := 1; start <= 2; start++ {
		if err := env.s.loadLeases(); err != nil {
			t.Fatalf("start %d: %v", start, err)
		}
		ls, err := env.local.Leases(t.Context())
		if err != nil || len(ls) != 0 {
			t.Fatalf("start %d: leases %+v %v", start, ls, err)
		}
	}
	if got := stateOnDisk(t, env.s.Server); len(got.Leases) != 0 {
		t.Fatalf("journal %+v", got)
	}
	if _, err := os.Stat(path + ".bad"); err != nil {
		t.Fatalf("not moved aside: %v", err)
	}
	if _, err := os.Stat(path + ".bad.1"); err == nil {
		t.Fatal("the second start quarantined again")
	}
}

// Listing devices on a stopped hub reads the journal and writes nothing:
// neither leases.json nor the legacy schedule it would migrate changes. An
// offline removal that does write leases.json archives the legacy file
// after that write, never before.
func TestReviewFinding5HR6_OfflineListingWritesNothing(t *testing.T) {
	setup := func(t *testing.T) (config, path, legacy string, data []byte) {
		t.Helper()
		t.Setenv(daemon.EnvHome, t.TempDir())
		config = daemontest.DeviceConfig(t, "mock-1", "mock-2")
		path = LeasesPath("hub")
		legacy = filepath.Join(filepath.Dir(path), "scheduled-leases.json")
		if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
			t.Fatal(err)
		}
		now := time.Now()
		at := func(d time.Duration) string { return now.Add(d).UTC().Format(time.RFC3339) }
		data = []byte(`{"reservations":[{"id":"r1","device":"mock-1","holder":"Grace","startsAt":"` + at(time.Hour) + `","expiresAt":"` + at(2*time.Hour) + `"}]}`)
		if err := os.WriteFile(legacy, data, 0o600); err != nil {
			t.Fatal(err)
		}
		return config, path, legacy, data
	}
	t.Run("a listing leaves both files as they were", func(t *testing.T) {
		config, path, legacy, data := setup(t)
		f, err := OpenOfflineConfig(config, daemon.Deps{})
		if err != nil {
			t.Fatal(err)
		}
		rows := f.Listing().Devices
		if len(rows) != 2 || rows[0].ID != "mock-1" || len(rows[0].Reservations) != 1 || rows[0].Reservations[0].Holder != "Grace" {
			t.Fatalf("listing %+v", rows)
		}
		if _, err := os.Lstat(path); !os.IsNotExist(err) {
			t.Fatalf("a listing wrote %s: %v", path, err)
		}
		if got, err := os.ReadFile(legacy); err != nil || string(got) != string(data) {
			t.Fatalf("a listing moved or changed %s: %v", legacy, err)
		}
		if _, err := os.Lstat(legacy + ".migrated"); !os.IsNotExist(err) {
			t.Fatalf("a listing archived the legacy file: %v", err)
		}
	})
	t.Run("a removal that writes the journal archives the legacy file", func(t *testing.T) {
		config, path, legacy, data := setup(t)
		f, err := OpenOfflineConfig(config, daemon.Deps{})
		if err != nil {
			t.Fatal(err)
		}
		if err := f.Remove("mock-1", true); err != nil {
			t.Fatal(err)
		}
		disk, err := readLeases(path)
		if err != nil || disk.Version != 2 || len(disk.Leases) != 0 {
			t.Fatalf("journal %+v %v", disk, err)
		}
		if _, err := os.Lstat(legacy); !os.IsNotExist(err) {
			t.Fatalf("legacy file left behind: %v", err)
		}
		if got, err := os.ReadFile(legacy + ".migrated"); err != nil || string(got) != string(data) {
			t.Fatalf("legacy file not archived: %v", err)
		}
	})
	t.Run("a removal that writes nothing leaves the legacy file", func(t *testing.T) {
		config, path, legacy, data := setup(t)
		f, err := OpenOfflineConfig(config, daemon.Deps{})
		if err != nil {
			t.Fatal(err)
		}
		if err := f.Remove("mock-2", false); err != nil {
			t.Fatal(err)
		}
		if _, err := os.Lstat(path); !os.IsNotExist(err) {
			t.Fatalf("a removal with no lease to end wrote %s: %v", path, err)
		}
		if got, err := os.ReadFile(legacy); err != nil || string(got) != string(data) {
			t.Fatalf("legacy file moved: %v", err)
		}
	})
}

// A removal that ended leases and then could not finish says the leases
// ended and the device is still shared, so the caller knows to retry; the
// retry finishes the removal. One whose device config.json lost meanwhile
// says the leases ended and the device is not found.
func TestReviewFinding6HR2_FailedRemovalSaysTheLeasesEnded(t *testing.T) {
	for _, tc := range []struct {
		name    string
		gone    bool // config.json no longer lists the device
		breakIt func(t *testing.T, env *hubEnv) (repair func())
	}{
		{"config.json's directory is read-only", false, func(t *testing.T, env *hubEnv) func() {
			skipUnlessPermissionsBite(t)
			dir := filepath.Dir(env.s.config.path)
			if err := os.Chmod(dir, 0o500); err != nil {
				t.Fatal(err)
			}
			repair := func() { _ = os.Chmod(dir, 0o700) }
			t.Cleanup(repair)
			return repair
		}},
		{"the journal cannot be saved", false, func(t *testing.T, env *hubEnv) func() {
			skipUnlessPermissionsBite(t)
			path := LeasesPath(env.s.cfg.Name)
			if err := os.Remove(path); err != nil {
				t.Fatal(err)
			}
			if err := os.MkdirAll(path, 0o700); err != nil {
				t.Fatal(err)
			}
			return func() {
				if err := os.Remove(path); err != nil {
					t.Fatal(err)
				}
			}
		}},
		{"config.json lost the device", true, func(t *testing.T, env *hubEnv) func() {
			// The hub's snapshot still lists mock-1, as it would between
			// a hand edit and the removal's own read of the file.
			listed, err := netshape.LoadConfig(env.s.config.path)
			if err != nil {
				t.Fatal(err)
			}
			if err := netshape.RemoveDevice(env.s.config.path, "mock-1"); err != nil {
				t.Fatal(err)
			}
			setLoad := func(load func(string) (*netshape.Config, error)) {
				env.s.config.mu.Lock()
				env.s.config.load = load
				env.s.config.mu.Unlock()
			}
			setLoad(func(string) (*netshape.Config, error) { return listed, nil })
			return func() { setLoad(netshape.LoadConfig) }
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			env := newHubEnv(t, daemon.Config{DeviceConfig: daemontest.DeviceConfig(t, "mock-1", "mock-2")})
			env.lease(env.remote, daemon.LeaseRequest{Device: "mock-1", Holder: "Ada", TTLSec: 60})
			env.mustReserve(env.remote, daemon.ReservationRequest{Device: "mock-1", Holder: "Grace", StartAt: env.at(2 * time.Minute), TTLSec: 60})
			repair := tc.breakIt(t, env)
			status := 500
			if tc.gone {
				status = 404
			}
			var res daemon.Envelope
			if err := json.Unmarshal(configRequest(t, env.local, "DELETE", "/mock-1?endLeases=true", "", status), &res); err != nil || res.Error == nil {
				t.Fatalf("%+v %v", res, err)
			}
			msg := res.Error.Message
			if tc.gone {
				if res.Error.Code != daemon.CodeDeviceNotFound || !strings.Contains(msg, "ended 2 lease(s) on mock-1, but config.json no longer lists it: ") {
					t.Fatalf("error %s: %q", res.Error.Code, msg)
				}
				if len(env.s.leases.list()) != 0 {
					t.Fatal("the removal kept a lease")
				}
				repair()
				if _, err := env.s.config.snapshot(time.Now(), true); err != nil || env.s.shared("mock-1") {
					t.Fatalf("mock-1 is still shared once config.json is reread: %v", err)
				}
				return
			}
			if res.Error.Code != daemon.CodeInternal || !strings.Contains(msg, "ended 2 lease(s) on mock-1, but the device is still shared: ") || !strings.HasSuffix(msg, "; retry the removal") {
				t.Fatalf("error %s: %q", res.Error.Code, msg)
			}
			if !env.s.shared("mock-1") || len(env.s.leases.list()) != 0 {
				t.Fatal("the failed removal unshared the device or kept a lease")
			}
			repair()
			configRequest(t, env.local, "DELETE", "/mock-1", "", 200)
			if env.s.shared("mock-1") {
				t.Fatal("the retry did not finish the removal")
			}
		})
	}
}
