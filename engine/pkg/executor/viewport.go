package executor

// maestro-d: setViewport, which only a browser has.

import (
	"fmt"
	"strings"

	"github.com/devicelab-dev/maestro-runner/pkg/core"
	"github.com/devicelab-dev/maestro-runner/pkg/flow"
)

// executeSetViewportStep hands setViewport to a browser's driver.
func (fr *FlowRunner) executeSetViewportStep(step *flow.SetViewportStep) *core.CommandResult {
	if platform := strings.ToLower(driverPlatform(fr.driver)); platform != "web" {
		return unsupportedResult(fmt.Sprintf("setViewport: only a browser's viewport can be set, this device is %s", platform))
	}
	return fr.driver.Execute(step)
}
