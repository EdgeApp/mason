package executor

import (
	"errors"
	"fmt"
	"strings"
	"unicode/utf8"

	"github.com/devicelab-dev/maestro-runner/pkg/core"
	"github.com/devicelab-dev/maestro-runner/pkg/flow"
	"github.com/devicelab-dev/maestro-runner/pkg/tracelog"
)

// redactResult scrubs the text a step typed (flow.TypedTexts) from the
// driver's answer before it reaches a report, an event, a log, a record or the
// caller: drivers echo it ("Entered text: …"), and it may be a password. Every
// occurrence of a text of tracelog.MinScrubLen or more characters, as given or
// composed as an iOS driver sends it (core.FirstCharacterAlone), becomes its
// "<redacted, N chars>" placeholder. A shorter one, a typed key's character
// included, is replaced in the message and error of a failed step, where it
// stands alone (tracelog.ReplaceAlone), and left in any other answer.
// Everything else is kept. When the error says that the text was partly typed,
// the refused part is scrubbed by the same rules.
func redactResult(step flow.Step, r *core.CommandResult) {
	if r == nil {
		return
	}
	partlyTyped := errors.Is(r.Error, core.ErrPartlyTyped)
	var texts, long []string
	for _, text := range flow.TypedTexts(step) {
		parts := core.FirstCharacterAlone(text)
		texts = append(texts, text, strings.Join(parts, ""))
		if partlyTyped {
			texts = append(texts, parts[1:]...)
		}
	}
	if len(texts) == 0 {
		return
	}
	for _, text := range texts {
		if utf8.RuneCountInString(text) >= tracelog.MinScrubLen {
			long = append(long, text)
		}
	}
	if r.Success {
		r.Message = tracelog.RedactIn(r.Message, long...)
	} else {
		r.Message = tracelog.ReplaceAlone(r.Message, texts...)
	}
	if r.Error != nil {
		if msg := tracelog.ReplaceAlone(r.Error.Error(), texts...); msg != r.Error.Error() {
			r.Error = &redactedError{msg: msg, err: r.Error}
		}
	}
	if len(long) == 0 {
		return
	}
	if s, ok := r.Data.(string); ok {
		r.Data = tracelog.RedactIn(s, long...)
	}
	if e := r.Element; e != nil {
		c := *e
		c.Text = tracelog.RedactIn(c.Text, long...)
		c.AccessibilityLabel = tracelog.RedactIn(c.AccessibilityLabel, long...)
		if len(c.Attributes) > 0 {
			attrs := make(map[string]string, len(c.Attributes))
			for k, v := range c.Attributes {
				attrs[k] = tracelog.RedactIn(v, long...)
			}
			c.Attributes = attrs
		}
		r.Element = &c
	}
}

// panicResult is the failed result of a step or flow whose driver panicked
// with r, before redactResult could run. steps are the step, or the flow's
// steps: the texts they and the steps written inside them type are scrubbed
// from r.
func panicResult(r any, steps ...flow.Step) *core.CommandResult {
	msg := tracelog.ReplaceAlone(fmt.Sprintf("driver panic: %v", r), flow.TypedTextsIn(steps)...)
	return &core.CommandResult{Success: false, Error: errors.New(msg), Message: msg}
}

// redactedError is an error whose message had typed text scrubbed from it.
// It unwraps to the driver's error, so errors.Is/As still classify it.
type redactedError struct {
	msg string
	err error
}

func (e *redactedError) Error() string { return e.msg }
func (e *redactedError) Unwrap() error { return e.err }
