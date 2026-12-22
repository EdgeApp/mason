package executor

import (
	"errors"
	"strings"

	"github.com/devicelab-dev/maestro-runner/pkg/core"
	"github.com/devicelab-dev/maestro-runner/pkg/flow"
	"github.com/devicelab-dev/maestro-runner/pkg/tracelog"
)

// redactResult scrubs the text a step typed (flow.TypedTexts) from the
// driver's answer before it reaches a report, an event, a log or the
// caller: drivers echo it ("Entered text: …"), and it may be a password.
// Every occurrence of the text, as given or composed as an iOS driver sends it
// (core.FirstCharacterAlone), becomes its "<redacted, N chars>" placeholder;
// everything else in the answer is kept. When the error says that the text was
// partly typed, the refused part is scrubbed too, however short it is. A text
// shorter than tracelog.MinScrubLen is left alone.
func redactResult(step flow.Step, r *core.CommandResult) {
	if r == nil {
		return
	}
	partlyTyped := errors.Is(r.Error, core.ErrPartlyTyped)
	var secrets []string
	for _, text := range flow.TypedTexts(step) {
		if len([]rune(text)) < tracelog.MinScrubLen {
			continue
		}
		parts := core.FirstCharacterAlone(text)
		secrets = append(secrets, text, strings.Join(parts, ""))
		if partlyTyped {
			secrets = append(secrets, parts[1:]...)
		}
	}
	if len(secrets) == 0 {
		return
	}
	r.Message = tracelog.RedactIn(r.Message, secrets...)
	if r.Error != nil {
		if msg := tracelog.RedactIn(r.Error.Error(), secrets...); msg != r.Error.Error() {
			r.Error = &redactedError{msg: msg, err: r.Error}
		}
	}
	if s, ok := r.Data.(string); ok {
		r.Data = tracelog.RedactIn(s, secrets...)
	}
	if e := r.Element; e != nil {
		c := *e
		c.Text = tracelog.RedactIn(c.Text, secrets...)
		c.AccessibilityLabel = tracelog.RedactIn(c.AccessibilityLabel, secrets...)
		if len(c.Attributes) > 0 {
			attrs := make(map[string]string, len(c.Attributes))
			for k, v := range c.Attributes {
				attrs[k] = tracelog.RedactIn(v, secrets...)
			}
			c.Attributes = attrs
		}
		r.Element = &c
	}
}

// redactedError is an error whose message had typed text scrubbed from it.
// It unwraps to the driver's error, so errors.Is/As still classify it.
type redactedError struct {
	msg string
	err error
}

func (e *redactedError) Error() string { return e.msg }
func (e *redactedError) Unwrap() error { return e.err }
