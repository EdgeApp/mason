package hubd

import (
	"context"
	"os"
	"path/filepath"
	"slices"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/browsers"
	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
	"github.com/devicelab-dev/maestro-runner/pkg/driver/browser/cdp"
	"github.com/devicelab-dev/maestro-runner/pkg/netshape"
)

// U20a: UseBrowsers puts the pool on the hub and in the deps it returns;
// BrowserCounts answers zeros before Bind and reads config.json's
// browsers block live after it.
func TestUseBrowsersAndCounts(t *testing.T) {
	s := &Server{}
	if got := s.BrowserCounts(); got != (netshape.Browsers{}) {
		t.Fatalf("counts before Bind = %+v", got)
	}
	s.Ready() // no pool: nothing to start
	pool := browsers.New(browsers.Options{Home: t.TempDir(), Counts: s.BrowserCounts})
	defer pool.Close()
	deps := s.UseBrowsers(pool, daemon.Deps{})
	if deps.Browsers != daemon.BrowserPool(pool) || s.browsers != pool {
		t.Fatal("the pool is not in the deps and on the hub")
	}

	env := newHubEnv(t, daemon.Config{})
	path := daemon.DeviceConfigPath("")
	if got := env.s.BrowserCounts(); got != (netshape.Browsers{}) {
		t.Fatalf("counts without a browsers block = %+v", got)
	}
	write := func(data string) {
		t.Helper()
		if err := os.WriteFile(path, []byte(data), 0o600); err != nil {
			t.Fatal(err)
		}
		env.s.config.mu.Lock()
		env.s.config.nextCheck = time.Time{}
		env.s.config.mu.Unlock()
	}
	write(`{"hubDevices": [{"id": "mock-1"}], "browsers": {"gpu": 2, "hevc": 1}}`)
	if got := env.s.BrowserCounts(); got != (netshape.Browsers{GPU: 2, HEVC: 1}) {
		t.Fatalf("counts after the edit = %+v", got)
	}
	write(`{"hubDevices": [{"id": "mock-1"}], "browsers": {"generic": 3}}`)
	if got := env.s.BrowserCounts(); got != (netshape.Browsers{Generic: 3}) {
		t.Fatalf("counts after the second edit = %+v", got)
	}
}

// The hub's start loads the stored probe, Ready starts the start probe
// (with the test switch cleared), and Shutdown cancels a running probe and
// waits for it before the leases stop.
func TestHubBrowserProbeLifecycle(t *testing.T) {
	t.Setenv(browsers.EnvStartProbe, "")
	env := newHubEnv(t, daemon.Config{})
	home := t.TempDir()
	stored := `{"state": "ok", "source": "chrome", "gpu": true, "fingerprint": "fp-stored"}`
	if err := os.WriteFile(filepath.Join(home, browsers.ProbeFile), []byte(stored), 0o600); err != nil {
		t.Fatal(err)
	}
	started := make(chan struct{})
	returned := make(chan struct{})
	pool := browsers.New(browsers.Options{Home: home, Counts: env.s.BrowserCounts, Logf: t.Logf, Probe: func(ctx context.Context, _ cdp.ProbeOptions) cdp.ProbeResult {
		close(started)
		<-ctx.Done()
		close(returned)
		return cdp.ProbeResult{State: cdp.ProbeFailed}
	}})
	env.s.UseBrowsers(pool, daemon.Deps{})
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	if err := env.s.Start(ctx); err != nil {
		t.Fatal(err)
	}
	if st := pool.State(); st.Probe == nil || st.Probe.Fingerprint != "fp-stored" || len(st.Supported) != 2 {
		t.Fatalf("state after start = %+v", st)
	}
	env.s.Ready()
	<-started
	if st := pool.State(); st.Probe.State != cdp.ProbeChecking || !st.Probe.GPU {
		t.Fatalf("state during the start probe = %+v", st.Probe)
	}
	if err := env.s.Shutdown(context.Background()); err != nil {
		t.Fatal(err)
	}
	select {
	case <-returned:
	default:
		t.Fatal("Shutdown returned before the probe")
	}
	if st := pool.State(); st.Probe.Fingerprint != "fp-stored" {
		t.Fatalf("a cancelled probe replaced the stored one: %+v", st.Probe)
	}
}

// 7.harness-review.4: the hub's start lists its browsers once and marks
// them published; Ready adds none again.
func TestHubStartListsBrowsersOnce(t *testing.T) {
	t.Setenv(browsers.EnvStartProbe, "off")
	env := newBrowserEnv(t, `{"generic": 1, "gpu": 2}`, macProbeJSON())
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	if err := env.s.Start(ctx); err != nil {
		t.Fatal(err)
	}
	listed := func() ([]string, bool) {
		env.s.browserLocal.mu.Lock()
		defer env.s.browserLocal.mu.Unlock()
		return slices.Clone(env.s.browserLocal.listed), env.s.browserLocal.published
	}
	want := []string{"browser-generic-1", "browser-gpu-1", "browser-gpu-2"}
	if got, published := listed(); !slices.Equal(got, want) || !published {
		t.Fatalf("after start: listed %v published %v", got, published)
	}
	env.s.Ready()
	if got, _ := listed(); !slices.Equal(got, want) {
		t.Fatalf("after Ready: listed %v", got)
	}
	if !env.s.browserAnnounced("browser-gpu-2") {
		t.Fatal("the start did not announce its browsers")
	}
	if err := env.s.Shutdown(context.Background()); err != nil {
		t.Fatal(err)
	}
}
