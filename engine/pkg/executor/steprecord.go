package executor

// maestro-d addition. This file is not part of upstream maestro-runner.
//
// steprecord.go: the per-call step recorder (Mason's audit records). The
// daemon puts a StepRecorder on a step list's or flow's context; the
// session sets it on its flow runner for that call only (beginRecord) and
// each executed step fires it exactly once, at one of three sites: the end
// of a step-list step (executeLocked, after finishStep), the end of
// executeStep (a test case's top-level step) and the end of
// executeNestedStep (every step it runs, at every depth). A step's
// arguments are taken as written, before ExpandStep rewrites it in place,
// once per step per call.

import (
	"context"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/aicheck"
	"github.com/devicelab-dev/maestro-runner/pkg/audit"
	"github.com/devicelab-dev/maestro-runner/pkg/core"
	"github.com/devicelab-dev/maestro-runner/pkg/flow"
)

// StepRecord is one executed step.
type StepRecord struct {
	// Depth is the runner's nesting depth (0 at the top).
	Depth int
	// Name is the step type (tapOn, inputText, …).
	Name string
	// Args are the step's fields as written, redacted (audit.RedactStep).
	Args map[string]any
	// Success and Error are the step's result.
	Success bool
	Error   string
	// Start and DurationMs time the step.
	Start      time.Time
	DurationMs int64
	// AI is the result of an AI check (assertWithAI,
	// assertNoDefectsWithAI), which answers every verdict as a success.
	AI *aicheck.Result
}

// StepRecorder receives every step a call executes.
type StepRecorder func(StepRecord)

type stepRecorderKey struct{}

// WithStepRecorder puts rec on ctx for the call ctx is passed to
// (ExecuteAll, RunFlow, RunTestFlow).
func WithStepRecorder(ctx context.Context, rec StepRecorder) context.Context {
	return context.WithValue(ctx, stepRecorderKey{}, rec)
}

// StepRecorderFrom is the recorder WithStepRecorder put on ctx, or nil.
func StepRecorderFrom(ctx context.Context) StepRecorder {
	rec, _ := ctx.Value(stepRecorderKey{}).(StepRecorder)
	return rec
}

// callRecorder is one call's recorder and its snapshots of the steps as
// written, by step pointer: a repeat or retry runs the same step again
// after its first pass expanded it in place.
type callRecorder struct {
	fire StepRecorder
	// top is set for a step list (ExecuteAll): its steps are recorded at
	// the end of executeLocked.
	top   bool
	shots map[flow.Step]map[string]any
}

// asWritten is step's arguments as first seen in this call. A nil
// recorder takes no snapshot.
func (c *callRecorder) asWritten(step flow.Step) map[string]any {
	if c == nil {
		return nil
	}
	if args, ok := c.shots[step]; ok {
		return args
	}
	args := audit.RedactStep(step)
	c.shots[step] = args
	return args
}

// record fires the recorder for one executed step.
func (c *callRecorder) record(depth int, step flow.Step, args map[string]any, result *core.CommandResult, start time.Time) {
	if c == nil || result == nil {
		return
	}
	errText := ""
	if !result.Success {
		if info := commandResultToError(result); info != nil {
			errText = info.Message
		} else {
			errText = result.Message
		}
	}
	ai, _ := result.Data.(*aicheck.Result)
	c.fire(StepRecord{Depth: depth, Name: string(step.Type()), Args: args, Success: result.Success, Error: errText,
		Start: start, DurationMs: time.Since(start).Milliseconds(), AI: ai})
}

// beginRecord sets the recorder ctx carries on the flow runner for this
// call only, beside beginPolicy; the returned func clears it. top marks a
// step list. Caller holds s.mu.
func (s *Session) beginRecord(ctx context.Context, top bool) func() {
	rec := StepRecorderFrom(ctx)
	if rec == nil || s.ended() {
		return func() {}
	}
	s.fr.stepRec = &callRecorder{fire: rec, top: top, shots: map[flow.Step]map[string]any{}}
	s.fr.recordedByCaller = false
	return func() {
		s.fr.stepRec = nil
		s.fr.recordedByCaller = false
	}
}
