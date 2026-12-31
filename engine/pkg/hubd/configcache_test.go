package hubd

import (
	"context"
	"fmt"
	"os"
	"runtime"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/internal/daemontest"
	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
	"github.com/devicelab-dev/maestro-runner/pkg/netshape"
)

func TestConfigCacheIdentity(t *testing.T) {
	path := daemontest.DeviceConfig(t, "One")
	loads, changes := 0, 0
	c := newConfigCache(path, nil, func(old, current *netshape.Config) { changes++ })
	c.load = func(path string) (*netshape.Config, error) { loads++; return netshape.LoadConfig(path) }
	now := time.Now()
	written := now.Add(-time.Minute) // long enough ago to tell a later write by
	if err := os.Chtimes(path, written, written); err != nil {
		t.Fatal(err)
	}
	check := func(id string, n int) {
		t.Helper()
		cfg, err := c.snapshot(now, false)
		if err != nil || loads != n || !slices.Equal(cfg.Shared, []string{id}) {
			t.Fatalf("snapshot %v, %v, loads %d", cfg, err, loads)
		}
	}
	check("One", 1)
	now = now.Add(time.Second)
	check("One", 1)
	// Atomic replacement with the same length and timestamp changes only the inode.
	st, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	temp := path + ".new"
	daemontest.WriteDevices(t, temp, "Two")
	if err := os.Chtimes(temp, st.ModTime(), st.ModTime()); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(temp, path); err != nil {
		t.Fatal(err)
	}
	check("One", 1)
	now = now.Add(time.Second)
	if runtime.GOOS == "windows" {
		check("One", 1)
		if err := os.Chtimes(path, written.Add(time.Second), written.Add(time.Second)); err != nil {
			t.Fatal(err)
		}
		now = now.Add(time.Second)
	}
	check("Two", 2)
	now = now.Add(time.Second)
	check("Two", 2)
	c.waitPublished() // a read publishes its change on a goroutine of its own
	if changes != 1 {
		t.Fatal(changes)
	}
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	cfg, err := c.snapshot(now, true)
	if err != nil || len(cfg.Shared) != 0 {
		t.Fatalf("removed file: %v %v", cfg, err)
	}
}

// Two writes of one length within one step of the file system's clock leave
// the same size, time and inode. The second is still read, by a cache that
// loaded the first just after it was written; and once the time is old
// enough to tell, an unchanged file is read no more.
func TestConfigCacheRewrittenWithinOneTimestamp(t *testing.T) {
	path := daemontest.DeviceConfig(t, "One")
	loads := 0
	c := newConfigCache(path, nil, nil)
	c.load = func(path string) (*netshape.Config, error) { loads++; return netshape.LoadConfig(path) }
	written := time.Now()
	write := func(id string) os.FileInfo {
		t.Helper()
		daemontest.WriteDevices(t, path, id)
		if err := os.Chtimes(path, written, written); err != nil {
			t.Fatal(err)
		}
		st, err := os.Stat(path)
		if err != nil {
			t.Fatal(err)
		}
		return st
	}
	check := func(after time.Duration, id string, n int) {
		t.Helper()
		cfg, err := c.snapshot(written.Add(after), false)
		if err != nil || loads != n || !slices.Equal(cfg.Shared, []string{id}) {
			t.Fatalf("%v after the write: %v, %v, loads %d", after, cfg, err, loads)
		}
	}
	first := write("One")
	check(time.Millisecond, "One", 1)
	if second := write("Two"); !sameFile(first, second) {
		t.Fatal("the two writes can be told apart")
	}
	check(1100*time.Millisecond, "Two", 2)
	check(2200*time.Millisecond, "Two", 3)
	check(time.Minute, "Two", 3)
}

func TestConfigCacheLastGood(t *testing.T) {
	path := daemontest.DeviceConfig(t, "mock-1")
	c := newConfigCache(path, nil, func(*netshape.Config, *netshape.Config) {})
	var warnings []string
	c.warn = func(f string, a ...any) { warnings = append(warnings, fmt.Sprintf(f, a...)) }
	now := time.Now()
	first, err := c.snapshot(now, false)
	if err != nil {
		t.Fatal(err)
	}
	for _, bad := range []string{"{", "{", "{x", "{x", "{", `{"hubDevices":[{"id":"mock-2","description":"` + "\xff" + `"}]}`} {
		if err := os.WriteFile(path, []byte(bad), 0600); err != nil {
			t.Fatal(err)
		}
		cfg, err := c.snapshot(now, true)
		if cfg != first || err == nil || c.configError != err {
			t.Fatalf("invalid edit: %v %v", cfg, err)
		}
	}
	if len(warnings) != 3 || !strings.Contains(warnings[0], "still sharing [mock-1]") {
		t.Fatal(warnings)
	}
	daemontest.WriteDevices(t, path, "mock-2")
	cfg, err := c.snapshot(now, true)
	if err != nil || c.configError != nil || cfg.Shared[0] != "mock-2" {
		t.Fatalf("repaired edit: %v %v", cfg, err)
	}
}

// A forced refresh of an unchanged file keeps its snapshot without a
// transition. A change resets derived state under the config lock, then runs
// its callback with that lock released, and transitions publish in order.
func TestConfigCacheTransitions(t *testing.T) {
	path := daemontest.DeviceConfig(t, "mock-1")
	var resets int
	var seen [][]string
	var c *configCache
	c = newConfigCache(path, func() {
		if c.mu.TryLock() {
			t.Error("reset ran without the config lock")
		}
		resets++
	}, func(old, current *netshape.Config) {
		if !c.mu.TryLock() {
			t.Error("callback ran under the config lock")
		} else {
			c.mu.Unlock()
		}
		// A reader is never blocked by the callback's device discovery.
		if _, err := c.snapshot(time.Now(), false); err != nil {
			t.Error(err)
		}
		seen = append(seen, []string{strings.Join(old.Shared, ","), strings.Join(current.Shared, ",")})
	})
	first, err := c.snapshot(time.Now(), true)
	if err != nil {
		t.Fatal(err)
	}
	daemontest.WriteDevices(t, path, "mock-1")
	if cfg, err := c.snapshot(time.Now(), true); err != nil || cfg != first || resets != 0 || len(seen) != 0 {
		t.Fatalf("unchanged refresh: %v %v resets %d %v", cfg, err, resets, seen)
	}
	for _, ids := range []string{"mock-2", "mock-3"} {
		if _, err := c.edit(func() error { daemontest.WriteDevices(t, path, ids); return nil }, c.changed); err != nil {
			t.Fatal(err)
		}
	}
	if resets != 2 || !slices.Equal(seen[0], []string{"mock-1", "mock-2"}) || !slices.Equal(seen[1], []string{"mock-2", "mock-3"}) {
		t.Fatalf("resets %d, transitions %v", resets, seen)
	}
	if _, err := c.edit(func() error { return os.ErrPermission }, c.changed); err != os.ErrPermission || !c.mu.TryLock() {
		t.Fatalf("failed edit: %v", err)
	}
	c.mu.Unlock()
}

// Overlapping transitions queue for their callbacks without holding the
// config lock: while the first callback is still discovering devices and a
// second waits its turn, a reader gets the config at once, and the callbacks
// still run in transition order.
func TestConfigCacheOverlappingTransitionsNeverBlockReaders(t *testing.T) {
	path := daemontest.DeviceConfig(t, "mock-1")
	release := make(chan struct{})
	var once sync.Once
	t.Cleanup(func() { once.Do(func() { close(release) }) })
	started := make(chan string, 2)
	var mu sync.Mutex
	var order []string
	c := newConfigCache(path, nil, func(old, current *netshape.Config) {
		id := current.Shared[0]
		started <- id
		if id == "mock-2" {
			<-release // the first transition's discovery is slow
		}
		mu.Lock()
		order = append(order, id)
		mu.Unlock()
	})
	if _, err := c.snapshot(time.Now(), true); err != nil {
		t.Fatal(err)
	}
	done := make(chan struct{}, 2)
	edit := func(id string) {
		if _, err := c.edit(func() error { daemontest.WriteDevices(t, path, id); return nil }, c.changed); err != nil {
			t.Error(err)
		}
		done <- struct{}{}
	}
	go edit("mock-2")
	if got := <-started; got != "mock-2" {
		t.Fatal(got)
	}
	go edit("mock-3")
	// The second transition has taken its ticket once the snapshot shows
	// mock-3. The config lock must stay free while it waits for its turn.
	for deadline := time.Now().Add(5 * time.Second); ; time.Sleep(5 * time.Millisecond) {
		if c.mu.TryLock() {
			shared := c.config.Shared
			c.mu.Unlock()
			if slices.Equal(shared, []string{"mock-3"}) {
				break
			}
		}
		if time.Now().After(deadline) {
			t.Fatal("the config lock stayed held behind an earlier callback")
		}
	}
	read := make(chan []string)
	go func() {
		cfg, _ := c.snapshot(time.Now(), true)
		read <- cfg.Shared
	}()
	select {
	case got := <-read:
		if !slices.Equal(got, []string{"mock-3"}) {
			t.Fatal(got)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("a reader waited behind a callback's discovery")
	}
	select {
	case id := <-started:
		t.Fatalf("%s's callback ran before the earlier transition's finished", id)
	case <-time.After(50 * time.Millisecond):
	}
	once.Do(func() { close(release) })
	<-done
	<-done
	mu.Lock()
	defer mu.Unlock()
	if !slices.Equal(order, []string{"mock-2", "mock-3"}) {
		t.Fatal(order)
	}
}

// eventSeen reports whether the hub published an event of type typ for
// device.
func (e *hubEnv) eventSeen(typ, device string) bool {
	for _, ev := range e.s.Events().Recent("", 0) {
		if ev.Type == typ && ev.Device == device {
			return true
		}
	}
	return false
}

// Configured sharing follows config.json live: a device added is shared
// within a second or two with no request (the lease sweeper reads the
// file), one removed while leased stays its holder's to the lease's end
// and is hidden from everyone else, a name change is an update, and a
// broken file keeps the last good one.
func TestConfigured_Reload(t *testing.T) {
	ctx := context.Background()
	env := configuredEnv(t, `{"hubDevices": [{"id": "mock-1"}]}`)
	sweeping, stop := context.WithCancel(ctx)
	defer stop()
	env.s.DeviceConfig() // the first snapshot, as Start takes it
	go env.s.runLeaseSweeper(sweeping)
	if err := os.WriteFile(env.s.config.path, []byte(`{"hubDevices": [{"id": "mock-1"}, {"id": "mock-2"}]}`), 0o600); err != nil {
		t.Fatal(err)
	}
	added := time.Now()
	waitFor(t, func() bool { return env.eventSeen("device.shared", "mock-2") })
	if took := time.Since(added); took > 3*time.Second {
		t.Fatalf("device.shared took %v", took)
	}
	if !env.s.shared("mock-2") {
		t.Fatal("mock-2 not shared")
	}

	holder := env.remote
	other := daemon.NewHTTPClient(env.remote.BaseURL(), "t", nil)
	l := env.lease(holder, daemon.LeaseRequest{Device: "mock-1", TTLSec: 120, Attach: &daemon.AttachConfig{Platform: "mock"}}).Lease
	env.rewrite(`{"hubDevices": [{"id": "mock-2", "name": "Bench B"}]}`)
	if !env.eventSeen("device.unshared", "mock-1") || !env.eventSeen("device.updated", "mock-2") {
		t.Fatalf("events %+v", env.s.Events().Recent("", 0))
	}
	if _, err := holder.Command(ctx, "mock-1", "tapOn", "x", true); err != nil {
		t.Fatalf("the holder lost its unshared device: %v", err)
	}
	devs, err := holder.Devices(ctx, "")
	if err != nil {
		t.Fatal(err)
	}
	if _, ok := deviceNames(devs)["mock-1"]; !ok {
		t.Fatal("the holder's listing lost its leased device")
	}
	devs, err = other.Devices(ctx, "")
	if err != nil {
		t.Fatal(err)
	}
	if got := deviceNames(devs); got["mock-2"] != "Bench B" || len(got) != 1 {
		t.Fatalf("another caller's listing %v", got)
	}
	_, err = other.AcquireLease(ctx, daemon.LeaseRequest{Device: "mock-1"})
	wantErrCode(t, err, daemon.CodeDeviceNotFound)
	if _, err := holder.ReleaseLease(ctx, l.ID); err != nil {
		t.Fatal(err)
	}
	holder.SetLease("mock-1", "")
	devs, _ = holder.Devices(ctx, "")
	if _, ok := deviceNames(devs)["mock-1"]; ok {
		t.Fatal("released unshared device still listed")
	}

	// A broken edit keeps the last good file.
	if err := os.WriteFile(env.s.config.path, []byte(`{"hubDevices": [{"id": "mock-1", "leaseMax": "1s"}]}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := env.s.config.snapshot(time.Now(), true); err == nil {
		t.Fatal("an invalid file loaded")
	}
	devs, _ = other.Devices(ctx, "")
	if got := deviceNames(devs); got["mock-2"] != "Bench B" || len(got) != 1 {
		t.Fatalf("after a broken edit %v", got)
	}
}

// waitPublished waits until the callback of every change taken so far has
// run: a read hands its change to a goroutine of its own.
func (c *configCache) waitPublished() {
	c.mu.Lock()
	issued := c.issued
	c.mu.Unlock()
	c.publish.Lock()
	defer c.publish.Unlock()
	if c.turnCond == nil {
		c.turnCond = sync.NewCond(&c.publish)
	}
	for c.turn < issued {
		c.turnCond.Wait()
	}
}
