package executor

// maestro-d: a browser command that timed out carries core.StallEvidence
// (pkg/driver/browser/cdp/stall.go). When the artifact policy keeps an
// after-capture (on failure, or always; never under ArtifactNever, as the
// screens show the whole desktop) it is saved into the report:
// cmd-NNN-stall-screen[-K].png, one per display, and
// cmd-NNN-stall-window.json, the window's state. A stall's evidence
// (Stalled) replaces the after-screenshot and hierarchy, which would go
// through the stuck page; a run-out wait's sits beside them. Under
// ArtifactNever the driver captures none (core.StallEvidenceSwitch).

import (
	"encoding/json"
	"fmt"

	"github.com/devicelab-dev/maestro-runner/pkg/core"
	"github.com/devicelab-dev/maestro-runner/pkg/logger"
	"github.com/devicelab-dev/maestro-runner/pkg/report"
)

// stallWindowFile is the stall window JSON: the window's state, and what
// the capture could not get.
type stallWindowFile struct {
	core.BrowserWindowState
	Error string `json:"error,omitempty"`
}

// stalled reports whether r is a command left stuck, whose page must not be
// read for the after-capture.
func stalled(r *core.CommandResult) bool {
	return r.Evidence != nil && r.Evidence.Stalled
}

// saveStallEvidence writes ev into the flow's assets and sets their paths
// on artifacts.
func (fr *FlowRunner) saveStallEvidence(idx int, ev *core.StallEvidence, artifacts *report.CommandArtifacts) {
	for k, png := range ev.Screens {
		name := "stall-screen.png"
		if k > 0 {
			name = fmt.Sprintf("stall-screen-%d.png", k+1)
		}
		path, err := fr.flowWriter.SaveNamedScreenshot(idx, name, png)
		if err != nil {
			logger.Warn("save the stall's screen: %v", err)
			continue
		}
		artifacts.StallScreens = append(artifacts.StallScreens, path)
	}
	data, err := json.MarshalIndent(stallWindowFile{ev.Window, ev.Err}, "", "  ")
	if err == nil {
		var path string
		if path, err = fr.flowWriter.SaveNamedFile(idx, "stall-window.json", append(data, '\n')); err == nil {
			artifacts.StallWindow = path
		}
	}
	if err != nil {
		logger.Warn("save the stall's window state: %v", err)
	}
}

// keepStallEvidence turns d's stall capture on unless mode keeps no
// after-capture (a timed-out command fails, so every other mode keeps its
// evidence), and answers the function that restores the setting it
// replaced.
func keepStallEvidence(d core.Driver, mode ArtifactMode) (restore func()) {
	sw, ok := core.Unwrap(d).(core.StallEvidenceSwitch)
	if !ok {
		return func() {}
	}
	previous := sw.SetStallEvidence(mode != ArtifactNever)
	return func() { sw.SetStallEvidence(previous) }
}
