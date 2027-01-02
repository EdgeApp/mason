package executor

import (
	"context"
	"errors"
	"strings"
	"testing"

	"github.com/devicelab-dev/maestro-runner/pkg/core"
	"github.com/devicelab-dev/maestro-runner/pkg/driver/mock"
	"github.com/devicelab-dev/maestro-runner/pkg/procmem"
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

type sourceFunc func([]procmem.Target) (procmem.Reading, error)

func (sourceFunc) Measure() string { return procmem.MeasurePSS }
func (sourceFunc) Close() error    { return nil }
func (f sourceFunc) Read(_ context.Context, ts []procmem.Target) (procmem.Reading, error) {
	return f(ts)
}
