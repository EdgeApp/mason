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
	"sync/atomic"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/internal/testhome"
	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
	"github.com/devicelab-dev/maestro-runner/pkg/driver/browser/cdp"
	"github.com/devicelab-dev/maestro-runner/pkg/netshape"
)

func TestMain(m *testing.M) { testhome.Main(m) }

// macProbe is U1's result: Chrome stable on a Mac, all three.
func macProbe(fp string) cdp.ProbeResult {
	return cdp.ProbeResult{State: cdp.ProbeOK, Source: cdp.SourceChrome, Browser: "Chrome/158.0", Binary: "/bin/chrome",
		GPUBackend: []string{"--use-angle=metal"}, GPU: true, VideoDecode: true, HEVC: true, Fingerprint: fp, CheckedAt: time.Now()}
}

// logs collects a pool's log lines.
type logs struct {
	mu    sync.Mutex
	lines []string
}

func (l *logs) logf(format string, args ...any) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.lines = append(l.lines, fmt.Sprintf(format, args...))
}

func (l *logs) has(sub string) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	return slices.ContainsFunc(l.lines, func(s string) bool { return strings.Contains(s, sub) })
}

// newPool is a started pool in a fresh home with probe and log.
func newPool(t *testing.T, home string, counts netshape.Browsers, probe func(context.Context, cdp.ProbeOptions) cdp.ProbeResult) (*Pool, *logs) {
	t.Helper()
	l := &logs{}
	p := New(Options{Home: home, Counts: func() netshape.Browsers { return counts }, Probe: probe, Logf: l.logf})
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(func() { cancel(); p.Close() })
	p.Start(ctx)
	return p, l
}

// waitIdle waits until every probe has ended, with what it does after the
// pool stops counting as running: its log lines and the Changed hook.
func waitIdle(t *testing.T, p *Pool) {
	t.Helper()
	ended := make(chan struct{})
	go func() {
		p.wg.Wait()
		close(ended)
	}()
	select {
	case <-ended:
	case <-time.After(5 * time.Second):
		t.Fatal("the probe did not end")
	}
}

// U8: a probe is stored at mode 0600 and loaded back at the next start.
func TestPool_StoreAndReload(t *testing.T) {
	home := t.TempDir()
	var calls atomic.Int32
	p, l := newPool(t, home, netshape.Browsers{Generic: 2, GPU: 1, HEVC: 3}, func(context.Context, cdp.ProbeOptions) cdp.ProbeResult {
		calls.Add(1)
		return macProbe("fp-1")
	})
	if st := p.State(); st.Probe != nil || len(st.Supported) != 0 || st.Offered != 0 {
		t.Fatalf("state before any probe = %+v", st)
	}
	st := p.Check()
	if st.Probe == nil || st.Probe.State != cdp.ProbeChecking {
		t.Fatalf("Check answered %+v", st)
	}
	waitIdle(t, p)
	info, err := os.Stat(filepath.Join(home, ProbeFile))
	if err != nil || info.Mode().Perm() != 0o600 {
		t.Fatalf("stored probe: %v %v", info, err)
	}
	st = p.State()
	if st.Probe == nil || st.Probe.State != cdp.ProbeOK || !st.Probe.HEVC || st.Probe.Fingerprint != "fp-1" ||
		!slices.Equal(st.Supported, []string{"generic", "gpu", "videoDecode", "hevc"}) || st.Offered != 6 || st.Counts.HEVC != 3 {
		t.Fatalf("state = %+v", st)
	}
	if !l.has("browser probe started (trigger: recheck)") || !l.has("browser probe ended (trigger: recheck): state ok, gpu true, videoDecode true, hevc true") {
		t.Fatalf("log = %v", l.lines)
	}

	again, _ := newPool(t, home, netshape.Browsers{}, func(context.Context, cdp.ProbeOptions) cdp.ProbeResult {
		t.Error("the reloaded pool probed")
		return cdp.ProbeResult{}
	})
	again.Ready() // the start probe is held off under testhome
	if st := again.State(); st.Probe == nil || st.Probe.Fingerprint != "fp-1" || !st.Probe.GPU || st.Offered != 0 || len(st.Supported) != 4 {
		t.Fatalf("reloaded state = %+v", st)
	}
	if calls.Load() != 1 {
		t.Fatalf("probes = %d", calls.Load())
	}
}

// U8: a Check while a probe runs starts no second one, and the state
// shows the last result's capabilities beside checking.
func TestPool_CheckWhileRunning(t *testing.T) {
	release := make(chan struct{})
	var calls atomic.Int32
	p, _ := newPool(t, t.TempDir(), netshape.Browsers{GPU: 1}, func(context.Context, cdp.ProbeOptions) cdp.ProbeResult {
		if calls.Add(1) == 1 {
			return macProbe("fp-1")
		}
		<-release
		return macProbe("fp-2")
	})
	p.Check()
	waitIdle(t, p)
	p.Check()
	st := p.Check()
	if st.Probe == nil || st.Probe.State != cdp.ProbeChecking || !st.Probe.GPU || st.Probe.Fingerprint != "fp-1" || st.Offered != 1 {
		t.Fatalf("state while checking = %+v", st)
	}
	close(release)
	waitIdle(t, p)
	if calls.Load() != 2 {
		t.Fatalf("probes = %d, want 2", calls.Load())
	}
	if st := p.State(); st.Probe.State != cdp.ProbeOK || st.Probe.Fingerprint != "fp-2" {
		t.Fatalf("state = %+v", st.Probe)
	}
}

// U8: Observe probes only on a new fingerprint.
func TestPool_Observe(t *testing.T) {
	var calls atomic.Int32
	p, l := newPool(t, t.TempDir(), netshape.Browsers{}, func(context.Context, cdp.ProbeOptions) cdp.ProbeResult {
		calls.Add(1)
		return macProbe("fp-1")
	})
	p.Observe("fp-1") // nothing probed yet: any fingerprint is new
	waitIdle(t, p)
	if calls.Load() != 1 || !l.has("browser probe started (trigger: fingerprint)") {
		t.Fatalf("probes %d, log %v", calls.Load(), l.lines)
	}
	p.Observe("fp-1")
	p.Observe("")
	waitIdle(t, p)
	if calls.Load() != 1 {
		t.Fatalf("the same fingerprint probed again: %d", calls.Load())
	}
	p.Observe("fp-2")
	waitIdle(t, p)
	if calls.Load() != 2 {
		t.Fatalf("a new fingerprint did not probe: %d", calls.Load())
	}
}

// U8: ObserveVersion, a GPU-off browser's, compares the version alone.
func TestPool_ObserveVersion(t *testing.T) {
	var calls atomic.Int32
	p, l := newPool(t, t.TempDir(), netshape.Browsers{}, func(context.Context, cdp.ProbeOptions) cdp.ProbeResult {
		calls.Add(1)
		return macProbe("Chrome/158.0|106b:0000:26.6.1")
	})
	p.ObserveVersion("Chrome/158.0") // nothing probed yet: any version is new
	waitIdle(t, p)
	if calls.Load() != 1 || !l.has("browser probe started (trigger: fingerprint)") {
		t.Fatalf("probes %d, log %v", calls.Load(), l.lines)
	}
	p.ObserveVersion("Chrome/158.0")
	p.ObserveVersion("")
	waitIdle(t, p)
	if calls.Load() != 1 {
		t.Fatalf("the probed version probed again: %d", calls.Load())
	}
	p.ObserveVersion("Chrome/159.0")
	waitIdle(t, p)
	if calls.Load() != 2 {
		t.Fatalf("a new version did not probe: %d", calls.Load())
	}
}

// U8: the start probe runs at Ready, unless the test switch holds it off;
// Re-check and the fingerprint rule work under the switch.
func TestPool_StartProbeSwitch(t *testing.T) {
	if os.Getenv(EnvStartProbe) != "off" {
		t.Fatalf("testhome left %s=%q, want off", EnvStartProbe, os.Getenv(EnvStartProbe))
	}
	var calls atomic.Int32
	probe := func(context.Context, cdp.ProbeOptions) cdp.ProbeResult { calls.Add(1); return macProbe("fp") }
	p, l := newPool(t, t.TempDir(), netshape.Browsers{}, probe)
	p.Ready()
	waitIdle(t, p)
	if calls.Load() != 0 || !l.has("browser probe at start held off") {
		t.Fatalf("probes %d, log %v", calls.Load(), l.lines)
	}
	p.Check()
	waitIdle(t, p)
	if calls.Load() != 1 {
		t.Fatalf("Check under the switch: %d probes", calls.Load())
	}

	t.Setenv(EnvStartProbe, "")
	p2, l2 := newPool(t, t.TempDir(), netshape.Browsers{}, probe)
	p2.Ready()
	waitIdle(t, p2)
	if calls.Load() != 2 || !l2.has("browser probe started (trigger: start)") {
		t.Fatalf("probes %d, log %v", calls.Load(), l2.lines)
	}
}

// U8: Close during a probe cancels it and returns only once it has
// returned; nothing is stored. A Check after Close starts nothing.
func TestPool_CloseDuringProbe(t *testing.T) {
	home := t.TempDir()
	started := make(chan string, 1)
	var returned atomic.Bool
	var sawCancel atomic.Bool
	p, l := newPool(t, home, netshape.Browsers{}, func(ctx context.Context, _ cdp.ProbeOptions) cdp.ProbeResult {
		profile, err := os.MkdirTemp(home, "probe-profile-")
		if err != nil {
			t.Error(err)
		}
		started <- profile
		<-ctx.Done()
		sawCancel.Store(true)
		time.Sleep(50 * time.Millisecond) // the browser takes a moment to go
		_ = os.RemoveAll(profile)
		returned.Store(true)
		return cdp.ProbeResult{State: cdp.ProbeFailed, Error: ctx.Err().Error()}
	})
	p.Check()
	profile := <-started
	p.Close()
	if !returned.Load() || !sawCancel.Load() {
		t.Fatal("Close returned before the probe")
	}
	if _, err := os.Stat(profile); !os.IsNotExist(err) {
		t.Fatal("the probe's profile survived Close")
	}
	if _, err := os.Stat(filepath.Join(home, ProbeFile)); !os.IsNotExist(err) {
		t.Fatal("a cancelled probe was stored")
	}
	if !l.has("browser probe cancelled (trigger: recheck)") {
		t.Fatalf("log = %v", l.lines)
	}
	if st := p.Check(); st.Probe != nil {
		t.Fatalf("Check after Close: %+v", st)
	}
	p.Observe("fp")
	p.Ready()
	done := make(chan struct{})
	go func() { p.Close(); close(done) }()
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("a second Close waited")
	}
}

// The hub's run context ending cancels a running probe too.
func TestPool_RunContextCancels(t *testing.T) {
	started := make(chan struct{})
	p := New(Options{Home: t.TempDir(), Probe: func(ctx context.Context, _ cdp.ProbeOptions) cdp.ProbeResult {
		close(started)
		<-ctx.Done()
		return cdp.ProbeResult{State: cdp.ProbeFailed}
	}})
	ctx, cancel := context.WithCancel(context.Background())
	p.Start(ctx)
	p.Check()
	<-started
	cancel()
	waitIdle(t, p)
	p.Close()
	if st := p.State(); st.Probe != nil || st.Counts != (netshape.Browsers{}) {
		t.Fatalf("state = %+v", st)
	}
}

// U2, U10: the supported sets follow the probe.
func TestSupported(t *testing.T) {
	gpuOnly := macProbe("")
	gpuOnly.VideoDecode, gpuOnly.HEVC = false, false
	noGPU := cdp.ProbeResult{State: cdp.ProbeOK}
	for _, c := range []struct {
		r    *cdp.ProbeResult
		want []string
	}{
		{nil, []string{}},
		{&cdp.ProbeResult{State: cdp.ProbeNoBrowser}, []string{}},
		{&cdp.ProbeResult{State: cdp.ProbeFailed, GPU: true}, []string{}},
		{&noGPU, []string{"generic"}},
		{&gpuOnly, []string{"generic", "gpu"}},
		{ptr(macProbe("")), []string{"generic", "gpu", "videoDecode", "hevc"}},
	} {
		if got := Supported(c.r); !slices.Equal(got, c.want) {
			t.Errorf("Supported(%+v) = %v, want %v", c.r, got, c.want)
		}
	}
	b := netshape.Browsers{Generic: 1, GPU: 2, VideoDecode: 3, HEVC: 4}
	for i, s := range Sets {
		if s.Count(b) != i+1 || len(s.Features) != i {
			t.Errorf("set %s: count %d, features %v", s.Name, s.Count(b), s.Features)
		}
	}
	if (Set{Name: "vp9"}).Count(b) != 0 {
		t.Error("an unknown set counts")
	}
}

func ptr[T any](v T) *T { return &v }

// Changed is called when a probe changes the supported sets, and only
// then.
func TestPool_ChangedHook(t *testing.T) {
	results := []cdp.ProbeResult{macProbe("a"), macProbe("b"), {State: cdp.ProbeOK, Fingerprint: "c"}}
	var n atomic.Int32
	var changed atomic.Int32
	p := New(Options{Home: t.TempDir(), Probe: func(context.Context, cdp.ProbeOptions) cdp.ProbeResult {
		return results[n.Add(1)-1]
	}, Changed: func() { changed.Add(1) }})
	p.Start(context.Background())
	defer p.Close()
	for i, want := range []int32{1, 1, 2} {
		p.Check()
		waitIdle(t, p)
		if changed.Load() != want {
			t.Fatalf("after probe %d: changed %d, want %d", i+1, changed.Load(), want)
		}
	}
}

// A stored file that does not parse is ignored, with a log line; a home
// that cannot hold the file keeps the result in memory and logs it.
func TestPool_BadStore(t *testing.T) {
	home := t.TempDir()
	if err := os.WriteFile(filepath.Join(home, ProbeFile), []byte("{"), 0o600); err != nil {
		t.Fatal(err)
	}
	p, l := newPool(t, home, netshape.Browsers{}, func(context.Context, cdp.ProbeOptions) cdp.ProbeResult { return macProbe("x") })
	if st := p.State(); st.Probe != nil || !l.has("browser probe: ignoring") {
		t.Fatalf("state %+v, log %v", st, l.lines)
	}

	file := filepath.Join(t.TempDir(), "home-is-a-file")
	if err := os.WriteFile(file, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	p2, l2 := newPool(t, file, netshape.Browsers{}, func(context.Context, cdp.ProbeOptions) cdp.ProbeResult { return macProbe("y") })
	p2.Check()
	waitIdle(t, p2)
	if st := p2.State(); st.Probe == nil || st.Probe.Fingerprint != "y" || !l2.has("browser probe: cannot store") {
		t.Fatalf("state %+v, log %v", st, l2.lines)
	}

	// An unreadable path (a directory) is ignored as well.
	dirHome := t.TempDir()
	if err := os.Mkdir(filepath.Join(dirHome, ProbeFile), 0o700); err != nil {
		t.Fatal(err)
	}
	p3, l3 := newPool(t, dirHome, netshape.Browsers{}, nil)
	if p3.State().Probe != nil || !l3.has("browser probe: ignoring") {
		t.Fatalf("log %v", l3.lines)
	}
}

// The stored file is the probe's JSON, as GET /v1/host/browsers shows it,
// and a failed probe's error reaches the log.
func TestPool_StoredJSONAndErrorLog(t *testing.T) {
	home := t.TempDir()
	p, l := newPool(t, home, netshape.Browsers{}, func(context.Context, cdp.ProbeOptions) cdp.ProbeResult {
		return cdp.ProbeResult{State: cdp.ProbeFailed, Error: "no DevTools URL", CheckedAt: time.Now()}
	})
	p.Check()
	waitIdle(t, p)
	data, err := os.ReadFile(filepath.Join(home, ProbeFile))
	if err != nil {
		t.Fatal(err)
	}
	var m map[string]any
	if err := json.Unmarshal(data, &m); err != nil || m["state"] != "failed" || m["gpu"] != false || m["error"] != "no DevTools URL" {
		t.Fatalf("stored %s: %v", data, err)
	}
	if !l.has("state failed, gpu false, videoDecode false, hevc false (no DevTools URL)") {
		t.Fatalf("log %v", l.lines)
	}
}

func TestNewDefaults(t *testing.T) {
	p := New(Options{Home: t.TempDir()})
	defer p.Close()
	if p.o.Logf == nil || p.o.Counts() != (netshape.Browsers{}) {
		t.Fatal("defaults not set")
	}
}

// 8.harness-review.4: the last probe that found a browser is stored
// beside the last probe, so after a probe fails and the engine restarts,
// a browser a restored lease holds attaches with it, as it does within
// one run; one nothing holds stays refused.
func TestPool_LastOKSurvivesRestart(t *testing.T) {
	home := t.TempDir()
	var fail atomic.Bool
	counts := netshape.Browsers{GPU: 1}
	p, _ := newPool(t, home, counts, func(context.Context, cdp.ProbeOptions) cdp.ProbeResult {
		if fail.Load() {
			return cdp.ProbeResult{State: cdp.ProbeFailed, Error: "no DevTools URL", CheckedAt: time.Now()}
		}
		return macProbe("fp-ok")
	})
	p.Check()
	waitIdle(t, p)
	fail.Store(true)
	p.Check()
	waitIdle(t, p)
	p.Close()
	info, err := os.Stat(filepath.Join(home, LastOKFile))
	if err != nil || info.Mode().Perm() != 0o600 {
		t.Fatalf("stored ok probe: %v %v", info, err)
	}

	again, _ := newPool(t, home, counts, nil)
	if st := again.State(); st.Probe == nil || st.Probe.State != cdp.ProbeFailed {
		t.Fatalf("reloaded state = %+v", st)
	}
	held := false
	again.Bind(func(string) bool { return held }, nil)
	if _, err := again.Attach("browser-gpu-1", "lease-1"); err == nil || err.Code != daemon.CodeDeviceNotFound {
		t.Fatalf("an unheld browser attached: %v", err)
	}
	held = true
	a, aerr := again.Attach("browser-gpu-1", "lease-1")
	if aerr != nil || a.Binary != "/bin/chrome" || !slices.Equal(a.GPUBackend, []string{"--use-angle=metal"}) {
		t.Fatalf("the held browser after a restart: %+v, %v", a, aerr)
	}

	// 9.harness-review.5: with the stored probe lost, the ok file still
	// loads, and the held browser attaches with it.
	if err := os.Remove(filepath.Join(home, ProbeFile)); err != nil {
		t.Fatal(err)
	}
	lost, _ := newPool(t, home, counts, nil)
	lost.Bind(func(string) bool { return true }, nil)
	if a, err := lost.Attach("browser-gpu-1", "lease-1"); err != nil || a.Binary != "/bin/chrome" ||
		!slices.Equal(a.GPUBackend, []string{"--use-angle=metal"}) {
		t.Fatalf("the held browser with the stored probe lost: %+v, %v", a, err)
	}

	// A stored ok file that is not ok is not used.
	bad := cdp.ProbeResult{State: cdp.ProbeFailed}
	data, _ := json.Marshal(bad)
	if err := os.WriteFile(filepath.Join(home, LastOKFile), data, 0o600); err != nil {
		t.Fatal(err)
	}
	third, _ := newPool(t, home, counts, nil)
	third.Bind(func(string) bool { return true }, nil)
	if _, err := third.Attach("browser-gpu-1", "lease-2"); err == nil || err.Code != daemon.CodeDeviceNotFound {
		t.Fatal("a failed probe in the ok file attached")
	}
}
