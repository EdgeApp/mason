package executor

// maestro-d addition. This file is not part of upstream maestro-runner.
//
// steprecord.go: the per-call step recorder (Mason's audit records). The
// daemon puts a StepRecorder on a step list's, flow's or one-shot's
// context; the session sets it on its flow runner for that call only
// (beginRecord) and each executed step fires it exactly once, at one of
// three sites: the end of a step-list step (executeLocked, after
// finishStep), the end of executeStep (a test case's top-level step) and
// the end of executeNestedStep (every step it runs, at every depth). A
// one-shot's own step is its handler's record, so only the steps nested
// in a compound one (runFlow, repeat, retry) fire. A step's
// arguments are taken as written, before ExpandStep rewrites it in place,
// once per step per call. A step that runs after the caller's policy
// denied the call is recorded refused, with the denial's reason. The
// recorder's Secrets take in the call's variables as its steps run, and
// which of them the steps of a flow file type when the file is parsed
// (parseSubFlow), so the records hold neither a secret-named value nor a
// typed one.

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
	// Args are the step's fields as written, redacted (audit.RedactStep):
	// the text it types is its length.
	Args map[string]any
	// Success and Error are the step's result. Error is the step's own
	// text; the recorder's Secrets hold the values to take out of it.
	Success bool
	Error   string
	// Refused is set when the caller's policy had denied the call by the
	// time the step ended (the step it denied, and any after it); Error
	// is then the denial's reason and Success is false.
	Refused bool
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

type stepRecorderValue struct {
	rec     StepRecorder
	secrets *audit.Secrets
}

// WithStepRecorder puts rec on ctx for the call ctx is passed to
// (ExecuteAll, RunFlow, RunTestFlow, Execute). secrets, when not nil,
// take in the call's secret-named and typed variables, at the call's start
// and end and at each step record, and the steps of each flow file it runs.
func WithStepRecorder(ctx context.Context, rec StepRecorder, secrets *audit.Secrets) context.Context {
	return context.WithValue(ctx, stepRecorderKey{}, stepRecorderValue{rec: rec, secrets: secrets})
}

// StepRecorderFrom is the recorder WithStepRecorder put on ctx, or nil.
func StepRecorderFrom(ctx context.Context) StepRecorder {
	v, _ := ctx.Value(stepRecorderKey{}).(stepRecorderValue)
	return v.rec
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
	// policy is the call's caller policy (nil for a caller without one):
	// a step that ends after it denied the call is refused.
	policy *CallerPolicy
	// secrets take in the call's secret-named and typed variables.
	secrets *audit.Secrets
}

// collect adds se's secret-named and typed variables to the call's secrets.
func (c *callRecorder) collect(se *ScriptEngine) {
	if c == nil || c.secrets == nil || se == nil {
		return
	}
	c.secrets.AddVars(se.variables)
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

// record fires the recorder for one executed step, after taking in the
// variables of se, the script engine it ran under.
func (c *callRecorder) record(depth int, se *ScriptEngine, step flow.Step, args map[string]any, result *core.CommandResult, start time.Time) {
	if c == nil || result == nil {
		return
	}
	c.collect(se)
	if d := c.policy.Denial(); d != nil {
		c.fire(StepRecord{Depth: depth, Name: string(step.Type()), Args: args, Refused: true, Error: d.Reason,
			Start: start, DurationMs: time.Since(start).Milliseconds()})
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
// step list, whose steps executeLocked records; Execute's one-shot step is
// its caller's. It runs after beginPolicy, whose policy it keeps for the
// call's denial. The call's variables are taken in at its
// start and end too: a one-shot fires no step record of its own. Caller
// holds s.mu.
func (s *Session) beginRecord(ctx context.Context, top bool) func() {
	v, _ := ctx.Value(stepRecorderKey{}).(stepRecorderValue)
	if v.rec == nil || s.ended() {
		return func() {}
	}
	c := &callRecorder{fire: v.rec, top: top, shots: map[flow.Step]map[string]any{},
		policy: s.fr.script.policy, secrets: v.secrets}
	c.collect(s.fr.script)
	s.fr.stepRec = c
	s.fr.recordedByCaller = false
	return func() {
		c.collect(s.fr.script)
		s.fr.stepRec = nil
		s.fr.recordedByCaller = false
	}
}
