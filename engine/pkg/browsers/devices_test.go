package browsers

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"

	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
	"github.com/devicelab-dev/maestro-runner/pkg/driver/browser/cdp"
	"github.com/devicelab-dev/maestro-runner/pkg/netshape"
)

// linuxProbe is U2's result: Chromium on Linux without a GPU.
func linuxProbe() cdp.ProbeResult {
	return cdp.ProbeResult{State: cdp.ProbeOK, Source: cdp.SourceChromium, Browser: "Chrome/158.0", Binary: "/cache/chromium",
		Renderer: "SwiftShader"}
}

// storedPool is a started pool whose stored probe is r, with live counts.
func storedPool(t *testing.T, r cdp.ProbeResult, counts *netshape.Browsers) *Pool {
	t.Helper()
	home := t.TempDir()
	data, _ := json.Marshal(r)
	if err := os.WriteFile(filepath.Join(home, ProbeFile), data, 0o600); err != nil {
		t.Fatal(err)
	}
	var mu sync.Mutex
	p := New(Options{Home: home, Logf: t.Logf, Counts: func() netshape.Browsers { mu.Lock(); defer mu.Unlock(); return *counts },
		Probe: func(context.Context, cdp.ProbeOptions) cdp.ProbeResult { return r }})
	t.Cleanup(p.Close)
	p.Start(context.Background())
	return p
}

func ids(devs []daemon.DeviceInfo) []string {
	var out []string
	for _, d := range devs {
		out = append(out, d.ID)
	}
	return out
}

// U10: the listing per supported set, with exact ids, features, kind and
// model; Linux without a GPU offers only the Generic browsers.
func TestDevices_PerSupportedSet(t *testing.T) {
	counts := netshape.Browsers{Generic: 2, GPU: 1, VideoDecode: 1, HEVC: 1}
	p := storedPool(t, macProbe("fp"), &counts)
	devs := p.Devices()
	want := []string{"browser-generic-1", "browser-generic-2", "browser-gpu-1", "browser-video-1", "browser-hevc-1"}
	if !slices.Equal(ids(devs), want) {
		t.Fatalf("devices %v", ids(devs))
	}
	features := map[string]string{"browser-generic-1": "", "browser-gpu-1": "gpu", "browser-video-1": "gpu,videoDecode",
		"browser-hevc-1": "gpu,videoDecode,hevc"}
	for _, d := range devs {
		if f, ok := features[d.ID]; ok && strings.Join(d.Features, ",") != f {
			t.Errorf("%s features %v", d.ID, d.Features)
		}
		if d.Platform != "web" || d.Kind != daemon.BrowserKind || d.Model != "Chrome/158.0" || !d.Ready || d.State != "ready" ||
			!strings.HasPrefix(d.Name, "Chrome ") {
			t.Errorf("device %+v", d)
		}
	}
	if !p.Lookup("browser-hevc-1") || p.Lookup("browser-hevc-2") || p.Lookup("browser-gpu-01") || p.Lookup("browser-gpu-x") ||
		p.Lookup("mock-1") || p.Lookup("browser-gpu-17") {
		t.Fatal("Lookup")
	}

	lin := storedPool(t, linuxProbe(), &counts)
	if got := ids(lin.Devices()); !slices.Equal(got, []string{"browser-generic-1", "browser-generic-2"}) {
		t.Fatalf("linux devices %v", got)
	}
	// No probe, no browsers.
	none := New(Options{Home: t.TempDir(), Counts: func() netshape.Browsers { return counts }})
	defer none.Close()
	if len(none.Devices()) != 0 {
		t.Fatal("a pool with no probe lists browsers")
	}
}

// U11: withdrawal. A set whose capability goes leaves the listing, except
// a held browser, listed withdrawn and not ready until it is let go; a
// lowered count keeps held browsers 2 and 3.
func TestDevices_Withdrawal(t *testing.T) {
	counts := netshape.Browsers{GPU: 3, HEVC: 1}
	held := map[string]bool{}
	var mu sync.Mutex
	r := macProbe("fp")
	p := storedPool(t, r, &counts)
	changed := make(chan struct{}, 4)
	p.Bind(func(id string) bool { mu.Lock(); defer mu.Unlock(); return held[id] }, func() { changed <- struct{}{} })
	mu.Lock()
	held["browser-hevc-1"] = true
	mu.Unlock()
	// The probe drops hevc.
	r.HEVC = false
	p.o.Probe = func(context.Context, cdp.ProbeOptions) cdp.ProbeResult { return r }
	p.Check()
	<-changed
	waitIdle(t, p)
	devs := p.Devices()
	if got := ids(devs); !slices.Equal(got, []string{"browser-gpu-1", "browser-gpu-2", "browser-gpu-3", "browser-hevc-1"}) {
		t.Fatalf("devices %v", got)
	}
	if d := devs[3]; d.Ready || d.State != Withdrawn {
		t.Fatalf("withdrawn %+v", d)
	}
	if !p.Lookup("browser-hevc-1") {
		t.Fatal("a held withdrawn browser is not looked up")
	}
	mu.Lock()
	held["browser-hevc-1"] = false
	held["browser-gpu-2"], held["browser-gpu-3"] = true, true
	mu.Unlock()
	counts.GPU = 1
	if got := ids(p.Devices()); !slices.Equal(got, []string{"browser-gpu-1", "browser-gpu-2", "browser-gpu-3"}) {
		t.Fatalf("after the count went down %v", got)
	}
	mu.Lock()
	held["browser-gpu-3"] = false
	mu.Unlock()
	if got := ids(p.Devices()); !slices.Equal(got, []string{"browser-gpu-1", "browser-gpu-2"}) {
		t.Fatalf("after browser 3's lease ended %v", got)
	}
}

// Unoffered says why a browser is not offered: a capability the probe no
// longer detects, a lowered count, no browser; "" for an offered one,
// held or not.
func TestDevices_Unoffered(t *testing.T) {
	counts := netshape.Browsers{GPU: 2, HEVC: 1}
	r := macProbe("fp")
	p := storedPool(t, r, &counts)
	p.Bind(func(id string) bool { return id == "browser-hevc-1" }, func() {})
	for _, id := range []string{"browser-gpu-1", "browser-gpu-2", "browser-hevc-1"} {
		if why := p.Unoffered(id); why != "" {
			t.Fatalf("%s: %q", id, why)
		}
	}
	counts.GPU = 1
	if why := p.Unoffered("browser-gpu-2"); why != "its set was withdrawn: this hub now offers 1 GPU browsers" {
		t.Fatalf("lowered count: %q", why)
	}
	r.GPU, r.VideoDecode, r.HEVC = false, false, false
	p.o.Probe = func(context.Context, cdp.ProbeOptions) cdp.ProbeResult { return r }
	p.Check()
	waitIdle(t, p)
	if why := p.Unoffered("browser-hevc-1"); why != "its set was withdrawn: gpu, videoDecode, hevc is no longer detected" {
		t.Fatalf("lost capability: %q", why)
	}
	if !p.Lookup("browser-hevc-1") {
		t.Fatal("a held withdrawn browser left the listing")
	}
	if p.Unoffered("browser-gpu-x") == "" || p.Unoffered("mock-1") == "" {
		t.Fatal("an id that is no browser is offered")
	}
	none := New(Options{Home: t.TempDir(), Counts: func() netshape.Browsers { return counts }})
	defer none.Close()
	if why := none.Unoffered("browser-generic-1"); why != "this hub's browser probe found no browser" {
		t.Fatalf("no probe: %q", why)
	}
}

// U15, U16: Attach's settings per set, the profile's creation and its
// removal; a browser the pool does not list is not found.
func TestAttachAndEndLease(t *testing.T) {
	counts := netshape.Browsers{Generic: 1, GPU: 1}
	p := storedPool(t, macProbe("fp"), &counts)
	a, err := p.Attach("browser-gpu-1", "lease-1")
	if err != nil {
		t.Fatal(err)
	}
	dir := filepath.Join(p.ProfileRoot(), "lease-1")
	if a.Binary != "/bin/chrome" || a.GPU != "on" || !slices.Equal(a.GPUBackend, []string{"--use-angle=metal"}) || a.UserDataDir != dir {
		t.Fatalf("attach %+v", a)
	}
	if st, err := os.Stat(dir); err != nil || st.Mode().Perm() != 0o700 {
		t.Fatalf("profile: %v %v", st, err)
	}
	// Attaching again under the same lease keeps the profile.
	if err := os.WriteFile(filepath.Join(dir, "Local State"), []byte("{}"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := p.Attach("browser-gpu-1", "lease-1"); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(dir, "Local State")); err != nil {
		t.Fatal("a re-attach emptied the profile")
	}
	g, err := p.Attach("browser-generic-1", "lease-2")
	if err != nil || g.GPU != "off" || len(g.GPUBackend) != 0 {
		t.Fatalf("generic attach %+v %v", g, err)
	}
	if _, err := p.Attach("browser-hevc-1", "lease-3"); err == nil || err.Code != daemon.CodeDeviceNotFound {
		t.Fatalf("unlisted: %v", err)
	}
	for _, bad := range []string{"", "..", "a/b"} {
		if _, err := p.Attach("browser-gpu-1", bad); err == nil {
			t.Fatalf("lease %q attached", bad)
		}
		p.EndLease(bad) // refused, removes nothing
	}
	p.EndLease("lease-1")
	if _, err := os.Stat(dir); !os.IsNotExist(err) {
		t.Fatalf("EndLease left %s", dir)
	}
	if a, b := LocalLease(), LocalLease(); !strings.HasPrefix(a, "local-") || a == b {
		t.Fatal("LocalLease")
	}
	// A probe that found no browser offers nothing to attach.
	failed := storedPool(t, cdp.ProbeResult{State: cdp.ProbeNoBrowser}, &counts)
	if _, err := failed.Attach("browser-generic-1", "lease-4"); err == nil {
		t.Fatal("attached with no browser")
	}
}

// 7.harness-review.2: after a probe that found no browser, a browser a
// live lease holds still attaches with the last probe that did, while a
// browser nobody holds is refused and none is offered for a new lease.
func TestAttach_HeldBrowserSurvivesFailedProbe(t *testing.T) {
	counts := netshape.Browsers{Generic: 1, GPU: 1}
	p := storedPool(t, macProbe("fp"), &counts)
	p.Bind(func(id string) bool { return id == "browser-gpu-1" }, func() {})
	p.o.Probe = func(context.Context, cdp.ProbeOptions) cdp.ProbeResult {
		return cdp.ProbeResult{State: cdp.ProbeFailed, Error: "no DevTools URL"}
	}
	p.Check()
	waitIdle(t, p)
	if st := p.State(); st.Probe == nil || st.Probe.State != cdp.ProbeFailed {
		t.Fatalf("probe %+v", st.Probe)
	}
	a, err := p.Attach("browser-gpu-1", "lease-1")
	if err != nil || a.Binary != "/bin/chrome" || a.GPU != "on" || !slices.Equal(a.GPUBackend, []string{"--use-angle=metal"}) {
		t.Fatalf("held attach %+v %v", a, err)
	}
	if p.Unoffered("browser-gpu-1") == "" {
		t.Fatal("a new lease may take a browser after a failed probe")
	}
	if _, err := p.Attach("browser-generic-1", "lease-2"); err == nil || err.Code != daemon.CodeDeviceNotFound {
		t.Fatalf("unheld attach after a failed probe: %v", err)
	}
	// A pool that never found a browser has nothing to attach a held one with.
	never := storedPool(t, cdp.ProbeResult{State: cdp.ProbeFailed}, &counts)
	never.Bind(func(string) bool { return true }, func() {})
	if _, err := never.Attach("browser-gpu-1", "lease-3"); err == nil {
		t.Fatal("attached with no probe that found a browser")
	}
}

// 9.harness-review.4: a held GPU-set browser keeps the GPU backend of the
// last probe that found the GPU after an ok probe that did not; an unheld
// one has no such browser to attach.
func TestAttach_HeldGPUBrowserKeepsBackend(t *testing.T) {
	counts := netshape.Browsers{GPU: 1}
	p := storedPool(t, macProbe("fp"), &counts)
	p.Bind(func(id string) bool { return id == "browser-gpu-1" }, func() {})
	p.o.Probe = func(context.Context, cdp.ProbeOptions) cdp.ProbeResult { return linuxProbe() }
	p.Check()
	waitIdle(t, p)
	a, err := p.Attach("browser-gpu-1", "lease-1")
	if err != nil || a.GPU != "on" || !slices.Equal(a.GPUBackend, []string{"--use-angle=metal"}) {
		t.Fatalf("held attach %+v %v", a, err)
	}
	if a.Binary != "/cache/chromium" {
		t.Fatalf("binary %q: the last probe's", a.Binary)
	}
}

// U17: Sweep empties this pool's profile root and leaves another home's
// alone.
func TestSweep(t *testing.T) {
	counts := netshape.Browsers{GPU: 1}
	a := storedPool(t, macProbe("fp"), &counts)
	b := storedPool(t, macProbe("fp"), &counts)
	if a.ProfileRoot() == b.ProfileRoot() {
		t.Fatal("two homes share a profile root")
	}
	for _, p := range []*Pool{a, b} {
		if _, err := p.Attach("browser-gpu-1", "left-over"); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { os.RemoveAll(p.ProfileRoot()) })
	}
	// A profile keep names (a restored lease's) stays.
	if _, err := a.Attach("browser-gpu-1", "restored"); err != nil {
		t.Fatal(err)
	}
	a.Sweep(func(lease string) bool { return lease == "restored" })
	if entries, _ := os.ReadDir(a.ProfileRoot()); len(entries) != 1 || entries[0].Name() != "restored" {
		t.Fatalf("sweep left %v", entries)
	}
	a.Sweep(nil)
	if entries, _ := os.ReadDir(a.ProfileRoot()); len(entries) != 0 {
		t.Fatalf("sweep left %d", len(entries))
	}
	if _, err := os.Stat(filepath.Join(b.ProfileRoot(), "left-over")); err != nil {
		t.Fatal("the sweep reached another engine's profiles")
	}
	os.RemoveAll(a.ProfileRoot())
	a.Sweep(nil) // no root: nothing to do
}

// The profile root's name is predictable, in a temporary directory that
// may be shared: a root another account made first is refused and logged
// by Attach, EndLease and Sweep, and nothing in it or through it is made or
// removed. A symlink to another directory (the engine user's home, say),
// a directory of another uid and one whose mode is not 0700 are refused.
func TestProfileRootRefused(t *testing.T) {
	counts := netshape.Browsers{GPU: 1}
	p := storedPool(t, macProbe("fp"), &counts)
	var mu sync.Mutex
	var logged []string
	p.o.Logf = func(format string, args ...any) {
		mu.Lock()
		defer mu.Unlock()
		logged = append(logged, fmt.Sprintf(format, args...))
	}
	root := p.ProfileRoot()
	t.Cleanup(func() { os.RemoveAll(root) })
	victim := t.TempDir()
	for _, name := range []string{"lease-1", "keep.txt"} {
		if err := os.WriteFile(filepath.Join(victim, name), []byte("x"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	untouched := func(what string) {
		t.Helper()
		for _, name := range []string{"lease-1", "keep.txt"} {
			if _, err := os.Stat(filepath.Join(victim, name)); err != nil {
				t.Fatalf("%s: %s removed: %v", what, name, err)
			}
		}
		if entries, _ := os.ReadDir(victim); len(entries) != 2 {
			t.Fatalf("%s: made %d entries in the other directory", what, len(entries))
		}
	}
	refuses := func(what string) {
		t.Helper()
		mu.Lock()
		logged = nil
		mu.Unlock()
		if _, err := p.Attach("browser-gpu-1", "lease-2"); err == nil || err.Code != daemon.CodeInternal {
			t.Fatalf("%s: attach %v", what, err)
		}
		p.EndLease("lease-1")
		p.Sweep(nil)
		mu.Lock()
		n := 0
		for _, l := range logged {
			if strings.Contains(l, "refusing the profile root") {
				n++
			}
		}
		mu.Unlock()
		if n != 3 {
			t.Fatalf("%s: logged %d refusals, want 3: %v", what, n, logged)
		}
	}

	// A symlink to another directory.
	if err := os.Symlink(victim, root); err != nil {
		t.Fatal(err)
	}
	refuses("symlink")
	untouched("symlink")
	if err := os.Remove(root); err != nil {
		t.Fatal(err)
	}

	// A directory whose mode lets others in.
	if err := os.Mkdir(root, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(root, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "lease-1"), []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	refuses("mode 0755")
	if _, err := os.Stat(filepath.Join(root, "lease-1")); err != nil {
		t.Fatalf("mode 0755: an entry was removed: %v", err)
	}
	if err := os.Chmod(root, 0o700); err != nil {
		t.Fatal(err)
	}

	// A directory another uid owns (the engine's uid stands in for it).
	old := engineUID
	engineUID = func() int { return os.Getuid() + 1 }
	refuses("another uid")
	engineUID = old
	if _, err := os.Stat(filepath.Join(root, "lease-1")); err != nil {
		t.Fatalf("another uid: an entry was removed: %v", err)
	}

	// The engine's own 0700 directory is used.
	p.Sweep(nil)
	if entries, _ := os.ReadDir(root); len(entries) != 0 {
		t.Fatalf("the engine's own root was not swept: %v", entries)
	}
	if _, err := p.Attach("browser-gpu-1", "lease-2"); err != nil {
		t.Fatal(err)
	}
	if st, err := os.Lstat(root); err != nil || !st.IsDir() || st.Mode().Perm() != 0o700 {
		t.Fatalf("root %v %v", st, err)
	}
}
