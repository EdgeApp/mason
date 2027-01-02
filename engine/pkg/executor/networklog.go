package executor

// maestro-d: the network log's steps, for a driver that records
// its network traffic (core.NetworkLogger: the browser). Anything else
// answers UNSUPPORTED.

import (
	"encoding/json"
	"fmt"
	"maps"
	"slices"
	"strings"

	"github.com/devicelab-dev/maestro-runner/pkg/core"
	"github.com/devicelab-dev/maestro-runner/pkg/flow"
)

func (fr *FlowRunner) executeNetworkLogStep(step flow.Step) *core.CommandResult {
	h, ok := core.Unwrap(fr.driver).(core.NetworkLogger)
	if !ok {
		return unsupportedResult(fmt.Sprintf("%s: the %s driver has no network log; only the browser does", step.Type(), driverPlatform(fr.driver)))
	}
	switch s := step.(type) {
	case *flow.GetNetworkLogStep:
		if err := flow.ValidateGetNetworkLog(s, true); err != nil {
			return errorResult(&UsageError{Err: err})
		}
		res := h.GetNetworkLog(s, fr.networkDataLeft())
		if data, ok := res.Data.(*core.NetworkLogResult); ok && res.Success {
			fr.tookNetworkData(data.Size())
			fr.setNetworkOutput(s.Output, data)
		}
		return res
	case *flow.WaitForResponseStep:
		if err := flow.ValidateWaitForResponse(s, true); err != nil {
			return errorResult(&UsageError{Err: err})
		}
		if s.Body && !h.KeepsNetworkBodies() {
			return errorResult(&UsageError{Err: fmt.Errorf("waitForResponse with body: true needs a session that keeps response bodies: attach with extra.networkLog {bodies: true}")})
		}
		res := h.WaitForResponse(s, fr.networkDataLeft())
		if data, ok := res.Data.(*core.NetworkResponseResult); ok && res.Success {
			fr.tookNetworkData(data.Size())
			fr.setNetworkOutput(s.Output, data)
		}
		return res
	case *flow.WaitForNetworkIdleStep:
		if err := flow.ValidateWaitForNetworkIdle(s); err != nil {
			return errorResult(&UsageError{Err: err})
		}
		res := h.WaitForNetworkIdle(s)
		if res.Success {
			fr.setNetworkOutput(s.Output, res.Data)
		}
		return res
	case *flow.ClearNetworkLogStep:
		return h.ClearNetworkLog(s)
	}
	return unsupportedResult(fmt.Sprintf("%s is not a network log step", step.Describe()))
}

// executeNetworkHoldStep runs the steps that hold requests, for a driver that
// can (core.NetworkHolder: the browser).
func (fr *FlowRunner) executeNetworkHoldStep(step flow.Step) *core.CommandResult {
	h, ok := core.Unwrap(fr.driver).(core.NetworkHolder)
	if !ok {
		return unsupportedResult(fmt.Sprintf("%s: the %s driver cannot hold requests; only the browser can", step.Type(), driverPlatform(fr.driver)))
	}
	switch s := step.(type) {
	case *flow.HoldNetworkStep:
		if err := flow.ValidateHoldNetwork(s, true); err != nil {
			return errorResult(&UsageError{Err: err})
		}
		return h.HoldNetwork(s)
	case *flow.WaitForHeldRequestStep:
		if err := flow.ValidateWaitForHeldRequest(s); err != nil {
			return errorResult(&UsageError{Err: err})
		}
		res := h.WaitForHeldRequest(s, fr.networkDataLeft())
		if data, ok := res.Data.(*core.HeldRequest); ok && res.Success {
			fr.tookNetworkData(data.Size())
			fr.setNetworkOutput(s.Output, data)
		}
		return res
	case *flow.ReleaseNetworkStep:
		if err := flow.ValidateReleaseNetwork(s, true); err != nil {
			return errorResult(&UsageError{Err: err})
		}
		return h.ReleaseNetwork(s)
	}
	return unsupportedResult(fmt.Sprintf("%s holds no request", step.Describe()))
}

// expandedNetworkStep is a copy of a nested network step with its variables
// expanded. A loop runs the same step again, and its since must then read
// that pass's mark, so the step itself keeps its ${...}.
func (se *ScriptEngine) expandedNetworkStep(step flow.Step) flow.Step {
	switch s := step.(type) {
	case *flow.GetNetworkLogStep:
		c := *s
		c.Types = slices.Clone(s.Types)
		step = &c
	case *flow.WaitForRequestStep:
		c := *s
		step = &c
	case *flow.WaitForResponseStep:
		c := *s
		step = &c
	case *flow.WaitForNetworkIdleStep:
		c := *s
		c.Ignore = slices.Clone(s.Ignore)
		step = &c
	case *flow.HoldNetworkStep:
		c := *s
		step = &c
	case *flow.WaitForHeldRequestStep:
		c := *s
		step = &c
	case *flow.ReleaseNetworkStep:
		c := *s
		if s.Response != nil {
			r := *s.Response
			r.Headers = maps.Clone(r.Headers)
			c.Response = &r
		}
		step = &c
	}
	se.ExpandStep(step)
	return step
}

// expandChecked expands a field that means something else when it is empty:
// all of the log for since, the default for outcome. One that was written but
// expands to nothing stays as written, and the step's check refuses it.
func (se *ScriptEngine) expandChecked(written string) string {
	if v := se.ExpandVariables(written); strings.TrimSpace(v) != "" {
		return v
	}
	return written
}

// expandFilter expands a url, method or ignore pattern, whose rest matches
// more than was meant, often everything, when a variable or expression in it
// gives nothing or only asterisks. Such a pattern becomes a blank, which the
// step's check refuses: unlike since, a url may hold a "$" of its own, so the
// check could not tell a variable's name from a pattern.
func (se *ScriptEngine) expandFilter(written string) string {
	empty := false
	v := se.expandVariablesSeen(written, func(value string) {
		if strings.TrimSpace(strings.ReplaceAll(value, "*", "")) == "" {
			empty = true
		}
	})
	if empty {
		return " "
	}
	return v
}

// executeWaitForRequest checks since, now that its variables are expanded, and
// stores the request's body in output. With since the body is the network
// log's, so runShell's command does not see it, as with the log's own steps;
// without, the variable is as it was before the log.
func (fr *FlowRunner) executeWaitForRequest(s *flow.WaitForRequestStep) *core.CommandResult {
	if err := flow.ValidateWaitForRequest(s, true); err != nil {
		return errorResult(&UsageError{Err: err})
	}
	res := fr.driver.Execute(s)
	if body, ok := res.Data.(string); ok && res.Success && s.Output != "" {
		if s.Since != "" {
			fr.script.setPrivateVariable(s.Output, body)
		} else {
			fr.script.SetVariable(s.Output, body)
		}
	}
	return res
}

// networkDataLeft is how much network data the step may answer: what the
// call's earlier steps left of core.MaxNetworkData. Only the steps a caller
// sends one by one or in a list put their data in the call's answer
// (Session.executeLocked). Any other, in a flow, a test case, a loop or a
// local run, has all of it.
func (fr *FlowRunner) networkDataLeft() int {
	if !fr.answers {
		return core.MaxNetworkData
	}
	return max(0, core.MaxNetworkData-fr.networkData)
}

func (fr *FlowRunner) tookNetworkData(n int) {
	if fr.answers {
		fr.networkData += n
	}
}

// setNetworkOutput stores a network step's data as JSON in the caller's
// variable, which runShell's command does not see (ScriptEngine.shellVariables).
func (fr *FlowRunner) setNetworkOutput(name string, data any) {
	if name == "" {
		return
	}
	if raw, err := json.Marshal(data); err == nil {
		fr.script.setPrivateVariable(name, string(raw))
	}
}
