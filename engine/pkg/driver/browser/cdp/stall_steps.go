package cdp

// maestro-d addition. This file is not part of upstream maestro-runner.
// The steps the executor calls on the driver directly, rather than through
// Execute, run under the same stall watchdog (stall.go).

import (
	"github.com/devicelab-dev/maestro-runner/pkg/core"
	"github.com/devicelab-dev/maestro-runner/pkg/flow"
)

// watchFollowing is watch for a step that uses the page's viewport, which is
// read first (viewport.go). These steps leave an open dialog alone, and a
// page with one is not read.
func (d *Driver) watchFollowing(step flow.Step, run func() *core.CommandResult) *core.CommandResult {
	return d.watch(step, func() *core.CommandResult {
		d.followForStep(step)
		return run()
	})
}

// JavascriptDialog implements core.JavascriptDialogs (jsdialog.go).
func (d *Driver) JavascriptDialog(step *flow.JavascriptDialogStep) *core.CommandResult {
	return d.watch(step, func() *core.CommandResult { return d.javascriptDialog(step) })
}

// AnswerJavascriptDialog implements core.JavascriptDialogs (jsdialog.go).
func (d *Driver) AnswerJavascriptDialog(step *flow.AnswerJavascriptDialogStep) *core.CommandResult {
	return d.watch(step, func() *core.CommandResult { return d.answerJavascriptDialog(step) })
}

// HoverOn implements core.Hoverer (pointer.go).
func (d *Driver) HoverOn(step *flow.HoverOnStep) *core.CommandResult {
	return d.watchFollowing(step, func() *core.CommandResult {
		run := func() *core.CommandResult { return d.hoverOn(step) }
		if d.frame != nil && usesFrame(step) { // frame.go
			return d.inFrame(step, run)
		}
		return run()
	})
}

// DragPath implements core.PathDragger (pointer.go).
func (d *Driver) DragPath(step *flow.DragPathStep) *core.CommandResult {
	return d.watchFollowing(step, func() *core.CommandResult { return d.dragPath(step) })
}

// PointerDown implements core.PointerHolder (pointerhold.go).
func (d *Driver) PointerDown(step *flow.PointerDownStep) *core.CommandResult {
	return d.watchFollowing(step, func() *core.CommandResult { return d.pointerDown(step) })
}

// PointerMove implements core.PointerHolder (pointerhold.go).
func (d *Driver) PointerMove(step *flow.PointerMoveStep) *core.CommandResult {
	return d.watchFollowing(step, func() *core.CommandResult { return d.pointerMove(step) })
}

// PointerUp implements core.PointerHolder (pointerhold.go).
func (d *Driver) PointerUp(step *flow.PointerUpStep) *core.CommandResult {
	return d.watchFollowing(step, func() *core.CommandResult { return d.pointerUp(step) })
}

// KeyDown implements core.KeyHolder (pointerhold.go).
func (d *Driver) KeyDown(step *flow.KeyDownStep) *core.CommandResult {
	return d.watchFollowing(step, func() *core.CommandResult { return d.keyDown(step) })
}

// KeyUp implements core.KeyHolder (pointerhold.go).
func (d *Driver) KeyUp(step *flow.KeyUpStep) *core.CommandResult {
	return d.watchFollowing(step, func() *core.CommandResult { return d.keyUp(step) })
}
