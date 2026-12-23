package executor

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/core"
	"github.com/devicelab-dev/maestro-runner/pkg/driver/mock"
	"github.com/devicelab-dev/maestro-runner/pkg/flow"
	"github.com/devicelab-dev/maestro-runner/pkg/report"
)

// emulatingDriver is the mock driver with a device emulation.
type emulatingDriver struct {
	*mock.Driver
	mu          sync.Mutex
	calls       []string
	state       flow.DeviceEmulation
	unsupported []string
	unsupErr    error
	fail        error
	endBlock    chan struct{}
	endPanic    bool
	endErr      error // what the restore answers
	endCtx      error // the restore's context, as it started
}

func newEmulatingDriver(platform string) *emulatingDriver {
	return &emulatingDriver{Driver: mock.New(mock.Config{Platform: platform})}
}

func (d *emulatingDriver) note(format string, args ...any) {
	d.mu.Lock()
	defer d.mu.Unlock()
	d.calls = append(d.calls, fmt.Sprintf(format, args...))
}

func (d *emulatingDriver) seen() string {
	d.mu.Lock()
	defer d.mu.Unlock()
	return strings.Join(d.calls, " | ")
}

func (d *emulatingDriver) Execute(step flow.Step) *core.CommandResult {
	d.note("%s", step.Type())
	return d.Driver.Execute(step)
}

func (d *emulatingDriver) UnsupportedEmulation(flow.DeviceEmulation) ([]string, error) {
	return d.unsupported, d.unsupErr
}

func (d *emulatingDriver) SetDeviceEmulation(want flow.DeviceEmulation, sessionApp string) *core.CommandResult {
	d.note("set %s app=%s", want, sessionApp)
	if d.fail != nil {
		return &core.CommandResult{Error: d.fail, Message: d.fail.Error()}
	}
	d.state = d.state.Merge(want)
	return &core.CommandResult{Success: true}
}

func (d *emulatingDriver) ResetDeviceEmulation(keys []string) *core.CommandResult {
	d.note("reset %s", strings.Join(keys, ","))
	if d.fail != nil {
		return &core.CommandResult{Error: d.fail, Message: d.fail.Error()}
	}
	d.state = d.state.Without(keys)
	return &core.CommandResult{Success: true}
}

func (d *emulatingDriver) DeviceEmulation() flow.DeviceEmulation { return d.state }

func (d *emulatingDriver) EndDeviceEmulation(ctx context.Context) error {
	d.mu.Lock()
	d.endCtx = ctx.Err()
	d.mu.Unlock()
	if d.endBlock != nil {
		<-d.endBlock
	}
	d.note("end")
	if d.endPanic {
		panic("restore")
	}
	return d.endErr
}

const setContrast = "setDeviceEmulation: {mediaFeatures: {prefers-contrast: more}}"

// The three steps expand and check their values, and each answers the
// emulation in force.
func TestDeviceEmulation_StepsAnswerTheState(t *testing.T) {
	d := newEmulatingDriver("web")
	s := textSizeSession(t, d, map[string]string{"TZ": "Asia/Tokyo", "LANG_TAG": "en_GB", "MOTION": "reduce", "KEY": "timezone", "MEDIA": "print", "APP": "com.example.app"})
	for _, c := range []struct{ step, data, message string }{
		{"getDeviceEmulation", `{"mediaFeatures":{}}`, "device emulation: none"},
		{"setDeviceEmulation: {timezone: '${TZ}', locale: '${LANG_TAG}', appId: '${APP}', media: '${MEDIA}', mediaFeatures: {prefers-reduced-motion: '${MOTION}'}}",
			`{"appId":"com.example.app","locale":"en-GB","media":"print","mediaFeatures":{"prefers-reduced-motion":"reduce"},"timezone":"Asia/Tokyo"}`,
			"device emulation: timezone Asia/Tokyo, locale en-GB for com.example.app, prefers-reduced-motion reduce, media print"},
		{"resetDeviceEmulation: {keys: ['${KEY}', media, locale]}", `{"mediaFeatures":{"prefers-reduced-motion":"reduce"}}`, "device emulation: prefers-reduced-motion reduce"},
		{"resetDeviceEmulation", `{"mediaFeatures":{}}`, "device emulation: none"},
	} {
		out := s.Execute(context.Background(), mustStep(t, c.step))
		data, _ := json.Marshal(out.Data)
		if !out.Success || string(data) != c.data || out.Message != c.message {
			t.Errorf("%s = %s, %q (%+v)", c.step, data, out.Message, out.Error)
		}
	}
}

func TestDeviceEmulation_Refusals(t *testing.T) {
	d := newEmulatingDriver("android")
	d.unsupported = []string{"touch", "safeAreaInsets"}
	s := textSizeSession(t, d, map[string]string{"BAD": "Mars/X"})
	for _, c := range []struct{ step, code, message string }{
		{"setDeviceEmulation: {timezone: '${BAD}'}", codeUsage, "IANA time zone"},
		{"resetDeviceEmulation: {keys: ['${BAD}']}", codeUsage, `no key "Mars/X"`},
		{"setDeviceEmulation: {timezone: '${ZNOE}', locale: en-GB}", codeUsage, "timezone is empty: ${ZNOE} expands to nothing"},
		{"setDeviceEmulation: {locale: '${ZNOE}', media: print}", codeUsage, "locale is empty"},
		{"setDeviceEmulation: {media: '${ZNOE}', timezone: UTC}", codeUsage, "media is empty"},
		{"setDeviceEmulation: {locale: de, appId: '${ZNOE}'}", codeUsage, "appId is empty"},
		{"setDeviceEmulation: {touch: {enabled: true}, safeAreaInsets: {top: 3}, timezone: UTC}", codeUnsupported,
			"setDeviceEmulation: this android device cannot emulate touch, safeAreaInsets; nothing was changed"},
	} {
		out := s.Execute(context.Background(), mustStep(t, c.step))
		if out.Success || out.Code != c.code || !strings.Contains(out.Message, c.message) {
			t.Errorf("%s = %+v", c.step, out)
		}
	}
	d.unsupErr = errors.New("adb: gone")
	if out := s.Execute(context.Background(), mustStep(t, setContrast)); out.Success || out.Code != "" || !strings.Contains(out.Message, "adb: gone") {
		t.Errorf("a failed check = %+v", out)
	}
	d.unsupErr, d.unsupported, d.fail = nil, nil, &core.UsageError{Msg: "no app to set the locale of"}
	if out := s.Execute(context.Background(), mustStep(t, "setDeviceEmulation: {locale: de}")); out.Success || out.Code != codeUsage {
		t.Errorf("the driver's usage refusal = %+v", out)
	}
	if got := d.seen(); got != "set locale de app=" {
		t.Errorf("calls = %q", got)
	}
}

// A driver without the interface refuses all three steps, and a dark mode
// it set needs no undo from here.
func TestDeviceEmulation_DriverWithoutIt(t *testing.T) {
	s := textSizeSession(t, mock.New(mock.Config{Platform: "macos"}), nil)
	for _, y := range []string{setContrast, "resetDeviceEmulation", "getDeviceEmulation"} {
		if out := s.Execute(context.Background(), mustStep(t, y)); out.Success || out.Code != codeUnsupported || !strings.Contains(out.Message, "macos device's driver has no device emulation") {
			t.Errorf("%s = %+v", y, out)
		}
	}
	if out := s.Execute(context.Background(), mustStep(t, "setDarkMode: true")); !out.Success {
		t.Errorf("setDarkMode = %+v", out)
	}
	s.Cleanup(context.Background())
}

func TestDeviceEmulation_SessionEnd(t *testing.T) {
	for _, c := range []struct {
		name  string
		steps []string
		fail  bool
		want  string
	}{
		{"nothing set", []string{"getDeviceEmulation", "assertDarkMode"}, false, "assertDarkMode"},
		{"set", []string{setContrast}, false, "set prefers-contrast more app= | end"},
		{"a failed set", []string{setContrast}, true, "set prefers-contrast more app= | end"},
		{"setDarkMode", []string{"setDarkMode: true"}, false, "setDarkMode | end"},
		{"toggleDarkMode", []string{"toggleDarkMode"}, false, "toggleDarkMode | end"},
		{"reset", []string{setContrast, "resetDeviceEmulation"}, false, "set prefers-contrast more app= | reset "},
		{"one key reset", []string{setContrast, "resetDeviceEmulation: {keys: [timezone]}"}, false, "set prefers-contrast more app= | reset timezone | end"},
		{"a failed reset", []string{"setDarkMode: true", "resetDeviceEmulation"}, true, "setDarkMode | reset  | end"},
	} {
		t.Run(c.name, func(t *testing.T) {
			d := newEmulatingDriver("ios")
			if c.fail {
				d.fail = errors.New("refused")
			}
			ctx, cancel := context.WithCancel(context.Background())
			s, err := NewSession(ctx, d, RunnerConfig{OutputDir: t.TempDir()}, SessionConfig{})
			if err != nil {
				t.Fatal(err)
			}
			defer s.Close()
			for _, y := range c.steps {
				s.Execute(context.Background(), mustStep(t, y))
			}
			cancel() // as the daemon does before the cleanup
			s.Cleanup(context.Background())
			s.Cleanup(context.Background())
			if got := d.seen(); got != c.want {
				t.Errorf("calls = %q, want %q", got, c.want)
			}
			if d.endCtx != nil {
				t.Errorf("the restore ran on an ended context: %v", d.endCtx)
			}
		})
	}
}

// A restore that hangs is abandoned at the bound, and one that panics or
// fails is logged; the rest of the cleanup runs.
func TestDeviceEmulation_ABadRestoreIsContained(t *testing.T) {
	shortCleanup(t, 50*time.Millisecond)
	block := make(chan struct{})
	defer close(block)
	for name, spoil := range map[string]func(*emulatingDriver){
		"hangs":  func(d *emulatingDriver) { d.endBlock = block },
		"panics": func(d *emulatingDriver) { d.endPanic = true },
		"fails":  func(d *emulatingDriver) { d.endErr = errors.New("adb: gone") },
	} {
		t.Run(name, func(t *testing.T) {
			d, shaper := newEmulatingDriver("android"), &stubShaper{}
			spoil(d)
			s, err := NewSession(context.Background(), d, RunnerConfig{OutputDir: t.TempDir()}, SessionConfig{TrafficShaper: shaper})
			if err != nil {
				t.Fatal(err)
			}
			defer s.Close()
			s.Execute(context.Background(), mustStep(t, setContrast))
			s.Execute(context.Background(), mustStep(t, "setTrafficShape:\n  lossPct: 100"))
			start := time.Now()
			s.Cleanup(context.Background())
			shaper.mu.Lock()
			defer shaper.mu.Unlock()
			if shaper.resets != 1 || time.Since(start) > 2*time.Second {
				t.Errorf("resets = %d after %s", shaper.resets, time.Since(start))
			}
		})
	}
}

// hangingUndos is a driver whose density reset and emulation restore both
// hang.
type hangingUndos struct{ *emulatingDriver }

func (d *hangingUndos) SetDisplayDensity(int) error { return nil }
func (d *hangingUndos) ResetDisplayDensity() error  { <-d.endBlock; return nil }

// Undos that hang run out side by side, so that they fit a stopping hub's
// wait however many there are.
func TestDeviceEmulation_UndosRunSideBySide(t *testing.T) {
	shortCleanup(t, 500*time.Millisecond)
	d := &hangingUndos{newEmulatingDriver("android")}
	d.endBlock = make(chan struct{})
	defer close(d.endBlock)
	s := textSizeSession(t, d, nil)
	for _, y := range []string{setContrast, "setDisplayDensity: 200"} {
		if out := s.Execute(context.Background(), mustStep(t, y)); !out.Success {
			t.Fatalf("%s = %+v", y, out)
		}
	}
	start := time.Now()
	s.Cleanup(context.Background())
	if took := time.Since(start); took < 500*time.Millisecond || took > 900*time.Millisecond {
		t.Errorf("two undos at a bound of 500ms took %s", took)
	}
}

// A test case's emulation is the session's to undo.
func TestDeviceEmulation_TestCaseUndoReachesTheSession(t *testing.T) {
	d := newEmulatingDriver("web")
	s := textSizeSession(t, d, nil)
	if out := s.RunTestFlow(context.Background(), mustFlow(t, "appId: com.case\n---\n- "+setContrast+"\n"), TestFlowOptions{Artifacts: ArtifactNever}); !out.Success {
		t.Fatalf("test case = %+v", out)
	}
	s.Cleanup(context.Background())
	if got := d.seen(); got != "set prefers-contrast more app=com.case | end" {
		t.Errorf("calls = %q", got)
	}
}

// A local run hands the driver its appId expanded, and in a sub-flow the
// sub-flow's own.
func TestDeviceEmulation_SessionAppOfALocalRun(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "sub.yaml"), []byte("appId: ${SUB_APP}\n---\n- setDeviceEmulation: {locale: fr}\n- setDarkMode: true\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	main := filepath.Join(dir, "main.yaml")
	f, err := flow.Parse([]byte("appId: ${MAIN_APP}\n---\n- setDeviceEmulation: {locale: de}\n- toggleDarkMode\n- runFlow: sub.yaml\n"), main)
	if err != nil {
		t.Fatal(err)
	}
	d := newEmulatingDriver("android")
	runner := New(d, RunnerConfig{
		OutputDir: t.TempDir(), Artifacts: ArtifactNever, Env: map[string]string{"MAIN_APP": "com.main", "SUB_APP": "com.sub"},
		Device: report.Device{ID: "test", Platform: "android"}, RunnerVersion: "1.0.0", DriverName: "mock",
	})
	res, err := runner.Run(context.Background(), []flow.Flow{*f})
	if err != nil || res.FailedFlows != 0 {
		t.Fatalf("run = %+v, %v", res, err)
	}
	if got := d.seen(); got != "set locale de app=com.main | toggleDarkMode | set locale fr app=com.sub | setDarkMode" {
		t.Errorf("calls = %q", got)
	}
}

// A variable that expands to nothing is refused on every route a step takes
// and on every attempt, and a repeat expands the step afresh on each pass.
func TestDeviceEmulation_ExpandsOnEveryRoute(t *testing.T) {
	const (
		set     = "setDeviceEmulation: {timezone: '${ZONE}', locale: en-GB}"
		reset   = "resetDeviceEmulation: {keys: ['${ZONE}', locale]}"
		attempt = "retry:\n    maxRetries: 3\n    commands:\n      - "
	)
	run := map[string]func(t *testing.T, d *emulatingDriver, y string) string{
		"Runner.Run": func(t *testing.T, d *emulatingDriver, y string) string {
			f := mustFlow(t, "appId: a.b\n---\n- "+y+"\n")
			res, err := New(d, RunnerConfig{OutputDir: t.TempDir(), Artifacts: ArtifactNever, Env: map[string]string{"ZONE": ""},
				Device: report.Device{ID: "test", Platform: "web"}, RunnerVersion: "1.0.0", DriverName: "mock"}).Run(context.Background(), []flow.Flow{f})
			if err != nil || res.FailedFlows != 1 {
				t.Errorf("run = %+v, %v", res, err)
				return ""
			}
			return res.FlowResults[0].Error
		},
		"Session.Execute": func(t *testing.T, d *emulatingDriver, y string) string {
			out := textSizeSession(t, d, map[string]string{"ZONE": ""}).Execute(context.Background(), mustStep(t, y))
			if out.Success {
				t.Errorf("%s passed", y)
			}
			return out.Message
		},
	}
	for route, run := range run {
		for name, y := range map[string]string{
			"top level": "%s", "runFlow": "runFlow:\n    commands:\n      - %s", "retry": attempt + "%s", "repeat": "repeat:\n    times: 2\n    commands:\n      - %s",
		} {
			for step, want := range map[string]string{set: "timezone is empty: ${ZONE} expands to nothing", reset: `no key ""`} {
				d := newEmulatingDriver("web")
				msg := run(t, d, fmt.Sprintf(y, step))
				if d.seen() != "" {
					t.Errorf("%s, %s: %s reached the driver: %s", route, name, step, d.seen())
				}
				if name != "retry" && !strings.Contains(msg, want) {
					t.Errorf("%s, %s: %s = %q, want %q", route, name, step, msg, want)
				}
			}
		}
	}

	d := newEmulatingDriver("web")
	s := textSizeSession(t, d, map[string]string{"SCHEME": "dark"})
	out := s.Execute(context.Background(), mustStep(t, "repeat:\n    times: 2\n    commands:\n      - setDeviceEmulation: {mediaFeatures: {prefers-color-scheme: '${SCHEME}'}}\n      - defineVariables: {SCHEME: light}"))
	if got := d.seen(); !out.Success || got != "set prefers-color-scheme dark app= | set prefers-color-scheme light app=" {
		t.Errorf("repeat = %+v, calls %q", out, got)
	}
}

// nightPhone is a phone whose only setting is its night mode. The write of
// "yes" lasts until its context ends, and with hang set every later one does.
type nightPhone struct {
	*mock.Driver
	core.AndroidEmulation
	mu      sync.Mutex
	ctx     context.Context
	night   string
	hang    bool
	writing chan struct{} // told of each write that lasts
}

func newNightPhone() *nightPhone {
	p := &nightPhone{Driver: mock.New(mock.Config{Platform: "android"}), night: "no", writing: make(chan struct{}, 9)}
	p.EmulationDevice = func() core.AndroidEmulationDevice {
		return core.AndroidEmulationDevice{Shell: p, APILevel: "35", App: func() string { return "" }, Context: func() context.Context {
			p.mu.Lock()
			defer p.mu.Unlock()
			return p.ctx
		}}
	}
	return p
}

func (p *nightPhone) SetContext(ctx context.Context) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.ctx = ctx
}

func (p *nightPhone) Shell(cmd string) (string, error) {
	return p.ShellContext(context.Background(), cmd)
}

func (p *nightPhone) ShellContext(ctx context.Context, cmd string) (string, error) {
	if ctx.Err() != nil {
		return "", ctx.Err()
	}
	_, value, write := strings.Cut(cmd, "night '")
	value, _, _ = strings.Cut(value, "'")
	p.mu.Lock()
	lasts := write && (value == "yes" || p.hang)
	if write {
		p.night = value
	}
	night := p.night
	p.mu.Unlock()
	if lasts {
		p.writing <- struct{}{}
		<-ctx.Done()
	}
	return "Night mode: " + night, ctx.Err()
}

const setDark = "setDeviceEmulation: {mediaFeatures: {prefers-color-scheme: dark}}"

// A runFlow's timeout ends the set it cuts, and not the undo of that set.
func TestDeviceEmulation_RunFlowTimeoutRollsBack(t *testing.T) {
	p := newNightPhone()
	s := textSizeSession(t, p, nil)
	out := s.Execute(context.Background(), mustStep(t, "runFlow:\n    timeout: 50\n    commands:\n      - "+setDark))
	if out.Success || strings.Contains(out.Message, "put back") || p.night != "no" || !p.DeviceEmulation().IsZero() {
		t.Errorf("runFlow = %+v, night %s, state %s", out, p.night, p.DeviceEmulation())
	}
}

// The session's end waits for the step under way, so it ends a rollback that
// hangs, on every route a step takes.
func TestDeviceEmulation_SessionEndCutsARollback(t *testing.T) {
	for route, run := range map[string]func(s *Session, ctx context.Context){
		"Execute": func(s *Session, ctx context.Context) { s.Execute(ctx, mustStep(t, setDark)) },
		"RunTestFlow": func(s *Session, ctx context.Context) {
			s.RunTestFlow(ctx, mustFlow(t, "appId: a.b\n---\n- "+setDark+"\n"), TestFlowOptions{Artifacts: ArtifactNever})
		},
	} {
		p := newNightPhone()
		p.hang = true
		base, end := context.WithCancel(context.Background())
		s, err := NewSession(base, p, RunnerConfig{OutputDir: t.TempDir()}, SessionConfig{})
		if err != nil {
			t.Fatal(err)
		}
		ctx, cancel := context.WithCancel(context.Background())
		done := make(chan struct{})
		go func() { defer close(done); run(s, ctx) }()
		<-p.writing // the set
		cancel()
		<-p.writing // its rollback
		start := time.Now()
		end()
		<-done
		if took := time.Since(start); took > 5*time.Second {
			t.Errorf("%s: the rollback held the session's end for %s", route, took)
		}
		p.mu.Lock()
		p.hang = false
		p.mu.Unlock()
		s.Cleanup(context.Background())
		s.Close()
		if p.night != "no" {
			t.Errorf("%s: the end left night %s", route, p.night)
		}
	}
}
