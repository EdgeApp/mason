package cdp

// gpu.go (maestro-d): the GPU mode a browser launches with. A browser
// device of Mason's Generic set starts with the GPU off; the GPU sets start
// with it on and the backend the probe confirmed (probe.go). Headless
// Chrome otherwise renders with SwiftShader, in software.

import (
	"runtime"
	"strings"

	"github.com/go-rod/rod/lib/launcher"
	"github.com/go-rod/rod/lib/launcher/flags"
)

// GPUMode is how browserLauncher sets up the GPU.
type GPUMode int

const (
	// GPUDefault adds no GPU flag: the browser decides, as every attach
	// that names no GPU mode always has.
	GPUDefault GPUMode = iota
	// GPUOff adds --disable-gpu.
	GPUOff
	// GPUOn adds --enable-gpu --ignore-gpu-blocklist and the backend:
	// Config.GPUBackend, else the platform's (Metal on macOS).
	GPUOn
)

// String is the mode as the attach's extra.gpu spells it.
func (m GPUMode) String() string {
	switch m {
	case GPUOff:
		return "off"
	case GPUOn:
		return "on"
	}
	return "default"
}

// macGPUBackend is the backend of every Mac: ANGLE over Metal.
var macGPUBackend = []string{"--use-angle=metal"}

// linuxGPUBackends are the backends the probe tries on Linux, in order:
// ANGLE over Vulkan, then EGL.
var linuxGPUBackends = [][]string{
	{"--use-angle=vulkan", "--enable-features=Vulkan"},
	{"--use-gl=egl"},
}

// gpuBackends are the backends the probe tries on goos, in order. Elsewhere
// there is one try, with no backend flag.
func gpuBackends(goos string) [][]string {
	switch goos {
	case "darwin":
		return [][]string{macGPUBackend}
	case "linux":
		return linuxGPUBackends
	}
	return [][]string{nil}
}

// applyGPU adds cfg's GPU flags to l. A backend entry --enable-features=F
// is appended to the launcher's enable-features, which go-rod already sets
// (NetworkService, NetworkServiceInProcess) and Set would replace; every
// other entry is set.
func applyGPU(l *launcher.Launcher, cfg Config) *launcher.Launcher {
	switch cfg.GPU {
	case GPUOff:
		return l.Set("disable-gpu")
	case GPUOn:
	default:
		return l
	}
	l = l.Set("enable-gpu").Set("ignore-gpu-blocklist")
	backend := cfg.GPUBackend
	if len(backend) == 0 && runtime.GOOS == "darwin" {
		backend = macGPUBackend
	}
	for _, entry := range backend {
		name, value, hasValue := strings.Cut(strings.TrimLeft(entry, "-"), "=")
		if name == "" {
			continue
		}
		switch {
		case name == "enable-features" && hasValue:
			l = l.Append(flags.Flag(name), strings.Split(value, ",")...)
		case hasValue:
			l = l.Set(flags.Flag(name), value)
		default:
			l = l.Set(flags.Flag(name))
		}
	}
	return l
}
