package executor

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/devicelab-dev/maestro-runner/pkg/core"
	"github.com/devicelab-dev/maestro-runner/pkg/driver/mock"
	"github.com/devicelab-dev/maestro-runner/pkg/flow"
	"github.com/devicelab-dev/maestro-runner/pkg/report"
)

// stallingDriver answers tapOn as a browser stall with evidence (two
// displays), and counts the screenshots and hierarchies it is asked for.
// With ranOut it answers instead a wait of the step's own that ran out:
// with the same evidence not Stalled (headed), or none (headless, noEv).
// It records the stall capture's setting (core.StallEvidenceSwitch) when
// it runs tapOn.
type stallingDriver struct {
	*mock.Driver
	ranOut, noEv  bool
	shots, trees  atomic.Int32
	off, offAtTap atomic.Bool
}

func (d *stallingDriver) SetStallEvidence(keep bool) bool { return !d.off.Swap(!keep) }

func (d *stallingDriver) Execute(step flow.Step) *core.CommandResult {
	if step.Type() != flow.StepTapOn {
		return d.Driver.Execute(step)
	}
	d.offAtTap.Store(d.off.Load())
	ev := &core.StallEvidence{
		Screens: [][]byte{[]byte("png-1"), []byte("png-2")},
		Window:  core.BrowserWindowState{State: core.WindowCovered, CoveredBy: []string{"TextEdit"}, CoveredFraction: 0.4, ScreenRecording: "granted"},
		Stalled: !d.ranOut,
	}
	if d.noEv {
		ev = nil
	}
	var err error = &core.StallError{Step: "tapOn", Elapsed: 400, Captured: "the screen and window state were captured"}
	if d.ranOut {
		err = fmt.Errorf("wait for the element: %w", context.DeadlineExceeded)
	}
	return &core.CommandResult{Success: false, Error: err, Message: err.Error(), Evidence: ev}
}

func (d *stallingDriver) Screenshot() ([]byte, error) {
	d.shots.Add(1)
	return d.Driver.Screenshot()
}

func (d *stallingDriver) Hierarchy() ([]byte, error) {
	d.trees.Add(1)
	return d.Driver.Hierarchy()
}

func checkStallFiles(t *testing.T, dir string, a report.CommandArtifacts) {
	t.Helper()
	checkEvidenceFiles(t, dir, a)
	if a.ScreenshotAfter != "" || a.ViewHierarchy != "" {
		t.Errorf("the after-capture ran through a stalled page: %+v", a)
	}
}

func checkEvidenceFiles(t *testing.T, dir string, a report.CommandArtifacts) {
	t.Helper()
	if len(a.StallScreens) != 2 || !strings.HasSuffix(a.StallScreens[0], "cmd-000-stall-screen.png") ||
		!strings.HasSuffix(a.StallScreens[1], "cmd-000-stall-screen-2.png") || !strings.HasSuffix(a.StallWindow, "cmd-000-stall-window.json") {
		t.Fatalf("artifacts %+v", a)
	}
	if data, err := os.ReadFile(filepath.Join(dir, a.StallScreens[1])); err != nil || string(data) != "png-2" {
		t.Errorf("second screen %q %v", data, err)
	}
	raw, err := os.ReadFile(filepath.Join(dir, a.StallWindow))
	if err != nil {
		t.Fatal(err)
	}
	var w map[string]any
	if err := json.Unmarshal(raw, &w); err != nil || w["state"] != "covered" || w["coveredFraction"] != 0.4 || w["screenRecording"] != "granted" {
		t.Errorf("window JSON %s %v", raw, err)
	}
}

// A daemon session's step (finishStep) saves the evidence and takes no
// after-screenshot or hierarchy.
func TestStallEvidence_SessionStep(t *testing.T) {
	d := &stallingDriver{Driver: mock.New(mock.Config{Platform: "web"})}
	dir := t.TempDir()
	s, err := NewSession(context.Background(), d, RunnerConfig{OutputDir: dir}, SessionConfig{})
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	out := s.Execute(context.Background(), mustStep(t, `tapOn: "Freeze"`))
	if out.Success || out.Error == nil || !strings.Contains(out.Error.Message, "stalled") {
		t.Fatalf("%+v", out)
	}
	checkStallFiles(t, dir, out.Artifacts)
	if d.shots.Load() != 0 || d.trees.Load() != 0 {
		t.Errorf("screenshots %d hierarchies %d after a stall", d.shots.Load(), d.trees.Load())
	}
}

// A flow run (mason test, executeStep) saves it into the report the same
// way, and report.json's flow lists the files.
func TestStallEvidence_FlowRun(t *testing.T) {
	d := &stallingDriver{Driver: mock.New(mock.Config{Platform: "web"})}
	dir := t.TempDir()
	runner := New(d, RunnerConfig{OutputDir: dir, Artifacts: ArtifactOnFailure, Device: report.Device{ID: "web", Platform: "web"}, DriverName: "mock"})
	res, err := runner.Run(context.Background(), []flow.Flow{{SourcePath: "stall.yaml", Config: flow.Config{Name: "stall"}, Steps: []flow.Step{mustStep(t, `tapOn: "Freeze"`)}}})
	if err != nil || res.Status != report.StatusFailed {
		t.Fatalf("%+v %v", res, err)
	}
	flows, _ := filepath.Glob(filepath.Join(dir, "flows", "*.json"))
	if len(flows) != 1 {
		t.Fatalf("flows %v", flows)
	}
	raw, err := os.ReadFile(flows[0])
	if err != nil {
		t.Fatal(err)
	}
	var fd report.FlowDetail
	if err := json.Unmarshal(raw, &fd); err != nil {
		t.Fatal(err)
	}
	checkStallFiles(t, dir, fd.Commands[0].Artifacts)
	if d.shots.Load() != 0 || d.trees.Load() != 0 {
		t.Errorf("screenshots %d hierarchies %d after a stall", d.shots.Load(), d.trees.Load())
	}
}

// Evidence with nothing captured still writes the window JSON with the
// capture's error.
func TestSaveStallEvidence_ErrOnly(t *testing.T) {
	d := &stallingDriver{Driver: mock.New(mock.Config{Platform: "web"})}
	dir := t.TempDir()
	s, err := NewSession(context.Background(), d, RunnerConfig{OutputDir: dir}, SessionConfig{})
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	var a report.CommandArtifacts
	s.fr.saveStallEvidence(3, &core.StallEvidence{Window: core.BrowserWindowState{State: core.WindowHeadless}, Err: "the screen: no screen"}, &a)
	if len(a.StallScreens) != 0 || !strings.HasSuffix(a.StallWindow, "cmd-003-stall-window.json") {
		t.Fatalf("%+v", a)
	}
	raw, _ := os.ReadFile(filepath.Join(dir, a.StallWindow))
	if !strings.Contains(string(raw), `"error": "the screen: no screen"`) || !strings.Contains(string(raw), `"state": "headless"`) {
		t.Errorf("%s", raw)
	}
}

// flowArtifacts runs one tapOn flow on d under mode and answers its
// command's artifacts from report.json's flow.
func flowArtifacts(t *testing.T, d core.Driver, dir string, mode ArtifactMode) report.CommandArtifacts {
	t.Helper()
	runner := New(d, RunnerConfig{OutputDir: dir, Artifacts: mode, Device: report.Device{ID: "web", Platform: "web"}, DriverName: "mock"})
	res, err := runner.Run(context.Background(), []flow.Flow{{SourcePath: "stall.yaml", Config: flow.Config{Name: "stall"}, Steps: []flow.Step{mustStep(t, `tapOn: "Freeze"`)}}})
	if err != nil || res.Status != report.StatusFailed {
		t.Fatalf("%+v %v", res, err)
	}
	flows, _ := filepath.Glob(filepath.Join(dir, "flows", "*.json"))
	if len(flows) != 1 {
		t.Fatalf("flows %v", flows)
	}
	raw, err := os.ReadFile(flows[0])
	if err != nil {
		t.Fatal(err)
	}
	var fd report.FlowDetail
	if err := json.Unmarshal(raw, &fd); err != nil {
		t.Fatal(err)
	}
	return fd.Commands[0].Artifacts
}

// A wait of the step's own that ran out returned, so its page is free: a
// headed run keeps the after-screenshot and hierarchy beside the evidence,
// and a headless one, which gets no evidence, keeps them as the base did.
func TestStallEvidence_RunOutKeepsTheAfterCapture(t *testing.T) {
	for _, noEv := range []bool{false, true} {
		d := &stallingDriver{Driver: mock.New(mock.Config{Platform: "web"}), ranOut: true, noEv: noEv}
		dir := t.TempDir()
		a := flowArtifacts(t, d, dir, ArtifactOnFailure)
		if a.ScreenshotAfter == "" || a.ViewHierarchy == "" || d.shots.Load() == 0 || d.trees.Load() == 0 {
			t.Errorf("noEv=%v: no after-capture: %+v", noEv, a)
		}
		if noEv {
			if len(a.StallScreens) != 0 || a.StallWindow != "" {
				t.Errorf("headless run-out saved evidence: %+v", a)
			}
			continue
		}
		checkEvidenceFiles(t, dir, a)

		d = &stallingDriver{Driver: mock.New(mock.Config{Platform: "web"}), ranOut: true}
		dir = t.TempDir()
		s, err := NewSession(context.Background(), d, RunnerConfig{OutputDir: dir}, SessionConfig{})
		if err != nil {
			t.Fatal(err)
		}
		out := s.Execute(context.Background(), mustStep(t, `tapOn: "Freeze"`))
		s.Close()
		if out.Artifacts.ScreenshotAfter == "" || out.Artifacts.ViewHierarchy == "" {
			t.Errorf("session: no after-capture: %+v", out.Artifacts)
		}
		checkEvidenceFiles(t, dir, out.Artifacts)
	}
}

// Artifacts never keeps the stall's desktop screenshots and window state
// out of the report, in a flow run and a daemon session alike.
func TestStallEvidence_ArtifactNeverSavesNone(t *testing.T) {
	d := &stallingDriver{Driver: mock.New(mock.Config{Platform: "web"})}
	dir := t.TempDir()
	if a := flowArtifacts(t, d, dir, ArtifactNever); !a.IsZero() {
		t.Errorf("flow run: %+v", a)
	}
	s, err := NewSession(context.Background(), d, RunnerConfig{OutputDir: dir, Artifacts: ArtifactNever}, SessionConfig{})
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	out := s.Execute(context.Background(), mustStep(t, `tapOn: "Freeze"`))
	if !out.Artifacts.IsZero() {
		t.Errorf("session: %+v", out.Artifacts)
	}
	_ = filepath.Walk(dir, func(path string, _ os.FileInfo, _ error) error {
		if strings.Contains(filepath.Base(path), "stall-") {
			t.Errorf("stall file %s", path)
		}
		return nil
	})
	if d.shots.Load() != 0 || d.trees.Load() != 0 {
		t.Errorf("screenshots %d hierarchies %d", d.shots.Load(), d.trees.Load())
	}
}

// The executor turns the driver's stall capture off for the steps of a
// flow or session whose artifact policy keeps none, and on otherwise; a
// test case with its own policy sets it for its run and restores the
// session's.
func TestStallEvidence_DriverCapturesOnlyWhenKept(t *testing.T) {
	for _, mode := range []ArtifactMode{ArtifactOnFailure, ArtifactAlways, ArtifactNever} {
		d := &stallingDriver{Driver: mock.New(mock.Config{Platform: "web"})}
		flowArtifacts(t, d, t.TempDir(), mode)
		if d.offAtTap.Load() != (mode == ArtifactNever) || d.off.Load() {
			t.Errorf("flow run, mode %d: off at tapOn %v, after %v", mode, d.offAtTap.Load(), d.off.Load())
		}
		s, err := NewSession(context.Background(), d, RunnerConfig{OutputDir: t.TempDir(), Artifacts: mode}, SessionConfig{})
		if err != nil {
			t.Fatal(err)
		}
		s.Execute(context.Background(), mustStep(t, `tapOn: "Freeze"`))
		if d.offAtTap.Load() != (mode == ArtifactNever) {
			t.Errorf("session, mode %d: off at tapOn %v", mode, d.offAtTap.Load())
		}
		s.Close()
	}
	d := &stallingDriver{Driver: mock.New(mock.Config{Platform: "web"})}
	s, err := NewSession(context.Background(), d, RunnerConfig{OutputDir: t.TempDir()}, SessionConfig{})
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	f := flow.Flow{Config: flow.Config{Name: "case"}, Steps: []flow.Step{mustStep(t, `tapOn: "Freeze"`)}}
	s.RunTestFlow(context.Background(), f, TestFlowOptions{Artifacts: ArtifactNever})
	if !d.offAtTap.Load() || d.off.Load() {
		t.Errorf("test case under never: off at tapOn %v, after %v", d.offAtTap.Load(), d.off.Load())
	}
}

// A stall inside a retry block, inline or in a retried sub-flow, keeps its
// evidence: the retry step's report entry has the stall's screens and
// window state, and no after-capture runs through the stuck page.
func TestStallEvidence_InsideRetry(t *testing.T) {
	src := t.TempDir()
	if err := os.WriteFile(filepath.Join(src, "freeze.yaml"), []byte("appId: web\n---\n- tapOn: \"Freeze\"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	for _, retry := range []string{
		"retry:\n  maxRetries: 2\n  commands:\n    - tapOn: \"Freeze\"\n",
		"retry:\n  maxRetries: 2\n  file: freeze.yaml\n",
	} {
		d := &stallingDriver{Driver: mock.New(mock.Config{Platform: "web"})}
		dir := t.TempDir()
		runner := New(d, RunnerConfig{OutputDir: dir, Artifacts: ArtifactOnFailure, Device: report.Device{ID: "web", Platform: "web"}, DriverName: "mock"})
		res, err := runner.Run(context.Background(), []flow.Flow{{SourcePath: filepath.Join(src, "stall.yaml"), Config: flow.Config{Name: "stall"}, Steps: []flow.Step{mustStep(t, retry)}}})
		if err != nil || res.Status != report.StatusFailed {
			t.Fatalf("%q: %+v %v", retry, res, err)
		}
		flows, _ := filepath.Glob(filepath.Join(dir, "flows", "*.json"))
		if len(flows) != 1 {
			t.Fatalf("flows %v", flows)
		}
		raw, err := os.ReadFile(flows[0])
		if err != nil {
			t.Fatal(err)
		}
		var fd report.FlowDetail
		if err := json.Unmarshal(raw, &fd); err != nil {
			t.Fatal(err)
		}
		checkStallFiles(t, dir, fd.Commands[0].Artifacts)
		if d.shots.Load() != 0 || d.trees.Load() != 0 {
			t.Errorf("%q: screenshots %d hierarchies %d after a stall", retry, d.shots.Load(), d.trees.Load())
		}
	}
}
