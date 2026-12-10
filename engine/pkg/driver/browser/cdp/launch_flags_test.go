package cdp

import (
	"runtime"
	"strings"
	"testing"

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
