package testhome

import (
	"bytes"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

// mustSetup runs Setup and fails the test on an error.
func mustSetup(t *testing.T) func() {
	t.Helper()
	restore, err := Setup()
	if err != nil {
		t.Fatalf("Setup: %v", err)
	}
	return restore
}

// clearMarker keeps a caller already under Setup from turning Setup into a
// no-op for the case.
func clearMarker(t *testing.T) {
	t.Helper()
	t.Setenv(EnvRoot, "")
	os.Unsetenv(EnvRoot)
}

// fakeCaller points HOME and XDG_CONFIG_HOME at a scratch caller home and
// turns the go command's telemetry off in its config directory, so the go
// env Setup runs before it moves HOME writes no counters there and starts
// no telemetry child that could still be writing when the scratch
// directory is removed. (On Windows the config directory is %AppData%,
// outside the scratch home, and is left alone.)
func fakeCaller(t *testing.T) string {
	t.Helper()
	caller := t.TempDir()
	t.Setenv("HOME", caller)
	t.Setenv("XDG_CONFIG_HOME", filepath.Join(caller, ".config"))
	if err := telemetryModeOff(caller); err != nil {
		t.Fatal(err)
	}
	return caller
}

// noTempDir makes every place Setup could put its root a missing directory.
func noTempDir(t *testing.T) {
	t.Helper()
	missing := filepath.Join(t.TempDir(), "missing")
	t.Setenv("TMPDIR", missing)
	old := shortTempBase
	t.Cleanup(func() { shortTempBase = old })
	shortTempBase = missing
}

func TestSetup_PointsHomesIntoOneRoot(t *testing.T) {
	clearMarker(t)
	before := map[string]string{}
	for _, k := range goVars {
		before[k] = goVarNow(t, k)
	}
	restore := mustSetup(t)
	root := os.Getenv(EnvRoot)
	if root == "" {
		t.Fatal("no root marker")
	}
	if fi, err := os.Stat(root); err != nil || !fi.IsDir() {
		t.Fatalf("root %s: %v", root, err)
	}
	for _, h := range homeVars {
		if got, want := os.Getenv(h.name), filepath.Join(root, h.sub); got != want {
			t.Errorf("%s = %q, want %q", h.name, got, want)
		}
	}
	if h, err := os.UserHomeDir(); err != nil || h != root {
		t.Errorf("os.UserHomeDir() = %q, %v; want %q", h, err, root)
	}
	if got := os.TempDir(); got != root {
		t.Errorf("os.TempDir() = %q, want the root %q", got, root)
	}
	for _, k := range goVars {
		if got := os.Getenv(k); got != before[k] {
			t.Errorf("%s = %q, want %q from before", k, got, before[k])
		}
	}
	// A go command under the root reads the caller's go env file.
	if got := goVarNow(t, "GOENV"); got != before["GOENV"] {
		t.Errorf("go env GOENV under Setup = %q, want the caller's %q", got, before["GOENV"])
	}
	restore()
	if _, err := os.Stat(root); !os.IsNotExist(err) {
		t.Errorf("root survives restore: %v", err)
	}
	if v, ok := os.LookupEnv(EnvRoot); ok {
		t.Errorf("%s = %q after restore", EnvRoot, v)
	}
}

// sockPath is daemon.SocketPath's fallback for a daemon name.
func sockPath(name string) string {
	return filepath.Join(os.TempDir(), "maestro-d-"+name+".sock")
}

func TestSetup_TempDirIsShortAndPerProcess(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("no unix socket paths")
	}
	clearMarker(t)
	// A caller's temp directory as long as macOS's per-user one.
	long := filepath.Join(t.TempDir(), strings.Repeat("T", 40))
	if err := os.MkdirAll(long, 0o700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("TMPDIR", long)
	restore := mustSetup(t)
	root := os.Getenv(EnvRoot)
	if filepath.Dir(root) != shortTempBase {
		t.Errorf("root %q, want it in %q", root, shortTempBase)
	}
	if got := os.Getenv("TMPDIR"); got != root {
		t.Errorf("TMPDIR = %q, want %q", got, root)
	}
	if p := sockPath(strings.Repeat("n", 32)); len(p) >= 100 {
		t.Errorf("fallback socket path %q is %d bytes", p, len(p))
	}
	// A second Setup (another test process) gets its own directory.
	clearMarker(t)
	restore2 := mustSetup(t)
	if other := os.Getenv("TMPDIR"); other == root || sockPath("default") == filepath.Join(root, "maestro-d-default.sock") {
		t.Errorf("two Setups share TMPDIR %q", other)
	}
	restore2()
	restore()
	if got := os.Getenv("TMPDIR"); got != long {
		t.Errorf("TMPDIR after restore = %q, want %q", got, long)
	}
	if _, err := os.Stat(root); !os.IsNotExist(err) {
		t.Errorf("root survives restore: %v", err)
	}
}

func TestTempBase(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("Windows keeps its temp directory")
	}
	old := shortTempBase
	t.Cleanup(func() { shortTempBase = old })
	t.Setenv("TMPDIR", "/tmp")
	if got := tempBase(); got != "/tmp" {
		t.Errorf("a short temp directory: %q, want it kept", got)
	}
	long := filepath.Join(t.TempDir(), strings.Repeat("T", 40))
	t.Setenv("TMPDIR", long)
	shortTempBase = t.TempDir()
	if got := tempBase(); got != shortTempBase {
		t.Errorf("a long temp directory: %q, want %q", got, shortTempBase)
	}
	shortTempBase = filepath.Join(long, "missing")
	if got := tempBase(); got != long {
		t.Errorf("no short base: %q, want the caller's %q", got, long)
	}
}

// goVarNow is the go command's value for a variable before Setup.
func goVarNow(t *testing.T, name string) string {
	t.Helper()
	vals, err := goEnv([]string{name})
	if err != nil {
		t.Fatal(err)
	}
	return vals[name]
}

func TestSetup_UnsetsTargetsAndKeepsSwitches(t *testing.T) {
	clearMarker(t)
	sentinels := map[string]string{
		"HOME":                      "/sentinel/home",
		"USERPROFILE":               "/sentinel/profile",
		"XDG_CONFIG_HOME":           "/sentinel/config",
		"MAESTRO_D_HOME":            "/sentinel/md",
		"MAESTRO_D_HUB":             "https://sentinel-hub:7433",
		"MAESTRO_D_TOKEN":           "sentinel-token",
		"MAESTRO_D":                 "sentinel-daemon",
		"MAESTRO_DEVICE":            "sentinel-device",
		"MASON_DAEMON_HOME":         "/sentinel/mason",
		"MASON_URL":                 "https://sentinel-master",
		"MASOND_BIN":                "/sentinel/masond",
		"MAESTRO_D_REQUIRE_FFPROBE": "1",
		"MAESTRO_D_E2E_COVERDIR":    "/sentinel/cover",
		"MAESTRO_NO_SANDBOX":        "1",
		"MAESTRO_DISABLE_HIT_TEST":  "1",
		browserStartProbe:           "on",
		codeSignCloneRoot:           "/sentinel/X",
	}
	for k, v := range sentinels {
		t.Setenv(k, v)
	}
	restore := mustSetup(t)
	// U8: every hub a test starts holds off its start probe.
	if got := os.Getenv(browserStartProbe); got != "off" {
		t.Errorf("%s = %q, want off", browserStartProbe, got)
	}
	// No test's sweep reaches the caller's browsers' code-sign copies.
	if got, want := os.Getenv(codeSignCloneRoot), filepath.Join(os.Getenv(EnvRoot), "X"); got != want {
		t.Errorf("%s = %q, want %q", codeSignCloneRoot, got, want)
	}
	for _, k := range []string{"MAESTRO_D_HUB", "MAESTRO_D_TOKEN", "MAESTRO_D", "MAESTRO_DEVICE", "MASON_DAEMON_HOME", "MASON_URL", "MASOND_BIN", "MAESTRO_DISABLE_HIT_TEST"} {
		if v, ok := os.LookupEnv(k); ok {
			t.Errorf("%s = %q, want unset", k, v)
		}
	}
	for _, k := range []string{"MAESTRO_D_REQUIRE_FFPROBE", "MAESTRO_D_E2E_COVERDIR", "MAESTRO_NO_SANDBOX"} {
		if got := os.Getenv(k); got != sentinels[k] {
			t.Errorf("%s = %q, want kept %q", k, got, sentinels[k])
		}
	}
	if os.Getenv("MAESTRO_D_HOME") == sentinels["MAESTRO_D_HOME"] {
		t.Error("MAESTRO_D_HOME still the caller's")
	}
	restore()
	for k, v := range sentinels {
		if got := os.Getenv(k); got != v {
			t.Errorf("after restore %s = %q, want %q", k, got, v)
		}
	}
}

func TestSetup_MkdirTempError(t *testing.T) {
	clearMarker(t)
	noTempDir(t)
	home := os.Getenv("HOME")
	restore, err := Setup()
	if err == nil {
		restore()
		t.Fatal("Setup succeeded without a temp directory")
	}
	if os.Getenv("HOME") != home {
		t.Error("a failed Setup moved HOME")
	}
}

// Without a go command Setup still moves the homes, and pins nothing.
func TestSetup_GoEnvError(t *testing.T) {
	clearMarker(t)
	old := goEnv
	t.Cleanup(func() { goEnv = old })
	goEnv = func([]string) (map[string]string, error) { return nil, errors.New("no go") }
	for _, k := range goVars {
		t.Setenv(k, "")
		os.Unsetenv(k)
	}
	restore, err := Setup()
	if err != nil {
		t.Fatalf("Setup without go: %v", err)
	}
	defer restore()
	if root := os.Getenv(EnvRoot); root == "" || os.Getenv("HOME") != root {
		t.Errorf("HOME = %q, want the root %q", os.Getenv("HOME"), root)
	}
	for _, k := range goVars {
		if v, ok := os.LookupEnv(k); ok {
			t.Errorf("%s = %q, want it left unpinned", k, v)
		}
	}
}

func TestGoEnv_ReadsTheGoCommand(t *testing.T) {
	vals, err := goEnv([]string{"GOROOT"})
	if err != nil || vals["GOROOT"] == "" {
		t.Fatalf("goEnv = %v, %v", vals, err)
	}
	t.Setenv("PATH", t.TempDir())
	if _, err := goEnv([]string{"GOROOT"}); err == nil {
		t.Error("goEnv without go on PATH succeeded")
	}
	// A go that prints something other than JSON.
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "go"), []byte("#!/bin/sh\necho not-json\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", dir)
	if _, err := goEnv([]string{"GOROOT"}); err == nil {
		t.Error("goEnv accepted output that is not JSON")
	}
}

func TestSetup_LinksTheCallersAndroidDirectory(t *testing.T) {
	clearMarker(t)
	caller := fakeCaller(t)
	if err := os.MkdirAll(filepath.Join(caller, ".android"), 0o700); err != nil {
		t.Fatal(err)
	}
	key := filepath.Join(caller, ".android", "adbkey")
	if err := os.WriteFile(key, []byte("sentinel-key"), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("ANDROID_USER_HOME", "")
	os.Unsetenv("ANDROID_USER_HOME")
	restore := mustSetup(t)
	root := os.Getenv(EnvRoot)
	if got := os.Getenv("ANDROID_USER_HOME"); got != filepath.Join(caller, ".android") {
		t.Errorf("ANDROID_USER_HOME = %q", got)
	}
	if b, err := os.ReadFile(filepath.Join(root, ".android", "adbkey")); err != nil || string(b) != "sentinel-key" {
		t.Errorf("key through the link: %q, %v", b, err)
	}
	restore()
	if b, err := os.ReadFile(key); err != nil || string(b) != "sentinel-key" {
		t.Errorf("caller's key after restore: %q, %v", b, err)
	}
	if _, ok := os.LookupEnv("ANDROID_USER_HOME"); ok {
		t.Error("ANDROID_USER_HOME left set")
	}
}

func TestSetup_UsesTheCallersAndroidUserHome(t *testing.T) {
	clearMarker(t)
	android := t.TempDir()
	t.Setenv("ANDROID_USER_HOME", android)
	restore := mustSetup(t)
	defer restore()
	if target, err := os.Readlink(filepath.Join(os.Getenv(EnvRoot), ".android")); err != nil || target != android {
		t.Errorf("link -> %q, %v; want %q", target, err, android)
	}
}

func TestSetup_NoAndroidDirectoryNoLink(t *testing.T) {
	clearMarker(t)
	fakeCaller(t)
	t.Setenv("ANDROID_USER_HOME", "")
	os.Unsetenv("ANDROID_USER_HOME")
	restore := mustSetup(t)
	defer restore()
	if _, err := os.Lstat(filepath.Join(os.Getenv(EnvRoot), ".android")); !os.IsNotExist(err) {
		t.Errorf("a link with no caller directory: %v", err)
	}
}

func TestSetup_LinkErrorRestores(t *testing.T) {
	clearMarker(t)
	t.Setenv("ANDROID_USER_HOME", t.TempDir())
	t.Setenv("HOME", "/sentinel/home")
	t.Setenv("MAESTRO_D_HUB", "https://sentinel-hub:7433")
	old := symlink
	t.Cleanup(func() { symlink = old })
	var root string
	symlink = func(_, link string) error {
		root = filepath.Dir(link)
		return errors.New("no link")
	}
	if _, err := Setup(); err == nil || !strings.Contains(err.Error(), "no link") {
		t.Fatalf("err = %v", err)
	}
	if os.Getenv("HOME") != "/sentinel/home" || os.Getenv("MAESTRO_D_HUB") != "https://sentinel-hub:7433" {
		t.Error("a failed Setup left the environment changed")
	}
	if _, err := os.Stat(root); root == "" || !os.IsNotExist(err) {
		t.Errorf("root %q survives a failed Setup: %v", root, err)
	}
}

// TestNestedHelper is the child TestSetup_NestedProcessKeepsParentHome
// starts; it reports what it sees after its own Setup.
func TestNestedHelper(t *testing.T) {
	if os.Getenv("MAESTRO_D_TEST_X") == "" {
		t.Skip("helper process only")
	}
	restore := mustSetup(t)
	defer restore()
	os.Stdout.WriteString("HOME=" + os.Getenv("HOME") + "\n")
	os.Stdout.WriteString("MAESTRO_D_HOME=" + os.Getenv("MAESTRO_D_HOME") + "\n")
	os.Stdout.WriteString("MAESTRO_D_TEST_X=" + os.Getenv("MAESTRO_D_TEST_X") + "\n")
	os.Stdout.WriteString("TMPDIR=" + os.Getenv("TMPDIR") + "\n")
}

func TestSetup_NestedProcessKeepsParentHome(t *testing.T) {
	clearMarker(t)
	restore := mustSetup(t)
	defer restore()
	root := os.Getenv(EnvRoot)
	shared := filepath.Join(root, "shared")
	cmd := exec.Command(os.Args[0], "-test.run=^TestNestedHelper$", "-test.count=1", "-test.v")
	cmd.Env = append(os.Environ(), "MAESTRO_D_HOME="+shared, "MAESTRO_D_TEST_X=1")
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("helper: %v\n%s", err, out)
	}
	for _, want := range []string{"HOME=" + root + "\n", "MAESTRO_D_HOME=" + shared + "\n", "MAESTRO_D_TEST_X=1\n", "TMPDIR=" + root + "\n"} {
		if !bytes.Contains(out, []byte(want)) {
			t.Errorf("helper output lacks %q:\n%s", want, out)
		}
	}
	if _, err := os.Stat(root); err != nil {
		t.Errorf("root gone after the helper's restore: %v", err)
	}
}

func TestSetup_StaleMarkerIsIgnored(t *testing.T) {
	stale := filepath.Join(t.TempDir(), "gone")
	t.Setenv(EnvRoot, stale)
	restore := mustSetup(t)
	root := os.Getenv(EnvRoot)
	if root == stale || os.Getenv("HOME") != root {
		t.Errorf("Setup did not run under a stale marker: root %q HOME %q", root, os.Getenv("HOME"))
	}
	restore()
	if got := os.Getenv(EnvRoot); got != stale {
		t.Errorf("marker after restore = %q, want %q", got, stale)
	}
}

type fakeM struct {
	code int
	home string
}

func (f *fakeM) Run() int {
	f.home = os.Getenv("HOME")
	return f.code
}

func TestMain_RunsUnderSetupAndExitsWithTheCode(t *testing.T) {
	clearMarker(t)
	old := exit
	t.Cleanup(func() { exit = old })
	var got []int
	exit = func(code int) { got = append(got, code) }
	home := os.Getenv("HOME")
	m := &fakeM{code: 3}
	run(m)
	if m.home == home || m.home == "" {
		t.Errorf("tests ran with HOME %q, the caller's %q", m.home, home)
	}
	if len(got) != 1 || got[0] != 3 {
		t.Errorf("exit codes %v, want [3]", got)
	}
	if os.Getenv("HOME") != home {
		t.Error("HOME not restored after the run")
	}
	if _, err := os.Stat(m.home); !os.IsNotExist(err) {
		t.Errorf("root survives the run: %v", err)
	}

	got = nil
	noTempDir(t)
	m = &fakeM{}
	run(m)
	if len(got) != 1 || got[0] != 1 || m.home != "" {
		t.Errorf("a failed Setup: exit %v, ran %v", got, m.home != "")
	}
}

// TestSetup_AdbStartsWithCallerKey is E3's adb check: an adb server started
// under Setup loads the caller's key through the root's .android link. It
// starts a server, so it runs only when ENGINE_TESTHOME_ADB=1.
func TestSetup_AdbStartsWithCallerKey(t *testing.T) {
	if os.Getenv("ENGINE_TESTHOME_ADB") != "1" {
		t.Skip("set ENGINE_TESTHOME_ADB=1 to start an adb server")
	}
	if _, err := exec.LookPath("adb"); err != nil {
		t.Skip("adb not on PATH")
	}
	clearMarker(t)
	restore := mustSetup(t)
	defer restore()
	t.Logf("HOME=%s ANDROID_USER_HOME=%s", os.Getenv("HOME"), os.Getenv("ANDROID_USER_HOME"))
	for _, args := range [][]string{{"start-server"}, {"devices"}} {
		out, err := exec.Command("adb", args...).CombinedOutput()
		t.Logf("adb %s: %v\n%s", strings.Join(args, " "), err, out)
		if err != nil {
			t.Fatal(err)
		}
	}
}

func TestSetup_TurnsGoTelemetryOff(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("the config directory is %AppData%, which Setup does not move")
	}
	clearMarker(t)
	caller := goVarNow(t, "GOTELEMETRY")
	restore := mustSetup(t)
	root := os.Getenv(EnvRoot)
	cfg, err := os.UserConfigDir()
	if err != nil || !within(root, cfg) {
		t.Fatalf("config directory %q, %v; want it in the root %q", cfg, err, root)
	}
	// A go command under the root reads the mode, so it writes no counters
	// and starts no telemetry child that could outlive restore.
	if got := goVarNow(t, "GOTELEMETRY"); got != "off" {
		t.Errorf("GOTELEMETRY under Setup = %q, want off", got)
	}
	if _, err := os.Stat(filepath.Join(cfg, "go", "telemetry", "local")); !os.IsNotExist(err) {
		t.Errorf("the go command wrote counters under the root: %v", err)
	}
	restore()
	if _, err := os.Stat(root); !os.IsNotExist(err) {
		t.Errorf("root survives restore: %v", err)
	}
	if got := goVarNow(t, "GOTELEMETRY"); got != caller {
		t.Errorf("the caller's GOTELEMETRY = %q after restore, want %q", got, caller)
	}
}

func TestWithin(t *testing.T) {
	root := filepath.Join(string(filepath.Separator), "tmp", "engine-home-1")
	for path, want := range map[string]bool{
		root:                                   true,
		filepath.Join(root, ".config"):         true,
		filepath.Join(root, "..", "elsewhere"): false,
		filepath.Join(root+"0", ".config"):     false,
		"relative":                             false,
	} {
		if got := within(root, path); got != want {
			t.Errorf("within(%q, %q) = %v, want %v", root, path, got, want)
		}
	}
}

// callerWithCache points HOME and XDG_CACHE_HOME at a scratch caller (see
// fakeCaller) and returns the browsers cache WithBrowsers should link to.
func callerWithCache(t *testing.T) string {
	t.Helper()
	caller := fakeCaller(t)
	t.Setenv("XDG_CACHE_HOME", filepath.Join(caller, ".cache"))
	// No Android directory, so the only link Setup makes is the browsers one.
	t.Setenv("ANDROID_USER_HOME", "")
	os.Unsetenv("ANDROID_USER_HOME")
	cache, err := os.UserCacheDir()
	if err != nil {
		t.Fatal(err)
	}
	return filepath.Join(cache, browsersCache)
}

func TestSetup_WithBrowsersLinksTheTestCache(t *testing.T) {
	clearMarker(t)
	cache := callerWithCache(t)
	caller := os.Getenv("HOME")
	restore := mustSetup(t)
	if _, err := os.Lstat(filepath.Join(os.Getenv(EnvRoot), ".maestro-d")); !os.IsNotExist(err) {
		t.Errorf("a .maestro-d in the root without WithBrowsers: %v", err)
	}
	restore()

	clearMarker(t)
	restore, err := Setup(WithBrowsers())
	if err != nil {
		t.Fatal(err)
	}
	root := os.Getenv(EnvRoot)
	link := filepath.Join(os.Getenv("HOME"), ".maestro-d", "browsers")
	if target, err := os.Readlink(link); err != nil || target != cache {
		t.Errorf("%s -> %q, %v; want %q", link, target, err, cache)
	}
	if err := os.WriteFile(filepath.Join(link, "chromium"), []byte("kept"), 0o600); err != nil {
		t.Fatal(err)
	}
	restore()
	if _, err := os.Stat(root); !os.IsNotExist(err) {
		t.Errorf("root survives restore: %v", err)
	}
	if b, err := os.ReadFile(filepath.Join(cache, "chromium")); err != nil || string(b) != "kept" {
		t.Errorf("the cache after restore: %q, %v", b, err)
	}
	if _, err := os.Lstat(filepath.Join(caller, ".maestro-d")); !os.IsNotExist(err) {
		t.Errorf("the caller's .maestro-d was touched: %v", err)
	}
}

func TestSetup_WithBrowsersErrorRestores(t *testing.T) {
	clearMarker(t)
	cache := callerWithCache(t)
	// A file where the cache's parent directory should be.
	if err := os.MkdirAll(filepath.Dir(filepath.Dir(cache)), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Dir(cache), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	caller := os.Getenv("HOME")
	if _, err := Setup(WithBrowsers()); err == nil {
		t.Fatal("Setup made the browsers cache under a file")
	}
	if os.Getenv("HOME") != caller {
		t.Error("a failed Setup left HOME changed")
	}

	if err := os.Remove(filepath.Dir(cache)); err != nil {
		t.Fatal(err)
	}
	old := symlink
	t.Cleanup(func() { symlink = old })
	var root string
	symlink = func(_, link string) error {
		root = filepath.Dir(filepath.Dir(link))
		return errors.New("no link")
	}
	if _, err := Setup(WithBrowsers()); err == nil || !strings.Contains(err.Error(), "no link") {
		t.Fatalf("err = %v", err)
	}
	if _, err := os.Stat(root); root == "" || !os.IsNotExist(err) {
		t.Errorf("root %q survives a failed Setup: %v", root, err)
	}
}

func TestTelemetryModeOff_OnlyInTheRoot(t *testing.T) {
	root := t.TempDir()
	t.Setenv("HOME", root)
	t.Setenv("XDG_CONFIG_HOME", filepath.Join(root, ".config"))
	cfg, err := os.UserConfigDir()
	if err != nil {
		t.Fatal(err)
	}
	// A config directory outside the root (Windows' %AppData%) is left alone.
	if err := telemetryModeOff(t.TempDir()); err != nil {
		t.Errorf("outside the root: %v", err)
	}
	if _, err := os.Stat(filepath.Join(cfg, "go")); !os.IsNotExist(err) {
		t.Errorf("wrote outside the root: %v", err)
	}
	// A file where the go directory should be fails.
	if err := os.MkdirAll(cfg, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(cfg, "go"), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := telemetryModeOff(root); err == nil {
		t.Error("no error with a file in the way")
	}
}
