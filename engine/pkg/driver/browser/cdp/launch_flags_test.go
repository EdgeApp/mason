package cdp

import (
	"context"
	"fmt"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/go-rod/rod/lib/launcher"

	"github.com/go-rod/rod/lib/launcher/flags"
)

func TestBaseLauncherKeepsCoveredAndBackgroundPagesRunning(t *testing.T) {
	for _, headless := range []bool{true, false} {
		l := baseLauncher(headless)
		for _, name := range []string{
			"disable-background-timer-throttling",
			"disable-backgrounding-occluded-windows",
			"disable-renderer-backgrounding",
		} {
			if !l.Has(flags.Flag(name)) {
				t.Errorf("headless=%v: launcher lacks --%s", headless, name)
			}
		}
	}
}

// disabledFeatures is the launcher's --disable-features value.
func disabledFeatures(l *launcher.Launcher) string {
	values, _ := l.GetFlags("disable-features")
	return strings.Join(values, ",")
}

// withNoClone is the --disable-features value a launch has on this system:
// features, and on macOS the code-sign copy's feature after them.
func withNoClone(features string) string {
	if runtime.GOOS == "darwin" {
		return features + ",MacAppCodeSignClone"
	}
	return features
}

// On macOS every launch turns the code-sign copy off and keeps go-rod's own
// disabled features; elsewhere the flag is go-rod's.
func TestBaseLauncherMakesNoCodeSignClone(t *testing.T) {
	for _, headless := range []bool{true, false} {
		if got, want := disabledFeatures(baseLauncher(headless)), withNoClone("site-per-process,TranslateUI"); got != want {
			t.Errorf("headless=%v: --disable-features = %q, want %q", headless, got, want)
		}
	}
	probe := probeLauncher("/bin/chrome", nil, t.TempDir())
	if got, want := disabledFeatures(probe), withNoClone("site-per-process,TranslateUI"); got != want {
		t.Errorf("the probe's --disable-features = %q, want %q", got, want)
	}
}

// Every launch, the probe's too, has the flag that lets a process that crashes
// end at once; TestCrashedPageWritesNoSignalTrace sees it work.
func TestBaseLauncherWritesNoCrashTrace(t *testing.T) {
	for name, l := range map[string]*launcher.Launcher{
		"headless":  baseLauncher(true),
		"headed":    baseLauncher(false),
		"the probe": probeLauncher("/bin/chrome", nil, t.TempDir()),
	} {
		if !l.Has(noCrashTrace) {
			t.Errorf("%s: launcher lacks --%s", name, noCrashTrace)
		}
	}
}

// U5: the GPU modes' flags. GPUDefault adds none, so every attach that
// names no mode launches as before.
func TestBrowserLauncherGPUFlags(t *testing.T) {
	gpuFlags := []string{"disable-gpu", "enable-gpu", "ignore-gpu-blocklist", "use-angle", "use-gl"}
	base := browserLauncher(Config{Headless: true}, "/bin/chrome")
	for _, name := range gpuFlags {
		if base.Has(flags.Flag(name)) {
			t.Errorf("GPUDefault adds --%s", name)
		}
	}
	if got := features(base); got != "NetworkService,NetworkServiceInProcess" {
		t.Errorf("GPUDefault enable-features = %q", got)
	}

	off := browserLauncher(Config{Headless: true, GPU: GPUOff}, "/bin/chrome")
	if !off.Has("disable-gpu") || off.Has("enable-gpu") {
		t.Errorf("GPUOff flags: %v", off.FormatArgs())
	}

	on := browserLauncher(Config{Headless: true, GPU: GPUOn, GPUBackend: []string{"--use-angle=metal"}}, "/bin/chrome")
	if !on.Has("enable-gpu") || !on.Has("ignore-gpu-blocklist") || on.Get("use-angle") != "metal" || on.Has("disable-gpu") {
		t.Errorf("GPUOn flags: %v", on.FormatArgs())
	}

	// The Vulkan variant appends its feature: go-rod's defaults survive.
	vulkan := browserLauncher(Config{Headless: true, GPU: GPUOn, GPUBackend: linuxGPUBackends[0]}, "/bin/chrome")
	if vulkan.Get("use-angle") != "vulkan" || features(vulkan) != "NetworkService,NetworkServiceInProcess,Vulkan" {
		t.Errorf("Vulkan variant: use-angle %q, enable-features %q", vulkan.Get("use-angle"), features(vulkan))
	}
	egl := browserLauncher(Config{Headless: true, GPU: GPUOn, GPUBackend: []string{"--use-gl=egl", "--", "--enable-unsafe-webgpu"}}, "/bin/chrome")
	if egl.Get("use-gl") != "egl" || !egl.Has("enable-unsafe-webgpu") || egl.Has("use-angle") && runtime.GOOS != "darwin" {
		t.Errorf("EGL variant: %v", egl.FormatArgs())
	}

	// With no backend, a Mac takes Metal and other systems add none.
	bare := browserLauncher(Config{Headless: true, GPU: GPUOn}, "/bin/chrome")
	if want := runtime.GOOS == "darwin"; (bare.Get("use-angle") == "metal") != want {
		t.Errorf("GPUOn without a backend on %s: %v", runtime.GOOS, bare.FormatArgs())
	}
}

// features is the launcher's --enable-features value.
func features(l *launcher.Launcher) string {
	values, _ := l.GetFlags("enable-features")
	return strings.Join(values, ",")
}

func TestGPUModeAndBackends(t *testing.T) {
	for mode, want := range map[GPUMode]string{GPUDefault: "default", GPUOff: "off", GPUOn: "on"} {
		if mode.String() != want {
			t.Errorf("%d.String() = %q, want %q", mode, mode.String(), want)
		}
	}
	if b := gpuBackends("darwin"); len(b) != 1 || b[0][0] != "--use-angle=metal" {
		t.Errorf("darwin backends %v", b)
	}
	if b := gpuBackends("linux"); len(b) != 2 || b[0][0] != "--use-angle=vulkan" || b[1][0] != "--use-gl=egl" {
		t.Errorf("linux backends %v", b)
	}
	if b := gpuBackends("windows"); len(b) != 1 || b[0] != nil {
		t.Errorf("windows backends %v", b)
	}
}

// A web-only browser keeps Chrome's site isolation: go-rod's
// --disable-site-isolation-trials goes, and site-per-process leaves
// --disable-features while its other values stay. A browser that is not
// web-only launches with go-rod's defaults, as before.
func TestBrowserLauncherWebOnlySiteIsolation(t *testing.T) {
	web := browserLauncher(Config{Headless: true, WebOnly: true}, "/bin/chrome")
	if web.Has("disable-site-isolation-trials") {
		t.Errorf("web-only launch keeps --disable-site-isolation-trials: %v", web.FormatArgs())
	}
	if got, want := disabledFeatures(web), withNoClone("TranslateUI"); got != want {
		t.Errorf("web-only --disable-features = %q, want %q", got, want)
	}
	for _, arg := range web.FormatArgs() {
		if strings.Contains(arg, "site-per-process") || strings.Contains(arg, "site-isolation") {
			t.Errorf("web-only launch argument %q", arg)
		}
	}
	local := browserLauncher(Config{Headless: true}, "/bin/chrome")
	if !local.Has("disable-site-isolation-trials") {
		t.Errorf("a local launch lost go-rod's defaults: %v", local.FormatArgs())
	}
	// Only site-per-process goes, from any spelling of the list.
	l := withSiteIsolation(baseLauncher(true).Set("disable-features", "site-per-process,TranslateUI", "Other"))
	if got, _ := l.GetFlags("disable-features"); strings.Join(got, ",") != "TranslateUI,Other" {
		t.Errorf("--disable-features = %v", got)
	}
	if l := withSiteIsolation(baseLauncher(true).Set("disable-features", "site-per-process")); l.Has("disable-features") {
		t.Errorf("an empty --disable-features stays: %v", l.FormatArgs())
	}
}

// sec-injection.1: a web-only browser's launcher has go-rod's leakless
// guard off; it starts through the CDP pipe, never through that guard.
func TestWebOnlyLaunchesWithoutLeakless(t *testing.T) {
	if l := browserLauncher(Config{Headless: true, WebOnly: true}, "/bin/chrome"); l.Has(flags.Leakless) {
		t.Errorf("a web-only launcher runs leakless: %v", l.Flags)
	}
}

// sec-secrets.1: a web-only browser, started through the CDP pipe, gets
// the allowlisted environment the probe's gets; a local launch keeps
// inheriting the engine's.
func TestWebOnlyBrowserEnvIsAllowlisted(t *testing.T) {
	setEnvSentinels(t)
	useFakeJobs(t)
	bin := ""
	for _, inJob := range []bool{false, true} {
		var dump string
		bin, dump = envDumpingBrowser(t)
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		l := browserLauncher(Config{Headless: true, WebOnly: true, UserDataDir: t.TempDir()}, bin)
		if _, err := startPipeBrowser(ctx, l, inJob); err == nil {
			t.Fatal("a browser that exited started")
		}
		wantAllowlistedEnv(t, fmt.Sprintf("a web-only browser (in a job: %v)", inJob), dump)
	}
	if l := browserLauncher(Config{Headless: true}, bin); l.Has(flags.Env) {
		t.Errorf("a local launch's environment is cut: %v", l.Flags)
	}
}
