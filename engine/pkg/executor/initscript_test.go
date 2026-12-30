package executor

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"github.com/devicelab-dev/maestro-runner/pkg/core"
	"github.com/devicelab-dev/maestro-runner/pkg/driver/mock"
	"github.com/devicelab-dev/maestro-runner/pkg/flow"
)

// scriptDriver is a browser that keeps what the two steps give it.
type scriptDriver struct {
	mockDriver
	scripts []core.InitScript
	removed []string
	err     error
}

func (d *scriptDriver) result() *core.CommandResult {
	return &core.CommandResult{Success: d.err == nil, Error: d.err}
}

func (d *scriptDriver) AddInitScript(step *flow.AddInitScriptStep, script core.InitScript) *core.CommandResult {
	if step.Name != script.Name {
		return errorResult(fmt.Errorf("the step is named %q, the script %q", step.Name, script.Name))
	}
	d.scripts = append(d.scripts, script)
	return d.result()
}

func (d *scriptDriver) RemoveInitScript(step *flow.RemoveInitScriptStep) *core.CommandResult {
	d.removed = append(d.removed, step.Name)
	return d.result()
}

func newScriptDriver() *scriptDriver {
	return &scriptDriver{mockDriver: mockDriver{platformFunc: platform("web", false)}}
}

func wantCode(t *testing.T, out *StepOutcome, code, message string) {
	t.Helper()
	if out.Success || out.Error == nil || out.Code != code || !strings.Contains(out.Error.Message, message) {
		t.Errorf("%s: want %s %q, got %s %+v", out.Description, code, message, out.Code, out.Error)
	}
}

// S4, S5: a script's ${...} stays, the name's and the file's are expanded on
// each pass of a loop, on both routes a step takes.
func TestInitScript_Expansion(t *testing.T) {
	dir := t.TempDir()
	writeFiles(t, dir, map[string]string{"a.js": "`a${V}`", "b.js": "`b${V}`"})
	const steps = `
- addInitScript: {name: "one-${V}", script: "x = ` + "`${V}`" + `", allFrames: true}
- evalScript: ${output.f = 'a'}
- repeat:
    times: 2
    commands:
      - addInitScript: {name: "n-${output.f}", file: "${output.f}.js"}
      - removeInitScript: "n-${output.f}"
      - evalScript: ${output.f = 'b'}
- removeInitScript: {name: "one-${V}"}
`
	wantScripts := []core.InitScript{
		{Name: "one-v", Source: "x = `${V}`", AllFrames: true},
		{Name: "n-a", Source: "`a${V}`"},
		{Name: "n-b", Source: "`b${V}`"},
	}
	wantRemoved := []string{"n-a", "n-b", "one-v"}
	for route, run := range map[string]func(*Session){
		"flow": func(s *Session) {
			f, err := flow.Parse([]byte("appId: x\n---"+steps), filepath.Join(dir, "f.yaml"))
			if err != nil {
				t.Fatal(err)
			}
			if out := s.RunTestFlow(context.Background(), *f, TestFlowOptions{Artifacts: ArtifactNever}); !out.Success {
				t.Errorf("%+v", out)
			}
		},
		"steps": func(s *Session) {
			list, err := flow.ParseSteps([]byte(steps), filepath.Join(dir, "request.yaml"))
			if err != nil {
				t.Fatal(err)
			}
			for _, out := range s.ExecuteAll(context.Background(), list, false) {
				if !out.Success {
					t.Errorf("%s: %+v", out.Description, out.Error)
				}
			}
		},
	} {
		t.Run(route, func(t *testing.T) {
			d := newScriptDriver()
			s := deviceSession(t, wrappedDriver{d}, SessionConfig{FlowDir: dir, Env: map[string]string{"V": "v"}})
			run(s)
			if !reflect.DeepEqual(d.scripts, wantScripts) || !reflect.DeepEqual(d.removed, wantRemoved) {
				t.Errorf("scripts %+v, removed %v", d.scripts, d.removed)
			}
		})
	}
}

// S6: a driver without init scripts answers before the file is read.
func TestInitScript_Unsupported(t *testing.T) {
	s, _ := newTestSession(t, SessionConfig{}, mock.Config{})
	for _, y := range []string{"addInitScript: {name: a, file: /no/such.js}", "removeInitScript: a"} {
		wantCode(t, s.Execute(context.Background(), mustStep(t, y)), codeUnsupported, "only the browser")
	}
}

// S9, and the fields the variables leave empty.
func TestInitScript_Usage(t *testing.T) {
	d := newScriptDriver()
	dir := t.TempDir()
	s := deviceSession(t, d, SessionConfig{FlowDir: dir, Env: map[string]string{"EMPTY": ""}})
	writeFiles(t, dir, map[string]string{"large.js": strings.Repeat(";", core.MaxInitScriptBytes+1), "empty.js": "", "latin.js": "\xe9"})
	for y, want := range map[string]string{
		"addInitScript: {name: '${EMPTY}', script: x}":                       "needs a name",
		"addInitScript: {name: a, file: '${EMPTY}'}":                         "needs a script or a file",
		"addInitScript: {name: a, file: nope.js}":                            "no such file",
		"addInitScript: {name: a, file: .}":                                  "is not a file",
		"addInitScript: {name: a, file: large.js}":                           "the most is 4194304",
		"addInitScript: {name: a, file: empty.js}":                           "is empty",
		"addInitScript: {name: a, file: latin.js}":                           "not UTF-8",
		"addInitScript: {name: " + strings.Repeat("n", 129) + ", script: x}": "over 128 characters",
		"removeInitScript: '${EMPTY}'":                                       "needs the script's name",
	} {
		wantCode(t, s.Execute(context.Background(), mustStep(t, y)), codeUsage, want)
	}
	if len(d.scripts)+len(d.removed) != 0 {
		t.Fatalf("the driver got %+v %v", d.scripts, d.removed)
	}
	d.err = fmt.Errorf("addInitScript: %w: a session has at most 32", core.ErrInitScriptLimit)
	wantCode(t, s.Execute(context.Background(), mustStep(t, "addInitScript: {name: a, script: x}")), codeUsage, "at most 32")
	d.err = fmt.Errorf("the page did not answer")
	wantCode(t, s.Execute(context.Background(), mustStep(t, "addInitScript: {name: a, script: x}")), "", "did not answer")
}

// S7: a remote caller's step reads a blob or a file of its bundle, also one
// a variable names, and no path of the host's.
func TestInitScript_RemoteCaller(t *testing.T) {
	host := filepath.Join(t.TempDir(), "host.js")
	if err := os.WriteFile(host, []byte("hostText"), 0o644); err != nil {
		t.Fatal(err)
	}
	blobs := newStoreBlobs(t)
	ref := blobs.add([]byte("blobText"), "fake.js")
	env := map[string]string{"HOST": host, "REF": ref, "NAME": "in"}
	d := newScriptDriver()
	s := deviceSession(t, d, SessionConfig{Env: env})
	remote := remoteCtx(CallerPolicy{Remote: true, Blobs: blobs})
	for _, file := range []string{ref, "${REF}"} {
		if out := s.Execute(remote, &flow.AddInitScriptStep{BaseStep: flow.BaseStep{StepType: flow.StepAddInitScript}, Name: "a", File: file}); !out.Success {
			t.Errorf("%s: %+v", file, out.Error)
		}
	}
	for _, y := range []string{
		"addInitScript: {name: a, file: " + host + "}",
		"addInitScript: {name: a, file: '${HOST}'}",
		"addInitScript: {name: a, file: ../host.js}",
	} {
		out := s.Execute(remote, mustStep(t, y))
		wantForbidden(t, out, "file")
		if out.Forbidden.Command != "addInitScript" {
			t.Errorf("%s: %+v", y, out.Forbidden)
		}
	}
	wantForbidden(t, s.Execute(remote, mustStep(t, "repeat: {times: 1, commands: [{addInitScript: {name: a, file: '${HOST}'}}]}")), "file")

	bundle := filepath.Join(t.TempDir(), "bundle")
	writeFiles(t, bundle, map[string]string{"flows/in.js": "bundleText"})
	inBundle := func() context.Context {
		return remoteCtx(CallerPolicy{Remote: true, BundleDir: bundle, FlowDir: filepath.Join(bundle, "flows")})
	}
	if out := s.Execute(inBundle(), mustStep(t, "addInitScript: {name: a, file: '${NAME}.js'}")); !out.Success {
		t.Errorf("bundle, one step: %+v", out.Error)
	}
	run := func(file string) *StepOutcome {
		f, err := flow.Parse([]byte("appId: x\n---\n- addInitScript: {name: a, file: '"+file+"'}\n"), filepath.Join(bundle, "flows", "f.yaml"))
		if err != nil {
			t.Fatal(err)
		}
		return s.RunFlow(inBundle(), *f)
	}
	if out := run("${NAME}.js"); !out.Success {
		t.Errorf("bundle, a flow: %+v", out.Error)
	}
	wantForbidden(t, run("${HOST}"), "file")

	var got []string
	for _, script := range d.scripts {
		got = append(got, script.Source)
	}
	if want := "blobText,blobText,bundleText,bundleText"; strings.Join(got, ",") != want {
		t.Errorf("the browser got %v, want %s", got, want)
	}
}
