package core

// maestro-d: the frames of a page, which only the browser has. The executor
// asks for these interfaces; a driver without FrameSwitcher answers
// UNSUPPORTED to switchFrame.

import (
	"errors"

	"github.com/devicelab-dev/maestro-runner/pkg/flow"
)

// ErrFrameGone is the failure of a step, or of Hierarchy, in a selected
// frame that the page has removed.
var ErrFrameGone = errors.New("the page removed it")

// FrameSwitcher is a driver whose later steps can work in one frame of the
// page.
type FrameSwitcher interface {
	SwitchFrame(step *flow.SwitchFrameStep) *CommandResult
}

// PageHierarchy is a driver that can read the page around the selected frame
// together with the frame: its Hierarchy is the frame's alone. The answer
// leaves out a frame that is gone, and equals Hierarchy's when none is
// selected.
type PageHierarchy interface {
	PageHierarchy() ([]byte, error)
}
