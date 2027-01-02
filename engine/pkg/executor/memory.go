package executor

// maestro-d: getMemory reads the memory of an app's or a named process's
// processes through the driver's procmem.Source.

import (
	"context"
	"errors"
	"fmt"
	"time"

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

// MemorySamplers is the place for a device's memory sampler. The daemon
// gives each session its device's; *procmem.Slot is one.
type MemorySamplers interface {
	Start(open func() (procmem.Source, error), targets []procmem.LabeledTarget, interval time.Duration) (*procmem.Sampler, error)
	// Sampler is the running or the last sampler, nil when there is none.
	Sampler() *procmem.Sampler
}

// memorySamplers is the daemon's place for the device's sampler, or else
// one of this runner's own, which endOwnMemorySampler ends.
func (fr *FlowRunner) memorySamplers() MemorySamplers {
	if fr.memory == nil {
		fr.ownMemory = &procmem.Slot{}
		fr.memory = fr.ownMemory
	}
	return fr.memory
}

// stopMemorySamplerSince stops a sampler that was started after before was
// the device's. Its readings stay.
func (fr *FlowRunner) stopMemorySamplerSince(before *procmem.Sampler) {
	if s := fr.memorySamplers().Sampler(); s != nil && s != before {
		s.Stop()
	}
}

func (fr *FlowRunner) endOwnMemorySampler() {
	if fr.ownMemory != nil {
		fr.ownMemory.Close()
	}
}

// Limits of what getMemorySamples answers: a step, and the steps of one
// call together (the daemon writes them in one answer).
const (
	maxMemoryStepBytes = 4 << 20
	maxMemoryCallBytes = 8 << 20
)

// MemorySamplerStarted is startMemorySampler's data.
type MemorySamplerStarted struct {
	Platform   string                  `json:"platform"`
	Measure    string                  `json:"measure"`
	IntervalMs int64                   `json:"intervalMs"`
	StartedAt  string                  `json:"startedAt"`
	Targets    []procmem.LabeledTarget `json:"targets"`
}

func (fr *FlowRunner) executeStartMemorySampler(s *flow.StartMemorySamplerStep) *core.CommandResult {
	const name = "startMemorySampler"
	// The step is run again in a loop, so its own targets stay as written.
	targets := make([]procmem.LabeledTarget, len(s.Targets))
	for i, t := range s.Targets {
		targets[i] = procmem.LabeledTarget{Target: procmem.Target{AppID: fr.script.ExpandVariables(t.AppID), Process: fr.script.ExpandVariables(t.Process)}, Label: fr.script.ExpandVariables(t.Label)}
	}
	interval := time.Duration(s.IntervalMs) * time.Millisecond
	if s.IntervalMs == 0 {
		interval = flow.DefaultMemoryIntervalMs * time.Millisecond
	}
	if err := procmem.CheckSampling(targets, interval); err != nil {
		return errorResult(&UsageError{Err: fmt.Errorf("%s: %w", name, err)})
	}
	var refused *core.CommandResult
	sampler, err := fr.memorySamplers().Start(func() (src procmem.Source, err error) {
		if src, refused = fr.memorySource(name); refused != nil {
			return nil, refused.Error
		}
		return src, nil
	}, targets, interval)
	switch {
	case refused != nil:
		return refused
	case errors.Is(err, procmem.ErrSampling):
		return errorResult(&UsageError{Err: fmt.Errorf("%s: %w", name, err)})
	case err != nil:
		return errorResult(fmt.Errorf("%s: %w", name, err))
	}
	sum := sampler.Summary()
	return &core.CommandResult{Success: true, Message: fmt.Sprintf("memory sampler started: %d targets every %d ms", len(targets), sum.IntervalMs),
		Data: &MemorySamplerStarted{Platform: driverPlatform(fr.driver), Measure: sum.Measure, IntervalMs: sum.IntervalMs, StartedAt: sum.StartedAt, Targets: targets}}
}

// memorySampler is the device's sampler, or the failed step without one.
func (fr *FlowRunner) memorySampler(step string) (*procmem.Sampler, *core.CommandResult) {
	sampler := fr.memorySamplers().Sampler()
	if sampler == nil {
		return nil, errorResult(&UsageError{Err: fmt.Errorf("%s: this device has no memory sampler; start one with startMemorySampler", step)})
	}
	return sampler, nil
}

func (fr *FlowRunner) executeGetMemorySamples(s *flow.GetMemorySamplesStep) *core.CommandResult {
	const name = "getMemorySamples"
	limit := s.Limit
	if limit == 0 {
		limit = flow.DefaultMemorySamples
	}
	if s.Since < 0 || limit < 1 || limit > flow.MaxMemorySamples {
		return errorResult(&UsageError{Err: fmt.Errorf("%s: since must be 0 or more and limit 1 to %d", name, flow.MaxMemorySamples)})
	}
	sampler, failed := fr.memorySampler(name)
	if failed != nil {
		return failed
	}
	page := sampler.Page(s.Since, limit, min(maxMemoryStepBytes, maxMemoryCallBytes-fr.memoryData))
	if fr.answers { // as networkDataLeft: else the data is in no call's answer
		for _, raw := range page.Samples {
			fr.memoryData += len(raw)
		}
	}
	return &core.CommandResult{Success: true, Message: fmt.Sprintf("%d memory samples", len(page.Samples)), Data: &page}
}

func (fr *FlowRunner) executeStopMemorySampler() *core.CommandResult {
	sampler, failed := fr.memorySampler("stopMemorySampler")
	if failed != nil {
		return failed
	}
	sampler.Stop()
	sum := sampler.Summary()
	return &core.CommandResult{Success: true, Message: fmt.Sprintf("memory sampler stopped: %d readings, %d failed", sum.Readings, sum.Failed), Data: &sum}
}
