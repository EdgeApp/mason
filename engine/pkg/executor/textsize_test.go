package executor

import (
	"context"
	"errors"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/core"
	"github.com/devicelab-dev/maestro-runner/pkg/driver/mock"
	"github.com/devicelab-dev/maestro-runner/pkg/flow"
	"github.com/devicelab-dev/maestro-runner/pkg/report"
)

// textSizeDriver is the mock driver with an iOS text size it can set.
type textSizeDriver struct {
	*mock.Driver
	mu       sync.Mutex
	calls    []string
	setErr   error
	resetErr error
	endBlock chan struct{}
}

func (d *textSizeDriver) note(s string) {
	d.mu.Lock()
	defer d.mu.Unlock()
	d.calls = append(d.calls, s)
}

func (d *textSizeDriver) SetTextSize(size core.TextSize, appID string) (core.TextSizeResult, error) {
	d.note("set " + size.Name + " " + appID)
	if d.setErr != nil {
		return core.TextSizeResult{}, d.setErr
	}
	return core.TextSizeResult{Size: size.Name, Previous: "large", Scope: core.TextSizeScopeSimulator}, nil
}

func (d *textSizeDriver) ResetTextSize() (core.TextSizeResult, error) {
	d.note("reset")
	if d.resetErr != nil {
		return core.TextSizeResult{}, d.resetErr
	}
	return core.TextSizeResult{Size: core.TextSizeDevice, Previous: "accessibilityLarge", Scope: core.TextSizeScopeApp, AppID: "com.example.app"}, nil
}

func (d *textSizeDriver) EndTextSize() error {
	if d.endBlock != nil {
		<-d.endBlock
	}
	d.note("end")
	return nil
}

func (d *textSizeDriver) seen() string {
	d.mu.Lock()
	defer d.mu.Unlock()
	return strings.Join(d.calls, ", ")
}

func textSizeSession(t *testing.T, d core.Driver, env map[string]string) *Session {
	t.Helper()
	s, err := NewSession(context.Background(), d, RunnerConfig{OutputDir: t.TempDir(), Env: env}, SessionConfig{})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(s.Close)
	return s
}

// Each set registers one session-end undo, which calls EndTextSize (never
// ResetTextSize); a resetTextSize step clears it.
func TestTextSize_SetResetAndSessionEnd(t *testing.T) {
	for _, c := range []struct {
		name  string
		steps []string
		want  string // the driver calls, steps then cleanup
	}{
		{"nothing set", nil, ""},
		{"set", []string{"setTextSize: accessibilityLarge"}, "set accessibilityLarge , end"},
		{"set twice", []string{"setTextSize: small", "setTextSize: extraLarge"}, "set small , set extraLarge , end"},
		{"default is large", []string{"setTextSize: default"}, "set large , end"},
		{"from variables", []string{"setTextSize:\n  size: ${SIZE}\n  appId: ${APP}"}, "set accessibilityExtraLarge com.example.app, end"},
		{"reset by the flow", []string{"setTextSize: accessibilityLarge", "resetTextSize"}, "set accessibilityLarge , reset"},
		{"reset, then set again", []string{"setTextSize: small", "resetTextSize", "setTextSize: medium"}, "set small , reset, set medium , end"},
	} {
		t.Run(c.name, func(t *testing.T) {
			d := &textSizeDriver{Driver: mock.New(mock.Config{Platform: "ios"})}
			s := textSizeSession(t, d, map[string]string{"SIZE": "accessibilityExtraLarge", "APP": "com.example.app"})
			for _, y := range c.steps {
				if out := s.Execute(context.Background(), mustStep(t, y)); !out.Success {
					t.Fatalf("%s: %+v", y, out)
				}
			}
			s.Cleanup(context.Background())
			s.Cleanup(context.Background()) // nothing more
			if got := d.seen(); got != c.want {
				t.Errorf("calls = %q, want %q", got, c.want)
			}
		})
	}
}

func TestTextSize_ResultData(t *testing.T) {
	d := &textSizeDriver{Driver: mock.New(mock.Config{Platform: "ios"})}
	s := textSizeSession(t, d, nil)
	out := s.Execute(context.Background(), mustStep(t, "setTextSize: accessibilityExtraLarge"))
	data, _ := out.Data.(map[string]any)
	if !out.Success || data["size"] != "accessibilityExtraLarge" || data["previous"] != "large" || data["scope"] != "simulator" || data["appId"] != nil {
		t.Fatalf("set outcome = %+v", out)
	}
	if !strings.Contains(out.Message, "accessibilityExtraLarge on the simulator") {
		t.Errorf("message = %q", out.Message)
	}
	out = s.Execute(context.Background(), mustStep(t, "resetTextSize"))
	data, _ = out.Data.(map[string]any)
	if !out.Success || data["scope"] != "app" || data["appId"] != "com.example.app" || !strings.Contains(out.Message, "for com.example.app") {
		t.Fatalf("reset outcome = %+v", out)
	}
}

// A set that failed may have applied: the session's end still undoes it.
// A failed reset keeps the undo.
func TestTextSize_FailuresKeepTheUndo(t *testing.T) {
	d := &textSizeDriver{Driver: mock.New(mock.Config{Platform: "ios"}), setErr: errors.New("simctl: boom")}
	s := textSizeSession(t, d, nil)
	if out := s.Execute(context.Background(), mustStep(t, "setTextSize: small")); out.Success || out.Code != "" {
		t.Fatalf("a failed set = %+v", out)
	}
	d.resetErr = errors.New("relaunch failed")
	if out := s.Execute(context.Background(), mustStep(t, "resetTextSize")); out.Success {
		t.Fatalf("a failed reset succeeded: %+v", out)
	}
	s.Cleanup(context.Background())
	if got := d.seen(); got != "set small , reset, end" {
		t.Errorf("calls = %q", got)
	}
}

// The driver's own usage refusal (no app to relaunch) is USAGE and leaves
// nothing to undo; a bad size is USAGE before the driver.
func TestTextSize_UsageRefusals(t *testing.T) {
	d := &textSizeDriver{Driver: mock.New(mock.Config{Platform: "ios"}), setErr: &core.UsageError{Msg: "launch it first or name appId"}}
	s := textSizeSession(t, d, map[string]string{"SIZE": "huge"})
	out := s.Execute(context.Background(), mustStep(t, "setTextSize: small"))
	if out.Success || out.Code != codeUsage || !strings.Contains(out.Message, "launch it first") {
		t.Fatalf("outcome = %+v", out)
	}
	out = s.Execute(context.Background(), mustStep(t, "setTextSize: ${SIZE}"))
	if out.Success || out.Code != codeUsage || !strings.Contains(out.Message, "accessibilityLarge") {
		t.Fatalf("outcome = %+v", out)
	}
	s.Cleanup(context.Background())
	if got := d.seen(); got != "set small " {
		t.Errorf("calls = %q", got)
	}
}

func TestTextSize_UnsupportedDriver(t *testing.T) {
	for _, p := range []string{"android", "web"} {
		s := textSizeSession(t, mock.New(mock.Config{Platform: p}), nil)
		for _, y := range []string{"setTextSize: small", "resetTextSize"} {
			out := s.Execute(context.Background(), mustStep(t, y))
			if out.Success || out.Code != codeUnsupported || !strings.Contains(out.Message, "iOS only") || !strings.Contains(out.Message, p) {
				t.Fatalf("%s on %s: outcome = %+v", y, p, out)
			}
		}
	}
}

// An EndTextSize that hangs is abandoned at the cleanup's bound, and the
// rest of the cleanup still runs.
func TestTextSize_CleanupIsBounded(t *testing.T) {
	shortCleanup(t, 50*time.Millisecond)
	block := make(chan struct{})
	defer close(block)
	d := &textSizeDriver{Driver: mock.New(mock.Config{Platform: "ios"})}
	shaper := &stubShaper{}
	s, err := NewSession(context.Background(), d, RunnerConfig{OutputDir: t.TempDir()}, SessionConfig{TrafficShaper: shaper})
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	s.Execute(context.Background(), mustStep(t, "setTextSize: small"))
	s.Execute(context.Background(), mustStep(t, "setTrafficShape:\n  lossPct: 100"))
	d.endBlock = block
	start := time.Now()
	s.Cleanup(context.Background())
	if time.Since(start) > 2*time.Second {
		t.Fatalf("cleanup took %s", time.Since(start))
	}
	shaper.mu.Lock()
	defer shaper.mu.Unlock()
	if shaper.resets != 1 {
		t.Errorf("resetTrafficShape calls = %d, want 1", shaper.resets)
	}
}

// A flow file run (maestro-d test) reaches executeStep's case too.
func TestTextSize_FlowRun(t *testing.T) {
	d := &textSizeDriver{Driver: mock.New(mock.Config{Platform: "ios"})}
	runner := New(d, RunnerConfig{
		OutputDir: t.TempDir(), Artifacts: ArtifactNever,
		Device: report.Device{ID: "test", Platform: "ios"}, App: report.App{ID: "com.test"},
		RunnerVersion: "1.0.0", DriverName: "mock",
	})
	steps := []flow.Step{
		&flow.SetTextSizeStep{BaseStep: flow.BaseStep{StepType: flow.StepSetTextSize}, Size: "accessibilityLarge"},
		&flow.ResetTextSizeStep{BaseStep: flow.BaseStep{StepType: flow.StepResetTextSize}},
	}
	res, err := runner.Run(context.Background(), []flow.Flow{{SourcePath: "ts.yaml", Config: flow.Config{Name: "ts"}, Steps: steps}})
	if err != nil {
		t.Fatal(err)
	}
	if res.FailedFlows != 0 {
		t.Fatalf("flow failed: %+v", res)
	}
	if got := d.seen(); got != "set accessibilityLarge , reset" {
		t.Errorf("calls = %q", got)
	}
}
