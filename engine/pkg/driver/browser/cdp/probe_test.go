package cdp

import (
	"context"
	"crypto/sha1"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/go-rod/rod/lib/launcher/flags"
)

// macInfo is a Mac's report with every feature enabled.
func macInfo() probeInfo {
	return probeInfo{
		FeatureStatus: map[string]string{"gpu_compositing": "enabled", "webgl": "enabled", "video_decode": "enabled"},
		Devices:       []gpuDevice{{VendorID: 0x106b, DriverVersion: "1.0"}},
		Product:       "Chrome/158.0.0.0",
	}
}

func macPage() probePage {
	return probePage{Renderer: "ANGLE (Apple, ANGLE Metal Renderer: Apple M1, Unspecified Version)", AVC: true, HEVC: true, HEVCSupported: true, HEVCPowerEfficient: true}
}

// U1: a Mac with Chrome stable has all three.
func TestDecide_MacAllThree(t *testing.T) {
	if got := decide(macInfo(), macPage()); got != (Capabilities{GPU: true, VideoDecode: true, HEVC: true}) {
		t.Fatalf("decide = %+v", got)
	}
}

// U2: Linux without a GPU renders with SwiftShader: nothing.
func TestDecide_LinuxNoGPU(t *testing.T) {
	info := probeInfo{FeatureStatus: map[string]string{"gpu_compositing": "disabled_software", "webgl": "enabled", "video_decode": "disabled_software"}}
	page := probePage{Renderer: "ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero)), SwiftShader driver)", AVC: true}
	if got := decide(info, page); got != (Capabilities{}) {
		t.Fatalf("decide = %+v", got)
	}
	// Every software renderer is refused, even with the features enabled.
	for _, r := range []string{"llvmpipe (LLVM 15.0.7, 256 bits)", "softpipe", "Microsoft Basic Render Driver", "Google SwiftShader", "Software Rasterizer"} {
		page := macPage()
		page.Renderer = r
		if got := decide(macInfo(), page); got.GPU {
			t.Errorf("%s counts as a GPU", r)
		}
	}
}

// U3: each capability needs the one before it and its own evidence.
func TestDecide_Partial(t *testing.T) {
	info := macInfo()
	info.FeatureStatus["video_decode"] = "unavailable_off"
	if got := decide(info, macPage()); got != (Capabilities{GPU: true}) {
		t.Errorf("video decode off: %+v", got)
	}

	page := macPage()
	page.HEVC = false
	if got := decide(macInfo(), page); got != (Capabilities{GPU: true, VideoDecode: true}) {
		t.Errorf("no HEVC decoder: %+v", got)
	}

	page = macPage()
	page.HEVCPowerEfficient = false
	if got := decide(macInfo(), page); got != (Capabilities{GPU: true, VideoDecode: true}) {
		t.Errorf("HEVC not power-efficient: %+v", got)
	}

	page = macPage()
	page.AVC = false
	if got := decide(macInfo(), page); got != (Capabilities{GPU: true}) {
		t.Errorf("no AVC decoder: %+v", got)
	}

	page = macPage()
	page.Renderer = ""
	if got := decide(macInfo(), page); got != (Capabilities{}) {
		t.Errorf("no renderer: %+v", got)
	}

	if got := decide(probeInfo{}, macPage()); got != (Capabilities{}) {
		t.Errorf("no feature status: %+v", got)
	}
	page = macPage()
	page.Error = "VideoDecoder is not defined"
	if got := decide(macInfo(), page); got != (Capabilities{}) {
		t.Errorf("page error: %+v", got)
	}
}

func TestFingerprint(t *testing.T) {
	info := probeInfo{Product: "Chrome/1.2", Devices: []gpuDevice{{VendorID: 0x10de, DeviceID: 0x2684, DriverVersion: "550.1"}, {VendorID: 0x8086, DeviceID: 0x46a6, DriverVersion: "23.2"}}}
	if got := fingerprint(info); got != "Chrome/1.2|10de:2684:550.1|8086:46a6:23.2" {
		t.Fatalf("fingerprint = %q", got)
	}
	if got := fingerprint(probeInfo{Product: "Chrome/1.2"}); got != "Chrome/1.2" {
		t.Fatalf("fingerprint without a GPU = %q", got)
	}
}

// fakeProbe replaces the probe's seams for one test. launch answers each
// launch in turn; every profile it was given is recorded.
type fakeProbe struct {
	chrome   string
	chromium func() (string, error)
	launch   func(n int, backend []string) (probeInfo, probePage, error)
	profiles []string
	backends [][]string
}

func (f *fakeProbe) install(t *testing.T, goos string) {
	t.Helper()
	prevChrome, prevChromium, prevLaunch, prevGOOS, prevNow := probeChrome, probeChromium, probeLaunch, probeGOOS, probeNow
	t.Cleanup(func() {
		probeChrome, probeChromium, probeLaunch, probeGOOS, probeNow = prevChrome, prevChromium, prevLaunch, prevGOOS, prevNow
	})
	probeChrome = func() string { return f.chrome }
	probeChromium = func(context.Context) (string, error) {
		if f.chromium == nil {
			return "", errors.New("no chromium in this test")
		}
		return f.chromium()
	}
	probeLaunch = func(ctx context.Context, bin string, backend []string, profile string) (probeInfo, probePage, error) {
		if _, err := os.Stat(profile); err != nil {
			t.Errorf("launch %d: profile %s does not exist: %v", len(f.profiles), profile, err)
		}
		f.profiles = append(f.profiles, profile)
		f.backends = append(f.backends, backend)
		return f.launch(len(f.profiles), backend)
	}
	probeGOOS = goos
	probeNow = func() time.Time { return time.Date(2026, 12, 1, 9, 0, 0, 0, time.UTC) }
}

func (f *fakeProbe) profilesGone(t *testing.T) {
	t.Helper()
	for _, p := range f.profiles {
		if _, err := os.Stat(p); !os.IsNotExist(err) {
			t.Errorf("profile %s survived the probe", p)
		}
	}
}

// U1, U4: a Mac launches once, with Metal, and reports Chrome stable.
func TestProbe_Mac(t *testing.T) {
	f := &fakeProbe{chrome: "/Applications/Chrome", launch: func(int, []string) (probeInfo, probePage, error) {
		return macInfo(), macPage(), nil
	}}
	f.install(t, "darwin")
	r := Probe(context.Background(), ProbeOptions{})
	if r.State != ProbeOK || r.Source != SourceChrome || r.Binary != "/Applications/Chrome" || !r.GPU || !r.VideoDecode || !r.HEVC ||
		r.Browser != "Chrome/158.0.0.0" || !slices.Equal(r.GPUBackend, macGPUBackend) || r.Fingerprint != "Chrome/158.0.0.0|106b:0000:1.0" || r.CheckedAt.IsZero() {
		t.Fatalf("probe = %+v", r)
	}
	if len(f.backends) != 1 {
		t.Fatalf("launches %v", f.backends)
	}
	f.profilesGone(t)
}

// U4: Linux tries Vulkan, then EGL, and records the backend that confirmed
// the GPU.
func TestProbe_LinuxBackends(t *testing.T) {
	f := &fakeProbe{chrome: "/usr/bin/google-chrome", launch: func(n int, backend []string) (probeInfo, probePage, error) {
		if backend[0] == "--use-angle=vulkan" {
			info := macInfo()
			info.FeatureStatus["gpu_compositing"] = "disabled_software"
			return info, probePage{Renderer: "SwiftShader"}, nil
		}
		return macInfo(), probePage{Renderer: "Mesa Intel(R) UHD Graphics", AVC: true}, nil
	}}
	f.install(t, "linux")
	r := Probe(context.Background(), ProbeOptions{})
	if r.State != ProbeOK || !r.GPU || !r.VideoDecode || r.HEVC || !slices.Equal(r.GPUBackend, []string{"--use-gl=egl"}) || r.Renderer != "Mesa Intel(R) UHD Graphics" {
		t.Fatalf("probe = %+v", r)
	}
	if len(f.backends) != 2 || f.backends[0][0] != "--use-angle=vulkan" || f.backends[1][0] != "--use-gl=egl" {
		t.Fatalf("backends tried %v", f.backends)
	}
	f.profilesGone(t)

	// Vulkan confirms: EGL is never tried.
	f = &fakeProbe{chrome: "/usr/bin/google-chrome", launch: func(int, []string) (probeInfo, probePage, error) {
		return macInfo(), probePage{Renderer: "ANGLE (NVIDIA, Vulkan 1.3)"}, nil
	}}
	f.install(t, "linux")
	if r := Probe(context.Background(), ProbeOptions{}); !r.GPU || len(f.backends) != 1 || !slices.Equal(r.GPUBackend, linuxGPUBackends[0]) {
		t.Fatalf("probe = %+v after %v", r, f.backends)
	}
}

// U2, U4: neither backend confirms a GPU: the browser is found, with no
// capability and no backend; a launch that failed is skipped.
func TestProbe_LinuxNoGPU(t *testing.T) {
	f := &fakeProbe{chromium: func() (string, error) { return "/cache/chromium", nil }, launch: func(n int, _ []string) (probeInfo, probePage, error) {
		if n == 1 {
			return probeInfo{}, probePage{}, errors.New("vulkan crashed")
		}
		return probeInfo{FeatureStatus: map[string]string{"gpu_compositing": "disabled_software"}, Product: "Chrome/158"}, probePage{Renderer: "SwiftShader", Error: "VideoDecoder is not defined"}, nil
	}}
	f.install(t, "linux")
	r := Probe(context.Background(), ProbeOptions{})
	if r.State != ProbeOK || r.Source != SourceChromium || r.Binary != "/cache/chromium" || r.GPU || r.VideoDecode || r.HEVC ||
		len(r.GPUBackend) != 0 || !strings.Contains(r.Error, "VideoDecoder is not defined") {
		t.Fatalf("probe = %+v", r)
	}
	f.profilesGone(t)
}

// U6: no installed browser and a failed download is noBrowser; every
// launch failing is failed, with the error; profiles are removed either
// way.
func TestProbe_NoBrowserAndFailed(t *testing.T) {
	f := &fakeProbe{chromium: func() (string, error) { return "", errors.New("download refused") }}
	f.install(t, "darwin")
	if r := Probe(context.Background(), ProbeOptions{}); r.State != ProbeNoBrowser || r.Source != SourceChromium || !strings.Contains(r.Error, "download refused") || r.CheckedAt.IsZero() || len(f.profiles) != 0 {
		t.Fatalf("probe = %+v", r)
	}

	f = &fakeProbe{chrome: "/bin/chrome", launch: func(int, []string) (probeInfo, probePage, error) {
		return probeInfo{}, probePage{}, context.DeadlineExceeded
	}}
	f.install(t, "linux")
	r := Probe(context.Background(), ProbeOptions{})
	if r.State != ProbeFailed || r.GPU || !strings.Contains(r.Error, "deadline exceeded") || len(f.profiles) != 2 {
		t.Fatalf("probe = %+v after %d launches", r, len(f.profiles))
	}
	f.profilesGone(t)

	// A cancelled probe launches nothing more.
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	f = &fakeProbe{chrome: "/bin/chrome", launch: func(int, []string) (probeInfo, probePage, error) { return macInfo(), macPage(), nil }}
	f.install(t, "darwin")
	if r := Probe(ctx, ProbeOptions{}); r.State != ProbeFailed || len(f.profiles) != 0 || !strings.Contains(r.Error, "canceled") {
		t.Fatalf("cancelled probe = %+v", r)
	}
}

// U6: a browser that never prints its DevTools URL fails the probe within
// launchTimeout, is killed, and its profile is removed.
func TestProbe_LaunchTimeout(t *testing.T) {
	shortLaunch(t)
	dir := t.TempDir()
	bin := fakeBrowser(t, dir, 0, "")
	prevGOOS := probeGOOS
	probeGOOS = "darwin"
	t.Cleanup(func() { probeGOOS = prevGOOS })
	tmp := t.TempDir()
	t.Setenv("TMPDIR", tmp)

	r := Probe(context.Background(), ProbeOptions{Browser: bin})
	if r.State != ProbeFailed || r.Source != SourceChrome || !strings.Contains(r.Error, "deadline exceeded") {
		t.Fatalf("probe = %+v", r)
	}
	waitGone(t, fakePids(t, dir))
	left, _ := filepath.Glob(filepath.Join(tmp, "mason-browser-probe-*"))
	if len(left) != 0 {
		t.Fatalf("profiles left: %v", left)
	}
}

// A missing binary fails at once.
func TestProbeSession_MissingBinary(t *testing.T) {
	profile := t.TempDir()
	if _, _, err := probeSession(context.Background(), filepath.Join(profile, "missing"), nil, profile); err == nil || !strings.Contains(err.Error(), "launch") {
		t.Fatalf("err = %v", err)
	}
}

func TestFingerprintVersionAndGPUOff(t *testing.T) {
	if got := FingerprintVersion("Chrome/1.2|10de:2684:550.1"); got != "Chrome/1.2" {
		t.Fatalf("version = %q", got)
	}
	if got := FingerprintVersion("Chrome/1.2"); got != "Chrome/1.2" {
		t.Fatalf("version without a GPU = %q", got)
	}
	var d *Driver
	if d.GPUOff() || (&Driver{config: Config{GPU: GPUOn}}).GPUOff() || (&Driver{}).GPUOff() {
		t.Fatal("GPUOff on a driver whose GPU is not off")
	}
	if !(&Driver{config: Config{GPU: GPUOff}}).GPUOff() {
		t.Fatal("GPUOff false for --disable-gpu")
	}
}

func TestDriverFingerprintWithoutBrowser(t *testing.T) {
	var d *Driver
	if _, err := d.Fingerprint(); !errors.Is(err, errNoBrowser) {
		t.Fatalf("nil driver: %v", err)
	}
	if _, err := (&Driver{}).Fingerprint(); !errors.Is(err, errNoBrowser) {
		t.Fatalf("no browser: %v", err)
	}
}

// fakeDevTools answers /json/version with a DevTools URL that is no
// WebSocket, so the connect after a launch fails.
func fakeDevTools(t *testing.T) string {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/json/version" {
			_, _ = fmt.Fprintf(w, `{"webSocketDebuggerUrl":"ws://%s/devtools/browser/fake"}`, r.Host)
			return
		}
		http.NotFound(w, r)
	}))
	t.Cleanup(srv.Close)
	return strings.TrimPrefix(srv.URL, "http://")
}

// The probe's launch retries as New's does: a first start that prints no
// DevTools URL is killed and launched again.
func TestProbeSessionRetriesASlowStart(t *testing.T) {
	shortLaunch(t)
	launchTimeout = 3 * time.Second
	dir := t.TempDir()
	bin := fakeBrowser(t, dir, 2, fakeDevTools(t))
	_, _, err := probeSession(context.Background(), bin, nil, t.TempDir())
	if err == nil || !strings.Contains(err.Error(), "connect") {
		t.Fatalf("err = %v, want the second launch's connect error", err)
	}
	pids := fakePids(t, dir)
	if len(pids) != 2 {
		t.Fatalf("launched %d times, want 2", len(pids))
	}
	waitGone(t, pids)
}

// A cancelled probe downloads no Chromium.
func TestDownloadedChromiumEndsWithItsContext(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := downloadedChromium(ctx); !errors.Is(err, context.Canceled) {
		t.Fatalf("err = %v, want context.Canceled", err)
	}
}

// sec-injection.1: the probe launches without go-rod's leakless guard,
// which execs a binary from a fixed path under the shared temporary
// directory. A local launch keeps go-rod's default.
func TestProbeLaunchesWithoutLeakless(t *testing.T) {
	if l := probeLauncher("/bin/chrome", []string{"--use-angle=metal"}, t.TempDir()); l.Has(flags.Leakless) {
		t.Errorf("the probe's launcher runs leakless: %v", l.Flags)
	}
	if l := browserLauncher(Config{Headless: true}, "/bin/chrome"); !l.Has(flags.Leakless) {
		t.Errorf("a local launch lost go-rod's default: %v", l.Flags)
	}
}

// envSentinel is a variable no browser the engine starts for the probe or a
// remote caller may inherit.
const envSentinel = "MASON_TEST_SENTINEL_TOKEN"

// envDumpingBrowser is a fake browser that writes its environment to a
// file and exits.
func envDumpingBrowser(t *testing.T) (bin, dump string) {
	t.Helper()
	if runtime.GOOS == "windows" {
		t.Skip("the fake browser is a shell script")
	}
	dir := t.TempDir()
	bin, dump = filepath.Join(dir, "fake-chrome"), filepath.Join(dir, "env.txt")
	if err := os.WriteFile(bin, []byte("#!/bin/sh\n/usr/bin/env > '"+dump+"'\nexit 1\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	return bin, dump
}

// setEnvSentinels sets the sentinel, a cloud key and one allowlisted
// variable for the test.
func setEnvSentinels(t *testing.T) {
	t.Setenv(envSentinel, "sentinel")
	t.Setenv("AWS_SECRET_ACCESS_KEY", "sentinel")
	t.Setenv("LC_ALL", "C")
}

// wantAllowlistedEnv fails unless the environment dump holds PATH and
// LC_ALL and neither the sentinel nor the cloud key.
func wantAllowlistedEnv(t *testing.T, who, dump string) {
	t.Helper()
	data, err := os.ReadFile(dump)
	if err != nil {
		t.Fatalf("%s did not start: %v", who, err)
	}
	env := "\n" + string(data)
	if strings.Contains(env, envSentinel) || strings.Contains(env, "\nAWS_SECRET_ACCESS_KEY=") {
		t.Errorf("%s inherited a variable outside the allowlist", who)
	}
	if !strings.Contains(env, "\nPATH=") || !strings.Contains(env, "\nLC_ALL=") {
		t.Errorf("%s lost an allowlisted variable", who)
	}
}

// sec-secrets.1: the probe's browser starts with the allowlisted
// environment, never the engine's other variables.
func TestProbeBrowserEnvIsAllowlisted(t *testing.T) {
	setEnvSentinels(t)
	bin, dump := envDumpingBrowser(t)
	if _, _, err := probeStart(context.Background(), bin, nil, t.TempDir()); err == nil {
		t.Fatal("a browser that exited started")
	}
	wantAllowlistedEnv(t, "the probe's browser", dump)
}

// silentPageDevTools is a DevTools endpoint that answers every command but
// Target.createTarget, so a probe page never opens.
func silentPageDevTools(t *testing.T) string {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/json/version" {
			_, _ = fmt.Fprintf(w, `{"webSocketDebuggerUrl":"ws://%s/devtools/browser/fake"}`, r.Host)
			return
		}
		// rod's key is no valid one: accept another, and answer rod's.
		digest := sha1.Sum([]byte(r.Header.Get("Sec-WebSocket-Key") + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"))
		r.Header.Set("Sec-WebSocket-Key", "AAAAAAAAAAAAAAAAAAAAAA==")
		c, err := websocket.Accept(networkHandshakeWriter{w, base64.StdEncoding.EncodeToString(digest[:])}, r, nil)
		if err != nil {
			return
		}
		defer func() { _ = c.CloseNow() }()
		for {
			_, data, err := c.Read(r.Context())
			if err != nil {
				return
			}
			var req struct {
				ID     int    `json:"id"`
				Method string `json:"method"`
			}
			if json.Unmarshal(data, &req) != nil || req.Method == "Target.createTarget" {
				continue
			}
			result := `{}`
			switch req.Method {
			case "Browser.getVersion":
				result = `{"product":"Chrome/158.0.0.0"}`
			case "SystemInfo.getInfo":
				result = `{"gpu":{"devices":[],"featureStatus":{"gpu_compositing":"enabled","webgl":"enabled","video_decode":"enabled"}}}`
			}
			if c.Write(r.Context(), websocket.MessageText, fmt.Appendf(nil, `{"id":%d,"result":%s}`, req.ID, result)) != nil {
				return
			}
		}
	}))
	t.Cleanup(srv.Close)
	return strings.TrimPrefix(srv.URL, "http://")
}

// U10 (EdgeApp/mason#108): a probe that ran out of time before a backend
// confirmed the GPU is inconclusive; one that ran to its end is not.
func TestBusyProbe_Inconclusive(t *testing.T) {
	t.Run("the launch times out", func(t *testing.T) {
		shortLaunch(t)
		(&fakeProbe{}).install(t, "darwin")
		probeLaunch = probeSession
		dir := t.TempDir()
		r := Probe(context.Background(), ProbeOptions{Browser: fakeBrowser(t, dir, 0, "")})
		if r.State != ProbeFailed || !r.Inconclusive {
			t.Fatalf("probe = %+v", r)
		}
		waitGone(t, fakePids(t, dir))
	})
	t.Run("the page read times out", func(t *testing.T) {
		shortLaunch(t)
		launchTimeout = 3 * time.Second // the fake browser has to start in it
		(&fakeProbe{}).install(t, "darwin")
		probeLaunch = probeSession
		dir := t.TempDir()
		r := Probe(context.Background(), ProbeOptions{Browser: fakeBrowser(t, dir, 1, silentPageDevTools(t))})
		if r.State != ProbeOK || !r.Inconclusive || r.GPU || r.Browser != "Chrome/158.0.0.0" || !strings.Contains(r.Error, "open the probe page") {
			t.Fatalf("probe = %+v", r)
		}
		waitGone(t, fakePids(t, dir))
	})
	t.Run("no browser", func(t *testing.T) {
		(&fakeProbe{}).install(t, "darwin")
		if r := Probe(context.Background(), ProbeOptions{}); r.State != ProbeNoBrowser || r.Inconclusive {
			t.Fatalf("probe = %+v", r)
		}
	})

	noGPU := func() (probeInfo, probePage, error) {
		info := macInfo()
		info.FeatureStatus["gpu_compositing"] = "disabled_software"
		return info, probePage{Renderer: "SwiftShader"}, nil
	}
	for name, c := range map[string]struct {
		second       func() (probeInfo, probePage, error)
		gpu          bool
		inconclusive bool
		err          string
	}{
		"the second backend times out": {
			second: func() (probeInfo, probePage, error) {
				return probeInfo{}, probePage{}, fmt.Errorf("launch chrome: %w", context.DeadlineExceeded)
			}, inconclusive: true, err: "launch chrome: context deadline exceeded"},
		"the second backend's page times out": {
			second: func() (probeInfo, probePage, error) {
				return macInfo(), probePage{Error: "context deadline exceeded", timedOut: true}, nil
			}, inconclusive: true, err: "the probe page failed: context deadline exceeded"},
		"the second backend fails": {
			second: func() (probeInfo, probePage, error) { return probeInfo{}, probePage{}, errors.New("egl crashed") }},
		"the second backend confirms the GPU": {
			second: func() (probeInfo, probePage, error) { return macInfo(), macPage(), nil }, gpu: true},
	} {
		t.Run(name, func(t *testing.T) {
			f := &fakeProbe{chrome: "/usr/bin/google-chrome", launch: func(n int, _ []string) (probeInfo, probePage, error) {
				if n == 1 {
					return noGPU()
				}
				return c.second()
			}}
			f.install(t, "linux")
			r := Probe(context.Background(), ProbeOptions{})
			if r.State != ProbeOK || r.GPU != c.gpu || r.Inconclusive != c.inconclusive || r.Error != c.err || len(f.backends) != 2 {
				t.Fatalf("probe = %+v after %v", r, f.backends)
			}
		})
	}
	t.Run("a GPU confirmed after a timeout", func(t *testing.T) {
		f := &fakeProbe{chrome: "/usr/bin/google-chrome", launch: func(n int, _ []string) (probeInfo, probePage, error) {
			if n == 1 {
				return probeInfo{}, probePage{}, context.DeadlineExceeded
			}
			return macInfo(), macPage(), nil
		}}
		f.install(t, "linux")
		if r := Probe(context.Background(), ProbeOptions{}); !r.GPU || r.Inconclusive {
			t.Fatalf("probe = %+v", r)
		}
	})
}
