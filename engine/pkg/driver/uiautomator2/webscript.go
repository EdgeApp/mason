package uiautomator2

// maestro-d: evalWebViewScript and runWebViewScript, in the web page on
// screen (webpages.go).

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"regexp"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/devicelab-dev/maestro-runner/pkg/core"
	"github.com/devicelab-dev/maestro-runner/pkg/flow"
	"github.com/go-rod/rod/lib/cdp"
)

const (
	// defaultScriptTimeout covers the wait for a page and the script, for a
	// step that names no timeout.
	defaultScriptTimeout = 10 * time.Second
	// pageRetryDelay and tabsRetryDelay are the waits between two look-ups
	// for a page; the longer one is for a look-up that attached to a
	// browser's tabs.
	pageRetryDelay = 250 * time.Millisecond
	tabsRetryDelay = time.Second
	// scriptEndMargin is how long before the step's deadline the page ends a
	// script that keeps it busy, so that its answer still arrives.
	scriptEndMargin = 100 * time.Millisecond
)

func (d *Driver) evalWebViewScript(step *flow.EvalWebViewScriptStep) *core.CommandResult {
	if step.Script == "" {
		return scriptError(errors.New("script is empty"))
	}
	return d.scriptInPage("evalWebViewScript", step.TimeoutMs, step.Script)
}

func (d *Driver) runWebViewScript(step *flow.RunWebViewScriptStep) *core.CommandResult {
	if step.File == "" {
		return scriptError(errors.New("file is required"))
	}
	data, err := os.ReadFile(step.File) //#nosec G304 -- user-provided script file
	if err != nil {
		return scriptError(err)
	}
	script := string(data)
	if len(step.Env) > 0 {
		env, err := json.Marshal(step.Env)
		if err != nil {
			return scriptError(err)
		}
		script = fmt.Sprintf("window.__env = %s;\n%s", env, script)
	}
	return d.scriptInPage("runWebViewScript", step.TimeoutMs, script)
}

// scriptError is a failed script step. Its error does not name the step: the
// clients and the reports put the name before it.
func scriptError(err error) *core.CommandResult {
	return errorResult(err, err.Error())
}

// scriptInPage waits for a page on screen and runs script in it, both within
// the step's timeout. The script is sent once: it may have changed the page
// before a connection broke, so it is never sent again.
func (d *Driver) scriptInPage(name string, timeoutMs int, script string) *core.CommandResult {
	if d.webPages == nil {
		return scriptError(errors.New("this driver has no DevTools route to the device"))
	}
	budget := defaultScriptTimeout
	if timeoutMs > 0 {
		budget = time.Duration(timeoutMs) * time.Millisecond
	}
	ctx, cancel := context.WithTimeout(d.parentContext(), budget)
	defer cancel()

	session, err := d.webPages.waitForPage(ctx)
	if err != nil {
		if d.parentContext().Err() != nil {
			return scriptError(d.parentContext().Err())
		}
		return scriptError(fmt.Errorf("no page to run the script in after %s: %w", budget, err))
	}

	deadline, _ := ctx.Deadline()
	// The newline ends a comment on the script's last line.
	limit := time.Until(deadline) - scriptEndMargin
	started := time.Now()
	answer, err := session.evaluate(ctx, "(async () => {\n"+script+"\n})()", limit, true)
	if err != nil {
		if d.parentContext().Err() != nil {
			return scriptError(d.parentContext().Err())
		}
		return scriptError(scriptCallError(err, time.Since(started) >= limit, budget))
	}
	if answer.ExceptionDetails != nil {
		return scriptError(errors.New(answer.exceptionText()))
	}
	text, err := answer.Result.text()
	if err != nil {
		return scriptError(err)
	}
	result := successResult(name+" completed", nil)
	result.Data = text
	return result
}

// waitForPage looks for a page on screen until ctx ends, then says why there
// was none.
func (w *webPages) waitForPage(ctx context.Context) (*webSession, error) {
	var reason error
	for {
		session, err := w.page(ctx)
		if err == nil {
			return session, nil
		}
		// A look-up that the deadline cut short says little about the page.
		if ctx.Err() == nil || reason == nil {
			reason = err
		}
		delay := pageRetryDelay
		var miss *noPageError
		if errors.As(err, &miss) && miss.tabs {
			delay = tabsRetryDelay
		}
		select {
		case <-ctx.Done():
			return nil, reason
		case <-time.After(delay):
		}
	}
}

// scriptCallError says what became of a script that gave no answer. overdue
// is whether the page had reached the limit at which it ends the script: it
// answers then with "Execution was terminated" or only "Internal error".
func scriptCallError(err error, overdue bool, budget time.Duration) error {
	var answered *cdp.Error
	switch {
	case errors.Is(err, context.DeadlineExceeded):
		return fmt.Errorf("the script did not finish within %s", budget)
	case !errors.As(err, &answered):
		return fmt.Errorf("the connection to the page broke while the script ran (its tab or app may have closed): %w", err)
	case overdue || strings.Contains(answered.Message, "terminated"):
		return fmt.Errorf("the script did not finish within %s", budget)
	case strings.Contains(answered.Message, "navigated") || strings.Contains(answered.Message, "context was destroyed"):
		return fmt.Errorf("the page navigated or closed while the script ran: %s", answered.Message)
	}
	return errors.New(answered.Message)
}

// exceptionText is the error the script threw, in the page's own words and
// without its stack.
func (e *evaluation) exceptionText() string {
	thrown := e.ExceptionDetails.Exception
	if thrown == nil {
		return e.ExceptionDetails.Text
	}
	if thrown.Description != "" {
		text, _, _ := strings.Cut(thrown.Description, "\n    at ")
		return text
	}
	if text, err := thrown.text(); err == nil && text != "" {
		return text
	}
	return e.ExceptionDetails.Text
}

// text is the value as a step's data: a string as it is, nothing for
// undefined and null, and the JSON of anything else, its keys in the page's
// order. A value JSON has no form for is given as JavaScript writes it (NaN,
// 12n).
func (o remoteObject) text() (string, error) {
	switch {
	case o.UnserializableValue != "":
		return o.UnserializableValue, nil
	case len(o.Value) == 0 || string(o.Value) == "null":
		return "", nil
	case o.Value[0] == '"':
		var s string
		err := json.Unmarshal(o.Value, &s)
		return s, err
	}
	var compact bytes.Buffer
	if err := json.Compact(&compact, o.Value); err != nil {
		return "", err
	}
	return readableJSON(compact.Bytes()), nil
}

// unicodeEscape matches a JSON string's escapes, with a surrogate pair as
// one, so that an escaped backslash before a "u" is never read as \u.
var unicodeEscape = regexp.MustCompile(`\\u[dD][89abAB][0-9a-fA-F]{2}\\u[dD][c-fC-F][0-9a-fA-F]{2}|\\u[0-9a-fA-F]{4}|\\.`)

// readableJSON writes the characters DevTools escapes (every one that is not
// ASCII) as themselves, as JSON.stringify does.
func readableJSON(data []byte) string {
	return string(unicodeEscape.ReplaceAllFunc(data, func(escape []byte) []byte {
		var s string
		if escape[1] != 'u' || json.Unmarshal([]byte(`"`+string(escape)+`"`), &s) != nil {
			return escape
		}
		// Control characters, quotes and backslashes stay escaped, and so
		// does half a surrogate pair, which has no character.
		if r, _ := utf8.DecodeRuneInString(s); r < 0x80 || r == utf8.RuneError {
			return escape
		}
		return []byte(s)
	}))
}
