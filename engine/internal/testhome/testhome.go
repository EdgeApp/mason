// Package testhome runs a package's tests under a temporary home, so no test
// reads or writes the caller's ~/.maestro-d or ~/.mason, finds the caller's
// daemon or hub through the environment, or takes a lock the live hub holds.
//
// A package opts in with one line:
//
//	func TestMain(m *testing.M) { testhome.Main(m) }
package testhome

import (
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

// EnvRoot marks a process already under Setup: it names the temporary root.
// It has no brand prefix, so the unset rules below never match it.
const EnvRoot = "ENGINE_TESTHOME_ROOT"

// homeVars point into the temporary root, each at its path under it.
var homeVars = []struct{ name, sub string }{
	{"HOME", ""},
	{"USERPROFILE", ""},
	{"XDG_CONFIG_HOME", ".config"},
	{"XDG_CACHE_HOME", ".cache"},
	{"XDG_DATA_HOME", filepath.Join(".local", "share")},
	{"XDG_STATE_HOME", filepath.Join(".local", "state")},
	{"MAESTRO_D_HOME", ".maestro-d"},
}

// goVars are pinned to their values before HOME moves, so a test that runs
// `go build` or `go list` reuses the caller's build and module caches and
// reads the caller's `go env -w` settings (GOPRIVATE, GOPROXY, GOFLAGS,
// GOTOOLCHAIN, …) from the env file GOENV names, not the root's empty one.
var goVars = []string{"GOCACHE", "GOMODCACHE", "GOPATH", "GOENV"}

// unsetPrefixes cover every variable either brand reads to find a home,
// daemon, device, binary, hub or master, and the brands' behaviour
// switches with them: maestro-d's MAESTRO_D_*, MAESTRO_*
// (MAESTRO_D, MAESTRO_DEVICE, MAESTRO_D_HUB, MAESTRO_D_TOKEN, MAESTRO_D_CA,
// MAESTRO_D_BIN, MAESTRO_RUNNER_HOME, …) and mason's MASON_* and MASOND_*
// (MASON_DAEMON_HOME, MASON_DAEMON, MASON_DEVICE, MASON_CLI_BIN, MASON_BIN,
// MASOND_BIN, MASON_URL, MASON_TARGET, MASON_API_KEY, MASON_CONFIG,
// MASON_PIN, …).
var unsetPrefixes = []string{"MAESTRO_", "MASON_", "MASOND_"}

// browserStartProbe is pkg/browsers' EnvStartProbe, which Setup sets off.
const browserStartProbe = "MAESTRO_D_BROWSER_START_PROBE"

// codeSignCloneRoot is pkg/daemon's EnvCodeSignCloneRoot, which Setup points
// into the root.
const codeSignCloneRoot = "MAESTRO_D_CODE_SIGN_CLONE_ROOT"

// keep lists the variables under those prefixes that tests read on purpose:
// opt-in switches, the e2e coverage directory, and the switches the
// caller's machine needs for a test to run at all (MAESTRO_NO_SANDBOX).
// Each is the caller's choice and names no home, daemon or hub. The other
// switches production code reads (MAESTRO_DISABLE_HIT_TEST,
// MAESTRO_DEVICELAB_LAZY_RETRY, MAESTRO_CLOUD_DEBUG, …) change the
// behaviour under test, so they are unset like the rest.
var keep = map[string]bool{
	"MAESTRO_NO_SANDBOX":                    true, // pkg/driver/browser/cdp: Chrome run as root outside CI needs --no-sandbox
	"MAESTRO_D_REQUIRE_FFPROBE":             true, // fail, not skip, when ffprobe is missing
	"MAESTRO_D_E2E_COVERDIR":                true, // make engine-cover's binary coverage directory
	"MAESTRO_D_TEST_BASE_BIN":               true, // pkg/cli upgrade fixture: the 3.x client to run
	"MAESTRO_D_RECORD_SCRCPY_FIXTURE":       true, // pkg/capture/scrcpy: re-record the fixture
	"MAESTRO_D_ANDROID_DEVICE_TESTS":        true, // pkg/device: run against attached Android devices
	"MAESTRO_D_DEVICEFARM_LIVE":             true, // pkg/devicefarm: run against AWS
	"MAESTRO_D_DEVICEFARM_CREDENTIALS_FILE": true, // pkg/devicefarm: the live run's credentials
}

// maxTempBase is the longest temp directory the root is made in. The root
// is also TMPDIR, so a daemon whose run directory is too long for a unix
// socket falls back to <root>/maestro-d-<name>.sock (daemon.SocketPath), a
// path no other test process shares and restore removes. A base this short
// keeps that path well under macOS's 104-byte limit; macOS's per-user
// $TMPDIR (/var/folders/…/T/, about 49 bytes) is longer, so the root goes
// in shortTempBase instead.
const maxTempBase = 24

// shortTempBase is the root's directory when the caller's temp directory is
// longer than maxTempBase. A variable seam for tests.
var shortTempBase = "/tmp"

// tempBase is the directory the root is made in: the caller's temp
// directory when it is short enough or on Windows (no unix socket paths),
// else shortTempBase when it exists.
func tempBase() string {
	base := os.TempDir()
	if len(base) <= maxTempBase || runtime.GOOS == "windows" {
		return base
	}
	if fi, err := os.Stat(shortTempBase); err == nil && fi.IsDir() {
		return shortTempBase
	}
	return base
}

// goEnv reads the go command's values for names. A variable seam for tests.
var goEnv = func(names []string) (map[string]string, error) {
	out, err := exec.Command("go", append([]string{"env", "-json"}, names...)...).Output()
	if err != nil {
		return nil, fmt.Errorf("go env: %w", err)
	}
	vals := map[string]string{}
	if err := json.Unmarshal(out, &vals); err != nil {
		return nil, fmt.Errorf("go env: %w", err)
	}
	return vals, nil
}

// browsersCache is the test-only Chromium cache under the caller's user
// cache directory that WithBrowsers links into a root.
var browsersCache = filepath.Join("maestro-d-engine-tests", "browsers")

// Option adds to what Setup prepares in the root.
type Option func(*options)

type options struct {
	browsers bool // link .maestro-d/browsers to the test-only cache
}

// WithBrowsers keeps the Chromium that go-rod downloads across runs. The
// cdp driver caches it in $HOME/.maestro-d/browsers, which under Setup is
// in the root and is removed after every run; with this option that path
// links to maestro-d-engine-tests/browsers in the caller's user cache
// directory, a cache only tests use. The caller's ~/.maestro-d/browsers,
// which a live daemon or hub uses, is never read or written.
func WithBrowsers() Option { return func(o *options) { o.browsers = true } }

// telemetryOff is the go command's telemetry mode file content that makes
// a go command under the root write no counters and start no telemetry
// child: that child outlives its go command and would write under the
// root's config directory after restore removed it.
const telemetryOff = "off"

// saved is one variable's value before Setup.
type saved struct {
	name, value string
	set         bool
}

// Setup makes one temporary root, short enough for a unix socket path under
// it, points HOME, USERPROFILE, the XDG directories and MAESTRO_D_HOME into
// it and TMPDIR at it, pins GOCACHE, GOMODCACHE, GOPATH and GOENV, keeps the
// caller's Android user directory (the shared adb server and its key), and
// unsets every other variable that names a home, daemon, device, binary, hub
// or master. It points the housekeeping sweep's code-sign copies into the
// root and turns the go command's telemetry off in the root's config
// directory. restore puts every variable back and removes the root.
//
// A process whose EnvRoot names an existing directory is a child of a test
// already under Setup (a re-executed test binary): its environment already
// points into that root, TMPDIR included, so Setup changes nothing and
// restore does nothing.
func Setup(opts ...Option) (restore func(), err error) {
	var o options
	for _, opt := range opts {
		opt(&o)
	}
	if root := os.Getenv(EnvRoot); root != "" {
		if fi, err := os.Stat(root); err == nil && fi.IsDir() {
			return func() {}, nil
		}
	}
	// The pins only keep go commands warm and configured, so without a go
	// command (a test binary run elsewhere, a runner whose PATH lacks go)
	// the tests still run, with goVars unpinned.
	gov, err := goEnv(goVars)
	if err != nil {
		fmt.Fprintf(os.Stderr, "testhome: %v; %s are not pinned\n", err, strings.Join(goVars, ", "))
	}
	callerHome, _ := os.UserHomeDir()
	callerCache, _ := os.UserCacheDir()
	android := os.Getenv("ANDROID_USER_HOME")
	if android == "" && callerHome != "" {
		android = filepath.Join(callerHome, ".android")
	}
	root, err := os.MkdirTemp(tempBase(), "engine-home-")
	if err != nil {
		return nil, err
	}

	var prev []saved
	set := func(name, value string) {
		v, ok := os.LookupEnv(name)
		prev = append(prev, saved{name, v, ok})
		os.Setenv(name, value)
	}
	unset := func(name string) {
		v, ok := os.LookupEnv(name)
		prev = append(prev, saved{name, v, ok})
		os.Unsetenv(name)
	}
	restore = func() {
		for i := len(prev) - 1; i >= 0; i-- {
			if p := prev[i]; p.set {
				os.Setenv(p.name, p.value)
			} else {
				os.Unsetenv(p.name)
			}
		}
		os.RemoveAll(root)
	}

	for _, name := range goVars {
		if v := gov[name]; v != "" {
			set(name, v)
		}
	}
	for _, kv := range os.Environ() {
		name, _, _ := strings.Cut(kv, "=")
		if !keep[name] && hasAnyPrefix(name, unsetPrefixes) {
			unset(name)
		}
	}
	for _, h := range homeVars {
		set(h.name, filepath.Join(root, h.sub))
	}
	// No hub a test starts launches Chrome to probe it at start (the
	// browser pool's test switch, pkg/browsers); a test of that probe
	// clears it.
	set(browserStartProbe, "off")
	// No sweep a test or its daemon runs removes the code-sign copies of the
	// caller's browsers.
	set(codeSignCloneRoot, filepath.Join(root, "X"))
	// Every t.TempDir, every child's temp file and every daemon socket that
	// falls back to the temp directory stays in this process's root.
	set("TMPDIR", root)
	if android != "" {
		// adb reads its key from $HOME/.android, not ANDROID_USER_HOME, so the
		// link makes a server a test starts load the caller's key.
		set("ANDROID_USER_HOME", android)
		if fi, err := os.Stat(android); err == nil && fi.IsDir() {
			if err := symlink(android, filepath.Join(root, ".android")); err != nil {
				restore()
				return nil, err
			}
		}
	}
	if err := telemetryModeOff(root); err != nil {
		restore()
		return nil, err
	}
	if o.browsers && callerCache != "" {
		if err := linkBrowsers(root, filepath.Join(callerCache, browsersCache)); err != nil {
			restore()
			return nil, err
		}
	}
	set(EnvRoot, root)
	return restore, nil
}

// telemetryModeOff writes the go command's telemetry mode file, off, in the
// config directory the environment now names, when that is in the root (on
// Windows it is the caller's %AppData%, which Setup does not move).
func telemetryModeOff(root string) error {
	cfg, err := os.UserConfigDir()
	if err != nil || !within(root, cfg) {
		return nil
	}
	dir := filepath.Join(cfg, "go", "telemetry")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	return os.WriteFile(filepath.Join(dir, "mode"), []byte(telemetryOff), 0o644)
}

// linkBrowsers makes cache and points the root's .maestro-d/browsers at it.
func linkBrowsers(root, cache string) error {
	if err := os.MkdirAll(cache, 0o755); err != nil {
		return err
	}
	dir := filepath.Join(root, ".maestro-d")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	return symlink(cache, filepath.Join(dir, "browsers"))
}

// within reports whether path is root or under it.
func within(root, path string) bool {
	rel, err := filepath.Rel(root, path)
	return err == nil && rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator))
}

func hasAnyPrefix(s string, prefixes []string) bool {
	for _, p := range prefixes {
		if strings.HasPrefix(s, p) {
			return true
		}
	}
	return false
}

// symlink is os.Symlink, a variable seam for tests.
var symlink = os.Symlink

// exit is os.Exit, a variable seam for tests.
var exit = os.Exit

// runner is the part of *testing.M that Main uses.
type runner interface{ Run() int }

// Main runs a package's tests under Setup and exits with their code.
func Main(m *testing.M, opts ...Option) { run(m, opts...) }

func run(m runner, opts ...Option) {
	restore, err := Setup(opts...)
	if err != nil {
		fmt.Fprintf(os.Stderr, "testhome: %v\n", err)
		exit(1)
		return
	}
	code := m.Run()
	restore()
	exit(code)
}
