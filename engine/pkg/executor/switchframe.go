package executor

// maestro-d: switchFrame, for a driver whose steps can work in a frame of
// the page (core.FrameSwitcher: the browser), and the hierarchy of the whole
// page while one is selected. Any other driver answers UNSUPPORTED.

import (
	"errors"
	"fmt"

	"github.com/devicelab-dev/maestro-runner/pkg/core"
	"github.com/devicelab-dev/maestro-runner/pkg/flow"
)

func (fr *FlowRunner) executeSwitchFrameStep(step *flow.SwitchFrameStep) *core.CommandResult {
	h, ok := core.Unwrap(fr.driver).(core.FrameSwitcher)
	if !ok {
		return unsupportedResult(fmt.Sprintf("switchFrame: the %s driver has no frames; only the browser does", driverPlatform(fr.driver)))
	}
	if err := flow.ValidateSwitchFrame(step); err != nil {
		return errorResult(&UsageError{Err: err})
	}
	return h.SwitchFrame(step)
}

// expandSwitchFrame expands every field that can name a frame.
func (se *ScriptEngine) expandSwitchFrame(s *flow.SwitchFrameStep) {
	s.URL = se.ExpandVariables(s.URL)
	s.Selector = *se.expandSelector(&s.Selector)
	for _, f := range []*string{&s.Selector.TestID, &s.Selector.Name, &s.Selector.Title} {
		*f = se.ExpandVariables(*f)
	}
}

// pageHierarchy is the hierarchy a tap is judged by: the whole page's where
// the driver tells it from the selected frame's, since a tap in a frame can
// change the page around it or remove the frame.
func (fr *FlowRunner) pageHierarchy() ([]byte, error) {
	if h, ok := core.Unwrap(fr.driver).(core.PageHierarchy); ok {
		return h.PageHierarchy()
	}
	return fr.driver.Hierarchy()
}

// failureHierarchy is the hierarchy kept with a failed step: the driver's,
// or the page's when the selected frame is gone.
func (fr *FlowRunner) failureHierarchy() ([]byte, error) {
	data, err := fr.driver.Hierarchy()
	if errors.Is(err, core.ErrFrameGone) {
		return fr.pageHierarchy()
	}
	return data, err
}
