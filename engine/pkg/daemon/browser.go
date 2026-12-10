package daemon

// browser.go: Mason's browser devices, as the daemon sees them. A hub's
// engine probes a real Chrome for gpu, videoDecode and hevc (the cdp
// driver's Probe) and keeps the result in its browser pool (pkg/browsers),
// which Deps.Browsers holds. A plain daemon has none.

import (
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/netshape"
)

// BrowserProbe is the last probe's result, as GET /v1/host/browsers
// answers it: the cdp driver's ProbeResult, field for field. State is ok,
// noBrowser, failed, or checking while a probe runs (beside the last
// result's capabilities).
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
