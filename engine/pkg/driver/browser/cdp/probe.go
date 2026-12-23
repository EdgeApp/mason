package cdp

// probe.go (maestro-d): what a real Chrome on this computer can do for a
// browser device. Probe launches the browser a lease would get (the
// installed Google Chrome stable, else the downloaded Chromium) headless,
// with the GPU on and the flags a GPU lease uses, and reads Chrome's own
// GPU report and a probe page's WebGL, WebCodecs and media capabilities
// answers. decide turns them into gpu, videoDecode and hevc; what it cannot
// confirm stays off.

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/http"
	"os"
	"regexp"
	"runtime"
	"strings"
	"time"

	"github.com/go-rod/rod"
	"github.com/go-rod/rod/lib/launcher"
	"github.com/go-rod/rod/lib/proto"
)

// Probe states (ProbeResult.State).
const (
	ProbeOK        = "ok"
	ProbeNoBrowser = "noBrowser"
	ProbeFailed    = "failed"
	// ProbeChecking is a probe in progress, reported beside the last
	// result's capabilities (pkg/browsers); Probe itself never answers it.
	ProbeChecking = "checking"
)

// Probe sources (ProbeResult.Source).
const (
	SourceChrome   = "chrome"
	SourceChromium = "chromium"
)

// ProbeResult is one probe's answer.
type ProbeResult struct {
	// State is ok, noBrowser (none installed and none could be
	// downloaded) or failed (no launch answered; Error says why).
	State string `json:"state"`
	// Source is chrome (an installed Chrome) or chromium (the download).
	Source string `json:"source,omitempty"`
	// Browser is the browser's product and version, "Chrome/131.0.6778.86".
	Browser string `json:"browser,omitempty"`
	// Binary is the browser's executable.
	Binary string `json:"binary,omitempty"`
	// GPUBackend is the backend flags that confirmed the GPU, none when it
	// was not confirmed.
	GPUBackend []string `json:"gpuBackend,omitempty"`
	// Renderer is WebGL's unmasked renderer.
	Renderer    string `json:"renderer,omitempty"`
	GPU         bool   `json:"gpu"`
	VideoDecode bool   `json:"videoDecode"`
	HEVC        bool   `json:"hevc"`
	// Fingerprint is the browser's version and each GPU's vendor, device
	// and driver version: a lease that sees another one re-probes.
	Fingerprint string    `json:"fingerprint,omitempty"`
	CheckedAt   time.Time `json:"checkedAt,omitzero"`
	Error       string    `json:"error,omitempty"`
	// Inconclusive is set when no backend confirmed the GPU and a launch,
	// connect or read timed out: what the probe did not find may still be
	// there (a loaded host), so it withdraws nothing (pkg/browsers).
	Inconclusive bool `json:"inconclusive,omitempty"`
}

// Capabilities are what decide confirmed.
type Capabilities struct {
	GPU, VideoDecode, HEVC bool
}

// ProbeOptions adjust a probe. The zero value probes as a lease would
// launch.
type ProbeOptions struct {
	// Browser, when set, is the binary to probe instead of Chrome stable
	// or the downloaded Chromium (Source is then chrome).
	Browser string
}

// probeInfo is CDP's SystemInfo.getInfo and Browser.getVersion, as decide
// reads them.
type probeInfo struct {
	// FeatureStatus is chrome://gpu's feature list: gpu_compositing,
	// webgl, video_decode, … with values such as enabled_on or
	// disabled_software. nil when Chrome sent none.
	FeatureStatus map[string]string
	Devices       []gpuDevice
	// Product is Browser.getVersion's product, "Chrome/131.0.6778.86".
	Product string
}

type gpuDevice struct {
	VendorID, DeviceID float64
	DriverVersion      string
}

// probePage is the probe page's answer (probeScript).
type probePage struct {
	Renderer string `json:"renderer"`
	// AVC and HEVC are VideoDecoder.isConfigSupported with
	// prefer-hardware, at 1280×720.
	AVC  bool `json:"avc"`
	HEVC bool `json:"hevc"`
	// HEVCSupported and HEVCPowerEfficient are mediaCapabilities'
	// decodingInfo for an HEVC file.
	HEVCSupported      bool   `json:"hevcSupported"`
	HEVCPowerEfficient bool   `json:"hevcPowerEfficient"`
	Error              string `json:"error"`
	// timedOut is set when reading the page ran past its deadline.
	timedOut bool
}

// softwareRenderer matches a WebGL renderer that draws on the CPU.
var softwareRenderer = regexp.MustCompile(`(?i)swiftshader|llvmpipe|softpipe|software|basic render`)

// decide is the probe's rule:
//   - gpu: GPU compositing and WebGL enabled, on a renderer that is not a
//     software one;
//   - videoDecode: gpu, video decode enabled, and an H.264 decoder in
//     hardware;
//   - hevc: videoDecode, an HEVC decoder in hardware, and HEVC files
//     decodable power-efficiently.
//
// A missing report or a page error turns everything off.
func decide(info probeInfo, page probePage) Capabilities {
	if info.FeatureStatus == nil || page.Error != "" {
		return Capabilities{}
	}
	enabled := func(feature string) bool { return strings.HasPrefix(info.FeatureStatus[feature], "enabled") }
	var c Capabilities
	c.GPU = enabled("gpu_compositing") && enabled("webgl") && page.Renderer != "" && !softwareRenderer.MatchString(page.Renderer)
	c.VideoDecode = c.GPU && enabled("video_decode") && page.AVC
	c.HEVC = c.VideoDecode && page.HEVC && page.HEVCSupported && page.HEVCPowerEfficient
	return c
}

// fingerprint is the browser's version and each GPU's vendor, device and
// driver version.
func fingerprint(info probeInfo) string {
	parts := []string{info.Product}
	for _, d := range info.Devices {
		parts = append(parts, fmt.Sprintf("%04x:%04x:%s", uint32(d.VendorID), uint32(d.DeviceID), d.DriverVersion))
	}
	return strings.Join(parts, "|")
}

// The probe's seams: the installed Chrome, the Chromium download, one
// launch, and the platform. Tests replace them.
var (
	probeChrome   = func() string { return resolveBrowserBin(Config{Browser: "chrome"}) }
	probeChromium = downloadedChromium
	probeLaunch   = probeSession
	probeGOOS     = runtime.GOOS
	probeNow      = time.Now
)

// downloadedChromium is the Chromium New would launch, downloaded once
// into ~/.maestro-d/browsers when it is missing. The download ends with
// ctx: a closing pool does not wait for it.
func downloadedChromium(ctx context.Context) (string, error) {
	if err := ctx.Err(); err != nil {
		return "", err
	}
	useBrowserDir()
	b := chromiumDownload()
	b.Context = ctx
	return chromiumBin(b)
}

// Probe launches the browser a lease would get and reports what it can
// do. On Linux it tries each GPU backend in turn and keeps the first that
// confirms the GPU. Each launch has a fresh temporary profile, removed
// afterwards, and is bounded by launchTimeout; a cancelled ctx kills the
// browser at once.
func Probe(ctx context.Context, o ProbeOptions) ProbeResult {
	r := ProbeResult{Source: SourceChrome, Binary: o.Browser}
	if r.Binary == "" {
		r.Binary = probeChrome()
	}
	if r.Binary == "" {
		r.Source = SourceChromium
		bin, err := probeChromium(ctx)
		if err != nil {
			r.State, r.Error, r.CheckedAt = ProbeNoBrowser, err.Error(), probeNow()
			return r
		}
		r.Binary = bin
	}
	var (
		first    *ProbeResult
		lastErr  error
		timedOut string // the error of a backend's attempt that timed out
	)
	for _, backend := range gpuBackends(probeGOOS) {
		if ctx.Err() != nil {
			lastErr = ctx.Err()
			break
		}
		info, page, err := launchProbe(ctx, r.Binary, backend)
		if err != nil {
			lastErr = err
			if errors.Is(err, context.DeadlineExceeded) {
				timedOut = err.Error()
			}
			continue
		}
		got := r
		caps := decide(info, page)
		got.State, got.Browser, got.Renderer, got.Fingerprint = ProbeOK, info.Product, page.Renderer, fingerprint(info)
		got.GPU, got.VideoDecode, got.HEVC = caps.GPU, caps.VideoDecode, caps.HEVC
		if page.Error != "" {
			got.Error = "the probe page failed: " + page.Error
		}
		if page.timedOut {
			timedOut = got.Error
		}
		if caps.GPU {
			got.GPUBackend = append([]string(nil), backend...)
			got.CheckedAt = probeNow()
			return got
		}
		if first == nil {
			first = &got
		}
	}
	if first != nil {
		first.CheckedAt, first.Inconclusive = probeNow(), timedOut != ""
		if first.Error == "" {
			first.Error = timedOut
		}
		return *first
	}
	r.State, r.CheckedAt, r.Inconclusive = ProbeFailed, probeNow(), timedOut != ""
	if lastErr != nil {
		r.Error = lastErr.Error()
	}
	return r
}

// launchProbe runs one launch with backend in a fresh profile, which it
// removes afterwards whatever happened.
func launchProbe(ctx context.Context, bin string, backend []string) (probeInfo, probePage, error) {
	profile, err := os.MkdirTemp("", "mason-browser-probe-")
	if err != nil {
		return probeInfo{}, probePage{}, err
	}
	defer os.RemoveAll(profile)
	return probeLaunch(ctx, bin, backend, profile)
}

// probeSession launches bin headless with the GPU on and backend, in
// profile, and reads the probe: CDP's GPU report and version, then the
// probe page's answers. The launch, and then the reading, each have
// launchTimeout; the browser is killed when it returns.
func probeSession(ctx context.Context, bin string, backend []string, profile string) (probeInfo, probePage, error) {
	l, controlURL, err := probeStart(ctx, bin, backend, profile)
	if err != nil {
		return probeInfo{}, probePage{}, err
	}
	defer func() {
		l.Kill()
		cleanupProfile(l)
	}()
	readCtx, cancel := context.WithTimeout(ctx, launchTimeout)
	defer cancel()
	browser := rod.New().ControlURL(controlURL).Context(readCtx)
	if err := browser.Connect(); err != nil {
		return probeInfo{}, probePage{}, fmt.Errorf("connect to %s: %w", bin, err)
	}
	info, err := readProbeInfo(browser)
	if err != nil {
		return probeInfo{}, probePage{}, err
	}
	page, err := readProbePage(readCtx, browser)
	if err != nil {
		// The browser answered: it is found, with every capability the
		// page would have confirmed left off (decide), so Generic stays.
		return info, probePage{Error: err.Error(), timedOut: errors.Is(err, context.DeadlineExceeded)}, nil
	}
	return info, page, nil
}

// probeLauncher is the probe's launcher: headless, the GPU on with
// backend, in profile. It starts Chrome itself, without go-rod's leakless
// guard: that guard execs a binary from a fixed path under the shared
// temporary directory, which another account may have planted, and waits
// on a global port lock. probeSession kills the browser on every path out.
// The browser inherits only browserEnv's allowlist of the engine's
// environment, never a hub's tokens or keys.
func probeLauncher(bin string, backend []string, profile string) *launcher.Launcher {
	return browserLauncher(Config{Headless: true, UserDataDir: profile, GPU: GPUOn, GPUBackend: backend}, bin).Leakless(false).
		Env(browserEnv()...)
}

// probeStart launches bin for the probe as New launches a browser: a
// launch that prints no DevTools URL within launchTimeout is killed and
// made again, up to launchAttempts in all, since a slow first start is
// known on a loaded host. A cancelled ctx ends it at once.
func probeStart(ctx context.Context, bin string, backend []string, profile string) (*launcher.Launcher, string, error) {
	for attempt := 1; ; attempt++ {
		l := probeLauncher(bin, backend, profile)
		launchCtx, cancel := context.WithTimeout(ctx, launchTimeout)
		controlURL, err := l.Context(launchCtx).Launch()
		cancel()
		if err == nil {
			return l, controlURL, nil
		}
		// go-rod has killed a browser that started; wait for it to go.
		if l.PID() != 0 {
			cleanupProfile(l)
		}
		if ctx.Err() != nil || !errors.Is(err, context.DeadlineExceeded) || attempt >= launchAttempts {
			return nil, "", fmt.Errorf("launch %s: %w", bin, err)
		}
	}
}

// readProbeInfo reads SystemInfo.getInfo and Browser.getVersion.
func readProbeInfo(browser *rod.Browser) (probeInfo, error) {
	sys, err := proto.SystemInfoGetInfo{}.Call(browser)
	if err != nil {
		return probeInfo{}, fmt.Errorf("SystemInfo.getInfo: %w", err)
	}
	ver, err := proto.BrowserGetVersion{}.Call(browser)
	if err != nil {
		return probeInfo{}, fmt.Errorf("Browser.getVersion: %w", err)
	}
	info := probeInfo{Product: ver.Product}
	if g := sys.Gpu; g != nil {
		if g.FeatureStatus != nil {
			info.FeatureStatus = make(map[string]string, len(g.FeatureStatus))
			for k, v := range g.FeatureStatus {
				info.FeatureStatus[k] = v.Str()
			}
		}
		for _, d := range g.Devices {
			if d != nil {
				info.Devices = append(info.Devices, gpuDevice{VendorID: d.VendorID, DeviceID: d.DeviceID, DriverVersion: d.DriverVersion})
			}
		}
	}
	return info, nil
}

// probeScript asks the page for WebGL's unmasked renderer, WebCodecs'
// hardware H.264 and HEVC decoders, and media capabilities' HEVC decoding.
const probeScript = `async () => {
  const out = {renderer: '', avc: false, hevc: false, hevcSupported: false, hevcPowerEfficient: false, error: ''};
  try {
    const canvas = document.createElement('canvas');
    const gl = canvas.getContext('webgl2') || canvas.getContext('webgl');
    if (gl) {
      const ext = gl.getExtension('WEBGL_debug_renderer_info');
      out.renderer = String(gl.getParameter(ext ? ext.UNMASKED_RENDERER_WEBGL : gl.RENDERER) || '');
    }
    if (typeof VideoDecoder !== 'undefined') {
      const config = codec => ({codec, codedWidth: 1280, codedHeight: 720, hardwareAcceleration: 'prefer-hardware'});
      out.avc = (await VideoDecoder.isConfigSupported(config('avc1.64001f'))).supported === true;
      out.hevc = (await VideoDecoder.isConfigSupported(config('hvc1.1.6.L93.B0'))).supported === true;
    }
    if (navigator.mediaCapabilities) {
      const info = await navigator.mediaCapabilities.decodingInfo({type: 'file', video: {
        contentType: 'video/mp4; codecs="hvc1.1.6.L93.B0"', width: 1280, height: 720, bitrate: 2000000, framerate: 30}});
      out.hevcSupported = info.supported === true;
      out.hevcPowerEfficient = info.powerEfficient === true;
    }
  } catch (e) {
    out.error = String((e && e.message) || e);
  }
  return out;
}`

// probePageHTML is the page the probe opens: empty, served from loopback
// so that it is a secure context, which WebCodecs needs.
const probePageHTML = `<!doctype html><title>Mason browser probe</title>`

// readProbePage serves the probe page on 127.0.0.1, opens it and runs
// probeScript.
func readProbePage(ctx context.Context, browser *rod.Browser) (probePage, error) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return probePage{}, err
	}
	srv := &http.Server{
		Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "text/html; charset=utf-8")
			_, _ = w.Write([]byte(probePageHTML))
		}),
		ReadHeaderTimeout: 5 * time.Second,
	}
	go func() { _ = srv.Serve(ln) }()
	defer srv.Close()
	page, err := browser.Page(proto.TargetCreateTarget{URL: "http://" + ln.Addr().String() + "/"})
	if err != nil {
		return probePage{}, fmt.Errorf("open the probe page: %w", err)
	}
	page = page.Context(ctx)
	if err := page.WaitLoad(); err != nil {
		return probePage{}, fmt.Errorf("load the probe page: %w", err)
	}
	res, err := page.Eval(probeScript)
	if err != nil {
		return probePage{}, fmt.Errorf("run the probe page: %w", err)
	}
	var out probePage
	if err := res.Value.Unmarshal(&out); err != nil {
		return probePage{}, fmt.Errorf("read the probe page: %w", err)
	}
	return out, nil
}

// errNoBrowser answers Fingerprint on a driver without a browser.
var errNoBrowser = errors.New("the browser is not running")

// Fingerprint is the running browser's version and GPU drivers, as the
// probe records them: a lease that sees another one than the last probe's
// makes the engine probe again.
func (d *Driver) Fingerprint() (string, error) {
	if d == nil || d.browser == nil {
		return "", errNoBrowser
	}
	info, err := readProbeInfo(d.browser.Timeout(launchTimeout))
	if err != nil {
		return "", err
	}
	return fingerprint(info), nil
}

// GPUOff reports whether the browser launched with the GPU off (Generic):
// the GPU drivers it reads are not the ones the probe saw, so only its
// version is compared with the probe's.
func (d *Driver) GPUOff() bool {
	return d != nil && d.config.GPU == GPUOff
}

// FingerprintVersion is the browser version a fingerprint starts with.
func FingerprintVersion(fp string) string {
	version, _, _ := strings.Cut(fp, "|")
	return version
}
