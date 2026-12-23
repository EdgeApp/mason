package core

// maestro-d: what a desktop browser command that timed out leaves behind.
// The browser driver (pkg/driver/browser/cdp) answers a command that does
// not return within its stall limit with a *StallError, and attaches
// StallEvidence to that result, and, in a headed browser, to a result whose
// own bounded wait ran out. The executor saves the evidence into the run's
// report (FlowRunner.saveStallEvidence) when its artifact policy keeps an
// after-capture; under one that keeps none it turns the capture off
// (StallEvidenceSwitch).

import (
	"context"
	"fmt"
	"time"
)

// StallError is a browser command that did not return within its stall
// limit (Elapsed), or one that could not run because an earlier command
// (Behind) is still stuck. Pending marks a read (a screenshot, the
// hierarchy) refused at once while a command is stuck.
type StallError struct {
	Step    string        // the command that stalled, or the read refused
	Elapsed time.Duration // how long it was waited for
	Behind  string        // the stuck command this one waited behind, if another
	Pending bool          // a read refused while Behind is stuck
	// Captured says what was captured, as the error's last clause ("the
	// screen and window state were captured").
	Captured string
	// Did is what the command had already done when it stalled ("the tab was
	// closed and … is current").
	Did string
}

func (e *StallError) Error() string {
	var msg string
	switch {
	case e.Pending:
		msg = fmt.Sprintf("browser is stalled on %s", e.Behind)
	case e.Behind != "" && e.Behind != e.Step:
		msg = fmt.Sprintf("browser command %s stalled for %s waiting behind %s", e.Step, roundStall(e.Elapsed), e.Behind)
	default:
		msg = fmt.Sprintf("browser command %s stalled for %s", e.Step, roundStall(e.Elapsed))
	}
	if e.Did != "" {
		msg += "; " + e.Did
	}
	if e.Captured != "" {
		msg += "; " + e.Captured
	}
	return msg
}

// roundStall rounds a stall's length to the second, or to the millisecond
// below one.
func roundStall(d time.Duration) time.Duration {
	if d < time.Second {
		return d.Round(time.Millisecond)
	}
	return d.Round(time.Second)
}

// Window states of a desktop browser at a stall (BrowserWindowState.State).
const (
	WindowVisible   = "visible"   // on screen, nothing of another app in front of it
	WindowCovered   = "covered"   // another app's windows overlap it (CoveredBy)
	WindowMinimized = "minimized" // minimized to the Dock
	WindowHidden    = "hidden"    // not on screen and not minimized: another Space, the app hidden, a locked screen
	WindowHeadless  = "headless"  // the browser has no window
)

// WindowBounds is a window's frame in screen points from the top-left of
// the main display.
type WindowBounds struct {
	X      int `json:"x"`
	Y      int `json:"y"`
	Width  int `json:"width"`
	Height int `json:"height"`
}

// BrowserWindowState is the state of the browser's window at a stall.
type BrowserWindowState struct {
	State           string        `json:"state"`
	CDPState        string        `json:"cdpState,omitempty"` // Browser.getWindowForTarget's windowState
	WindowID        int           `json:"windowId,omitempty"`
	Bounds          *WindowBounds `json:"bounds,omitempty"`
	CoveredBy       []string      `json:"coveredBy,omitempty"`       // owners of the windows in front of it
	CoveredFraction float64       `json:"coveredFraction,omitempty"` // the covered share of its area, 0..1
	// ScreenRecording is "granted" or "denied" (macOS's Screen Recording
	// for the capturing process), "" where it is not known. Denied, the
	// whole-screen capture shows only the wallpaper and the menu bar.
	ScreenRecording string `json:"screenRecording,omitempty"`
	ScreenLocked    bool   `json:"screenLocked,omitempty"` // the session's screen is locked
	Displays        int    `json:"displays,omitempty"`     // active displays (0 while they sleep)
	Note            string `json:"note,omitempty"`         // what the capture could not tell, in words
}

// StallEvidence is what a timed-out browser command captured: one PNG of
// the whole screen per display, and the browser window's state. Err is
// what the capture could not get; the rest is what it did. Stalled marks a
// command left stuck, whose page must not be read: the executor then skips
// its after-screenshot and hierarchy. A command whose own wait ran out
// returned, so its page is free and keeps its after-capture.
type StallEvidence struct {
	Screens [][]byte           `json:"-"`
	Window  BrowserWindowState `json:"window"`
	Err     string             `json:"error,omitempty"`
	Stalled bool               `json:"-"`
}

// StallCapturer is a driver that can capture the screen and its window's
// state without going through a page that may be stuck (the browser).
type StallCapturer interface {
	CaptureStall(ctx context.Context) (*StallEvidence, error)
}

// StallEvidenceSwitch is a driver that captures StallEvidence only while
// the executor will keep it: the executor turns the capture off under an
// artifact policy that saves no after-capture (ArtifactNever), so a
// timed-out command takes no desktop screenshots that would be thrown
// away. SetStallEvidence answers the setting it replaced; a driver starts
// with the capture on.
type StallEvidenceSwitch interface {
	SetStallEvidence(keep bool) (previous bool)
}
