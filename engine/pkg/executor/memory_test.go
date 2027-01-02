package executor

import (
	"context"
	"errors"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/core"
	"github.com/devicelab-dev/maestro-runner/pkg/driver/mock"
	"github.com/devicelab-dev/maestro-runner/pkg/flow"
	"github.com/devicelab-dev/maestro-runner/pkg/procmem"
	"github.com/devicelab-dev/maestro-runner/pkg/report"
)

func TestGetMemory_OnTheMock(t *testing.T) {
	s := deviceSession(t, wrappedDriver{mock.New(mock.Config{Platform: "ios"})}, SessionConfig{AppID: "com.app"})
	for step, name := range map[string]string{"getMemory": "com.app", "getMemory: com.other": "com.other", "getMemory:\n  process: web": "web"} {
		out := s.Execute(context.Background(), mustStep(t, step))
		d, ok := out.Data.(*MemoryResult)
		if !out.Success || !ok || !d.Running || d.Bytes != 64<<20 || d.Measure != procmem.MeasureFootprint || d.At == "" || d.Processes[0].Name != name {
			t.Errorf("%s: %+v %+v", step, out, d)
		}
	}
	out := s.Execute(context.Background(), mustStep(t, "getMemory: {process: mock.absent}"))
	if d := out.Data.(*MemoryResult); !out.Success || d.Running || d.Bytes != 0 || !strings.Contains(out.Message, "not running") {
		t.Errorf("absent: %+v", out)
	}
	if out := s.Execute(context.Background(), mustStep(t, "getMemory: {process: mock.fails}")); out.Success || !strings.Contains(out.Message, "does not answer") {
		t.Errorf("fails: %+v", out)
	}
}

// Without arguments it reads the app of the flow file it stands in, as
// launchApp does, and the session's outside one.
func TestGetMemory_TheFlowsOwnApp(t *testing.T) {
	var got []string
	d := &readingDriver{read: func(ts []procmem.Target) { got = append(got, ts[0].AppID) }}
	s := deviceSession(t, d, SessionConfig{AppID: "com.session"})
	child := mustFlow(t, "appId: com.child\n---\n- getMemory\n- runFlow: {commands: [getMemory]}\n- getMemory: com.other\n")
	if out := s.RunFlow(context.Background(), child); !out.Success {
		t.Fatalf("%+v", out)
	}
	s.Execute(context.Background(), mustStep(t, "getMemory"))
	for _, y := range []string{"appId: com.case\n---\n- getMemory\n", "name: no app\n---\n- getMemory\n"} {
		if out := s.RunTestFlow(context.Background(), mustFlow(t, y), TestFlowOptions{Artifacts: ArtifactNever}); !out.Success {
			t.Fatalf("%q: %+v", y, out)
		}
	}
	if want := "com.child com.child com.other com.session com.case com.session"; strings.Join(got, " ") != want {
		t.Errorf("read %q, want %s", got, want)
	}
}

// A flow's appId may be a variable, and a loop reads each pass's target.
func TestGetMemory_Variables(t *testing.T) {
	var got []string
	d := &readingDriver{read: func(ts []procmem.Target) { got = append(got, ts[0].AppID+ts[0].Process) }}
	s := deviceSession(t, d, SessionConfig{Env: map[string]string{"APP_ID": "com.var"}})
	for _, y := range []string{
		"appId: ${APP_ID}\n---\n- getMemory\n- runFlow: {commands: [getMemory]}\n",
		"appId: a.b\n---\n- evalScript: ${output.n = 0}\n- repeat:\n    times: 3\n    commands:\n      - evalScript: ${output.n = output.n + 1}\n      - getMemory: {process: 'p${output.n}'}\n",
	} {
		if out := s.RunFlow(context.Background(), mustFlow(t, y)); !out.Success {
			t.Fatalf("%q: %+v", y, out)
		}
	}
	if want := "com.var com.var p1 p2 p3"; strings.Join(got, " ") != want {
		t.Errorf("read %q, want %s", got, want)
	}
}

// A value that looks like a variable is taken as it is, once, in a flow's
// own steps too.
func TestMemorySteps_ExpandOnce(t *testing.T) {
	var mu sync.Mutex
	var got []string
	d := &readingDriver{read: func(ts []procmem.Target) {
		mu.Lock()
		defer mu.Unlock()
		got = append(got, ts[0].Process)
	}}
	s := deviceSession(t, d, SessionConfig{Env: map[string]string{"P": "${Q}", "Q": "twice"}})
	f := mustFlow(t, "appId: a.b\n---\n- getMemory: {process: '${P}'}\n- startMemorySampler: {targets: [{process: '${P}', label: x}]}\n- stopMemorySampler\n")
	if out := s.RunTestFlow(context.Background(), f, TestFlowOptions{Artifacts: ArtifactNever, Env: map[string]string{"P": "${Q}", "Q": "twice"}}); !out.Success {
		t.Fatalf("%+v", out)
	}
	if label := s.fr.ownMemory.Sampler().Summary().Targets["x"]; label.Process != "${Q}" {
		t.Errorf("the sampler reads %q", label.Process)
	}
	mu.Lock()
	defer mu.Unlock()
	if len(got) == 0 || got[0] != "${Q}" {
		t.Errorf("read %q", got)
	}
}

// readingDriver is the test mock with a source that tells what it reads.
type readingDriver struct {
	mockDriver
	read func([]procmem.Target)
}

func (d *readingDriver) MemorySource() (procmem.Source, error) {
	return sourceFunc(func(ts []procmem.Target) (procmem.Reading, error) {
		d.read(ts)
		return procmem.Reading{Usages: make([]procmem.Usage, len(ts))}, nil
	}), nil
}

// sourceDriver is the test mock with a MemorySource.
type sourceDriver struct {
	mockDriver
	err error
}

func (d *sourceDriver) MemorySource() (procmem.Source, error) { return nil, d.err }

func TestGetMemory_Refusals(t *testing.T) {
	for _, c := range []struct {
		driver core.Driver
		app    string
		code   string
		want   string
	}{
		{mock.New(mock.Config{}), "", codeUsage, "neither the flow nor the session has an app"},
		{&mockDriver{platformFunc: platform("web", false)}, "a", codeUnsupported, "the web driver cannot read"},
		{&sourceDriver{err: &core.UnsupportedError{Msg: "not on this device"}}, "a", codeUnsupported, "getMemory: not on this device"},
		{&sourceDriver{err: errors.New("boom")}, "a", "", "getMemory: boom"},
	} {
		s := deviceSession(t, c.driver, SessionConfig{AppID: c.app})
		out := s.Execute(context.Background(), mustStep(t, "runFlow: {commands: [{getMemory: {}}]}"))
		if out.Success {
			t.Errorf("%s: nested passed", c.want)
		}
		out = s.Execute(context.Background(), mustStep(t, "getMemory: {}"))
		if out.Success || out.Code != c.code || !strings.Contains(out.Message, c.want) {
			t.Errorf("%s: %+v", c.want, out)
		}
	}
}

const startApp = "startMemorySampler: {targets: [{appId: com.app}, {process: mock.absent, label: none}]}"

func TestMemorySampler_OnTheMock(t *testing.T) {
	s := deviceSession(t, mock.New(mock.Config{Platform: "ios"}), SessionConfig{Env: map[string]string{"P": "page"}})
	run := func(y string) *StepOutcome { return s.Execute(context.Background(), mustStep(t, y)) }
	for _, y := range []string{"getMemorySamples: {}", "stopMemorySampler: {}"} {
		if out := run(y); out.Success || out.Code != codeUsage || !strings.Contains(out.Message, "no memory sampler") {
			t.Errorf("%s before a start: %+v", y, out)
		}
	}
	for y, want := range map[string]string{
		"startMemorySampler: {targets: []}":                                   "1 to 16 targets",
		"startMemorySampler: {targets: [{process: '${NOPE}'}]}":               "neither appId nor process",
		"startMemorySampler: {targets: [{process: a}], intervalMs: 10}":       "intervalMs must be",
		"startMemorySampler: {targets: [{process: a}, {appId: b, label: a}]}": "two targets have the label",
	} {
		if out := run(y); out.Success || out.Code != codeUsage || !strings.Contains(out.Message, want) {
			t.Errorf("%s: %+v", y, out)
		}
	}
	out := run(startApp)
	d, ok := out.Data.(*MemorySamplerStarted)
	if !out.Success || !ok || d.IntervalMs != 1000 || d.Platform != "ios" || d.Targets[1].Label != "none" || d.StartedAt == "" {
		t.Fatalf("start: %+v", out)
	}
	if out := run(startApp); out.Success || out.Code != codeUsage || !strings.Contains(out.Message, "stopMemorySampler") {
		t.Errorf("a second start: %+v", out)
	}
	for _, y := range []string{"getMemorySamples: {limit: 5001}", "getMemorySamples: {limit: -1}", "getMemorySamples: {since: -1}"} {
		if out := run(y); out.Success || out.Code != codeUsage {
			t.Errorf("%s: %+v", y, out)
		}
	}
	var page *procmem.SamplePage
	for range 500 {
		page = run("getMemorySamples").Data.(*procmem.SamplePage)
		if len(page.Samples) > 0 {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if len(page.Samples) == 0 || !page.Running || !strings.Contains(string(page.Samples[0]), `"none":{"bytes":0,"processes":[]}`) {
		t.Errorf("samples: %+v", page)
	}
	first := run("stopMemorySampler")
	again := run("stopMemorySampler")
	sum := first.Data.(*procmem.SamplerSummary)
	if !first.Success || sum.Targets["com.app"].Count == 0 || sum.Targets["none"].Absent == 0 || again.Data.(*procmem.SamplerSummary).Readings != sum.Readings {
		t.Errorf("stop: %+v %+v", sum, again)
	}
	if page := run("getMemorySamples").Data.(*procmem.SamplePage); page.Running || len(page.Samples) == 0 {
		t.Errorf("after the stop: %+v", page)
	}
	if out := run("startMemorySampler: {targets: [{process: '${P}'}]}"); !out.Success || out.Data.(*MemorySamplerStarted).Targets[0].Label != "page" {
		t.Errorf("a start after the stop: %+v", out)
	}
	own := s.fr.ownMemory.Sampler()
	s.Close()
	if own.Summary().Running {
		t.Error("the session's own sampler outlived it")
	}
}

func TestMemorySampler_Refusals(t *testing.T) {
	for want, d := range map[string]core.Driver{
		"startMemorySampler: the web driver": &mockDriver{platformFunc: platform("web", false)},
		"startMemorySampler: boom":           &sourceDriver{err: errors.New("boom")},
	} {
		s := deviceSession(t, d, SessionConfig{})
		if out := s.Execute(context.Background(), mustStep(t, startApp)); out.Success || !strings.Contains(out.Message, want) {
			t.Errorf("%s: %+v", want, out)
		}
	}
	slot := &procmem.Slot{}
	slot.Close()
	s := deviceSession(t, mock.New(mock.Config{}), SessionConfig{MemorySamplers: slot})
	if out := s.Execute(context.Background(), mustStep(t, startApp)); out.Success || !strings.Contains(out.Message, "lease") {
		t.Errorf("ended lease: %+v", out)
	}
}

// The steps of one call share its limit, and another call has its own.
func TestGetMemorySamples_OneCallsLimit(t *testing.T) {
	fr := &FlowRunner{script: NewScriptEngine(), answers: true, memory: fullRing(t)}
	sizes := []int{}
	for range 3 {
		page := fr.executeGetMemorySamples(&flow.GetMemorySamplesStep{Limit: flow.MaxMemorySamples}).Data.(*procmem.SamplePage)
		n := 0
		for _, raw := range page.Samples {
			n += len(raw)
		}
		if !page.More {
			t.Error("more is false")
		}
		sizes = append(sizes, n)
	}
	if sizes[0] > maxMemoryStepBytes || sizes[0] < maxMemoryStepBytes/2 || sizes[0]+sizes[1]+sizes[2] > maxMemoryCallBytes {
		t.Errorf("sizes %v", sizes)
	}
}

// fullRing is a slot whose sampler has far more readings than an answer holds.
func fullRing(t *testing.T) *procmem.Slot {
	t.Helper()
	slot := &procmem.Slot{}
	t.Cleanup(slot.Close)
	full := make(chan struct{})
	n := 0
	src := sourceFunc(func([]procmem.Target) (procmem.Reading, error) {
		if n++; n == 120 {
			close(full)
		}
		return procmem.Reading{}, errors.New(strings.Repeat("x", 100<<10))
	})
	targets := []procmem.LabeledTarget{{Label: "a"}}
	if _, err := slot.Start(func() (procmem.Source, error) { return src, nil }, targets, time.Microsecond); err != nil {
		t.Fatal(err)
	}
	<-full
	return slot
}

type sourceFunc func([]procmem.Target) (procmem.Reading, error)

func (sourceFunc) Measure() string { return procmem.MeasurePSS }
func (sourceFunc) Close() error    { return nil }
func (f sourceFunc) Read(_ context.Context, ts []procmem.Target) (procmem.Reading, error) {
	return f(ts)
}

// cancelDriver cancels its flow in the first step after the sampler's start.
type cancelDriver struct {
	mockDriver
	source closingSource
}

func (d *cancelDriver) MemorySource() (procmem.Source, error) { return d.source, nil }

// closingSource closes read at its first reading and counts its closes.
type closingSource struct {
	read   chan<- struct{}
	closed *atomic.Int32
}

func (closingSource) Measure() string { return procmem.MeasurePSS }
func (s closingSource) Close() error  { s.closed.Add(1); return nil }
func (s closingSource) Read(ctx context.Context, _ []procmem.Target) (procmem.Reading, error) {
	s.read <- struct{}{}
	<-ctx.Done()
	return procmem.Reading{}, ctx.Err()
}

func TestMemorySampler_EndsWithACancelledFlow(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	read, closed := make(chan struct{}, 1), &atomic.Int32{}
	d := &cancelDriver{source: closingSource{read, closed}}
	running := false
	d.executeFunc = func(flow.Step) *core.CommandResult {
		<-read // the sampler is in the middle of a reading
		running = closed.Load() == 0
		cancel()
		return &core.CommandResult{Error: ctx.Err()}
	}
	f := mustFlow(t, "appId: a.b\n---\n- startMemorySampler: {targets: [{appId: a.b}]}\n- tapOn: x\n- tapOn: y\n")
	res, err := New(d, RunnerConfig{OutputDir: t.TempDir(), Artifacts: ArtifactNever, Device: report.Device{ID: "dev-1", Platform: "android"}, DriverName: "mock"}).
		Run(ctx, []flow.Flow{f})
	if err == nil && res.Status == report.StatusPassed {
		t.Errorf("the cancelled flow passed: %+v", res)
	}
	if !running || closed.Load() != 1 {
		t.Errorf("sampling at the cancel: %v; closed %d times after the flow", running, closed.Load())
	}
}

// A sampler ends with the test case that starts it, as in a local test,
// its readings stay, and one of the session's own goes on.
func TestMemorySampler_EndsWithItsTestCase(t *testing.T) {
	s := deviceSession(t, mock.New(mock.Config{}), SessionConfig{})
	starts := mustFlow(t, "appId: a.b\n---\n- startMemorySampler: {targets: [{appId: a.b}]}\n")
	run := func(f flow.Flow) *StepOutcome {
		return s.RunTestFlow(context.Background(), f, TestFlowOptions{Artifacts: ArtifactNever})
	}
	for i := range 2 {
		if out := run(starts); !out.Success {
			t.Fatalf("test case %d: %+v", i, out)
		}
		if s.fr.ownMemory.Sampler().Summary().Running {
			t.Errorf("test case %d left its sampler running", i)
		}
	}
	if out := s.Execute(context.Background(), mustStep(t, "getMemorySamples")); !out.Success {
		t.Errorf("its readings are gone: %+v", out)
	}
	s.Execute(context.Background(), mustStep(t, startApp))
	if out := run(mustFlow(t, "appId: a.b\n---\n- getMemorySamples\n")); !out.Success {
		t.Fatalf("%+v", out)
	}
	sampler := s.fr.ownMemory.Sampler()
	if !sampler.Summary().Running {
		t.Error("a test case ended the session's sampler")
	}
	s.Close()
	if sampler.Summary().Running {
		t.Error("it outlived the session")
	}
}
