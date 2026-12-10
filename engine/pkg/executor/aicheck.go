package executor

// maestro-d: assertWithAI and assertNoDefectsWithAI. The executor runs
// them for every driver: the screenshot is a settled frame of the driver's
// own Screenshot(), and the waterfall (pkg/aicheck) judges it with the keys
// the session was given.

import (
	"context"
	"errors"
	"fmt"
	"os"
	"strings"

	"github.com/devicelab-dev/maestro-runner/pkg/aicheck"
	"github.com/devicelab-dev/maestro-runner/pkg/core"
	"github.com/devicelab-dev/maestro-runner/pkg/flow"
)

// aiRequest is the check a step asks for.
func aiRequest(step flow.Step) (aicheck.Request, error) {
	var opts flow.AIOptions
	var assertion string
	switch s := step.(type) {
	case *flow.AssertWithAIStep:
		opts, assertion = s.AIOptions, s.Assertion
	case *flow.AssertNoDefectsWithAIStep:
		opts, assertion = s.AIOptions, aicheck.NoDefectsAssertion
	default:
		return aicheck.Request{}, fmt.Errorf("not an AI check: %s", step.Type())
	}
	req := aicheck.Request{Assertion: assertion, BudgetUSD: opts.BudgetUSD}
	if t := opts.Thresholds; t != nil {
		req.Thresholds = aicheck.Thresholds{JevPass: t.JevPass, JevFail: t.JevFail, Haiku: t.Haiku, Sonnet: t.Sonnet, Opus: t.Opus}
	}
	return req, nil
}

// executeAICheck runs one AI check on a settled frame (captureSettled over
// the driver's Screenshot(), as assertScreenshot captures). Every verdict, fail and unsure
// included, is a successful step whose data is the result: only a missing
// screenshot or a malformed step fails it.
func (fr *FlowRunner) executeAICheck(step flow.Step) *core.CommandResult {
	req, err := aiRequest(step)
	if err != nil {
		return errorResult(err)
	}
	// The reference is read and decoded before the screen is captured, so a
	// missing or bad one fails at once, without the settling captures. A
	// reference the flow named that expands to nothing is USAGE too: run
	// without it, a comparison assertion would be judged on the screen alone.
	if s, ok := step.(*flow.AssertWithAIStep); ok && s.ReferenceSource != "" && strings.TrimSpace(s.Reference) == "" {
		return errorResult(&UsageError{Err: fmt.Errorf("%s: reference %q is empty after variable expansion", step.Type(), s.ReferenceSource)})
	}
	if s, ok := step.(*flow.AssertWithAIStep); ok && s.Reference != "" {
		data, err := fr.readAIReference(s.Reference)
		if err != nil {
			return errorResult(err)
		}
		if err := req.SetReference(data); err != nil {
			return errorResult(&UsageError{Err: fmt.Errorf("%s: reference %q: %w", step.Type(), s.Reference, err)})
		}
	}
	frame := captureSettled(fr.screenshotFrame)
	if !frame.Success {
		return errorResult(fmt.Errorf("%s: screenshot failed: %w", step.Type(), frame.Error))
	}
	shot, _ := frame.Data.([]byte)
	checker := fr.ai
	if checker == nil {
		checker = &aicheck.Checker{}
	}
	ctx := fr.ctx
	if ctx == nil {
		ctx = context.Background()
	}
	res, err := checker.Check(ctx, shot, req)
	if errors.Is(err, aicheck.ErrNoAssertion) || errors.Is(err, aicheck.ErrBadReference) {
		return errorResult(&UsageError{Err: fmt.Errorf("%s: %w", step.Type(), err)})
	}
	if err != nil {
		return errorResult(fmt.Errorf("%s: %w", step.Type(), err))
	}
	msg := fmt.Sprintf("%s: %s", step.Type(), res.Verdict)
	if res.Model != "" {
		msg += fmt.Sprintf(" (%s, confidence %.2f)", res.Model, res.Confidence)
	}
	return &core.CommandResult{Success: true, Message: msg, Data: res}
}

// readAIReference reads assertWithAI's reference image: resolved like
// assertScreenshot's path (relative to the flow; a blob ref through the
// caller policy), used as given (no extension is added), and refused when
// it escapes the flow directory and the project root unless the caller
// policy allows it. A reference that cannot be read is a usage error.
func (fr *FlowRunner) readAIReference(ref string) ([]byte, error) {
	path := fr.script.ResolvePath(ref)
	if err := validateArtifactPath(path, fr.script.FlowDir()); err != nil && !fr.script.PolicyAllows(path) {
		// validateArtifactPath names a screenshot path; this is a reference.
		return nil, &UsageError{Err: fmt.Errorf("assertWithAI: reference %q escapes the workspace (path traversal not allowed)", ref)}
	}
	data, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil, &UsageError{Err: fmt.Errorf("assertWithAI: reference %q: no such file", ref)}
	}
	if err != nil {
		return nil, &UsageError{Err: fmt.Errorf("assertWithAI: reference %q: %w", ref, err)}
	}
	return data, nil
}
