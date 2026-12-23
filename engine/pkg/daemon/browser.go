package daemon

// browser.go: Mason's browser devices, as the daemon sees them. A hub's
// engine probes a real Chrome for gpu, videoDecode and hevc (the cdp
// driver's Probe) and keeps the result in its browser pool (pkg/browsers),
// which Deps.Browsers holds. A plain daemon has none.

import (
	"slices"
	"strings"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/netshape"
)

// BrowserKind is a browser device's kind, and BrowserIDPrefix the prefix of
// every browser device's id: browser-generic-N, browser-gpu-N,
// browser-video-N, browser-hevc-N, platform web.
const (
	BrowserKind     = "browser"
	BrowserIDPrefix = "browser-"
)

// IsBrowser reports whether d is one of a hub's browser devices.
func IsBrowser(d DeviceInfo) bool { return strings.EqualFold(d.Kind, BrowserKind) }

// IsBrowserID reports whether id has the prefix every browser device's id
// has. Only the pool knows whether such an id is a browser it offers.
func IsBrowserID(id string) bool { return strings.HasPrefix(id, BrowserIDPrefix) }

// BrowserAttach is what a hub applies to an attach to one of its browser
// devices, whatever the caller sent: the probed browser, headless, the
// set's GPU mode ("off" for Generic, else "on" with the probe's backend)
// and the lease's own profile directory.
type BrowserAttach struct {
	Binary      string
	GPU         string
	GPUBackend  []string
	UserDataDir string
	// WebOnly limits the browser's navigation to http, https and
	// about:blank: set for a remote caller, whose flows must not read the
	// host's files (file:) or Chrome's own pages (chrome:).
	WebOnly bool
}

// Apply overlays a on cfg: platform web, the cdp driver, and the extras
// attachToRunConfig reads. cfg's Extra map is copied, never written.
func (a BrowserAttach) Apply(cfg AttachConfig) AttachConfig {
	extra := make(map[string]any, len(cfg.Extra)+5)
	for k, v := range cfg.Extra {
		extra[k] = v
	}
	extra["browser"] = a.Binary
	extra["headed"] = false
	extra["gpu"] = a.GPU
	backend := make([]any, 0, len(a.GPUBackend))
	for _, f := range a.GPUBackend {
		backend = append(backend, f)
	}
	extra["gpuBackend"] = backend
	extra["userDataDir"] = a.UserDataDir
	if a.WebOnly {
		extra["webOnly"] = true
	}
	cfg.Extra = extra
	cfg.Platform = "web"
	cfg.Driver = "cdp"
	return cfg
}

// BrowserProbe is the last probe's result, as GET /v1/host/browsers
// answers it: the cdp driver's ProbeResult, field for field. State is ok,
// noBrowser, failed, or checking while a probe runs (beside the last
// result's capabilities). Inconclusive marks a probe that timed out before
// it confirmed the GPU; the pool answers one only when it has no earlier
// probe that found a browser.
type BrowserProbe struct {
	State       string    `json:"state"`
	Source      string    `json:"source,omitempty"`
	Browser     string    `json:"browser,omitempty"`
	Binary      string    `json:"binary,omitempty"`
	GPUBackend  []string  `json:"gpuBackend,omitempty"`
	Renderer    string    `json:"renderer,omitempty"`
	GPU         bool      `json:"gpu"`
	VideoDecode bool      `json:"videoDecode"`
	HEVC        bool      `json:"hevc"`
	Fingerprint string    `json:"fingerprint,omitempty"`
	CheckedAt   time.Time `json:"checkedAt,omitzero"`
	Error       string    `json:"error,omitempty"`

	Inconclusive bool `json:"inconclusive,omitempty"`
}

// BrowsersState is the pool's state: the probe (nil before the first one,
// while none runs), the capability sets it supports, config.json's counts,
// and the number of browsers offered (the counts of the supported sets).
type BrowsersState struct {
	Probe     *BrowserProbe     `json:"probe"`
	Supported []string          `json:"supported"`
	Counts    netshape.Browsers `json:"counts"`
	Offered   int               `json:"offered"`
}

// BrowserPool is a hub's browser pool. State answers at once, whether or
// not a probe runs; Check starts a probe unless one runs and answers the
// state; Observe starts one when a lease saw another browser version or
// GPU driver than the last probe's fingerprint.
type BrowserPool interface {
	State() BrowsersState
	Check() BrowsersState
	Observe(fingerprint string)
}

// HubReady is a Hub that does work once the daemon serves: Run calls Ready
// after it has printed READY.
type HubReady interface {
	Ready()
}

// BrowserFeatures are the features a browser device may offer, in the
// order its sets add them: select.features and --feature name these.
var BrowserFeatures = []string{"gpu", "videoDecode", "hevc"}

// CheckFeatures refuses a feature name no browser offers (a typo such as
// "videodecode" or "HEVC") with USAGE naming field and the valid names,
// instead of a bare DEVICE_NOT_FOUND on a mesh full of browsers.
func CheckFeatures(field string, features []string) *Error {
	for _, f := range features {
		if !slices.Contains(BrowserFeatures, f) {
			return Errorf(CodeUsage, "%s: unknown feature %q; a browser offers gpu, videoDecode and hevc", field, f).WithDetails("field", field)
		}
	}
	return nil
}
