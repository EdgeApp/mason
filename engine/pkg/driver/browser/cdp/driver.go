package cdp

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"log"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
	"unicode/utf8"

	"github.com/devicelab-dev/maestro-runner/pkg/capture" // maestro-d: the stream (capture.go)
	"github.com/devicelab-dev/maestro-runner/pkg/core"
	"github.com/devicelab-dev/maestro-runner/pkg/flow"
	"github.com/devicelab-dev/maestro-runner/pkg/report"
	"github.com/go-rod/rod"
	rodcdp "github.com/go-rod/rod/lib/cdp"
	"github.com/go-rod/rod/lib/launcher"
	"github.com/go-rod/rod/lib/launcher/flags"
	"github.com/go-rod/rod/lib/proto"
	"github.com/ysmood/leakless"
)

const (
	defaultFindTimeoutMs       = 17000
	defaultActionableTimeoutMs = 2000 // brief window to wait for the actionable gate to pass post-find
	optionalFindTimeoutMs      = 7000
	defaultViewportW           = 1280
	defaultViewportH           = 800
)

// How long a tap's native click may wait for its element to be interactable
// before the tap falls back to a JS click.
const defaultClickTimeout = 5 * time.Second

// finePointerSettings are the Blink settings of a mouse: a fine primary
// pointer and hover (pointer type 4 is fine, hover type 2 is hover).
const finePointerSettings = "primaryPointerType=4,availablePointerTypes=4,primaryHoverType=2,availableHoverTypes=2"

// linuxChromiumRevision is the Chromium snapshot that "chromium" downloads
// on Linux x64: Chromium 158, the first snapshot after M158's branch point
// (main branch position 1727472). go-rod's own pin, 1321438 (Chromium 128),
// keeps finePointerSettings only until the tab's first cross-site
// navigation: the browser then sends the page its own pointer and hover
// types (none, with no input device), and Blink does not apply
// --blink-settings again, so the page falls back to its touch forms.
// Chromium 141 fixed that between main branch positions 1498475 and
// 1500176; Google Chrome 158 keeps them too.
const linuxChromiumRevision = 1727495

// macArmChromiumRevision is the Chromium snapshot that "chromium" downloads
// on macOS arm64: Chromium 158 (158.0.8127.0), the Mac_Arm snapshot nearest
// at or above linuxChromiumRevision (the store has none at 1727495). It has
// CDP's Emulation.setSafeAreaInsetsOverride, which go-rod's Chromium 128
// lacks, and renders with the same major as Linux x64.
const macArmChromiumRevision = 1727507

// chromiumRevisions are the Chromium snapshots "chromium" downloads, by
// GOOS_GOARCH; any other machine takes go-rod's pin.
var chromiumRevisions = map[string]int{
	"linux_amd64":  linuxChromiumRevision,
	"darwin_arm64": macArmChromiumRevision,
}

// Config holds browser driver configuration.
type Config struct {
	Headless    bool
	URL         string // Initial URL to navigate to
	ChromeBin   string // Path to Chrome binary (empty = auto-download)
	Browser     string // "chrome", "chromium", or path to binary (default: chromium)
	UserDataDir string // Persistent profile directory (empty = ephemeral profile)
	ViewportW   int
	ViewportH   int
	// StallTimeout is how long a command may run past its own waits before
	// it is answered as a stall, with the screen and window captured
	// (stall.go). Zero means 60 s.
	StallTimeout time.Duration
	// maestro-d: GPU is the GPU mode (gpu.go), and GPUBackend the backend
	// flags GPUOn adds, as the probe confirmed them (probe.go).
	GPU        GPUMode
	GPUBackend []string
	// maestro-d: WebOnly limits every navigation the driver makes (the
	// initial URL, launchApp, openLink, openBrowser, openTab) to http,
	// https and about:blank (weburl.go). A hub sets it for a browser
	// device a remote caller attaches, so the host's files and Chrome's
	// own pages stay out of its reach. Such a browser also gets fake
	// camera and microphone devices, never the host's, and saves a
	// download only where waitForDownload names (downloads.go). It speaks
	// CDP over a pipe, with no DevTools port (pipe.go), and reaches
	// nothing on its host's loopback (webguard.go).
	WebOnly bool
	// maestro-d: NetworkLog is what the session's network log keeps
	// (netlog.go).
	NetworkLog NetworkLogConfig
	// maestro-d: LaunchArgs are extra flags for the browser, each --name or
	// --name=value, applied after the driver's own (launchargs.go). A
	// web-only browser takes none.
	LaunchArgs []string
	// maestro-d: InitScripts run in each new document of every tab before
	// the document's own scripts, in this order, from the start URL on
	// (initscript.go).
	InitScripts []core.InitScript

	// proxyServer is the web guard a web-only browser connects through.
	proxyServer string
}

// Driver implements core.Driver for desktop browser testing using Rod + CDP.
type Driver struct {
	browser *rod.Browser
	page    *rod.Page
	config  Config

	// launcher started Chrome. When ownsProfile is set, go-rod made the
	// profile under $TMPDIR/rod/user-data, and Close kills Chrome and
	// removes it; a caller's UserDataDir is never touched.
	launcher    profileLauncher
	ownsProfile bool
	// maestro-d: guard is a web-only browser's loopback guard
	// (webguard.go), closed after the browser.
	guard *webGuard
	// maestro-d: ownDownloads counts the downloads of a driver with no
	// profile directory of its own (downloads.go).
	ownDownloads *downloadBudget

	findTimeoutMs int
	clipboard     string
	viewportW     int
	viewportH     int
	// maestro-d: viewportW and viewportH are the current view, the page's
	// size as last followed (viewport.go). viewMu guards them and page:
	// a viewer's goroutine (capture.go) reads all three and may follow the
	// page too. The size is read through view and pageView only; the flow's
	// own goroutine, the only one that changes page, reads page as before.
	viewMu sync.RWMutex
	// maestro-d: own is the session's own viewport, and tabs what each tab
	// was last sent. followMu, a one-slot channel so that waiting for it can
	// end, guards both, and refit, whether a running screencast is to
	// restart at a new size. points, which viewMu guards, is each followed
	// tab's size in the page's own CSS pixels. stepsRunning counts the steps
	// under way.
	own          viewport
	tabs         map[proto.TargetTargetID]*tabView
	followOnce   sync.Once
	followMu     chan struct{}
	refit        bool
	points       map[proto.TargetTargetID]pageSize
	stepsRunning atomic.Int32

	// Dialog handling (maestro-d: jsdialog.go)
	dialogs dialogTracker
	// choosers are the file choosers each tab opened (filechooser.go).
	choosers fileChooserTracker
	stopCh   chan struct{}

	// maestro-d: the selected frame, nil for the tab's document, and the
	// sessions on frames in a process of their own (frame.go). Only the
	// flow's goroutine uses them.
	frame         *selectedFrame
	frameSessions map[proto.TargetTargetID]*rod.Page
	crashedFrames crashedFrames // any goroutine's

	// Tab management
	tabLabels map[string]*rod.Page // label → page mapping

	// maestro-d: fetch answers the requests that mocks and blocks pause
	// (fetch.go).
	fetch     *interceptor
	networkMu sync.Mutex // protects observation scopes and emulation

	networkScopes    map[proto.TargetSessionID]*networkScope
	networkEmulation map[proto.TargetSessionID]*networkEmulationHold
	// maestro-d: emulationMu is held while network conditions are set or
	// applied again, always taken before networkMu (network.go).
	emulationMu sync.Mutex

	// maestro-d: the network log (netlog.go) and what records it
	// (netlog_record.go)
	netlog   *networkLog
	recorder *networkRecorder
	// maestro-d: locating is the page LocateElement searches while it runs
	// (findPage): the current one, bounded and ended by its crash.
	locating *rod.Page
	stepCtx  atomic.Pointer[context.Context] // SetContext's

	// Console capture
	consoleLogs []ConsoleEntry
	consoleMu   sync.Mutex

	// Selector validation dedup
	warnedFields map[string]bool

	// maestro-d: screen recording (recording.go). frames replaces the
	// page's screencast in tests.
	recMu  sync.Mutex
	rec    *webRecording
	frames frameSource
	// maestro-d: the screencast the recording and the stream share
	// (screencast.go), and the stream's capture session (capture.go).
	cast     sharedScreencast
	castOnce sync.Once
	capMu    sync.Mutex
	capSess  *capture.Session
	capDone  bool // Close ran: no new session

	// maestro-d: the pointer and keys held between steps (pointerhold.go)
	hold holdState
	// maestro-d: where each tab's mouse is (pointerhold.go)
	mice *mousePlaces

	// maestro-d: the stall watchdog (stall.go)
	stall stallGuard

	// maestro-d: what setDeviceEmulation and setDarkMode have in force
	// (emulation.go)
	emulation emulation
	// maestro-d: DevTools on the browser's pages (devtools.go)
	devtools *devtoolsEndpoint

	closeOnce sync.Once
	closeErr  error
}

// noCodeSignClone is the Chromium feature that, on macOS, makes a browser
// copy its app bundle into the per-user temporary directory
// (<bundle id>.code_sign_clone/code_sign_clone.<id>) as it starts, so that
// its code signature stays valid on disk when an update replaces the app
// under it. The browser removes the copy only when it exits cleanly and is
// left to finish; one that Mason kills leaves it behind for good. Every
// browser session, the GPU probe and validateChromium turn the feature off.
// maestro-d
const noCodeSignClone = "MacAppCodeSignClone"

// noCrashTrace keeps a process of the browser that crashes from looking up the
// names for its stack traces before it ends. On Linux that takes Mason's
// Chromium half a second, and ten on a busy machine, and Chrome tells of the
// crash only when the process has ended: until then a step on the page waits
// for an answer that never comes. A process that fails a check of its own still
// prints which one. One that a signal ends prints nothing, so a failed start's
// error tells how the browser ended (startPipeBrowser); go-rod's launch, with a
// DevTools port, does not know.
// maestro-d
const noCrashTrace = "disable-in-process-stack-traces"

// baseLauncher is Chrome with a clean profile, the password manager off, and
// no throttling of a page that is covered or in the background: on a Mac
// running several browsers at once, Chrome otherwise suspends a covered
// window's renderer, its timers stop, and every CDP call to it hangs until
// the protocol timeout. A page that crashes is told of at once (noCrashTrace).
// On macOS it also makes no code-sign copy of itself (noCodeSignClone).
func baseLauncher(headless bool) *launcher.Launcher {
	l := launcher.New().Headless(headless).
		Set("no-first-run").
		Set("disable-default-apps").
		Set("disable-popup-blocking").
		Set("disable-translate").
		Set("disable-background-timer-throttling").
		Set("disable-backgrounding-occluded-windows").
		Set("disable-renderer-backgrounding").
		Set("disable-component-update").
		Set("password-store", "basic").
		Set(noCrashTrace) // maestro-d
	// maestro-d: Append keeps go-rod's own disabled features.
	if runtime.GOOS == "darwin" {
		l = l.Append("disable-features", noCodeSignClone)
	}
	return l
}

// New creates a new browser Driver.
func New(cfg Config) (*Driver, error) {
	if cfg.ViewportW == 0 {
		cfg.ViewportW = defaultViewportW
	}
	if cfg.ViewportH == 0 {
		cfg.ViewportH = defaultViewportH
	}
	// maestro-d: a web-only browser refuses its initial URL before it
	// launches, as it refuses any later navigation.
	if cfg.WebOnly && cfg.URL != "" {
		if err := WebOnlyURL(cfg.URL); err != nil {
			return nil, err
		}
	}

	if cfg.WebOnly && len(cfg.LaunchArgs) > 0 {
		return nil, errWebOnlyLaunchArgs
	}
	if err := CheckLaunchArgs(cfg.LaunchArgs); err != nil {
		return nil, err
	}
	if err := core.CheckInitScripts(cfg.InitScripts); err != nil { // maestro-d
		return nil, err
	}

	// Cache downloaded browsers in ~/.maestro-d/browsers/
	useBrowserDir()

	// Resolve which browser binary to use.
	// Priority: ChromeBin (direct path) > Browser flag > default (chromium/download)
	chromeBin := resolveBrowserBin(cfg)

	if chromeBin == "" {
		// Using Rod's bundled Chromium — check if download is needed
		browserDir := launcher.DefaultBrowserDir
		if needsDownload(browserDir) {
			log.Printf("[browser] Downloading Chromium (first time only, subsequent runs will be faster)...")
		}
		bin, err := chromiumBin(chromiumDownload())
		if err != nil {
			return nil, fmt.Errorf("failed to get Chromium: %w", err)
		}
		chromeBin = bin
	}

	ownsProfile := cfg.UserDataDir == ""
	browser, client, l, guard, err := startBrowser(cfg, chromeBin, ownsProfile)
	if err != nil {
		return nil, err
	}
	// maestro-d: the network log records from before the first tab opens.
	d := &Driver{netlog: newNetworkLog(cfg.NetworkLog), mice: client.mice}
	d.devtools = newDevtoolsEndpoint(d, client.tap)
	d.fetch = startInterceptor(client, d.netlog)
	d.recorder = startRecorder(client, d.netlog, cfg.InitScripts, d.reapplyNetworkConditions)
	cfg.InitScripts = nil // maestro-d: the recorder keeps them, and a removed one's text goes
	abandon := func() {
		d.recorder.stop()
		abandonLaunch(l, ownsProfile)
		d.fetch.stop()
		if guard != nil {
			guard.Close()
		}
	}

	// Create a new page
	page, err := browser.Page(proto.TargetCreateTarget{})
	if err != nil {
		_ = browser.Close()
		abandon()
		return nil, fmt.Errorf("failed to create page: %w", err)
	}

	// Inject JS helper (persists across navigations)
	_, err = page.EvalOnNewDocument(jsHelperCode)
	if err != nil {
		_ = browser.Close()
		abandon()
		return nil, fmt.Errorf("failed to inject JS helper: %w", err)
	}

	d.browser = browser
	d.page = page
	d.config = cfg
	d.launcher = l
	d.ownsProfile = ownsProfile
	d.guard = guard
	d.findTimeoutMs = defaultFindTimeoutMs
	d.viewportW = cfg.ViewportW
	d.viewportH = cfg.ViewportH
	d.own = viewport{W: cfg.ViewportW, H: cfg.ViewportH} // maestro-d
	d.stopCh = make(chan struct{})
	d.tabLabels = make(map[string]*rod.Page)
	d.warnedFields = make(map[string]bool)

	// maestro-d: the session's viewport (viewport.go)
	if err := d.sizeNewTab(page); err != nil {
		_ = d.Close()
		return nil, fmt.Errorf("failed to set viewport: %w", err)
	}

	prepareStallCapture(cfg.Headless) // maestro-d: build the window helper ahead of a stall

	// maestro-d: a web-only browser saves no download but waitForDownload's
	// (downloads.go).
	if err := d.denyDownloads(); err != nil {
		_ = d.Close()
		return nil, fmt.Errorf("deny the browser's downloads: %w", err)
	}

	// Start background handlers
	d.watchDialogs(page)
	d.startConsoleHandler()

	// maestro-d: the first document is to have the init scripts.
	if err := d.recorder.ready(string(page.TargetID)); err != nil {
		_ = d.Close()
		return nil, err
	}

	// Navigate to initial URL if provided
	if cfg.URL != "" {
		if err := d.navigateAndWait(page, func(p *rod.Page) error { return p.Navigate(cfg.URL) }); err != nil {
			_ = d.Close()
			// maestro-d: the start URL may hold a password or a token.
			return nil, fmt.Errorf("failed to navigate to %s: %w", RedactedURL(cfg.URL), err)
		}
	}

	return d, nil
}

// startBrowser launches bin and connects to it. A web-only browser gets a
// loopback guard (webguard.go) and speaks CDP over a pipe (pipe.go); any
// other browser has a DevTools port. On a Mac that coalesces this process's
// timers either one runs in a launchd job (browserjob.go). go-rod gets the
// CDP client through recordingClient (netlog_record.go), and that reads the
// connection through the DevTools endpoint's tap (devtools_tap.go). maestro-d
func startBrowser(cfg Config, bin string, ownsProfile bool) (*rod.Browser, *recordingClient, profileLauncher, *webGuard, error) {
	if !cfg.WebOnly {
		l, controlURL, err := launchBrowser(func() *launcher.Launcher {
			return browserLauncher(cfg, bin)
		}, ownsProfile)
		if err != nil {
			return nil, nil, nil, nil, err
		}
		// maestro-d: the connection Connect would make, wrapped.
		ws := &rodcdp.WebSocket{}
		if err := ws.Connect(context.Background(), controlURL, nil); err != nil {
			abandonLaunch(l, ownsProfile)
			return nil, nil, nil, nil, fmt.Errorf("failed to connect to browser: %w", err)
		}
		client := newTappedClient(ws)
		browser := rod.New().Client(client).NoDefaultDevice()
		if err := browser.Connect(); err != nil {
			abandonLaunch(l, ownsProfile)
			return nil, nil, nil, nil, fmt.Errorf("failed to connect to browser: %w", err)
		}
		return browser, client, l, nil, nil
	}
	guard, err := startWebGuard(guardScope(cfg.UserDataDir))
	if err != nil {
		return nil, nil, nil, nil, fmt.Errorf("start the browser's loopback guard: %w", err)
	}
	cfg.proxyServer = guard.proxyServer()
	p, err := launchPipeBrowser(func() *launcher.Launcher {
		return browserLauncher(cfg, bin)
	}, ownsProfile)
	if err != nil {
		guard.Close()
		return nil, nil, nil, nil, err
	}
	client := newTappedClient(p)
	browser := rod.New().Client(client).NoDefaultDevice()
	if err := browser.Connect(); err != nil {
		abandonLaunch(p, ownsProfile)
		guard.Close()
		return nil, nil, nil, nil, fmt.Errorf("failed to connect to browser: %w", err)
	}
	return browser, client, p, guard, nil
}

// newTappedClient is the CDP client go-rod gets, over ws. maestro-d
func newTappedClient(ws rodcdp.WebSocketable) *recordingClient {
	tap := newDevtoolsTap(ws)
	client := newRecordingClient(newSocketClient(tap))
	client.tap = tap
	return client
}

// browserLauncher is the launcher for one attempt at starting bin. go-rod's
// launcher starts a browser only once, so each attempt takes a new one (and,
// without cfg.UserDataDir, a new temporary profile).
func browserLauncher(cfg Config, bin string) *launcher.Launcher {
	l := baseLauncher(cfg.Headless)
	// Chrome's setuid sandbox relies on user namespaces, which CI runners
	// (e.g. GitHub Actions) restrict — causing the zygote to abort on launch.
	// Disable the sandbox only under CI or when explicitly requested.
	if os.Getenv("CI") != "" || os.Getenv("MAESTRO_NO_SANDBOX") != "" {
		l = l.Set("no-sandbox")
	}
	// Headless Chrome on Linux, with no input device, reports no fine
	// pointer and no hover, so a page takes it for a touch screen: Enter in
	// a composer stops sending and menus open their touch forms. A Mac's
	// headless Chrome reports a mouse; this makes Linux's do the same.
	if cfg.Headless && runtime.GOOS == "linux" {
		l = l.Set("blink-settings", finePointerSettings)
	}
	if cfg.UserDataDir != "" {
		// Persistent profile: cookies / localStorage / extensions survive
		// across runs. Caller is responsible for the directory's lifecycle.
		l = l.Set("user-data-dir", cfg.UserDataDir)
	}
	l = applyGPU(l, cfg) // maestro-d
	if cfg.WebOnly {
		// maestro-d: a remote caller's page gets a synthetic camera and
		// microphone, never the host's.
		l = l.Set("use-fake-device-for-media-stream")
		// Its browser starts through the CDP pipe, never through go-rod's
		// leakless guard, a binary run from the shared temporary directory,
		// and inherits only browserEnv's allowlist of the environment:
		// never a hub's tokens or cloud keys, which a compromised renderer
		// would otherwise read.
		l = l.Leakless(false).Env(browserEnv()...)
		// Site isolation stays on: go-rod turns it off by default, which
		// would put a remote caller's cross-site frames in one renderer.
		l = withSiteIsolation(l)
		// Every connection goes through the loopback guard, loopback
		// ones too (Chrome bypasses a proxy for them unless told not
		// to), and WebRTC sends no UDP around it.
		if cfg.proxyServer != "" {
			l = l.Set("proxy-server", cfg.proxyServer).
				Set("proxy-bypass-list", "<-loopback>").
				Set("force-webrtc-ip-handling-policy", "disable_non_proxied_udp")
		}
	}
	l = applyLaunchArgs(l, cfg.LaunchArgs) // maestro-d
	l = l.Bin(bin)

	// Write Chrome preferences to disable password manager and breach detection
	if dataDir := l.Get("user-data-dir"); dataDir != "" {
		writeChromePref(dataDir)
	}
	return l
}

// withSiteIsolation removes go-rod's two defaults that turn Chrome's site
// isolation off (--disable-site-isolation-trials, and site-per-process in
// --disable-features), keeping every other disabled feature. maestro-d
func withSiteIsolation(l *launcher.Launcher) *launcher.Launcher {
	l = l.Delete("disable-site-isolation-trials")
	values, ok := l.GetFlags("disable-features")
	if !ok {
		return l
	}
	var keep []string
	for _, v := range values {
		for _, f := range strings.Split(v, ",") {
			if f = strings.TrimSpace(f); f != "" && f != "site-per-process" {
				keep = append(keep, f)
			}
		}
	}
	if len(keep) == 0 {
		return l.Delete("disable-features")
	}
	return l.Set("disable-features", keep...)
}

// launchTimeout bounds how long one launch waits for the browser to print
// its DevTools URL, and launchAttempts is how many launches New makes
// before it gives up. On a loaded machine headless Chromium now and then
// starts and never prints the URL, and go-rod's launcher, left without a
// deadline, waits for it forever.
var (
	launchTimeout  = 30 * time.Second
	launchAttempts = 3
)

// launchBrowser starts a browser with a DevTools port (launchRetrying) and
// returns it with its control URL. Outside a launchd job it is go-rod's own
// launch.
func launchBrowser(newLauncher func() *launcher.Launcher, ownsProfile bool) (profileLauncher, string, error) {
	var browser profileLauncher
	var controlURL string
	err := launchRetrying(newLauncher, ownsProfile, "DevTools URL", func(ctx context.Context, l *launcher.Launcher, inJob bool) error {
		if inJob {
			b, u, err := startPortBrowser(ctx, l)
			if err != nil {
				return err
			}
			browser, controlURL = b, u
			return nil
		}
		// ctx runs from here, but go-rod looks at it only while it waits
		// for a started browser's address. Its waits for its lock (port
		// 2978) and for its leakless guard to start the browser use up the
		// same time unchecked, and so does its question to a browser that
		// has printed its address; each can hold the launch.
		u, err := l.Context(ctx).Launch()
		if errors.Is(err, context.DeadlineExceeded) && ownsProfile {
			// go-rod has killed the stalled browser; wait for it to exit
			// before the profile goes. No other error is waited for: the
			// browser did not start, exited, or answered with an error, and
			// after that last one it may still run.
			cleanupProfile(l)
		}
		browser, controlURL = l, u
		return err
	})
	if err != nil {
		return nil, "", err
	}
	return browser, controlURL, nil
}

// writeChromePref writes a Chrome Preferences file that disables password manager
// and breach detection popups. Must be called before Launch().
func writeChromePref(userDataDir string) {
	defaultDir := filepath.Join(userDataDir, "Default")
	if err := os.MkdirAll(defaultDir, 0o755); err != nil {
		return
	}
	prefs := `{
  "credentials_enable_service": false,
  "profile": {
    "password_manager_enabled": false,
    "password_manager_leak_detection": false
  },
  "password_manager": {
    "leak_detection": false
  }
}`
	_ = os.WriteFile(filepath.Join(defaultDir, "Preferences"), []byte(prefs), 0o644)
}

// detectChrome returns the path to an installed Chrome/Chromium binary, or empty string.
func detectChrome() string {
	var paths []string
	switch runtime.GOOS {
	case "darwin":
		paths = []string{
			"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
			"/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary",
			"/Applications/Chromium.app/Contents/MacOS/Chromium",
		}
	case "linux":
		paths = []string{
			"/usr/bin/google-chrome",
			"/usr/bin/google-chrome-stable",
			"/usr/bin/chromium",
			"/usr/bin/chromium-browser",
			"/snap/bin/chromium",
		}
	}
	for _, p := range paths {
		if _, err := os.Stat(p); err == nil {
			return p
		}
	}
	return ""
}

// resolveBrowserBin determines which browser binary to use based on config.
// Returns empty string to let Rod download/use its bundled Chromium.
func resolveBrowserBin(cfg Config) string {
	// Explicit ChromeBin takes highest priority (programmatic use)
	if cfg.ChromeBin != "" {
		return cfg.ChromeBin
	}

	browser := strings.TrimSpace(cfg.Browser)
	switch strings.ToLower(browser) {
	case "chrome":
		// User explicitly requested installed Chrome
		if path := detectChrome(); path != "" {
			log.Printf("[browser] Using installed Chrome: %s", path)
			return path
		}
		log.Printf("[browser] Chrome not found, falling back to Chromium")
		return "" // fall back to Rod download
	case "", "chromium":
		// Default: use Rod's bundled Chromium (download if needed)
		return ""
	default:
		// Treat as a custom path to a browser binary
		if _, err := os.Stat(browser); err == nil {
			log.Printf("[browser] Using custom browser: %s", browser)
			return browser
		}
		log.Printf("[browser] Browser binary not found at %s, falling back to Chromium", browser)
		return ""
	}
}

// EnsureBrowser ensures the browser binary is available, downloading Chromium
// if needed. Call this once before creating multiple parallel drivers to avoid
// N simultaneous downloads on first run.
func EnsureBrowser(cfg Config) error {
	if resolveBrowserBin(cfg) != "" {
		return nil // using a local binary, no download needed
	}

	useBrowserDir()
	b := chromiumDownload()

	if needsDownload(b.RootDir) {
		log.Printf("[browser] Downloading Chromium (first time only, subsequent runs will be faster)...")
	}

	_, err := chromiumBin(b)
	return err
}

// browserDirOnce sets go-rod's download directory once: the browser probe
// and attaches run concurrently, and go-rod keeps it in a global.
var browserDirOnce sync.Once

// useBrowserDir points go-rod's launcher.DefaultBrowserDir at
// ~/.maestro-d/browsers, once per process, before anything reads it.
func useBrowserDir() {
	browserDirOnce.Do(func() {
		if home, _ := os.UserHomeDir(); home != "" {
			launcher.DefaultBrowserDir = filepath.Join(home, ".maestro-d", "browsers")
		}
	})
}

// chromiumDownload is go-rod's Chromium download, in launcher.DefaultBrowserDir,
// at chromiumRevision's revision for this machine, from chromiumHosts only.
func chromiumDownload() *launcher.Browser {
	b := launcher.NewBrowser()
	b.RootDir = launcher.DefaultBrowserDir
	b.Revision = chromiumRevision(runtime.GOOS, runtime.GOARCH)
	b.Hosts = chromiumHosts(runtime.GOOS, runtime.GOARCH)
	return b
}

// chromiumHosts is where the Chromium download comes from: Google's own
// snapshot bucket, never go-rod's third-party npm mirror, whose archive
// would run unchecked as the engine's user. Linux arm64 has no Google
// snapshot, so it takes Playwright's build from Microsoft's CDN, as
// go-rod does there.
func chromiumHosts(goos, goarch string) []launcher.Host {
	if goos == "linux" && goarch == "arm64" {
		return []launcher.Host{launcher.HostPlaywright}
	}
	return []launcher.Host{launcher.HostGoogle}
}

// chromiumBin returns b's Chromium, downloading it first when it is
// missing or broken. It is go-rod's Browser.Get with validateChromium for
// its check: go-rod's runs a downloaded Chromium with --dump-dom and no
// deadline, and on a loaded machine that run now and then never ends. A
// Chromium that only outlasts the check is kept, not downloaded again: the
// launch, which retries, deals with a slow start.
func chromiumBin(b *launcher.Browser) (string, error) {
	bin := b.BinPath()
	usable := func() bool {
		err := validateChromium(bin)
		if errors.Is(err, context.DeadlineExceeded) {
			log.Printf("[browser] %v; launching it anyway", err)
			return true
		}
		if err != nil && !errors.Is(err, fs.ErrNotExist) {
			log.Printf("[browser] the Chromium check failed: %v", err)
		}
		return err == nil
	}
	if usable() {
		return bin, nil
	}
	// One process downloads at a time, and the next one finds it here.
	defer leakless.LockPort(b.LockPort)()
	if usable() {
		return bin, nil
	}
	if err := os.RemoveAll(b.Dir()); err != nil {
		return "", fmt.Errorf("remove the broken Chromium: %w", err)
	}
	return bin, b.Download()
}

// validateChromium is go-rod's Browser.Validate within launchTimeout: bin
// must print an empty page's DOM. Like a session's browser, the check leaves
// no code-sign copy on macOS, not even when it is killed (noCodeSignClone).
func validateChromium(bin string) error {
	if _, err := os.Stat(bin); err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(context.Background(), launchTimeout)
	defer cancel()
	args := []string{"--headless", "--no-sandbox",
		"--use-mock-keychain", "--disable-dev-shm-usage",
		"--disable-gpu", "--dump-dom"}
	if runtime.GOOS == "darwin" { // maestro-d
		args = append(args, "--disable-features="+noCodeSignClone)
	}
	cmd := exec.CommandContext(ctx, bin, append(args, "about:blank")...)
	// A helper process that outlives the killed browser must not hold
	// CombinedOutput open.
	cmd.WaitDelay = time.Second
	out, err := cmd.CombinedOutput()
	if ctx.Err() != nil {
		return fmt.Errorf("%s printed no page within %s: %w", bin, launchTimeout, ctx.Err())
	}
	if err != nil {
		// A system without Chromium's libraries has a sound download that a
		// new one would not mend.
		if strings.Contains(string(out), "error while loading shared libraries") {
			return nil
		}
		return fmt.Errorf("failed to run %s: %w\n%s", bin, err, out)
	}
	if !strings.Contains(string(out), "<html><head></head><body></body></html>") {
		return fmt.Errorf("%s does not run headless", bin)
	}
	return nil
}

// chromiumRevision is the Chromium snapshot "chromium" uses: Chromium 158
// on Linux x64 (linuxChromiumRevision, whose headless pages keep a mouse's
// pointer and hover across navigations) and on macOS arm64
// (macArmChromiumRevision); elsewhere go-rod's pin. (Linux arm64 has no
// Chromium snapshots: go-rod takes Playwright's build there whatever the
// revision.)
func chromiumRevision(goos, goarch string) int {
	if rev, ok := chromiumRevisions[goos+"_"+goarch]; ok {
		return rev
	}
	return launcher.RevisionDefault
}

// needsDownload checks if the browser cache directory is empty or missing.
func needsDownload(browserDir string) bool {
	entries, err := os.ReadDir(browserDir)
	if err != nil {
		return true // directory doesn't exist
	}
	return len(entries) == 0
}

// Close shuts down the browser and, when go-rod made the profile, removes
// it. Safe to call multiple times.
//
// maestro-d: while a step is stuck (stall.go) it sends the page nothing: no
// release of a held pointer or key, and a recording is dropped without
// PageStopScreencast. Browser.close is bounded by closeBrowserWait; past
// it, or after a stall, the launched Chrome is killed whoever owns the
// profile, which also ends the stuck step's call. A caller's profile
// directory is still kept.
func (d *Driver) Close() error {
	d.closeOnce.Do(func() {
		close(d.stopCh)
		stuckOn := d.stuckName()
		stuck := stuckOn != ""
		d.fetch.close()            // maestro-d: what is held is never sent (hold.go)
		d.netlog.close()           // maestro-d: ends the steps that wait on it
		d.closeCapture()           // maestro-d
		d.discardRecording(!stuck) // maestro-d
		// maestro-d: let go of a pointer or key a step left held, so the
		// page sees the release before the browser goes (pointerhold.go).
		if !stuck {
			if err := d.releaseHeld(releaseOnCloseWait); err != nil {
				log.Printf("[browser] close: %v", err)
			}
		}
		// maestro-d: Browser.close ends the DevTools sessions first, and lets
		// go of what is still paused.
		unsafe := d.fetch.unsafeToClose(stuckOn)
		d.recorder.stop()
		var timedOut bool
		if unsafe != "" {
			log.Printf("[browser] close: the browser is killed, so that no held request goes out: %s", unsafe)
		} else if d.browser != nil {
			d.closeErr, timedOut = closeBounded(d.browser.Close, closeBrowserWait)
		}
		switch {
		case d.ownsProfile:
			removeProfile(d.launcher, true) // kills Chrome first
		case (stuck || timedOut || unsafe != "") && d.launcher != nil:
			d.launcher.Kill()
		}
		// maestro-d: Chrome writes to a caller's profile while it shuts
		// down, so Close returns once it has exited: the caller may then
		// remove the profile (a browser device's per-lease one).
		// One that has not exited by then is killed, so the profile is
		// never removed under a running browser.
		if !d.ownsProfile && d.launcher != nil && !waitExited(d.launcher, cleanupWait) {
			d.launcher.Kill()
			waitExited(d.launcher, cleanupWait)
		}
		// The timeout's error says the browser was killed only when it was.
		if timedOut && d.launcher != nil {
			d.closeErr = fmt.Errorf("%w; it was killed", d.closeErr)
		}
		d.fetch.stop() // maestro-d: the browser is gone
		if d.guard != nil {
			d.guard.Close()
		}
	})
	return d.closeErr
}

// closeBounded runs closeFn for up to wait. timedOut is true when it had
// not returned by then; it is left running. Its error does not say the
// browser was killed: only Close knows whether it kills it.
func closeBounded(closeFn func() error, wait time.Duration) (err error, timedOut bool) {
	done := make(chan error, 1)
	go func() { done <- closeFn() }()
	timer := time.NewTimer(wait)
	defer timer.Stop()
	select {
	case err := <-done:
		return err, false
	case <-timer.C:
		return fmt.Errorf("the browser did not close within %s", wait), true
	}
}

// profileLauncher is the part of go-rod's *launcher.Launcher that ends a
// browser and removes its temporary profile.
type profileLauncher interface {
	Kill()
	Cleanup()
	Get(name flags.Flag) string
}

// waitExited waits, up to wait, for the browser l started to exit, and
// reports whether it has. A launcher that names no process (PID) has
// nothing to wait for. maestro-d
func waitExited(l profileLauncher, wait time.Duration) bool {
	p, ok := l.(interface{ PID() int })
	if !ok || p.PID() <= 0 {
		return true
	}
	deadline := time.Now().Add(wait)
	for {
		proc, err := os.FindProcess(p.PID())
		if err != nil || proc.Signal(syscall.Signal(0)) != nil {
			return true
		}
		if !time.Now().Before(deadline) {
			return false
		}
		time.Sleep(50 * time.Millisecond)
	}
}

// abandonLaunch ends a launch New gives up on after the browser started:
// it kills the browser whoever owns the profile (a caller's profile, a
// browser device's per-lease one, would otherwise be left with a browser
// running in it), and removes the profile only when go-rod made it.
// maestro-d
func abandonLaunch(l profileLauncher, owns bool) {
	if owns {
		removeProfile(l, true)
		return
	}
	l.Kill()
	waitExited(l, cleanupWait)
}

// cleanupWait bounds how long removeProfile waits for go-rod's Cleanup,
// which blocks until Chrome has exited.
var cleanupWait = 10 * time.Second

// removeProfile kills the browser l started and removes the temporary
// profile go-rod made for it. A caller-supplied profile (owns false) is
// left alone.
func removeProfile(l profileLauncher, owns bool) {
	if l == nil || !owns {
		return
	}
	l.Kill()
	cleanupProfile(l)
}

// cleanupProfile waits, up to cleanupWait, for the browser l started to
// exit, and removes the temporary profile go-rod made for it.
func cleanupProfile(l profileLauncher) {
	done := make(chan struct{})
	go func() {
		l.Cleanup()
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(cleanupWait):
	}
	removeProfileDir(l)
}

// removeProfileDir deletes the profile directory go-rod chose for l, if it
// is still there.
func removeProfileDir(l profileLauncher) {
	if dir := l.Get(flags.UserDataDir); dir != "" {
		_ = os.RemoveAll(dir)
	}
}

// networkTracker tracks in-flight network requests via CDP Network domain events.
// Used to detect network idle state after navigations (SPAs with AJAX/fetch).
type networkTracker struct {
	mu       sync.Mutex
	inflight map[proto.NetworkRequestID]struct{}
	lastIdle time.Time
}

func newNetworkTracker() *networkTracker {
	return &networkTracker{
		inflight: make(map[proto.NetworkRequestID]struct{}),
		lastIdle: time.Now(),
	}
}

func (t *networkTracker) onRequest(id proto.NetworkRequestID, url string, resourceType proto.NetworkResourceType) {
	// Skip WebSocket connections (never fire loadingFinished) and data: URLs
	if resourceType == proto.NetworkResourceTypeWebSocket ||
		resourceType == proto.NetworkResourceTypeEventSource ||
		strings.HasPrefix(url, "data:") {
		return
	}
	t.mu.Lock()
	t.inflight[id] = struct{}{}
	t.mu.Unlock()
}

func (t *networkTracker) onComplete(id proto.NetworkRequestID) {
	t.mu.Lock()
	if _, ok := t.inflight[id]; ok {
		delete(t.inflight, id)
		if len(t.inflight) == 0 {
			t.lastIdle = time.Now()
		}
	}
	t.mu.Unlock()
}

// waitForIdle waits until no network requests are in-flight for quietPeriod.
// Returns true if idle was reached, false if timeout expired (proceeds anyway).
func (t *networkTracker) waitForIdle(timeout, quietPeriod time.Duration) bool {
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		t.mu.Lock()
		idle := len(t.inflight) == 0
		idleSince := t.lastIdle
		t.mu.Unlock()
		if idle && time.Since(idleSince) >= quietPeriod {
			return true
		}
		time.Sleep(50 * time.Millisecond)
	}
	return false
}

// navigateAndWait observes only this navigation, including asynchronous loads
// that keep running after the page's load event and DOM stabilization. It ends
// when the tab crashes. On a tab that crashed before, it navigates first and
// observes from there: Chrome answers Network.enable only once a page is there.
func (d *Driver) navigateAndWait(page *rod.Page, navigate func(*rod.Page) error) (err error) {
	watch := d.netlog.crashes(page.TargetID)
	tab := page
	ctx, cancel := watch.until(tab.GetContext())
	defer cancel()
	page = tab.Context(ctx)
	defer func() { err = watch.explain(err) }()
	if watch.crashed {
		if err = navigate(page); err != nil {
			return err
		}
		watch.navigated()
	}
	tracker := newNetworkTracker()
	observation, err := d.observeNetwork(tab, ctx,
		func(e *proto.NetworkRequestWillBeSent) {
			url := ""
			if e.Request != nil {
				url = e.Request.URL
			}
			tracker.onRequest(e.RequestID, url, e.Type)
		},
		func(e *proto.NetworkLoadingFinished) { tracker.onComplete(e.RequestID) },
		func(e *proto.NetworkLoadingFailed) { tracker.onComplete(e.RequestID) },
	)
	if err != nil {
		return err
	}
	defer func() { err = errors.Join(err, observation.close()) }()
	if !watch.crashed {
		if err = navigate(page); err != nil {
			return err
		}
	}
	d.waitForPageReady(page, tracker)
	if watch.again() {
		return errTabCrashed
	}
	return nil
}

// Execute runs a single step and returns the result, under the stall
// watchdog (stall.go).
func (d *Driver) Execute(step flow.Step) *core.CommandResult {
	return d.watch(step, func() *core.CommandResult { return d.execute(step) })
}

// execute runs a single step.
func (d *Driver) execute(step flow.Step) *core.CommandResult {
	start := time.Now()
	defer d.beginStep(step)()         // maestro-d: what happens to a JavaScript dialog (jsdialog.go)
	followed := d.followForStep(step) // maestro-d: the page's size may have changed (viewport.go)

	run := func() *core.CommandResult { return d.runStep(step) }
	var result *core.CommandResult
	if d.frame != nil && usesFrame(step) { // maestro-d: frame.go
		result = d.inFrame(step, run)
	} else {
		result = run()
	}
	followed(result) // maestro-d
	result.Duration = time.Since(start)
	return result
}

// runStep hands step to its implementation.
func (d *Driver) runStep(step flow.Step) *core.CommandResult {
	var result *core.CommandResult
	switch s := step.(type) {
	// Tap commands
	case *flow.TapOnStep:
		result = d.tapOn(s)
	case *flow.DoubleTapOnStep:
		result = d.doubleTapOn(s)
	case *flow.LongPressOnStep:
		result = d.longPressOn(s)
	case *flow.TapOnPointStep:
		result = d.tapOnPoint(s)

	// Assert commands
	case *flow.AssertVisibleStep:
		result = d.assertVisible(s)
	case *flow.AssertNotVisibleStep:
		result = d.assertNotVisible(s)

	// Input commands
	case *flow.InputTextStep:
		result = d.inputText(s)
	case *flow.EraseTextStep:
		result = d.eraseText(s)
	case *flow.HideKeyboardStep:
		result = d.hideKeyboard(s)
	case *flow.InputRandomStep:
		result = d.inputRandom(s)

	// Scroll/Swipe commands
	case *flow.ScrollStep:
		result = d.scroll(s)
	case *flow.ScrollUntilVisibleStep:
		result = d.scrollUntilVisible(s)
	case *flow.SwipeStep:
		result = d.swipe(s)
	case *flow.DragAndDropStep:
		result = d.dragAndDrop(s)

	// Navigation commands
	case *flow.BackStep:
		result = d.back(s)
	case *flow.PressKeyStep:
		result = d.pressKey(s)

	// App lifecycle (URL-based for browser)
	case *flow.LaunchAppStep:
		result = d.launchApp(s)
	case *flow.StopAppStep:
		result = d.stopApp(s)
	case *flow.KillAppStep:
		result = d.killApp(s)
	case *flow.ClearStateStep:
		result = d.clearState(s)

	// Clipboard
	case *flow.CopyTextFromStep:
		result = d.copyTextFrom(s)
	case *flow.PasteTextStep:
		result = d.pasteText(s)
	case *flow.SetClipboardStep:
		result = d.setClipboard(s)

	// Device control
	case *flow.SetViewportStep: // maestro-d: viewport.go
		result = d.setViewport(s)
	case *flow.SetOrientationStep:
		result = d.setOrientation(s)
	case *flow.OpenLinkStep:
		result = d.openLink(s)
	case *flow.OpenBrowserStep:
		result = d.openBrowser(s)
	case *flow.SetLocationStep:
		result = d.setLocation(s)

	// Wait commands
	case *flow.WaitUntilStep:
		result = d.waitUntil(s)
	case *flow.WaitForAnimationToEndStep:
		result = d.waitForAnimationToEnd(s)

	// Media
	case *flow.TakeScreenshotStep:
		result = d.takeScreenshot(s)
	case *flow.AssertScreenshotStep:
		result = d.takeScreenshot(s)

	// Alert handling
	case *flow.JavascriptDialogStep: // maestro-d (jsdialog.go); the executor calls these directly
		result = d.javascriptDialog(s)
	case *flow.AnswerJavascriptDialogStep:
		result = d.answerJavascriptDialog(s)
	case *flow.AcceptAlertStep:
		result = d.acceptAlert(s)
	case *flow.DismissAlertStep:
		result = d.dismissAlert(s)

	// Browser scripting
	case *flow.EvalBrowserScriptStep:
		result = d.evalBrowserScript(s)
	case *flow.RunBrowserScriptStep:
		result = d.runBrowserScript(s)

	// Console capture
	case *flow.GetConsoleLogsStep:
		result = d.getConsoleLogs()
	case *flow.ClearConsoleLogsStep:
		result = d.clearConsoleLogs()
	case *flow.AssertNoJSErrorsStep:
		result = d.assertNoJSErrors()

	// Browser state (cookies, auth)
	case *flow.SetCookiesStep:
		result = d.setCookies(s)
	case *flow.GetCookiesStep:
		result = d.getCookies(s)
	case *flow.SaveAuthStateStep:
		result = d.saveAuthState(s)
	case *flow.LoadAuthStateStep:
		result = d.loadAuthState(s)

	// File & permissions
	case *flow.UploadFileStep:
		result = d.uploadFile(s)
	case *flow.WaitForDownloadStep:
		result = d.waitForDownload(s)
	case *flow.GrantPermissionsStep:
		result = d.grantPermissions(s)
	case *flow.ResetPermissionsStep:
		result = d.resetPermissions()

	// Tab management
	case *flow.OpenTabStep:
		result = d.openTab(s)
	case *flow.SwitchTabStep:
		result = d.switchTab(s)
	case *flow.CloseTabStep:
		result = d.closeTab()

	// Network interception
	case *flow.MockNetworkStep:
		result = d.mockNetwork(s)
	case *flow.BlockNetworkStep:
		result = d.blockNetwork(s)
	case *flow.SetNetworkConditionsStep:
		result = d.setNetworkConditions(s)
	case *flow.WaitForRequestStep:
		result = d.waitForRequest(s)
	case *flow.ClearNetworkMocksStep:
		result = d.clearNetworkMocks()

	// Dark mode is the page's prefers-color-scheme rather than an OS switch —
	// see applyDarkMode.
	case *flow.SetDarkModeStep:
		result = d.applyDarkMode(s.Enabled)
	case *flow.ToggleDarkModeStep:
		result = d.toggleDarkMode()
	case *flow.AssertDarkModeStep:
		result = d.assertDarkModeIs(true)
	case *flow.AssertLightModeStep:
		result = d.assertDarkModeIs(false)

	// Unsupported — mobile-only or not applicable to web
	case *flow.SetAirplaneModeStep, *flow.ToggleAirplaneModeStep:
		result = unsupportedResult("airplane mode is not supported on web platform")
	case *flow.TravelStep:
		result = unsupportedResult("travel is not supported on web platform")
	case *flow.AddMediaStep:
		result = unsupportedResult("addMedia is not supported on web platform")
	case *flow.StartRecordingStep, *flow.StopRecordingStep: // maestro-d: through the executor (recording.go)
		result = recordingStep(step)
	case *flow.ClearKeychainStep:
		result = unsupportedResult("clearKeychain is not supported on web platform")
	case *flow.SetPermissionsStep:
		result = unsupportedResult("setPermissions is not supported on web platform")
	// assertWithAI and assertNoDefectsWithAI never reach a driver: the
	// executor runs them on the driver's screenshot (maestro-d, aicheck.go).
	case *flow.ExtractTextWithAIStep:
		result = unsupportedResult("extractTextWithAI is not supported on web platform")

	default:
		result = &core.CommandResult{
			Success: false,
			Error:   fmt.Errorf("unknown step type: %T", step),
			Message: fmt.Sprintf("Step type '%T' is not supported on web platform", step),
		}
	}

	return result
}

// Screenshot captures the current page as PNG.
func (d *Driver) Screenshot() ([]byte, error) {
	if err := d.stalledRead("screenshot"); err != nil { // maestro-d: never wait on a stuck page (stall.go)
		return nil, err
	}
	page, held, done := d.readPage(0)
	data, err := d.pageScreenshot(page, &flow.TakeScreenshotStep{})
	return data, heldDialogError("screenshot", held, done(err))
}

// pageScreenshot captures the whole page as a PNG, at the page's current
// width, and leaves its device metrics as it found them (withContentLayout,
// viewport.go), which follows the page's viewport first: a capture uses the
// metrics this driver's session last sent, not the ones another DevTools
// client set.
//
// Rod's full-page capture (page.Screenshot(true, …)) sets back the metrics
// this driver last sent, or clears them, and so undid what another client
// had set.
//
// It ends just after step, the one that asked for it, would stall: a page that
// does not answer, or draw, holds nothing up for ever.
func (d *Driver) pageScreenshot(page *rod.Page, step flow.Step) ([]byte, error) {
	page = page.Timeout(d.captureLimit(step))
	defer page.CancelTimeout()
	var data []byte
	err := d.withLayout(page, true, func() error {
		tab := d.tabOf(page)
		tab.watch.asCaptured()
		defer tab.wake(page)()
		shot, err := proto.PageCaptureScreenshot{}.Call(page)
		if err != nil {
			return err
		}
		data = shot.Data
		return nil
	})
	return data, err
}

// captureLimit is how long a capture for step may take.
func (d *Driver) captureLimit(step flow.Step) time.Duration { return d.stallAfter(step) + time.Second }

// contentFits reports whether the page's content fits its layout viewport,
// so a capture of the viewport is a capture of the whole page. A mobile page
// is captured at its screen's width, whatever is beyond that.
func contentFits(metrics *proto.PageGetLayoutMetricsResult, mobile bool) bool {
	content, viewport := metrics.CSSContentSize, metrics.CSSLayoutViewport
	if content == nil || viewport == nil {
		return false
	}
	return (mobile || math.Ceil(content.Width) <= float64(viewport.ClientWidth)) &&
		math.Ceil(content.Height) <= float64(viewport.ClientHeight)
}

// mobileHeight is how high the screen of a mobile page, w wide, is to be to show
// all of the page's height: a page wider than its screen may be shown smaller.
func mobileHeight(metrics *proto.PageGetLayoutMetricsResult, w int) int {
	scale := 1.0
	if v := metrics.CSSVisualViewport; v != nil && v.ClientWidth > 0 {
		scale = float64(w) / v.ClientWidth
	}
	return int(math.Ceil(metrics.CSSContentSize.Height*scale - 0.01))
}

// contentLayout is the device metrics that lay the page out at its content
// size (width, height), keeping the rest of the metrics the tab holds.
func contentLayout(held proto.EmulationSetDeviceMetricsOverride, width, height int) proto.EmulationSetDeviceMetricsOverride {
	whole := held
	whole.Width, whole.Height = width, height
	return whole
}

// LocateElement finds sel's element with its bounds where a screenshot shows
// it, which mask needs: the visibility check's fast path reports no element.
// A web screenshot is the whole page, laid out at its content size, so the
// bounds are measured in that layout, in CSS pixels from the page's top-left,
// the space ScreenshotSize reports.
func (d *Driver) LocateElement(sel flow.Selector) (*core.ElementInfo, error) {
	if err := d.stalledRead("locate element"); err != nil { // maestro-d: never wait on a stuck page (stall.go)
		return nil, err
	}
	d.follow(d.page, viewportReadWait) // maestro-d: viewport.go
	// The find may take its own timeout, whatever pageReadTimeout is.
	page, held, done := d.readPage(d.calculateTimeout(isOptional(sel.Optional), 0))
	d.locating = page
	if d.frame != nil { // maestro-d: a step of its own (frame_find.go)
		d.frame.undrawn = false
	}
	defer func() { d.locating = nil }()
	info, err := d.locate(page, sel)
	if err = done(err); err != nil {
		return nil, heldDialogError("locate element", held, err)
	}
	return info, nil
}

// locate is LocateElement's work on page, its view of the tab. maestro-d: a
// selected frame may lose its document at any call.
func (d *Driver) locate(page *rod.Page, sel flow.Selector) (info *core.ElementInfo, err error) {
	if d.frame != nil {
		defer func() {
			if lost := frameLost(recover()); lost != nil {
				info, err = nil, d.frameError(lost)
			}
		}()
	}
	elem, info, err := d.findElement(sel, isOptional(sel.Optional), 0)
	if err == nil {
		info.Bounds, err = d.screenshotBounds(page, elem)
	}
	return info, err
}

// ScreenshotSize is the size, in CSS pixels, of the page a screenshot covers:
// its content size, the size withContentLayout lays it out at. A mobile page's
// is as wide as what its screen shows.
func (d *Driver) ScreenshotSize() (int, int, error) {
	if err := d.stalledRead("screenshot size"); err != nil { // maestro-d: never wait on a stuck page (stall.go)
		return 0, 0, err
	}
	d.follow(d.page, viewportReadWait) // maestro-d: viewport.go
	mobile := d.heldMobile(d.page)
	page, held, done := d.readPage(0)
	page = page.Timeout(d.captureLimit(&flow.TakeScreenshotStep{}))
	defer page.CancelTimeout()
	metrics, err := proto.PageGetLayoutMetrics{}.Call(page)
	if err = done(err); err != nil {
		return 0, 0, heldDialogError("screenshot size", held, err)
	}
	if metrics.CSSContentSize == nil {
		return 0, 0, errors.New("failed to get css content size")
	}
	w, h := metrics.CSSContentSize.Width, metrics.CSSContentSize.Height
	if v := metrics.CSSVisualViewport; mobile && v != nil {
		w = v.ClientWidth
		if contentFits(metrics, mobile) {
			h = v.ClientHeight
		}
		return int(math.Round(w)), int(math.Round(h)), nil
	}
	return int(w), int(h), nil
}

// screenshotBounds measures elem in the layout a screenshot is taken in
// (withContentLayout), so the page is not scrolled and fixed elements sit where
// the capture shows them. An element in an iframe is placed in the top frame.
// It has the time a screenshot has, and no more than page has.
func (d *Driver) screenshotBounds(page *rod.Page, elem *rod.Element) (core.Bounds, error) {
	page = page.Timeout(d.captureLimit(&flow.TakeScreenshotStep{}))
	defer page.CancelTimeout()
	var bounds core.Bounds
	err := d.withContentLayout(page, func() error {
		var err error
		elem := elem.Context(page.GetContext())
		if d.frame != nil { // maestro-d: frame_geometry.go
			box, err := d.capturedBox(elem)
			bounds = box.covering()
			return err
		}
		bounds, err = elementBounds(elem)
		return err
	})
	return bounds, err
}

// elementBounds is elem's box, in CSS pixels from the top left of what shows of
// the top frame, which a capture of a mobile page panned sideways or pinched has.
func elementBounds(elem *rod.Element) (core.Bounds, error) {
	res, err := elem.Eval(`() => {
		var r = this.getBoundingClientRect(), v;
		var c = window.__maestro.topFrameClickPoint(this);
		try { v = window.top.visualViewport; } catch (e) {}
		return [c.x - r.width / 2 - (v ? v.offsetLeft : 0), c.y - r.height / 2 - (v ? v.offsetTop : 0), r.width, r.height];
	}`)
	if err != nil {
		return core.Bounds{}, err
	}
	box := res.Value.Arr()
	if len(box) != 4 {
		return core.Bounds{}, fmt.Errorf("element bounds: got %d values", len(box))
	}
	// Whole pixels that cover the element, so a fractional edge is masked too.
	left, top := math.Floor(box[0].Num()), math.Floor(box[1].Num())
	right, bottom := math.Ceil(box[0].Num()+box[2].Num()), math.Ceil(box[1].Num()+box[3].Num())
	return core.Bounds{X: int(left), Y: int(top), Width: int(right - left), Height: int(bottom - top)}, nil
}

// Hierarchy returns the full accessibility tree as JSON: the selected
// frame's while one is selected (frame.go), else the page's.
func (d *Driver) Hierarchy() ([]byte, error) {
	if err := d.stalledRead("hierarchy"); err != nil { // maestro-d: never wait on a stuck page (stall.go)
		return nil, err
	}
	if d.frame != nil { // maestro-d
		if err := d.followFrame(); err != nil {
			return nil, err
		}
		nodes, err := d.frameHierarchy(d.frame.last())
		if err != nil {
			return nil, err
		}
		return json.Marshal(nodes)
	}
	nodes, err := d.tabHierarchy()
	if err != nil {
		return nil, err
	}
	return json.Marshal(nodes)
}

// PageHierarchy implements core.PageHierarchy: the tab's tree followed by
// that of each document down to the selected frame, without those of frames
// that are gone. maestro-d
func (d *Driver) PageHierarchy() ([]byte, error) {
	if err := d.stalledRead("hierarchy"); err != nil {
		return nil, err
	}
	gone := d.followFrame()
	if gone != nil && !errors.Is(gone, core.ErrFrameGone) {
		return nil, gone
	}
	nodes, err := d.tabHierarchy()
	if err != nil {
		return nil, err
	}
	for i := range d.selectedLevels() {
		inside, err := d.frameHierarchy(d.frame.levels[i])
		if err != nil && gone == nil { // it may have moved, or gone, since
			if gone = d.followFrame(); gone == nil {
				inside, err = d.frameHierarchy(d.frame.levels[i])
			} else if !errors.Is(gone, core.ErrFrameGone) {
				return nil, gone
			}
		}
		if err != nil {
			if gone != nil {
				break // the removed frame, and all inside it
			}
			return nil, err
		}
		nodes = append(nodes, inside...)
	}
	return json.Marshal(nodes)
}

// tabHierarchy is the accessibility tree of the tab's document.
func (d *Driver) tabHierarchy() ([]*proto.AccessibilityAXNode, error) {
	page, held, done := d.readPage(0)
	result, err := proto.AccessibilityGetFullAXTree{}.Call(page)
	if err = done(err); err != nil {
		return nil, fmt.Errorf("failed to get AX tree: %w", heldDialogError("hierarchy", held, err))
	}
	return result.Nodes, nil
}

// GetState returns the current browser state. Its orientation is the view's
// as last followed: it never waits on the page.
func (d *Driver) GetState() *core.StateSnapshot {
	orientation := "portrait"
	if w, h := d.view(); w > h {
		orientation = "landscape"
	}
	return &core.StateSnapshot{
		Orientation:   orientation,
		ClipboardText: d.clipboard,
	}
}

// GetPlatformInfo returns platform information, with the view's size as last
// followed.
func (d *Driver) GetPlatformInfo() *core.PlatformInfo {
	w, h := d.view()
	return &core.PlatformInfo{
		Platform:     "web",
		DeviceName:   "Chrome",
		IsSimulator:  true,
		ScreenWidth:  w,
		ScreenHeight: h,
	}
}

// SetFindTimeout sets the default timeout for finding elements.
func (d *Driver) SetFindTimeout(ms int) {
	if ms > 0 {
		d.findTimeoutMs = ms
	}
}

// FindTimeout returns the effective find timeout in milliseconds.
func (d *Driver) FindTimeout() int {
	return d.findTimeoutMs
}

// SetWaitForIdleTimeout is a no-op for browser since Rod handles waits differently.
func (d *Driver) SetWaitForIdleTimeout(ms int) error {
	return nil
}

// SetContext sets the context of the steps to come. Rod waits use their own
// timeouts; the waits on the network log end with it. maestro-d
func (d *Driver) SetContext(ctx context.Context) { d.stepCtx.Store(&ctx) }

// stepContext is the context SetContext set last. maestro-d
func (d *Driver) stepContext() context.Context {
	if ctx := d.stepCtx.Load(); ctx != nil && *ctx != nil {
		return *ctx
	}
	return context.Background()
}

// successResult creates a success result.
func successResult(msg string, elem *core.ElementInfo) *core.CommandResult {
	return &core.CommandResult{
		Success: true,
		Message: msg,
		Element: elem,
	}
}

// errorResult creates an error result.
func errorResult(err error, msg string) *core.CommandResult {
	return &core.CommandResult{
		Success: false,
		Error:   err,
		Message: msg,
	}
}

// unsupportedResult creates an error result for unsupported commands.
func unsupportedResult(msg string) *core.CommandResult {
	return &core.CommandResult{
		Success: false,
		Error:   fmt.Errorf("%s", msg),
		Message: msg,
	}
}

// ConsoleEntry represents a captured browser console message or JS exception.
type ConsoleEntry struct {
	Level   string `json:"level"`   // "log", "warn", "error", "info", "exception"
	Message string `json:"message"` // Console message text
}

// ConsoleLogs returns all captured console entries.
func (d *Driver) ConsoleLogs() []ConsoleEntry {
	d.consoleMu.Lock()
	defer d.consoleMu.Unlock()
	out := make([]ConsoleEntry, len(d.consoleLogs))
	copy(out, d.consoleLogs)
	return out
}

// ConsoleLogReport returns the captured console entries shaped for the
// per-flow report. Implements the executor's consoleLogReporter interface so
// the flow runner can auto-surface JS errors without requiring users to
// invoke `getConsoleLogs` explicitly. Web flows only — other drivers don't
// implement this method, and the executor's type assertion returns nil for
// them.
func (d *Driver) ConsoleLogReport() []report.ConsoleLog {
	d.consoleMu.Lock()
	defer d.consoleMu.Unlock()
	if len(d.consoleLogs) == 0 {
		return nil
	}
	out := make([]report.ConsoleLog, len(d.consoleLogs))
	for i, e := range d.consoleLogs {
		out[i] = report.ConsoleLog{Level: e.Level, Message: e.Message}
	}
	return out
}

// ClearConsoleLogReport resets the captured-console buffer. Called by the
// flow runner at the start of each top-level flow so pre-flow noise (events
// captured during driver construction's initial navigation, before the
// user's first step ran) doesn't pollute the per-flow report — and so
// per-flow auto-surface counts match what the user's flow actually
// triggered. Same buffer the existing `clearConsoleLogs` flow step writes
// to; this method exists separately so the executor can call it via the
// consoleLogReporter interface without needing to dispatch a flow command.
func (d *Driver) ClearConsoleLogReport() {
	d.consoleMu.Lock()
	defer d.consoleMu.Unlock()
	d.consoleLogs = nil
}

// maxConsoleEntries and maxConsoleMessage bound the console buffer: a page
// (a lessee's, or any page its test opens) logs as much as it likes for as
// long as a lease lasts, and the buffer lives in the engine's memory until
// a flow or a clearConsoleLogs step empties it.
const (
	maxConsoleEntries = 10000
	maxConsoleMessage = 8 << 10
)

// addConsoleEntry appends e, its message cut to maxConsoleMessage bytes,
// dropping the oldest entry once the buffer holds maxConsoleEntries.
func (d *Driver) addConsoleEntry(e ConsoleEntry) {
	if len(e.Message) > maxConsoleMessage {
		cut := maxConsoleMessage
		for cut > 0 && !utf8.RuneStart(e.Message[cut]) {
			cut--
		}
		e.Message = e.Message[:cut] + "…(truncated)"
	}
	d.consoleMu.Lock()
	defer d.consoleMu.Unlock()
	d.consoleLogs = append(d.consoleLogs, e)
	if over := len(d.consoleLogs) - maxConsoleEntries; over > 0 {
		// Clear the dropped entries so their messages are freed; the
		// next append that outgrows the array copies only the kept ones.
		clear(d.consoleLogs[:over])
		d.consoleLogs = d.consoleLogs[over:]
	}
}

// startConsoleHandler starts a background goroutine to capture console.log/error/warn
// and uncaught JS exceptions via the CDP Runtime domain.
func (d *Driver) startConsoleHandler() {
	if err := (proto.RuntimeEnable{}).Call(d.page); err != nil {
		log.Printf("[browser] failed to enable Runtime domain: %v", err)
		return
	}

	go d.page.EachEvent(func(e *proto.RuntimeConsoleAPICalled) bool {
		level := string(e.Type)
		msg := formatConsoleArgs(e.Args)

		d.addConsoleEntry(ConsoleEntry{Level: level, Message: msg})

		select {
		case <-d.stopCh:
			return true
		default:
			return false
		}
	}, func(e *proto.RuntimeExceptionThrown) bool {
		msg := e.ExceptionDetails.Text
		if e.ExceptionDetails.Exception != nil {
			if desc := e.ExceptionDetails.Exception.Description; desc != "" {
				msg = desc
			}
		}

		d.addConsoleEntry(ConsoleEntry{Level: "exception", Message: msg})

		select {
		case <-d.stopCh:
			return true
		default:
			return false
		}
	})()
}

// formatConsoleArgs converts RuntimeRemoteObject args to a readable string.
func formatConsoleArgs(args []*proto.RuntimeRemoteObject) string {
	parts := make([]string, 0, len(args))
	for _, arg := range args {
		switch {
		case arg.Value.Str() != "":
			parts = append(parts, arg.Value.Str())
		case arg.Description != "":
			parts = append(parts, arg.Description)
		default:
			parts = append(parts, arg.Value.String())
		}
	}
	return strings.Join(parts, " ")
}
