package executor

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/aicheck"
	"github.com/devicelab-dev/maestro-runner/pkg/aicheck/aichecktest"
	"github.com/devicelab-dev/maestro-runner/pkg/audit"
	"github.com/devicelab-dev/maestro-runner/pkg/core"
	"github.com/devicelab-dev/maestro-runner/pkg/driver/mock"
	"github.com/devicelab-dev/maestro-runner/pkg/flow"
)

// stepRecSecret is API_TOKEN's value; no record may carry it.
const stepRecSecret = "tok-STEPREC-SECRET-7731"

// recSink collects one call's step records.
type recSink struct {
	mu   sync.Mutex
	recs []StepRecord
}

func (r *recSink) record(rec StepRecord) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.recs = append(r.recs, rec)
}

func (r *recSink) ctx(parent context.Context) context.Context {
	return WithStepRecorder(parent, r.record, nil)
}

func (r *recSink) all() []StepRecord {
	r.mu.Lock()
	defer r.mu.Unlock()
	return append([]StepRecord(nil), r.recs...)
}

// labels names each record as name[:text]@depth, a typed text as <length>.
func (r *recSink) labels() []string {
	var out []string
	for _, rec := range r.all() {
		l := rec.Name
		switch text := rec.Args["text"].(type) {
		case string:
			l += ":" + text
		case map[string]any:
			l += fmt.Sprintf(":<%v>", text["redacted"])
		}
		out = append(out, fmt.Sprintf("%s@%d", l, rec.Depth))
	}
	return out
}

// typingDriver is the mock driver that counts the steps it runs and keeps
// the text of every inputText it is asked to type.
type typingDriver struct {
	*mock.Driver
	mu       sync.Mutex
	executed int
	typed    []string
}

func (d *typingDriver) Execute(step flow.Step) *core.CommandResult {
	d.mu.Lock()
	d.executed++
	if in, ok := step.(*flow.InputTextStep); ok {
		d.typed = append(d.typed, in.Text)
	}
	d.mu.Unlock()
	return d.Driver.Execute(step)
}

func (d *typingDriver) executedCount() int {
	d.mu.Lock()
	defer d.mu.Unlock()
	return d.executed
}

func (d *typingDriver) typedTexts() []string {
	d.mu.Lock()
	defer d.mu.Unlock()
	return append([]string(nil), d.typed...)
}

func recSession(t *testing.T, platform string, sc SessionConfig) (*Session, *typingDriver) {
	t.Helper()
	d := &typingDriver{Driver: mock.New(mock.Config{Platform: platform})}
	s, err := NewSession(context.Background(), d, RunnerConfig{OutputDir: t.TempDir(), Artifacts: ArtifactNever}, sc)
	if err != nil {
		t.Fatalf("NewSession: %v", err)
	}
	t.Cleanup(s.Close)
	return s, d
}

func mustFlow(t *testing.T, yaml string) flow.Flow {
	t.Helper()
	f, err := flow.Parse([]byte(yaml), "steprec.yaml")
	if err != nil {
		t.Fatalf("flow.Parse: %v", err)
	}
	return *f
}

func argsJSON(t *testing.T, args map[string]any) string {
	t.Helper()
	b, err := json.Marshal(args)
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

// assertNoSecret fails when any record carries the token's value.
func assertNoSecret(t *testing.T, recs []StepRecord) {
	t.Helper()
	b, err := json.Marshal(recs)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(b), stepRecSecret) {
		t.Fatalf("a record carries the token's value: %s", b)
	}
}

// A step list's three steps make three records, not six: executeLocked
// records each and executeNestedStep skips it.
func TestStepRecord_ExecuteAllThreeSteps(t *testing.T) {
	s, _ := recSession(t, "android", SessionConfig{})
	sink := &recSink{}
	yamls := []string{"tapOn: Login", "inputText: hello", `assertTrue: "false"`}
	steps := make([]flow.Step, len(yamls))
	for i, y := range yamls {
		steps[i] = mustStep(t, y)
	}
	outs := s.ExecuteAll(sink.ctx(context.Background()), steps, true)
	recs := sink.all()
	if len(outs) != 3 || len(recs) != 3 {
		t.Fatalf("%d outcomes, %d records %v; want 3 and 3", len(outs), len(recs), sink.labels())
	}
	for i, rec := range recs {
		if want := audit.RedactStep(mustStep(t, yamls[i])); !reflect.DeepEqual(rec.Args, want) {
			t.Errorf("record %d args %v, want %v", i, rec.Args, want)
		}
		if rec.Name != string(steps[i].Type()) || rec.Depth != 0 || rec.Start.IsZero() || rec.DurationMs < 0 || rec.AI != nil {
			t.Errorf("record %d: %+v", i, rec)
		}
		if rec.Success != outs[i].Success {
			t.Errorf("record %d success %v, outcome %v", i, rec.Success, outs[i].Success)
		}
	}
	if got := argsJSON(t, recs[0].Args); got != `{"text":"Login"}` {
		t.Errorf("tapOn args %s", got)
	}
	if got := argsJSON(t, recs[1].Args); got != `{"text":{"redacted":5}}` {
		t.Errorf("inputText args %s", got)
	}
	if !recs[0].Success || recs[0].Error != "" || !recs[1].Success {
		t.Errorf("passing steps: %+v %+v", recs[0], recs[1])
	}
	if recs[2].Success || recs[2].Error == "" {
		t.Errorf("failing step: %+v", recs[2])
	}
}

// A step list's repeat of one tapOn: one repeat record and two tapOn records.
func TestStepRecord_ExecuteAllRepeat(t *testing.T) {
	s, _ := recSession(t, "android", SessionConfig{})
	sink := &recSink{}
	outs := s.ExecuteAll(sink.ctx(context.Background()), []flow.Step{
		mustStep(t, `{"repeat": {"times": 2, "commands": [{"tapOn": "X"}]}}`),
	}, false)
	if len(outs) != 1 || !outs[0].Success {
		t.Fatalf("%+v", outs)
	}
	want := []string{"tapOn:X@0", "tapOn:X@0", "repeat@0"}
	if got := sink.labels(); !reflect.DeepEqual(got, want) {
		t.Fatalf("records %v, want %v", got, want)
	}
	if got := argsJSON(t, sink.all()[2].Args); got != `{"times":"2"}` {
		t.Errorf("repeat args %s", got)
	}
}

// RunFlow records every executed step once at every depth, and nothing
// for the flow itself (the daemon writes the flow record).
func TestStepRecord_RunFlowNested(t *testing.T) {
	s, d := recSession(t, "android", SessionConfig{})
	sink := &recSink{}
	f := mustFlow(t, `appId: com.example.app
onFlowStart:
  - tapOn: Hook
---
- tapOn: A
- runFlow:
    commands:
      - tapOn: B
      - runFlow:
          commands:
            - tapOn: C
      - back
- inputText: d
`)
	out := s.RunFlow(sink.ctx(context.Background()), f)
	if !out.Success {
		t.Fatalf("%+v", out)
	}
	want := []string{
		"tapOn:Hook@1", "tapOn:A@1",
		"tapOn:B@2", "tapOn:C@3", "runFlow@2", "back@2", "runFlow@1",
		"inputText:<1>@1",
	}
	if got := sink.labels(); !reflect.DeepEqual(got, want) {
		t.Fatalf("records %v, want %v", got, want)
	}
	// One record per executed step: each step the driver ran, plus the two
	// runFlow steps around them.
	if n := d.executedCount(); n+2 != len(want) {
		t.Fatalf("the driver ran %d steps, want %d", n, len(want)-2)
	}
	for _, rec := range sink.all() {
		if !rec.Success {
			t.Errorf("record failed: %+v", rec)
		}
	}
}

// A test case records its hook, its top-level steps, a repeat and both
// passes of its child, a nested runFlow and each of its steps, once each;
// a step its platform gate skips is not recorded.
func TestStepRecord_RunTestFlow(t *testing.T) {
	s, _ := recSession(t, "android", SessionConfig{})
	sink := &recSink{}
	f := mustFlow(t, `appId: com.example.app
onFlowStart:
  - tapOn: Hook
---
- tapOn: Top
- repeat:
    times: 2
    commands:
      - tapOn: Again
- runFlow:
    commands:
      - tapOn: Inner
      - back
- tapOn:
    text: Gated
    platform: ios
`)
	out := s.RunTestFlow(sink.ctx(context.Background()), f, TestFlowOptions{Artifacts: ArtifactNever})
	if !out.Success {
		t.Fatalf("%+v", out)
	}
	want := []string{
		"tapOn:Hook@0", "tapOn:Top@0",
		"tapOn:Again@0", "tapOn:Again@0", "repeat@0",
		"tapOn:Inner@1", "back@1", "runFlow@0",
	}
	if got := sink.labels(); !reflect.DeepEqual(got, want) {
		t.Fatalf("records %v, want %v", got, want)
	}
	if out.TestReport == nil || out.TestReport.Steps.Skipped != 1 {
		t.Fatalf("the gated step was not skipped: %+v", out.TestReport)
	}
}

// A typed API_TOKEN set in a flow's env is recorded as the length of the text
// as written, ${API_TOKEN}, wherever the step runs and on both passes of a
// repeat; the driver gets its value.
func TestStepRecord_StepAsWritten(t *testing.T) {
	const written = `{"text":{"redacted":12}}`
	check := func(t *testing.T, sink *recSink, d *typingDriver, wantInputs int) {
		t.Helper()
		recs := sink.all()
		inputs := 0
		for _, rec := range recs {
			if rec.Name != string(flow.StepInputText) {
				continue
			}
			inputs++
			if got := argsJSON(t, rec.Args); got != written {
				t.Errorf("inputText@%d recorded %s, want %s", rec.Depth, got, written)
			}
		}
		if inputs != wantInputs {
			t.Fatalf("%d inputText records %v, want %d", inputs, sink.labels(), wantInputs)
		}
		typed := d.typedTexts()
		if len(typed) != wantInputs {
			t.Fatalf("typed %d times, want %d", len(typed), wantInputs)
		}
		for _, text := range typed {
			if text != stepRecSecret {
				t.Fatalf("the driver typed %q, not the expanded token", text)
			}
		}
		assertNoSecret(t, recs)
	}

	t.Run("test case", func(t *testing.T) {
		s, d := recSession(t, "android", SessionConfig{})
		sink := &recSink{}
		f := mustFlow(t, `appId: com.example.app
env:
  API_TOKEN: `+stepRecSecret+`
---
- inputText: ${API_TOKEN}
- runFlow:
    commands:
      - inputText: ${API_TOKEN}
- repeat:
    times: 2
    commands:
      - inputText: ${API_TOKEN}
`)
		if out := s.RunTestFlow(sink.ctx(context.Background()), f, TestFlowOptions{}); !out.Success {
			t.Fatalf("%+v", out)
		}
		check(t, sink, d, 4)
		if recs := sink.all(); recs[0].Depth != 0 || recs[1].Depth != 1 {
			t.Fatalf("depths: %v", sink.labels())
		}
	})

	t.Run("flow", func(t *testing.T) {
		s, d := recSession(t, "android", SessionConfig{})
		sink := &recSink{}
		f := mustFlow(t, `appId: com.example.app
env:
  API_TOKEN: `+stepRecSecret+`
---
- runFlow:
    commands:
      - inputText: ${API_TOKEN}
`)
		if out := s.RunFlow(sink.ctx(context.Background()), f); !out.Success {
			t.Fatalf("%+v", out)
		}
		check(t, sink, d, 1)
	})

	t.Run("step list", func(t *testing.T) {
		s, d := recSession(t, "android", SessionConfig{Env: map[string]string{"API_TOKEN": stepRecSecret}})
		sink := &recSink{}
		outs := s.ExecuteAll(sink.ctx(context.Background()), []flow.Step{
			mustStep(t, "inputText: ${API_TOKEN}"),
			mustStep(t, `{"repeat": {"times": 2, "commands": [{"inputText": "${API_TOKEN}"}]}}`),
			mustStep(t, `{"runFlow": {"env": {"API_TOKEN": "`+stepRecSecret+`"}, "commands": [{"inputText": "${API_TOKEN}"}]}}`),
		}, false)
		if len(outs) != 3 || !outs[2].Success {
			t.Fatalf("%+v", outs)
		}
		check(t, sink, d, 4)
	})
}

// A one-shot's own step is not recorded (the daemon's handler writes its
// record); the steps nested in a compound one are, each once
// (1.harness-review.3). Calls without a recorder record nothing and still
// run.
func TestStepRecord_ExecuteAndNoRecorder(t *testing.T) {
	s, _ := recSession(t, "android", SessionConfig{})
	sink := &recSink{}
	ctx := sink.ctx(context.Background())
	for _, y := range []string{"tapOn: Login", `{"repeat": {"times": 2, "commands": [{"tapOn": "X"}]}}`, "runFlow:\n  commands:\n    - back"} {
		if out := s.Execute(ctx, mustStep(t, y)); !out.Success {
			t.Fatalf("%q: %+v", y, out)
		}
	}
	if got, want := sink.labels(), []string{"tapOn:X@0", "tapOn:X@0", "back@1"}; !reflect.DeepEqual(got, want) {
		t.Fatalf("Execute recorded %v, want %v", got, want)
	}

	if StepRecorderFrom(context.Background()) != nil {
		t.Fatal("a bare context has a recorder")
	}
	outs := s.ExecuteAll(context.Background(), []flow.Step{mustStep(t, "tapOn: A"), mustStep(t, `{"repeat": {"times": 2, "commands": [{"tapOn": "X"}]}}`)}, false)
	if len(outs) != 2 || !outs[0].Success || !outs[1].Success {
		t.Fatalf("%+v", outs)
	}
	if out := s.RunFlow(context.Background(), mustFlow(t, "appId: a\n---\n- tapOn: B\n- runFlow:\n    commands:\n      - back\n")); !out.Success {
		t.Fatalf("%+v", out)
	}
	if out := s.RunTestFlow(context.Background(), mustFlow(t, "appId: a\n---\n- tapOn: B\n"), TestFlowOptions{}); !out.Success {
		t.Fatalf("%+v", out)
	}
	if s.fr.stepRec != nil || s.fr.recordedByCaller {
		t.Fatalf("recorder state left: %+v %v", s.fr.stepRec, s.fr.recordedByCaller)
	}
}

// An ended session records nothing.
func TestStepRecord_EndedSessionRecordsNothing(t *testing.T) {
	s, _ := recSession(t, "android", SessionConfig{})
	s.Close()
	sink := &recSink{}
	ctx := sink.ctx(context.Background())
	_ = s.ExecuteAll(ctx, []flow.Step{mustStep(t, "tapOn: A")}, false)
	_ = s.RunFlow(ctx, mustFlow(t, "appId: a\n---\n- tapOn: B\n"))
	if recs := sink.all(); len(recs) != 0 {
		t.Fatalf("ended session recorded %v", sink.labels())
	}
}

// An AI check's record is a success carrying the *aicheck.Result, whatever
// the verdict: the daemon maps the verdict and costs.
func TestStepRecord_AIChecks(t *testing.T) {
	for _, tc := range []struct {
		noul    float64
		verdict string
	}{{0.5, aicheck.Unsure}, {0.1, aicheck.Fail}, {0.9, aicheck.Pass}} {
		t.Run(tc.verdict, func(t *testing.T) {
			fake := aichecktest.New(t, map[string]aichecktest.Answer{
				aicheck.ModelJev:    {Noul: aichecktest.Noul(tc.noul), InputTokens: 1000},
				aicheck.ModelHaiku:  {Verdict: aicheck.Pass, Confidence: 0.1, InputTokens: 1000, OutputTokens: 10},
				aicheck.ModelSonnet: {Verdict: aicheck.Pass, Confidence: 0.1, InputTokens: 1000, OutputTokens: 10},
				aicheck.ModelOpus:   {Verdict: aicheck.Pass, Confidence: 0.1, InputTokens: 1000, OutputTokens: 10},
			})
			s, _ := aiSession(t, fake, newShotDriver("android"), nil)

			sink := &recSink{}
			outs := s.ExecuteAll(sink.ctx(context.Background()), []flow.Step{mustStep(t, "assertWithAI: A sign-in form is on screen")}, false)
			recs := sink.all()
			if len(outs) != 1 || len(recs) != 1 {
				t.Fatalf("%d outcomes, %d records", len(outs), len(recs))
			}
			res, ok := outs[0].Data.(*aicheck.Result)
			rec := recs[0]
			if !ok || rec.AI != res || !rec.Success || rec.Error != "" || rec.Name != string(flow.StepAssertWithAI) {
				t.Fatalf("record %+v, outcome data %T", rec, outs[0].Data)
			}
			if rec.AI.Verdict != tc.verdict {
				t.Fatalf("verdict %s, want %s", rec.AI.Verdict, tc.verdict)
			}
			cost := 0.0
			for _, e := range rec.AI.Escalations {
				cost += e.CostUSD
			}
			if cost <= 0 {
				t.Fatalf("no escalation cost: %+v", rec.AI.Escalations)
			}
			if got := argsJSON(t, rec.Args); got != `{"assertion":"A sign-in form is on screen"}` {
				t.Fatalf("args %s", got)
			}

			// In a test case, executeStep's path records the same way.
			sink = &recSink{}
			out := s.RunTestFlow(sink.ctx(context.Background()), mustFlow(t, "appId: a\n---\n- assertWithAI: A sign-in form is on screen\n"), TestFlowOptions{})
			recs = sink.all()
			if !out.Success || len(recs) != 1 {
				t.Fatalf("test case: %+v, records %v", out, sink.labels())
			}
			if rec := recs[0]; !rec.Success || rec.AI == nil || rec.Depth != 0 || rec.Name != string(flow.StepAssertWithAI) {
				t.Fatalf("test case record %+v", rec)
			}
			// The test case runs with the session's checker.
			if rec := recs[0]; rec.AI.Verdict != tc.verdict || len(rec.AI.Escalations) == 0 {
				t.Fatalf("test case verdict %s, escalations %+v", rec.AI.Verdict, rec.AI.Escalations)
			}
		})
	}
}

// Two sessions on two devices running at once each get only their own
// records: the recorder belongs to the call.
func TestStepRecord_TwoSessionsAtOnce(t *testing.T) {
	const rounds = 20
	type run struct {
		s    *Session
		sink *recSink
		tag  string
	}
	var runs []run
	for _, tag := range []string{"one", "two"} {
		s, _ := recSession(t, "android", SessionConfig{})
		runs = append(runs, run{s: s, sink: &recSink{}, tag: tag})
	}
	var wg sync.WaitGroup
	for _, r := range runs {
		wg.Add(1)
		go func(r run) {
			defer wg.Done()
			ctx := r.sink.ctx(context.Background())
			for i := 0; i < rounds; i++ {
				_ = r.s.ExecuteAll(ctx, []flow.Step{mustStep(t, "tapOn: "+r.tag)}, false)
				_ = r.s.RunTestFlow(ctx, mustFlow(t, "appId: a\n---\n- tapOn: "+r.tag+"\n"), TestFlowOptions{})
				_ = r.s.RunFlow(ctx, mustFlow(t, "appId: a\n---\n- tapOn: "+r.tag+"\n"))
			}
		}(r)
	}
	wg.Wait()
	for _, r := range runs {
		recs := r.sink.all()
		if len(recs) != 3*rounds {
			t.Fatalf("%s: %d records, want %d", r.tag, len(recs), 3*rounds)
		}
		for _, rec := range recs {
			if rec.Args["text"] != r.tag {
				t.Fatalf("%s got another session's record: %+v", r.tag, rec)
			}
		}
	}
}

// The recorder is cleared when the call returns: a later call without one
// reaches no earlier recorder.
func TestStepRecord_ClearedAfterCall(t *testing.T) {
	s, _ := recSession(t, "android", SessionConfig{})
	sink := &recSink{}
	ctx := sink.ctx(context.Background())
	_ = s.ExecuteAll(ctx, []flow.Step{mustStep(t, "tapOn: A")}, false)
	if s.fr.stepRec != nil || s.fr.recordedByCaller {
		t.Fatal("ExecuteAll left its recorder on the flow runner")
	}
	_ = s.RunTestFlow(ctx, mustFlow(t, "appId: a\n---\n- tapOn: B\n"), TestFlowOptions{})
	if s.fr.stepRec != nil {
		t.Fatal("RunTestFlow left its recorder on the flow runner")
	}
	_ = s.RunFlow(ctx, mustFlow(t, "appId: a\n---\n- tapOn: C\n"))
	if s.fr.stepRec != nil {
		t.Fatal("RunFlow left its recorder on the flow runner")
	}
	before := len(sink.all())
	if before != 3 {
		t.Fatalf("records %v, want 3", sink.labels())
	}
	_ = s.ExecuteAll(context.Background(), []flow.Step{mustStep(t, "tapOn: D")}, false)
	_ = s.RunTestFlow(context.Background(), mustFlow(t, "appId: a\n---\n- tapOn: E\n"), TestFlowOptions{})
	_ = s.RunFlow(context.Background(), mustFlow(t, "appId: a\n---\n- tapOn: F\n"))
	_ = s.Execute(context.Background(), mustStep(t, "tapOn: G"))
	if got := len(sink.all()); got != before {
		t.Fatalf("a call without a recorder reached the earlier one: %v", sink.labels())
	}
}

// A nil recorder takes no snapshot and fires nothing; a failure without an
// error value records the result's message.
func TestStepRecord_CallRecorderEdges(t *testing.T) {
	var none *callRecorder
	step := mustStep(t, "tapOn: A")
	if none.asWritten(step) != nil {
		t.Fatal("nil recorder took a snapshot")
	}
	none.record(0, nil, step, nil, &core.CommandResult{Success: true}, time.Now())

	sink := &recSink{}
	c := &callRecorder{fire: sink.record, shots: map[flow.Step]map[string]any{}}
	first := c.asWritten(step)
	step.(*flow.TapOnStep).Selector.Text = "rewritten"
	if again := c.asWritten(step); !reflect.DeepEqual(again, first) || again["text"] != "A" {
		t.Fatalf("snapshot not cached: %v", again)
	}
	c.record(0, nil, step, first, nil, time.Now())
	c.record(2, nil, step, first, &core.CommandResult{Success: false, Message: "no element"}, time.Now())
	c.record(1, nil, step, first, &core.CommandResult{Success: false, Error: fmt.Errorf("lost"), Message: "tap failed"}, time.Now())
	recs := sink.all()
	if len(recs) != 2 {
		t.Fatalf("records %v, want 2 (a nil result fires nothing)", sink.labels())
	}
	if recs[0].Error != "no element" || recs[0].Depth != 2 || recs[0].Success {
		t.Fatalf("message-only failure: %+v", recs[0])
	}
	if recs[1].Error != "tap failed (cause: lost)" || recs[1].Name != "tapOn" {
		t.Fatalf("error failure: %+v", recs[1])
	}
}

// A step that ends once the caller's policy has denied the call is
// refused with the denial's reason, whatever its own result; each record
// takes the secret-named variables of the engine it ran under into the
// call's Secrets.
func TestStepRecord_DenialAndSecrets(t *testing.T) {
	sink := &recSink{}
	sec := &audit.Secrets{}
	p := &CallerPolicy{}
	c := &callRecorder{fire: sink.record, shots: map[flow.Step]map[string]any{}, policy: p, secrets: sec}
	se := NewScriptEngine()
	defer se.Close()
	se.SetVariable("API_TOKEN", stepRecSecret)
	se.SetVariable("API_HOST", "host.example")
	step := mustStep(t, "tapOn: A")
	c.record(0, se, step, nil, &core.CommandResult{Success: false, Message: "Element not found: " + stepRecSecret + " on host.example"}, time.Now())
	p.deny(PolicyDenial{Reason: "runShell needs a permission"})
	c.record(1, se, step, nil, &core.CommandResult{Success: true}, time.Now())
	recs := sink.all()
	if len(recs) != 2 || recs[0].Refused || recs[0].Success {
		t.Fatalf("records %+v", recs)
	}
	if !recs[1].Refused || recs[1].Success || recs[1].Error != "runShell needs a permission" || recs[1].Depth != 1 {
		t.Fatalf("after the denial: %+v", recs[1])
	}
	if got := sec.Scrub(recs[0].Error); got != "Element not found: [redacted] on host.example" {
		t.Fatalf("scrubbed %q", got)
	}
}

// echoDriver answers every inputText with a failure that repeats the text,
// in its message and its error, as a driver's "Entered text: …" does.
type echoDriver struct{ *mock.Driver }

func (d *echoDriver) Execute(step flow.Step) *core.CommandResult {
	if in, ok := step.(*flow.InputTextStep); ok {
		return &core.CommandResult{
			Message: "Entered text: " + in.Text,
			Error:   fmt.Errorf("could not type %q into the field", in.Text),
		}
	}
	return d.Driver.Execute(step)
}

// A record holds the typed text as its length in its args, and its error and
// the step's answer carry the engine's "<redacted, N chars>" placeholder.
func TestStepRecord_HoldsNoTypedText(t *testing.T) {
	const typed = "hunter2pin"
	d := &echoDriver{Driver: mock.New(mock.Config{Platform: "android"})}
	s, err := NewSession(context.Background(), d, RunnerConfig{OutputDir: t.TempDir(), Artifacts: ArtifactNever}, SessionConfig{})
	if err != nil {
		t.Fatalf("NewSession: %v", err)
	}
	t.Cleanup(s.Close)
	sink := &recSink{}
	outs := s.ExecuteAll(sink.ctx(context.Background()), []flow.Step{mustStep(t, "inputText: "+typed)}, true)
	recs := sink.all()
	if len(outs) != 1 || len(recs) != 1 {
		t.Fatalf("%d outcomes, %d records %v; want 1 and 1", len(outs), len(recs), sink.labels())
	}
	if got := argsJSON(t, recs[0].Args); got != `{"text":{"redacted":10}}` {
		t.Errorf("record args %s, want the typed text's length", got)
	}
	if recs[0].Success || !strings.Contains(recs[0].Error, "<redacted, 10 chars>") || strings.Contains(recs[0].Error, typed) {
		t.Errorf("record error %q, want the placeholder and no typed text", recs[0].Error)
	}
	answer, err := json.Marshal(outs[0])
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(answer), typed) {
		t.Errorf("the step answer carries the typed text: %s", answer)
	}
	t.Logf("record args %s, error %q; answer %s", argsJSON(t, recs[0].Args), recs[0].Error, answer)
}

// However often a repeat runs a flow file, the call's Secrets know after the
// last pass what they knew after the first: the same names, references and
// values.
func TestStepRecord_RepeatedFileAddsNothing(t *testing.T) {
	s, d := recSession(t, "android", SessionConfig{})
	file := filepath.Join(t.TempDir(), "sub.yaml")
	body := "env:\n  LOGIN: ${ACCOUNT}\n---\n- defineVariables:\n    NICK: ${LOGIN}\n" +
		"- inputText: ${NICK}\n- pressKey: ${K}\n" + strings.Repeat("- tapOn: A\n", 7)
	if err := os.WriteFile(file, []byte(body), 0o600); err != nil {
		t.Fatal(err)
	}
	s.SetVar("ACCOUNT", "ada-lovelace")
	s.SetVar("K", "q")
	sec := &audit.Secrets{}
	var passes [][3]int
	ctx := WithStepRecorder(context.Background(), func(rec StepRecord) {
		if rec.Name == string(flow.StepRunFlow) {
			names, followed, values := sec.Counts()
			passes = append(passes, [3]int{names, followed, values})
		}
	}, sec)
	if out := s.Execute(ctx, mustStep(t, `{"repeat": {"times": 1000, "commands": [{"runFlow": "`+file+`"}]}}`)); !out.Success {
		t.Fatalf("%+v", out.Error)
	}
	if len(passes) != 1000 || len(d.typedTexts()) != 1000 || d.typedTexts()[999] != "ada-lovelace" {
		t.Fatalf("%d passes typed %d texts", len(passes), len(d.typedTexts()))
	}
	// NICK, LOGIN, ACCOUNT and K; NICK to LOGIN to ACCOUNT; one text and one key.
	if want := [3]int{4, 2, 2}; passes[0] != want || passes[999] != want {
		t.Errorf("names, followed, values: %v after the first pass, %v after the last, want %v", passes[0], passes[999], want)
	}
}
