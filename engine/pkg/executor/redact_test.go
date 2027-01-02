package executor

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/core"
	"github.com/devicelab-dev/maestro-runner/pkg/driver/mock"
	"github.com/devicelab-dev/maestro-runner/pkg/flow"
	"github.com/devicelab-dev/maestro-runner/pkg/report"
)

// secretPW is a stand-in password; no report, event or log may carry it.
const secretPW = "Tr0ub4dor&3"

// echoingDriver answers text steps the way real drivers do: it echoes the
// typed text in its message, its error and the element it typed into.
func echoingDriver(fail bool) *mockDriver {
	return &mockDriver{executeFunc: func(step flow.Step) *core.CommandResult {
		var text string
		switch s := step.(type) {
		case *flow.InputTextStep:
			text = s.Text
		case *flow.SetClipboardStep:
			text = s.Text
		default:
			return &core.CommandResult{Success: true}
		}
		elem := &core.ElementInfo{ID: "password", Text: text, Attributes: map[string]string{"value": text, "class": "EditText"}}
		if fail {
			return &core.CommandResult{Success: false, Error: fmt.Errorf("failed to input text %q: %w", text, errSentinel),
				Message: "Failed to input text: " + text, Element: elem}
		}
		return &core.CommandResult{Success: true, Message: "Entered text: " + text, Element: elem, Data: text}
	}}
}

var errSentinel = errors.New("sentinel")

// filesHolding lists the files under dir whose bytes contain s.
func filesHolding(t *testing.T, dir, s string) []string {
	t.Helper()
	var hits []string
	_ = filepath.Walk(dir, func(p string, info os.FileInfo, err error) error {
		if err != nil || info.IsDir() {
			return nil
		}
		if b, _ := os.ReadFile(p); strings.Contains(string(b), s) {
			hits = append(hits, p)
		}
		return nil
	})
	return hits
}

func TestRedactResult(t *testing.T) {
	r := echoingDriver(true).Execute(&flow.InputTextStep{Text: secretPW})
	redactResult(&flow.InputTextStep{Text: secretPW}, r)
	ph := "<redacted, 11 chars>"
	if r.Message != "Failed to input text: "+ph {
		t.Errorf("Message = %q", r.Message)
	}
	if strings.Contains(r.Error.Error(), secretPW) || !strings.Contains(r.Error.Error(), ph) {
		t.Errorf("Error = %q", r.Error)
	}
	if !errors.Is(r.Error, errSentinel) {
		t.Errorf("the redacted error no longer unwraps to the driver's")
	}
	if r.Element.Text != ph || r.Element.Attributes["value"] != ph || r.Element.Attributes["class"] != "EditText" || r.Element.ID != "password" {
		t.Errorf("Element = %+v", r.Element)
	}

	// A step that types nothing keeps its answer as it is.
	tap := &core.CommandResult{Success: true, Message: "Tapped " + secretPW}
	redactResult(&flow.TapOnStep{}, tap)
	if tap.Message != "Tapped "+secretPW {
		t.Errorf("tapOn message changed: %q", tap.Message)
	}
	redactResult(&flow.InputTextStep{Text: secretPW}, nil) // no panic
}

// An iOS driver's error may quote what one of its requests carried: the
// composed text or, once the first character is in, the rest. Any other error
// that happens to hold the rest keeps it.
func TestRedactResultScrubsTextAsTypedOnIOS(t *testing.T) {
	for _, tc := range []struct {
		text, quoted string
		err          error
		want         string
	}{
		{"Demo stripes", "emo stripes", core.ErrPartlyTyped, "<redacted, 11 chars>"},
		{"cafe\u0301 9", "caf\u00e9 9", errSentinel, "<redacted, 6 chars>"},
		{"cafe\u0301 9", "af\u00e9 9", core.ErrPartlyTyped, "<redacted, 5 chars>"},
		{"1234", "234", core.ErrPartlyTyped, "<redacted, 3 chars>"},
		{"123", "23", core.ErrPartlyTyped, "<redacted, 2 chars>"},
		{"123", "123", errSentinel, "<redacted, 3 chars>"},
		{"Username", "id=username", errSentinel, "id=username"},
	} {
		t.Run(tc.text+" quoted as "+tc.quoted, func(t *testing.T) {
			r := core.ErrorResult(fmt.Errorf("Type '%s': %w", tc.quoted, tc.err), "Input text failed")
			redactResult(&flow.InputTextStep{Text: tc.text}, r)
			if want := "Type '" + tc.want + "': " + tc.err.Error(); r.Error.Error() != want {
				t.Errorf("Error = %q, want %q", r.Error, want)
			}
		})
	}
}

// A top-level flow (executeStep) writes no typed text to its report, even
// when the text came from a variable and the step failed.
func TestRunner_RedactsTypedTextInReports(t *testing.T) {
	for _, fail := range []bool{false, true} {
		t.Run(fmt.Sprintf("fail=%v", fail), func(t *testing.T) {
			dir := t.TempDir()
			runner := New(echoingDriver(fail), RunnerConfig{OutputDir: dir, Artifacts: ArtifactNever,
				Env: map[string]string{"PW": secretPW}, Device: report.Device{ID: "test"}, DriverName: "mock"})
			f, err := flow.Parse([]byte("appId: com.test\n---\n- inputText: ${PW}\n- setClipboard: \""+secretPW+"\"\n- runFlow:\n    commands:\n      - inputText: ${PW}\n"), "pw.yaml")
			if err != nil {
				t.Fatal(err)
			}
			if _, err := runner.Run(context.Background(), []flow.Flow{*f}); err != nil {
				t.Fatal(err)
			}
			if hits := filesHolding(t, dir, secretPW); len(hits) > 0 {
				t.Errorf("typed text written to %v", hits)
			}
			// JSON reports escape the placeholder's angle brackets.
			if hits := filesHolding(t, dir, "redacted, "); len(hits) == 0 {
				t.Errorf("no file records the placeholder")
			}
		})
	}
}

// A daemon session (executeLocked → executeNestedStep) returns and writes
// no typed text, and keeps the step's other fields.
func TestSession_RedactsTypedText(t *testing.T) {
	dir := t.TempDir()
	s, err := NewSession(context.Background(), echoingDriver(false), RunnerConfig{OutputDir: dir, Artifacts: ArtifactNever,
		Env: map[string]string{"PW": secretPW}}, SessionConfig{Name: "redact"})
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	out := s.Execute(context.Background(), mustStep(t, "inputText: ${PW}"))
	if !out.Success {
		t.Fatalf("inputText failed: %+v", out)
	}
	ph := "<redacted, 11 chars>"
	if out.Message != "Entered text: "+ph || out.Element == nil || out.Element.Text != ph || out.Element.ID != "password" {
		t.Errorf("outcome = %+v (element %+v)", out, out.Element)
	}
	if strings.Contains(out.Description, secretPW) || strings.Contains(fmt.Sprint(out.Data), secretPW) {
		t.Errorf("outcome carries the text: %q %v", out.Description, out.Data)
	}
	s.Close()
	if hits := filesHolding(t, dir, secretPW); len(hits) > 0 {
		t.Errorf("typed text written to %v", hits)
	}
}

// sharedCases are the key forms and the errors of audit's typed-text.json.
type sharedCases struct {
	Errors []struct {
		Name    string         `json:"name"`
		Command string         `json:"command"`
		Args    map[string]any `json:"args"`
		Error   string         `json:"error"`
		After   string         `json:"after"`
	} `json:"errors"`
}

func TestRedactResultSharedErrors(t *testing.T) {
	data, err := os.ReadFile("../audit/testdata/typed-text.json")
	if err != nil {
		t.Fatal(err)
	}
	var cases sharedCases
	if err := json.Unmarshal(data, &cases); err != nil || len(cases.Errors) == 0 {
		t.Fatalf("no cases: %v", err)
	}
	for _, c := range cases.Errors {
		t.Run(c.Name, func(t *testing.T) {
			step, err := flow.BuildStep(c.Command, c.Args, "redact_test.yaml")
			if err != nil {
				t.Fatal(err)
			}
			r := core.ErrorResult(&redactedError{msg: c.Error, err: errSentinel}, c.Error)
			for pass := 1; pass <= 2; pass++ {
				redactResult(step, r)
				if r.Message != c.After || r.Error.Error() != c.After {
					t.Errorf("pass %d: message %q, error %q, want %q", pass, r.Message, r.Error, c.After)
				}
			}
			if !errors.Is(r.Error, errSentinel) {
				t.Error("the error no longer unwraps to the driver's")
			}
		})
	}
}

// A short text, a typed key's character included, is left in a successful
// answer, and in the data and element of any.
func TestRedactResultKeepsShortTextInAnswers(t *testing.T) {
	for _, step := range []flow.Step{&flow.InputTextStep{Text: "12"}, &flow.PressKeyStep{Key: "x"}} {
		text := flow.TypedTexts(step)[0]
		ok := &core.CommandResult{Success: true, Message: "Entered text: " + text, Data: text, Element: &core.ElementInfo{Text: text}}
		redactResult(step, ok)
		if ok.Message != "Entered text: "+text || ok.Data != text || ok.Element.Text != text {
			t.Errorf("%s: %+v, element %+v", step.Describe(), ok, ok.Element)
		}
		failed := &core.CommandResult{Message: "Could not type: " + text, Data: text, Element: &core.ElementInfo{Text: text}}
		redactResult(step, failed)
		if failed.Message != "Could not type: "+flow.RedactText(text) || failed.Data != text || failed.Element.Text != text {
			t.Errorf("%s failed: %+v, element %+v", step.Describe(), failed, failed.Element)
		}
	}
}

// hostileDriver fails or panics at every step that types, quoting the text,
// and answers copyTextFrom with copied.
type hostileDriver struct {
	*mock.Driver
	panics bool
	copied string
}

func (d *hostileDriver) Execute(step flow.Step) *core.CommandResult {
	if _, ok := step.(*flow.CopyTextFromStep); ok {
		return &core.CommandResult{Success: true, Data: d.copied}
	}
	texts := flow.TypedTexts(step)
	if len(texts) == 0 {
		return d.Driver.Execute(step)
	}
	msg := fmt.Sprintf("could not type %q", texts[0])
	if d.panics {
		panic(msg)
	}
	return core.ErrorResult(errors.New(msg), msg)
}

func hostileSession(t *testing.T, panics bool, copied string) *Session {
	t.Helper()
	s, err := NewSession(context.Background(), &hostileDriver{mock.New(mock.Config{}), panics, copied},
		RunnerConfig{OutputDir: t.TempDir(), Artifacts: ArtifactNever}, SessionConfig{})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(s.Close)
	return s
}

// A panic's message holds no text the step, or a step written inside it,
// typed, whether the text was written or came from a variable.
func TestSession_PanicHoldsNoTypedText(t *testing.T) {
	s := hostileSession(t, true, "")
	s.SetVar("PW", secretPW)
	s.SetVar("K", "q")
	flowOf := func(yaml string) flow.Flow { return mustFlow(t, "appId: a\n---\n"+yaml) }
	for name, c := range map[string]struct {
		out  *StepOutcome
		want string
	}{
		"a step":              {s.Execute(context.Background(), mustStep(t, "inputText: ${PW}")), "<redacted, 11 chars>"},
		"a key":               {s.Execute(context.Background(), mustStep(t, "pressKey: ${K}")), "<redacted, 1 chars>"},
		"nested in a runFlow": {s.Execute(context.Background(), mustStep(t, `{"runFlow": {"commands": [{"inputText": "${PW}"}]}}`)), "<redacted, 11 chars>"},
		"a flow":              {s.RunFlow(context.Background(), flowOf("- inputText: ${PW}\n")), "<redacted, 11 chars>"},
		"nested in a flow":    {s.RunFlow(context.Background(), flowOf("- runFlow:\n    commands:\n      - inputText: ${PW}\n")), "<redacted, 11 chars>"},
		"a flow's start hook": {s.RunFlow(context.Background(), mustFlow(t, "onFlowStart:\n  - inputText: ${PW}\n---\n- back\n")), "<redacted, 11 chars>"},
		"a test case":         {s.RunTestFlow(context.Background(), flowOf("- pressKey: ${K}\n"), TestFlowOptions{}), "<redacted, 1 chars>"},
	} {
		if !c.out.Panicked || c.out.Error == nil || c.out.Error.Message != `driver panic: could not type "`+c.want+`"` || c.out.Error.Type != "device" {
			t.Errorf("%s: %+v, error %+v", name, c.out, c.out.Error)
		}
	}
	if hits := filesHolding(t, s.OutputDir(), secretPW); len(hits) > 0 {
		t.Errorf("typed text written to %v", hits)
	}
}

// A test case's pasteText types the copied text through an inputText of its
// own, whose failure quotes it.
func TestPasteTextFailureHoldsNoCopiedText(t *testing.T) {
	for _, text := range []string{secretPW, "12"} {
		s := hostileSession(t, false, text)
		out := s.RunTestFlow(context.Background(), mustFlow(t, "appId: a\n---\n- copyTextFrom: A\n- pasteText\n"), TestFlowOptions{})
		if out.Success || !strings.Contains(out.Error.Message, flow.RedactText(text)) || strings.Contains(out.Error.Message, `"`+text+`"`) {
			t.Errorf("pasteText of %q: %+v, error %+v", text, out, out.Error)
		}
	}
}

// A runFlow that runs out of time names its last step by its description,
// which has a typed key's length.
func TestRunFlowTimeoutHoldsNoTypedKey(t *testing.T) {
	d := &mockDriver{executeFunc: func(step flow.Step) *core.CommandResult {
		time.Sleep(60 * time.Millisecond)
		return core.ErrorResult(context.DeadlineExceeded, "no answer")
	}}
	s, err := NewSession(context.Background(), d, RunnerConfig{OutputDir: t.TempDir(), Artifacts: ArtifactNever}, SessionConfig{})
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	out := s.Execute(context.Background(), mustStep(t, `{"runFlow": {"timeout": 20, "commands": [{"pressKey": "x"}]}}`))
	if out.Success || out.Error == nil || !strings.HasSuffix(out.Error.Message, "while executing: pressKey: <redacted, 1 chars>") {
		t.Errorf("%+v, error %+v", out, out.Error)
	}
}
