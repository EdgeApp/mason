package executor

// maestro-d: getMemory reads the memory of an app's or a named process's
// processes through the driver's procmem.Source.

import (
	"context"
	"errors"
	"fmt"

	"github.com/devicelab-dev/maestro-runner/pkg/core"
	"github.com/devicelab-dev/maestro-runner/pkg/flow"
	"github.com/devicelab-dev/maestro-runner/pkg/procmem"
)

// MemoryResult is getMemory's data.
type MemoryResult struct {
	Platform string `json:"platform"`
	// Measure is what bytes are: footprint or pss.
	Measure string `json:"measure"`
	At      string `json:"at"`
	ReadMs  int64  `json:"readMs"`
	Running bool   `json:"running"`
	procmem.Usage
}

// memorySource opens the driver's source, or answers the failed step.
func (fr *FlowRunner) memorySource(step string) (procmem.Source, *core.CommandResult) {
	// A wrapper (the Flutter driver wraps every Android and iOS session)
	// does not forward the source: ask the driver it wraps.
	sourcer, ok := core.Unwrap(fr.driver).(procmem.MemorySourcer)
	if !ok {
		return nil, unsupportedResult(fmt.Sprintf("%s: the %s driver cannot read a process's memory", step, driverPlatform(fr.driver)))
	}
	src, err := sourcer.MemorySource()
	if err != nil {
		return nil, memoryFailure(step, err)
	}
	return src, nil
}

// memoryFailure is the failed step for err.
func memoryFailure(step string, err error) *core.CommandResult {
	var unsupported *core.UnsupportedError
	if errors.As(err, &unsupported) {
		return unsupportedResult(step + ": " + unsupported.Msg)
	}
	return errorResult(fmt.Errorf("%s: %w", step, err))
}

func (fr *FlowRunner) executeGetMemory(s *flow.GetMemoryStep) *core.CommandResult {
	// The step is run again in a loop, so it stays as written.
	target := procmem.Target{AppID: fr.script.ExpandVariables(s.AppID), Process: fr.script.ExpandVariables(s.Process)}
	if target == (procmem.Target{}) {
		target.AppID = fr.script.ExpandVariables(fr.openLinkAppID()) // the sub-flow's own, the flow's, the session's
	}
	if target == (procmem.Target{}) {
		return errorResult(&UsageError{Err: errors.New("getMemory: no appId or process, and neither the flow nor the session has an app")})
	}
	src, failed := fr.memorySource("getMemory")
	if failed != nil {
		return failed
	}
	defer func() { _ = src.Close() }()
	ctx, cancel := context.WithTimeout(fr.ctx, procmem.ReadTimeout)
	defer cancel()
	r, err := src.Read(ctx, []procmem.Target{target})
	if err != nil {
		return memoryFailure("getMemory", err)
	}
	u := r.Usages[0]
	name := target.Process
	if name == "" {
		name = target.AppID
	}
	msg := name + " is not running"
	if u.Running() {
		msg = fmt.Sprintf("%s: %.1f MB %s in %d processes", name, float64(u.Bytes)/(1<<20), src.Measure(), len(u.Processes))
	}
	return &core.CommandResult{Success: true, Message: msg, Data: &MemoryResult{
		Platform: driverPlatform(fr.driver), Measure: src.Measure(), At: procmem.FormatTime(r.At), ReadMs: r.Took.Milliseconds(),
		Running: u.Running(), Usage: u,
	}}
}
