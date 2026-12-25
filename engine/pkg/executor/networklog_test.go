package executor

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/devicelab-dev/maestro-runner/pkg/core"
	"github.com/devicelab-dev/maestro-runner/pkg/flow"
)

const netSecret = "s3cr3t-cookie"

// logDriver answers getNetworkLog with entries of a set size.
type logDriver struct {
	mockDriver
	entry  string // one entry's JSON
	count  int    // how many the log holds
	steps  []*flow.GetNetworkLogStep
	limits []int
	clears int
}

func (h *logDriver) GetNetworkLog(s *flow.GetNetworkLogStep, limit int) *core.CommandResult {
	h.steps = append(h.steps, s)
	h.limits = append(h.limits, limit)
	res := &core.NetworkLogResult{Entries: []json.RawMessage{}, NextSeq: 1}
	first := int(max(1, flow.ParseSince(s.Since)))
	size := 0
	for i := first; i <= h.count; i++ {
		if size += len(h.entry); size > limit && (i > first || limit < core.MaxNetworkData) {
			res.More = true
			break
		}
		res.Entries = append(res.Entries, json.RawMessage(h.entry))
		res.NextSeq = int64(i + 1)
	}
	return &core.CommandResult{Success: true, Message: "read", Data: res}
}

func (h *logDriver) ClearNetworkLog(*flow.ClearNetworkLogStep) *core.CommandResult {
	h.clears++
	return &core.CommandResult{Success: true, Data: &core.NetworkLogPosition{NextSeq: 9}}
}

func newLogDriver(entry string, count int) *logDriver {
	return &logDriver{mockDriver: mockDriver{platformFunc: platform("web", false)}, entry: entry, count: count}
}

func mustRun(t *testing.T, s *Session, y string) *StepOutcome {
	t.Helper()
	out := s.Execute(context.Background(), mustStep(t, y))
	if !out.Success {
		t.Fatalf("%s: %+v %+v", y, out, out.Error)
	}
	return out
}

// S6: output holds the JSON at the top level and in a nested flow, and
// since reads on from it.
func TestNetworkLog_Output(t *testing.T) {
	h := newLogDriver(`{"seq":1}`, 3)
	s := deviceSession(t, wrappedDriver{h}, SessionConfig{Env: map[string]string{"KIND": "request", "API": "*/api"}})
	mustRun(t, s, "getNetworkLog: LOG")
	mustRun(t, s, "getNetworkLog:\n  since: ${json(LOG).nextSeq}\n  url: ${API}\n  types: ['${KIND}']")
	mustRun(t, s, "runFlow:\n  commands:\n    - getNetworkLog: INNER\n    - getNetworkLog:\n        since: ${json(INNER).nextSeq}\n    - clearNetworkLog")
	if len(h.steps) != 4 || h.steps[1].Since != "4" || h.steps[1].URL != "*/api" || h.steps[1].Types[0] != "request" || h.steps[3].Since != "4" || h.clears != 1 {
		t.Fatalf("steps %+v, clears %d", h.steps, h.clears)
	}
	for _, y := range []string{"getNetworkLog:\n  since: ${API}", "getNetworkLog:\n  types: ['${API}']"} {
		if out := s.Execute(context.Background(), mustStep(t, y)); out.Success || !strings.Contains(out.Error.Message, "getNetworkLog") {
			t.Errorf("%s: %+v", y, out)
		}
	}
}

// S7
func TestNetworkLog_Unsupported(t *testing.T) {
	s := deviceSession(t, &mockDriver{platformFunc: platform("android", false)}, SessionConfig{})
	for _, y := range []string{"getNetworkLog", "clearNetworkLog"} {
		out := s.Execute(context.Background(), mustStep(t, y))
		if out.Success || out.Error == nil || !strings.Contains(out.Error.Message, "only the browser") {
			t.Errorf("%s: %+v", y, out.Error)
		}
	}
}

// S9, the session's half: entries reach the caller's data, not the report.
func TestNetworkLog_NotInTheReport(t *testing.T) {
	h := newLogDriver(`{"seq":1,"headers":{"Cookie":"`+netSecret+`"}}`, 1)
	s := deviceSession(t, h, SessionConfig{})
	out := mustRun(t, s, "getNetworkLog: LOG")
	raw, _ := json.Marshal(out.Data)
	if !strings.Contains(string(raw), netSecret) {
		t.Fatalf("data %s", raw)
	}
	mustRun(t, s, "runFlow:\n  commands:\n    - getNetworkLog: LOG")
	files := 0
	err := filepath.WalkDir(s.OutputDir(), func(path string, e os.DirEntry, err error) error {
		if err != nil || e.IsDir() {
			return err
		}
		files++
		data, err := os.ReadFile(path)
		if strings.Contains(string(data), netSecret) {
			t.Errorf("%s holds the cookie", path)
		}
		return err
	})
	if err != nil || files == 0 {
		t.Fatalf("%d report files, %v", files, err)
	}
}

// S14: the steps of one call share core.MaxNetworkData; nested ones, whose
// data is not in the answer, do not count.
func TestNetworkLog_OneAnswerIsBounded(t *testing.T) {
	const n = 300
	h := newLogDriver(`{"pad":"`+strings.Repeat("x", 100_000)+`"}`, n)
	s := deviceSession(t, h, SessionConfig{})
	read, since := 0, int64(1)
	for calls := 0; read < n; calls++ {
		if calls > 5 {
			t.Fatalf("%d entries after %d calls", read, calls)
		}
		var steps []flow.Step
		for range 3 {
			steps = append(steps, mustStep(t, fmt.Sprintf("getNetworkLog:\n  since: %d", since)))
		}
		steps = append(steps, mustStep(t, "runFlow:\n  commands:\n    - getNetworkLog"))
		size := 0
		for i, out := range s.ExecuteAll(context.Background(), steps, false) {
			res, ok := out.Data.(*core.NetworkLogResult)
			if !ok {
				continue
			}
			size += res.Size()
			if i == 0 {
				read += len(res.Entries)
				since = res.NextSeq
			} else if size > 7<<20 && (!res.More || res.NextSeq > int64(n)) {
				t.Errorf("step %d, with little room left: more %v, next %d", i, res.More, res.NextSeq)
			}
		}
		if size > core.MaxNetworkData {
			t.Errorf("one answer holds %d bytes", size)
		}
		if got := h.limits[len(h.limits)-1]; got != core.MaxNetworkData {
			t.Errorf("a nested read may answer %d bytes", got)
		}
	}
	if read != n {
		t.Errorf("%d entries read, want %d", read, n)
	}
}

// S15: runShell's command does not get what a network step's output set.
func TestNetworkLog_OutputStaysOutOfTheShell(t *testing.T) {
	h := newLogDriver(`{"pad":"`+strings.Repeat("x", 1<<20)+`"}`, 2)
	s := deviceSession(t, h, SessionConfig{})
	shell := func(env string) string {
		t.Helper()
		out := mustRun(t, s, "runShell:\n  command: echo \"[${#LOG}]\"\n  output: SEEN"+env)
		_ = out
		return s.fr.script.GetVariable("SEEN")
	}
	hidden := func(when string) {
		t.Helper()
		if got := shell(""); got != "[0]" {
			t.Errorf("%s the shell sees LOG: %s", when, got)
		}
		if len(s.fr.script.GetVariable("LOG")) < 2<<20 {
			t.Errorf("%s LOG is gone", when)
		}
	}
	mustRun(t, s, "getNetworkLog: LOG")
	hidden("after the read")
	if got := shell("\n  env:\n    LOG: abc"); got != "[3]" {
		t.Errorf("a value passed with env: %s", got)
	}
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "a.js"), []byte("output.n = LOG.length"), 0o600); err != nil {
		t.Fatal(err)
	}
	s.fr.script.SetFlowDir(dir)
	mustRun(t, s, "runScript:\n  file: a.js\n  env:\n    LOG: ${LOG}")
	hidden("after runScript")
	mustRun(t, s, "runFlow:\n  env:\n    LOG: ${LOG}\n  commands:\n    - setClipboard: a")
	hidden("after runFlow")
	// A plain value put back is still seen.
	mustRun(t, s, "defineVariables:\n  LOG: plain")
	mustRun(t, s, "runFlow:\n  env:\n    LOG: other\n  commands:\n    - setClipboard: a")
	if got := shell(""); got != "[5]" {
		t.Errorf("after defineVariables: %s", got)
	}
	// A test case of its own starts with the marks too.
	mustRun(t, s, "getNetworkLog: LOG")
	script := NewScriptEngine()
	defer script.Close()
	script.copyVariables(s.fr.script)
	if _, ok := script.shellVariables()["LOG"]; ok || script.GetVariable("LOG") == "" {
		t.Error("a copied engine lost the mark or the value")
	}
	script.UnsetVariable("LOG")
	script.SetVariable("LOG", "x")
	if script.shellVariables()["LOG"] != "x" {
		t.Error("a name set again is still held back")
	}
}

// A whole test, whose steps the top-level dispatcher runs.
func TestNetworkLog_InATestFlow(t *testing.T) {
	h := newLogDriver(`{"seq":1}`, 3)
	s := deviceSession(t, h, SessionConfig{Env: map[string]string{"API": "*/api"}})
	f, err := flow.Parse([]byte("appId: a\n---\n- getNetworkLog: {url: \"${API}\", output: LOG}\n- getNetworkLog: {since: \"${json(LOG).nextSeq}\"}\n- clearNetworkLog\n"), "log.yaml")
	if err != nil {
		t.Fatal(err)
	}
	if out := s.RunTestFlow(context.Background(), *f, TestFlowOptions{}); !out.Success {
		t.Fatalf("%+v", out.Error)
	}
	if len(h.steps) != 2 || h.steps[0].URL != "*/api" || h.steps[1].Since != "4" || h.clears != 1 {
		t.Errorf("steps %+v, clears %d", h.steps, h.clears)
	}
}
