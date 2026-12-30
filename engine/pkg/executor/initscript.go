package executor

// maestro-d: addInitScript and removeInitScript, for a driver that runs init
// scripts (core.InitScripter: the browser). Anything else answers
// UNSUPPORTED.

import (
	"errors"
	"fmt"
	"path/filepath"

	"github.com/devicelab-dev/maestro-runner/pkg/core"
	"github.com/devicelab-dev/maestro-runner/pkg/flow"
)

func (fr *FlowRunner) executeInitScriptStep(step flow.Step) *core.CommandResult {
	h, ok := core.Unwrap(fr.driver).(core.InitScripter)
	if !ok {
		return unsupportedResult(fmt.Sprintf("%s: the %s driver runs no init scripts; only the browser does", step.Type(), driverPlatform(fr.driver)))
	}
	switch s := step.(type) {
	case *flow.AddInitScriptStep:
		s = fr.script.expandedInitScript(s)
		script, err := readInitScript(s)
		if err != nil {
			return errorResult(&UsageError{Err: fmt.Errorf("addInitScript: %w", err)})
		}
		res := h.AddInitScript(s, script)
		if errors.Is(res.Error, core.ErrInitScriptLimit) {
			res.Error = &UsageError{Err: res.Error}
		}
		return res
	case *flow.RemoveInitScriptStep:
		c := *s
		c.Name = fr.script.ExpandVariables(s.Name)
		if err := flow.ValidateRemoveInitScript(&c); err != nil {
			return errorResult(&UsageError{Err: err})
		}
		return h.RemoveInitScript(&c)
	}
	return unsupportedResult(fmt.Sprintf("%s is not an init script step", step.Describe()))
}

// expandedInitScript is a copy of the step with its name and file expanded,
// and the file resolved and checked against the caller's policy as
// ExpandStep does for runWebViewScript. The step itself keeps its ${...}: a
// loop runs it again, and reads that pass's variables. The script is the
// browser's text, in which ${...} is a template literal's.
func (se *ScriptEngine) expandedInitScript(s *flow.AddInitScriptStep) *flow.AddInitScriptStep {
	c := *s
	c.Name = se.ExpandVariables(s.Name)
	if c.File = se.ExpandVariables(s.File); c.File != "" {
		c.File = se.ResolvePath(c.File)
		if abs, err := filepath.Abs(c.File); err == nil {
			c.File = abs
		}
	}
	se.policyStep(&c)
	return &c
}

// readInitScript checks an expanded step and reads its file.
func readInitScript(s *flow.AddInitScriptStep) (core.InitScript, error) {
	script := core.InitScript{Name: s.Name, Source: s.Script, AllFrames: s.AllFrames}
	if err := flow.ValidateAddInitScript(s); err != nil {
		return script, err
	}
	if s.File != "" {
		source, err := core.ReadInitScript(s.File)
		if err != nil {
			return script, err
		}
		script.Source = source
	}
	return script, core.CheckInitScript(script)
}
