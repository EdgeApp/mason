package cdp

// maestro-d: the steps that read the network log (netlog.go).

import (
	"encoding/json"
	"fmt"

	"github.com/devicelab-dev/maestro-runner/pkg/core"
	"github.com/devicelab-dev/maestro-runner/pkg/flow"
)

// GetNetworkLog implements core.NetworkLogger.
func (d *Driver) GetNetworkLog(step *flow.GetNetworkLogStep, limit int) *core.CommandResult {
	return d.watchStep(step, func() *core.CommandResult { return d.getNetworkLog(step, limit) })
}

// ClearNetworkLog implements core.NetworkLogger.
func (d *Driver) ClearNetworkLog(step *flow.ClearNetworkLogStep) *core.CommandResult {
	return d.watchStep(step, func() *core.CommandResult {
		next := d.netlog.clear()
		return dataResult("Cleared the network log", &core.NetworkLogPosition{NextSeq: next})
	})
}

// watchStep runs a step the executor calls on the driver directly as
// Execute runs the others: under the stall watchdog, accepting a dialog
// left open (jsdialog.go). It fails when nothing is recorded.
func (d *Driver) watchStep(step flow.Step, run func() *core.CommandResult) *core.CommandResult {
	return d.watch(step, func() *core.CommandResult {
		defer d.beginStep(step)()
		if err := d.netlog.whyOff(); err != nil {
			return offResult(step, err)
		}
		return run()
	})
}

func offResult(step flow.Step, err error) *core.CommandResult {
	return errorResult(fmt.Errorf("%s: the browser's network log could not be started: %w", step.Type(), err), "")
}

func dataResult(msg string, data any) *core.CommandResult {
	return &core.CommandResult{Success: true, Message: msg, Data: data}
}

func (d *Driver) getNetworkLog(step *flow.GetNetworkLogStep, limit int) *core.CommandResult {
	if step.MarkOnly() {
		mark := &core.NetworkLogResult{Entries: []json.RawMessage{}, NextSeq: d.netlog.position()}
		return dataResult(fmt.Sprintf("The network log is at %d", mark.NextSeq), mark)
	}
	if why := d.netlog.whyPartial(""); why != nil {
		return errorResult(fmt.Errorf("getNetworkLog: entries may be missing: %w", why), "")
	}
	res, err := d.netlog.read(networkFilter{since: flow.ParseSince(step.Since), url: step.URL, types: step.Types}, limit, limit >= core.MaxNetworkData)
	if err != nil {
		return errorResult(fmt.Errorf("getNetworkLog: %w", err), "")
	}
	msg := fmt.Sprintf("Read %d network log entries", len(res.Entries))
	if res.More {
		msg += fmt.Sprintf("; more from %d", res.NextSeq)
	}
	return dataResult(msg, res)
}
