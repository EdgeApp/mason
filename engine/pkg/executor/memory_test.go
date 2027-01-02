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
		{mock.New(mock.Config{}), "", codeUsage, "the session has no app"},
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
