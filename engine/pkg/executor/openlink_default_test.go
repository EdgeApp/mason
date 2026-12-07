package executor

import (
	"context"
	"os"
	"path/filepath"
	"testing"

	"github.com/devicelab-dev/maestro-runner/pkg/core"
	"github.com/devicelab-dev/maestro-runner/pkg/driver/mock"
	"github.com/devicelab-dev/maestro-runner/pkg/flow"
	"github.com/devicelab-dev/maestro-runner/pkg/report"
)

// openLinkRecorder records a copy of every openLink step reaching the driver.
type openLinkRecorder struct {
	core.Driver
	got []flow.OpenLinkStep
}

func (d *openLinkRecorder) Execute(step flow.Step) *core.CommandResult {
	if s, ok := step.(*flow.OpenLinkStep); ok {
		d.got = append(d.got, *s)
	}
	return d.Driver.Execute(step)
}

// runOpenLinkFlow runs the flow file body (with any sibling files) and
// returns the openLink steps the driver received.
func runOpenLinkFlow(t *testing.T, body string, files map[string]string, env map[string]string) []flow.OpenLinkStep {
	t.Helper()
	dir := t.TempDir()
	for name, content := range files {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(content), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	path := filepath.Join(dir, "main.yaml")
	if err := os.WriteFile(path, []byte(body), 0o600); err != nil {
		t.Fatal(err)
	}
	f, err := flow.ParseFile(path)
	if err != nil {
		t.Fatalf("ParseFile: %v", err)
	}
	drv := &openLinkRecorder{Driver: mock.New(mock.Config{})}
	runner := New(drv, RunnerConfig{OutputDir: filepath.Join(dir, "out"), Artifacts: ArtifactNever, Env: env})
	res, err := runner.Run(context.Background(), []flow.Flow{*f})
	if err != nil {
		t.Fatalf("Run: %v", err)
	}
	if len(res.FlowResults) != 1 || res.FlowResults[0].Status != report.StatusPassed {
		t.Fatalf("flow failed: %+v", res)
	}
	return drv.got
}

func TestOpenLinkDefaultAppIDFromFlow(t *testing.T) {
	got := runOpenLinkFlow(t, `appId: co.a
onFlowStart:
  - openLink: edge://hook
---
- openLink: edge://top
- openLink:
    link: edge://named
    appId: co.c
- runFlow: own.yaml
- runFlow: bare.yaml
`, map[string]string{
		"own.yaml":  "appId: co.b\n---\n- openLink: edge://own\n",
		"bare.yaml": "- openLink: edge://bare\n",
	}, nil)

	want := []struct{ link, appID, def string }{
		{"edge://hook", "", "co.a"},
		{"edge://top", "", "co.a"},
		{"edge://named", "co.c", "co.a"},
		{"edge://own", "", "co.b"},
		{"edge://bare", "", "co.a"},
	}
	if len(got) != len(want) {
		t.Fatalf("driver got %d openLink steps, want %d: %+v", len(got), len(want), got)
	}
	for i, w := range want {
		if got[i].Link != w.link || got[i].AppID != w.appID || got[i].DefaultAppID != w.def {
			t.Errorf("step %d = {link %q appId %q default %q}, want {%q %q %q}",
				i, got[i].Link, got[i].AppID, got[i].DefaultAppID, w.link, w.appID, w.def)
		}
	}
	if pkg, explicit := got[2].AndroidPackage(); pkg != "co.c" || !explicit {
		t.Errorf("a step's own appId lost to the default: (%q, %v)", pkg, explicit)
	}
}

// A sub-flow's own appId reaches openLinks nested in its compound steps,
// and a sub-flow it runs that has none; the outer flow's returns after it.
func TestOpenLinkDefaultAppIDNestedInSubFlow(t *testing.T) {
	got := runOpenLinkFlow(t, `appId: co.a
---
- runFlow: own.yaml
- openLink: edge://after
- repeat:
    times: 1
    commands:
      - openLink: edge://outer-repeat
`, map[string]string{
		"own.yaml": `appId: co.b
---
- repeat:
    times: 1
    commands:
      - openLink: edge://repeat
- retry:
    maxRetries: 1
    commands:
      - openLink: edge://retry
- runFlow:
    commands:
      - openLink: edge://inline
- runFlow:
    when:
      true: ${1 == 1}
    commands:
      - openLink: edge://when
- runFlow: bare.yaml
- runFlow: other.yaml
- openLink: edge://own-after
`,
		"bare.yaml":  "- repeat:\n    times: 1\n    commands:\n      - openLink: edge://bare\n",
		"other.yaml": "appId: co.c\n---\n- openLink: edge://other\n",
	}, nil)

	want := []struct{ link, def string }{
		{"edge://repeat", "co.b"},
		{"edge://retry", "co.b"},
		{"edge://inline", "co.b"},
		{"edge://when", "co.b"},
		{"edge://bare", "co.b"},
		{"edge://other", "co.c"},
		{"edge://own-after", "co.b"},
		{"edge://after", "co.a"},
		{"edge://outer-repeat", "co.a"},
	}
	if len(got) != len(want) {
		t.Fatalf("driver got %d openLink steps, want %d: %+v", len(got), len(want), got)
	}
	for i, w := range want {
		if got[i].Link != w.link || got[i].DefaultAppID != w.def {
			t.Errorf("step %d = {link %q default %q}, want {%q %q}", i, got[i].Link, got[i].DefaultAppID, w.link, w.def)
		}
	}
}

func TestOpenLinkDefaultAppIDExpandsVariables(t *testing.T) {
	got := runOpenLinkFlow(t, "appId: ${APP}\n---\n- openLink: edge://x\n- openLink:\n    link: edge://y\n    appId: ${APP}\n",
		nil, map[string]string{"APP": "co.e"})
	if len(got) != 2 || got[0].DefaultAppID != "co.e" || got[1].AppID != "co.e" {
		t.Fatalf("openLink steps = %+v, want default and appId co.e", got)
	}
}

func TestOpenLinkWebFlowHasNoDefault(t *testing.T) {
	got := runOpenLinkFlow(t, "url: https://example.com\n---\n- openLink: https://example.com/x\n", nil, nil)
	if len(got) != 1 || got[0].DefaultAppID != "" {
		t.Fatalf("openLink steps = %+v, want no default for a url-only flow", got)
	}
}

func TestSession_OpenLinkDefaultAppID(t *testing.T) {
	drv := &openLinkRecorder{Driver: mock.New(mock.Config{})}
	s, err := NewSession(context.Background(), drv, RunnerConfig{OutputDir: t.TempDir()}, SessionConfig{AppID: "co.a"})
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	for _, y := range []string{`openLink: edge://x`, `{"openLink": {"link": "edge://y", "appId": "co.c"}}`} {
		if out := s.Execute(context.Background(), mustStep(t, y)); !out.Success {
			t.Fatalf("%s: %+v", y, out)
		}
	}
	if len(drv.got) != 2 || drv.got[0].DefaultAppID != "co.a" || drv.got[0].AppID != "" || drv.got[1].AppID != "co.c" {
		t.Fatalf("openLink steps = %+v, want the session default on the first and co.c kept on the second", drv.got)
	}

	web, err := NewSession(context.Background(), drv, RunnerConfig{OutputDir: t.TempDir()}, SessionConfig{URL: "https://example.com"})
	if err != nil {
		t.Fatal(err)
	}
	defer web.Close()
	drv.got = nil
	if out := web.Execute(context.Background(), mustStep(t, `openLink: edge://x`)); !out.Success {
		t.Fatalf("web openLink: %+v", out)
	}
	if len(drv.got) != 1 || drv.got[0].DefaultAppID != "" {
		t.Fatalf("web session openLink = %+v, want no default", drv.got)
	}
}

func TestScriptEngine_ExpandStep_OpenLinkAppID(t *testing.T) {
	se := NewScriptEngine()
	defer se.Close()
	se.SetVariable("APP", "co.edgesecure.app")
	step := &flow.OpenLinkStep{Link: "edge://${APP}", AppID: "${APP}"}
	se.ExpandStep(step)
	if step.AppID != "co.edgesecure.app" || step.Link != "edge://co.edgesecure.app" {
		t.Errorf("expanded step = %+v", *step)
	}
}

// A session runFlow's hooks take the run flow's own appId, as its body
// does, and the attach's when it has none (a url-only flow included).
func TestSession_RunFlowHooksOpenLinkDefaultAppID(t *testing.T) {
	drv := &openLinkRecorder{Driver: mock.New(mock.Config{})}
	s, err := NewSession(context.Background(), drv, RunnerConfig{OutputDir: t.TempDir()}, SessionConfig{AppID: "co.a"})
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	hooked := "onFlowStart:\n  - openLink: edge://start\nonFlowComplete:\n  - openLink: edge://complete\n---\n- repeat:\n    times: 1\n    commands:\n      - openLink: edge://body\n"
	for _, tt := range []struct{ yaml, want string }{
		{"appId: co.b\n" + hooked, "co.b"},
		{hooked, "co.a"},
		{"url: https://example.com\n" + hooked, "co.a"},
	} {
		f, err := flow.Parse([]byte(tt.yaml), "run.yaml")
		if err != nil {
			t.Fatal(err)
		}
		drv.got = nil
		if out := s.RunFlow(context.Background(), *f); !out.Success {
			t.Fatalf("runFlow: %+v", out)
		}
		if len(drv.got) != 3 {
			t.Fatalf("openLink steps = %+v, want start, body and complete", drv.got)
		}
		for _, got := range drv.got {
			if got.DefaultAppID != tt.want {
				t.Errorf("%s: default %q, want %q", got.Link, got.DefaultAppID, tt.want)
			}
		}
	}
	// The attach's default is back for a one-shot openLink.
	drv.got = nil
	if out := s.Execute(context.Background(), mustStep(t, `openLink: edge://x`)); !out.Success || len(drv.got) != 1 || drv.got[0].DefaultAppID != "co.a" {
		t.Fatalf("one-shot openLink after runFlow = %+v, want default co.a", drv.got)
	}
}

// A session test case opens a custom-scheme openLink in its own appId,
// else the attach's, a url-only test case included, as runFlow does.
func TestSession_RunTestFlowOpenLinkDefaultAppID(t *testing.T) {
	drv := &openLinkRecorder{Driver: mock.New(mock.Config{})}
	s, err := NewSession(context.Background(), drv, RunnerConfig{OutputDir: t.TempDir()}, SessionConfig{AppID: "co.a"})
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	body := "onFlowStart:\n  - openLink: edge://start\n---\n- openLink: edge://body\n- repeat:\n    times: 1\n    commands:\n      - openLink: edge://nested\n"
	for _, tt := range []struct{ yaml, want string }{
		{"appId: co.b\n" + body, "co.b"},
		{body, "co.a"},
		{"url: https://example.com\n" + body, "co.a"},
	} {
		f, err := flow.Parse([]byte(tt.yaml), "test.yaml")
		if err != nil {
			t.Fatal(err)
		}
		drv.got = nil
		if out := s.RunTestFlow(context.Background(), *f, TestFlowOptions{Artifacts: ArtifactNever}); !out.Success {
			t.Fatalf("runTestFlow: %+v", out)
		}
		if len(drv.got) != 3 {
			t.Fatalf("openLink steps = %+v, want start, body and nested", drv.got)
		}
		for _, got := range drv.got {
			if got.DefaultAppID != tt.want {
				t.Errorf("%q: %s default %q, want %q", tt.yaml[:12], got.Link, got.DefaultAppID, tt.want)
			}
		}
	}
}

// A suite's appId reaches a test case as its appId and a suite's url as
// its url, so the openLink default never sees a url.
func TestExpandSuitesInheritsAppIDAndURLApart(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "tc.yaml"), []byte("- openLink: edge://x\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	for _, tt := range []struct{ suite, wantApp, wantURL string }{
		{"appId: co.a\n---\n- runFlow: tc.yaml\n", "co.a", ""},
		{"url: https://example.com\n---\n- runFlow: tc.yaml\n", "", "https://example.com"},
	} {
		path := filepath.Join(dir, "suite.yaml")
		if err := os.WriteFile(path, []byte(tt.suite), 0o600); err != nil {
			t.Fatal(err)
		}
		f, err := flow.ParseFile(path)
		if err != nil {
			t.Fatal(err)
		}
		got := ExpandSuites([]flow.Flow{*f})
		if len(got) != 1 || got[0].Config.AppID != tt.wantApp || got[0].Config.URL != tt.wantURL {
			t.Fatalf("suite %q expanded to %+v, want appId %q url %q", tt.suite, got, tt.wantApp, tt.wantURL)
		}
		drv := &openLinkRecorder{Driver: mock.New(mock.Config{})}
		runner := New(drv, RunnerConfig{OutputDir: filepath.Join(dir, "out"), Artifacts: ArtifactNever})
		if _, err := runner.Run(context.Background(), got); err != nil {
			t.Fatal(err)
		}
		if len(drv.got) != 1 || drv.got[0].DefaultAppID != tt.wantApp {
			t.Errorf("openLink default = %+v, want %q", drv.got, tt.wantApp)
		}
	}
}
