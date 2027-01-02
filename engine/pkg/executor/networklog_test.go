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

	bodies    bool
	responses []flow.WaitForResponseStep
	idles     []flow.WaitForNetworkIdleStep
	requests  []flow.WaitForRequestStep

	holds    []flow.HoldNetworkStep
	helds    []flow.WaitForHeldRequestStep
	releases []flow.ReleaseNetworkStep
}

func (h *logDriver) HoldNetwork(s *flow.HoldNetworkStep) *core.CommandResult {
	h.holds = append(h.holds, *s)
	return &core.CommandResult{Success: true}
}

func (h *logDriver) WaitForHeldRequest(s *flow.WaitForHeldRequestStep, limit int) *core.CommandResult {
	h.helds, h.limits = append(h.helds, *s), append(h.limits, limit)
	return &core.CommandResult{Success: true, Message: "Held", Data: &core.HeldRequest{URL: "u", Method: "POST", Headers: map[string]string{"Cookie": netSecret}, PostData: &h.entry}}
}

func (h *logDriver) EndHolds() {}

func (h *logDriver) ReleaseNetwork(s *flow.ReleaseNetworkStep) *core.CommandResult {
	h.releases = append(h.releases, *s)
	return &core.CommandResult{Success: true, Data: &core.NetworkReleaseResult{Released: 1}}
}

func (h *logDriver) KeepsNetworkBodies() bool { return h.bodies }

func (h *logDriver) WaitForResponse(s *flow.WaitForResponseStep, limit int) *core.CommandResult {
	h.responses, h.limits = append(h.responses, *s), append(h.limits, limit)
	return &core.CommandResult{Success: true, Data: &core.NetworkResponseResult{Request: json.RawMessage(`{"seq":1}`), Response: json.RawMessage(h.entry)}}
}

func (h *logDriver) WaitForNetworkIdle(s *flow.WaitForNetworkIdleStep) *core.CommandResult {
	h.idles = append(h.idles, *s)
	return &core.CommandResult{Success: true, Data: &core.NetworkIdleResult{IdleMs: s.EffectiveIdleMs(), NextSeq: 3}}
}

func (h *logDriver) Execute(step flow.Step) *core.CommandResult {
	if s, ok := step.(*flow.WaitForRequestStep); ok {
		h.requests = append(h.requests, *s)
		return &core.CommandResult{Success: true, Data: "body"}
	}
	return h.mockDriver.Execute(step)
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
	for _, y := range []string{"getNetworkLog", "clearNetworkLog", "waitForResponse: a", "waitForNetworkIdle",
		"holdNetwork: {name: a, url: b}", "waitForHeldRequest: a", "releaseNetwork: a"} {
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

// W15: variables expand at the top level and nested, and what they expand to
// is checked.
func TestNetworkWaits_Variables(t *testing.T) {
	h := newLogDriver(`{"status":201}`, 1)
	s := deviceSession(t, wrappedDriver{h}, SessionConfig{Env: map[string]string{"API": "*/api", "MARK": "7", "WORD": "word", "HOW": "any", "M": "POST"}})
	for _, y := range []string{
		"waitForRequest:\n  url: ${API}\n  method: ${M}\n  since: ${MARK}",
		"waitForResponse:\n  url: ${API}\n  method: ${M}\n  since: ${MARK}\n  outcome: ${HOW}\n  output: RES",
		"waitForNetworkIdle:\n  ignore: ['${API}']\n  output: IDLE",
	} {
		mustRun(t, s, y)
		mustRun(t, s, "runFlow:\n  commands:\n    - "+strings.ReplaceAll(y, "\n", "\n      "))
	}
	if len(h.requests) != 2 || len(h.responses) != 2 || len(h.idles) != 2 {
		t.Fatalf("%d, %d and %d waits", len(h.requests), len(h.responses), len(h.idles))
	}
	for i := range 2 {
		if r := h.requests[i]; r.URL != "*/api" || r.Method != "POST" || r.Since != "7" {
			t.Errorf("waitForRequest %d: %+v", i, r)
		}
		if r := h.responses[i]; r.URL != "*/api" || r.Method != "POST" || r.Since != "7" || r.Outcome != "any" {
			t.Errorf("waitForResponse %d: %+v", i, r)
		}
		if r := h.idles[i]; r.Ignore[0] != "*/api" {
			t.Errorf("waitForNetworkIdle %d: %+v", i, r)
		}
	}
	mustRun(t, s, "assertTrue: ${json(RES).response.status === 201 && json(IDLE).nextSeq === 3}")
	for y, want := range map[string]string{
		"waitForRequest:\n  url: a\n  since: ${WORD}":    "waitForRequest",
		"waitForResponse:\n  url: a\n  since: ${WORD}":   "waitForResponse",
		"waitForResponse:\n  url: a\n  outcome: ${WORD}": "outcome must be",
		"waitForResponse:\n  url: a\n  body: true":       "extra.networkLog",
	} {
		if out := s.Execute(context.Background(), mustStep(t, y)); out.Success || !strings.Contains(out.Error.Message, want) {
			t.Errorf("%s: %+v", y, out.Error)
		}
	}
	// A variable or expression that gives a url, method or ignore pattern
	// nothing to match by is refused, whatever is round it.
	mustRun(t, s, "defineVariables:\n  EMPTY: ''\n  BLANK: ' '\n  STARS: '**'\n  INNER: $EMPTY\n  SET: api")
	ran := len(h.steps) + len(h.requests) + len(h.responses) + len(h.idles)
	for _, unset := range []string{"${UNSET}", "$EMPTY", "${UNSET} ${EMPTY}", "*${UNSET}*", "*$EMPTY",
		"*/${UNSET}*", "*://${EMPTY}/*", "*/api/$EMPTY", "*/${SET}/${UNSET}", "*/$BLANK/*", "*/${STARS}/x", "*/${INNER}",
		"*/${SET ? null : 1}/*", "*/${output.none}*"} {
		for y, want := range map[string]string{
			"getNetworkLog:\n  url: X":                           "getNetworkLog url is blank",
			"waitForRequest:\n  url: X\n  since: 1":              "waitForRequest url is blank",
			"waitForRequest:\n  url: a\n  method: X\n  since: 1": "waitForRequest method is blank",
			"waitForResponse:\n  url: X":                         "waitForResponse url is blank",
			"waitForResponse:\n  url: a\n  method: X":            "waitForResponse method is blank",
			"waitForNetworkIdle:\n  ignore: ['*/poll', X]":       "waitForNetworkIdle ignore is blank",
		} {
			y = strings.Replace(y, "X", "'"+unset+"'", 1)
			for _, y := range []string{y, "runFlow:\n  commands:\n    - " + strings.ReplaceAll(y, "\n", "\n      ")} {
				out := s.Execute(context.Background(), mustStep(t, y))
				if out.Success || !strings.Contains(out.Error.Message, want) {
					t.Errorf("%s: %+v", y, out.Error)
				}
				if !strings.HasPrefix(y, "runFlow") && !out.Success && out.Code != codeUsage {
					t.Errorf("%s: code %s", y, out.Code)
				}
			}
		}
	}
	if n := len(h.steps) + len(h.requests) + len(h.responses) + len(h.idles); n != ran {
		t.Errorf("%d steps with a blank filter reached the driver", n-ran)
	}
	mustRun(t, s, "getNetworkLog:\n  url: 'x?$filter=1'")
	if got := h.steps[len(h.steps)-1].URL; got != "x?$filter=1" {
		t.Errorf("a url with a $ of its own: %q", got)
	}
	// A name not set after a bare $ cannot be told from that; it stays, and
	// matches nothing.
	for written, want := range map[string]string{"*/$UNSET*": "*/$UNSET*", "*/$SET?$top=1": "*/api?$top=1", "*/${UNSET || SET}*": "*/api*"} {
		mustRun(t, s, "waitForNetworkIdle:\n  ignore: ['"+written+"']")
		if got := h.idles[len(h.idles)-1].Ignore[0]; got != want {
			t.Errorf("%s: %q, want %q", written, got, want)
		}
	}
	mustRun(t, s, "getNetworkLog:\n  url: '*'") // asterisks alone, as written
	mustRun(t, s, "waitForNetworkIdle:\n  ignore: ['*']")
	// Without since the step is as it was before the log.
	mustRun(t, s, "waitForRequest:\n  url: a\n  method: ${UNSET}")
	h.bodies = true
	mustRun(t, s, "waitForResponse:\n  url: a\n  body: true")
	idle := -1
	if out := s.Execute(context.Background(), &flow.WaitForNetworkIdleStep{BaseStep: flow.BaseStep{StepType: flow.StepWaitForNetworkIdle}, IdleMs: &idle}); out.Success {
		t.Error("idleMs -1 ran")
	}
}

// W17: waitForResponse takes from the call's share of network data.
func TestNetworkWaits_ShareTheAnswer(t *testing.T) {
	h := newLogDriver(`"`+strings.Repeat("x", 1000)+`"`, 1)
	s := deviceSession(t, h, SessionConfig{})
	step := mustStep(t, "waitForResponse: a")
	s.ExecuteAll(context.Background(), []flow.Step{step, step}, false)
	if len(h.limits) != 2 || h.limits[0] != core.MaxNetworkData || h.limits[1] != core.MaxNetworkData-1002-len(`{"seq":1}`) {
		t.Errorf("limits %v", h.limits)
	}
}

// S6, W15: a loop runs the same steps again, and each pass reads its own
// mark.
func TestNetworkSteps_ExpandAgainInALoop(t *testing.T) {
	h := newLogDriver(`{"seq":1}`, 1)
	s := deviceSession(t, h, SessionConfig{})
	mustRun(t, s, `repeat:
  times: 2
  commands:
    - evalScript: ${output.n = (output.n || 0) + 1}
    - getNetworkLog: {since: "${output.n}", url: "*/${output.n}"}
    - waitForRequest: {url: "*/${output.n}", since: "${output.n}"}
    - waitForResponse: {url: "*/${output.n}", since: "${output.n}"}
    - waitForNetworkIdle: {ignore: ["*/${output.n}"]}`)
	if len(h.steps) != 2 || len(h.requests) != 2 || len(h.responses) != 2 || len(h.idles) != 2 {
		t.Fatalf("%d, %d, %d and %d steps", len(h.steps), len(h.requests), len(h.responses), len(h.idles))
	}
	for i, want := range []string{"1", "2"} {
		if got := h.steps[i]; got.Since != want || got.URL != "*/"+want {
			t.Errorf("getNetworkLog %s: %+v", want, got)
		}
		if got := h.requests[i]; got.Since != want || got.URL != "*/"+want {
			t.Errorf("waitForRequest %s: %+v", want, got)
		}
		if got := h.responses[i]; got.Since != want || got.URL != "*/"+want {
			t.Errorf("waitForResponse %s: %+v", want, got)
		}
		if got := h.idles[i]; got.Ignore[0] != "*/"+want {
			t.Errorf("waitForNetworkIdle %s: %+v", want, got)
		}
	}
}

// A field whose variable does not resolve, or expands to nothing, is refused,
// at the top level, nested and in a test flow; $NAME expands as ${NAME} does.
func TestNetworkSteps_UnresolvedVariablesAreRefused(t *testing.T) {
	h := newLogDriver(`{"seq":1}`, 1)
	s := deviceSession(t, h, SessionConfig{Env: map[string]string{"MARK": "7", "LOG": `{"nextSeq":7}`, "EMPTY": "", "KIND": "request", "HOW": "any"}})
	for _, v := range []string{"${json(MARKK).nextSeq}", "${MARKK}", "${json(LOG).nextseq}", "$MARKK", "$EMPTY"} {
		for _, y := range []string{
			"getNetworkLog: {since: '" + v + "'}",
			"getNetworkLog: {types: ['" + v + "']}",
			"waitForRequest: {url: a, since: '" + v + "'}",
			"waitForResponse: {url: a, since: '" + v + "'}",
			"waitForResponse: {url: a, outcome: '" + v + "'}",
		} {
			if out := s.Execute(context.Background(), mustStep(t, y)); out.Success || !strings.Contains(out.Error.Message, v) {
				t.Errorf("%s: %+v", y, out.Error)
			}
			if out := s.Execute(context.Background(), mustStep(t, "runFlow:\n  commands:\n    - "+y)); out.Success {
				t.Errorf("%s ran in a nested flow", y)
			}
			f, err := flow.Parse([]byte("appId: a\n---\n- "+y+"\n"), "log.yaml")
			if err != nil {
				t.Fatal(err)
			}
			if out := s.RunTestFlow(context.Background(), *f, TestFlowOptions{}); out.Success {
				t.Errorf("%s ran in a test flow", y)
			}
		}
	}
	if len(h.steps)+len(h.requests)+len(h.responses) != 0 {
		t.Fatalf("the driver was asked: %+v %+v %+v", h.steps, h.requests, h.responses)
	}
	mustRun(t, s, "getNetworkLog: {since: $MARK, types: [$KIND]}")
	mustRun(t, s, "waitForRequest: {url: a, since: $MARK}")
	mustRun(t, s, "waitForResponse: {url: a, since: $MARK, outcome: $HOW}")
	if h.steps[0].Since != "7" || h.steps[0].Types[0] != "request" || h.requests[0].Since != "7" || h.responses[0].Since != "7" || h.responses[0].Outcome != "any" {
		t.Errorf("$NAME: %+v %+v %+v", h.steps, h.requests, h.responses)
	}
}

// The body waitForRequest takes from the network log stays out of runShell's
// environment; without since it is there, as it always was.
func TestWaitForRequest_OutputAndTheShell(t *testing.T) {
	s := deviceSession(t, newLogDriver(`{}`, 0), SessionConfig{})
	for since, inShell := range map[string]bool{"": true, ", since: 1": false} {
		y := "waitForRequest: {url: a, output: BODY" + since + "}"
		for _, run := range []string{y, "runFlow:\n  commands:\n    - " + y} {
			s.fr.script.UnsetVariable("BODY")
			mustRun(t, s, run)
			if _, ok := s.fr.script.shellVariables()["BODY"]; ok != inShell || s.fr.script.GetVariable("BODY") != "body" {
				t.Errorf("%s: in the shell %t, value %q", run, ok, s.fr.script.GetVariable("BODY"))
			}
		}
	}
}

// A value that itself holds a ${NAME} is expanded once, at the top level of a
// test flow as when nested.
func TestNetworkSteps_ExpandOnce(t *testing.T) {
	h := newLogDriver(`{"seq":1}`, 1)
	s := deviceSession(t, h, SessionConfig{})
	const want = "*/items?${filter}"
	s.SetVar("API", want)
	s.SetVar("filter", "WRONG")
	steps := "- getNetworkLog: {url: '${API}'}\n- waitForRequest: {url: '${API}'}\n- waitForResponse: {url: '${API}'}\n- waitForNetworkIdle: {ignore: ['${API}']}\n"
	f, err := flow.Parse([]byte("appId: a\n---\n"+steps+"- runFlow:\n    commands:\n      "+strings.ReplaceAll(strings.TrimSpace(steps), "\n", "\n      ")+"\n"), "log.yaml")
	if err != nil {
		t.Fatal(err)
	}
	if out := s.RunTestFlow(context.Background(), *f, TestFlowOptions{}); !out.Success {
		t.Fatalf("%+v", out.Error)
	}
	if len(h.steps) != 2 || len(h.requests) != 2 || len(h.responses) != 2 || len(h.idles) != 2 {
		t.Fatalf("%d, %d, %d and %d steps", len(h.steps), len(h.requests), len(h.responses), len(h.idles))
	}
	for i, where := range []string{"at the top level", "nested"} {
		for name, got := range map[string]string{"getNetworkLog": h.steps[i].URL, "waitForRequest": h.requests[i].URL, "waitForResponse": h.responses[i].URL, "waitForNetworkIdle": h.idles[i].Ignore[0]} {
			if got != want {
				t.Errorf("%s %s: %s", name, where, got)
			}
		}
	}
}

// Steps whose data is in no answer have the whole limit each, however many
// ran before them: in a test case, in a loop and in a local run.
func TestNetworkLog_StepsOutsideTheAnswerAreNotCharged(t *testing.T) {
	const loop = "- getNetworkLog\n- repeat:\n    times: 3\n    commands:\n      - getNetworkLog\n      - waitForResponse: a\n- retry:\n    maxRetries: 1\n    commands:\n      - getNetworkLog\n- getNetworkLog\n"
	for name, run := range map[string]func(*testing.T, *logDriver, flow.Flow){
		"a test case": func(t *testing.T, h *logDriver, f flow.Flow) {
			if out := deviceSession(t, h, SessionConfig{}).RunTestFlow(context.Background(), f, TestFlowOptions{}); !out.Success {
				t.Fatalf("%+v", out.Error)
			}
		},
		"a step list's loops": func(t *testing.T, h *logDriver, f flow.Flow) {
			for i, out := range deviceSession(t, h, SessionConfig{}).ExecuteAll(context.Background(), f.Steps[1:3], false) {
				if !out.Success {
					t.Fatalf("step %d: %+v", i, out.Error)
				}
			}
		},
		"a local run": func(t *testing.T, h *logDriver, f flow.Flow) {
			res, err := New(h, RunnerConfig{OutputDir: t.TempDir()}).Run(context.Background(), []flow.Flow{f})
			if err != nil || res.PassedFlows != 1 {
				t.Fatalf("%+v, %v", res, err)
			}
		},
	} {
		t.Run(name, func(t *testing.T) {
			h := newLogDriver(`{"pad":"`+strings.Repeat("x", 3<<20)+`"}`, 2)
			f, err := flow.Parse([]byte("appId: a\n---\n"+loop), "log.yaml")
			if err != nil {
				t.Fatal(err)
			}
			run(t, h, *f)
			if len(h.limits) < 7 {
				t.Fatalf("%d reads", len(h.limits))
			}
			for i, limit := range h.limits {
				if limit != core.MaxNetworkData {
					t.Errorf("read %d may answer %d bytes", i, limit)
				}
			}
		})
	}
}

// The steps that hold requests expand at the top level, nested and in a loop,
// and what they expand to is checked before the driver is asked.
func TestNetworkHold_Variables(t *testing.T) {
	h := newLogDriver("body", 1)
	s := deviceSession(t, wrappedDriver{h}, SessionConfig{Env: map[string]string{"NAME": "save", "API": "*/api", "M": "POST", "N": "all", "HOW": "fulfill", "WHY": "Aborted", "BODY": "b", "BAD": "a\nb"}})
	for _, y := range []string{
		"holdNetwork: {name: '${NAME}', url: '${API}', method: $M, count: '${N}'}",
		"waitForHeldRequest: {name: '${NAME}', output: REQ}",
		"releaseNetwork: {name: $NAME, action: '${HOW}', count: '${N}', response: {headers: {X-A: '${BODY}'}, body: '<${BODY}>'}}",
		"releaseNetwork: {name: a, action: fail, reason: '${WHY}'}",
	} {
		mustRun(t, s, y)
		mustRun(t, s, "runFlow:\n  commands:\n    - "+y)
	}
	if len(h.holds) != 2 || len(h.helds) != 2 || len(h.releases) != 4 {
		t.Fatalf("%d, %d and %d steps", len(h.holds), len(h.helds), len(h.releases))
	}
	for i := range 2 {
		if g := h.holds[i]; g.Name != "save" || g.URL != "*/api" || g.Method != "POST" || g.Count != "all" {
			t.Errorf("holdNetwork %d: %+v", i, g)
		}
		if g := h.helds[i]; g.Name != "save" {
			t.Errorf("waitForHeldRequest %d: %+v", i, g)
		}
		if g := h.releases[i]; g.Name != "save" || g.Action != "fulfill" || g.Count != "all" || g.Response.Headers["X-A"] != "b" || g.Response.Body != "<b>" {
			t.Errorf("releaseNetwork %d: %+v", i, g)
		}
		if g := h.releases[2+i]; g.Reason != "Aborted" {
			t.Errorf("releaseNetwork %d: %+v", 2+i, g)
		}
	}
	mustRun(t, s, "assertTrue: ${json(REQ).postData === 'body'}")
	mustRun(t, s, "runShell:\n  command: echo \"[${#REQ}]\"\n  output: SEEN")
	if got := s.fr.script.GetVariable("SEEN"); got != "[0]" {
		t.Errorf("the shell sees REQ: %s", got)
	}

	for y, want := range map[string]string{
		"holdNetwork: {name: '${UNSET}', url: a}":                                          "holdNetwork name is blank",
		"holdNetwork: {name: a, url: '*${UNSET}*'}":                                        "holdNetwork url is blank",
		"holdNetwork: {name: a, url: a, method: '${UNSET}'}":                               "holdNetwork method is blank",
		"holdNetwork: {name: a, url: a, count: '${UNSET}'}":                                "holdNetwork count must be",
		"waitForHeldRequest: '${UNSET}'":                                                   "waitForHeldRequest name is blank",
		"releaseNetwork: '${UNSET}'":                                                       "releaseNetwork name is blank",
		"releaseNetwork: {name: a, action: '${UNSET}'}":                                    "releaseNetwork action must be",
		"releaseNetwork: {name: a, count: '${UNSET}'}":                                     "releaseNetwork count must be",
		"releaseNetwork: {name: a, action: fail, reason: '${UNSET}'}":                      "releaseNetwork reason must be",
		"releaseNetwork: {name: a, action: '${HOW}', reason: Failed}":                      "a reason only with",
		"releaseNetwork: {name: a, action: fulfill, response: {headers: {X-A: '${BAD}'}}}": "line break",
	} {
		out := s.Execute(context.Background(), mustStep(t, y))
		if out.Success || out.Code != codeUsage || !strings.Contains(out.Error.Message, want) {
			t.Errorf("%s: %s %+v", y, out.Code, out.Error)
		}
		if out := s.Execute(context.Background(), mustStep(t, "runFlow:\n  commands:\n    - "+y)); out.Success {
			t.Errorf("%s ran in a nested flow", y)
		}
	}
	if len(h.holds)+len(h.helds)+len(h.releases) != 8 {
		t.Error("a refused step reached the driver")
	}

	mustRun(t, s, `repeat:
  times: 2
  commands:
    - evalScript: ${output.n = (output.n || 0) + 1}
    - holdNetwork: {name: "h${output.n}", url: "*/${output.n}"}
    - waitForHeldRequest: "h${output.n}"
    - releaseNetwork: {name: "h${output.n}", action: fulfill, response: {headers: {X-N: "${output.n}"}, body: "${output.n}"}}`)
	for i, n := range []string{"1", "2"} {
		if g := h.holds[2+i]; g.Name != "h"+n || g.URL != "*/"+n {
			t.Errorf("holdNetwork in pass %s: %+v", n, g)
		}
		if g := h.helds[2+i]; g.Name != "h"+n {
			t.Errorf("waitForHeldRequest in pass %s: %+v", n, g)
		}
		if g := h.releases[4+i]; g.Name != "h"+n || g.Response.Headers["X-N"] != n || g.Response.Body != n {
			t.Errorf("releaseNetwork in pass %s: %+v", n, g)
		}
	}
}

// waitForHeldRequest takes from the call's share of network data, and what it
// answers stays out of the report.
func TestNetworkHold_Data(t *testing.T) {
	h := newLogDriver(strings.Repeat("x", 1000)+netSecret, 1)
	s := deviceSession(t, h, SessionConfig{})
	step := mustStep(t, "waitForHeldRequest: {name: a, output: REQ}")
	outs := s.ExecuteAll(context.Background(), []flow.Step{step, step}, false)
	size := outs[0].Data.(*core.HeldRequest).Size()
	if size < 1000 || len(h.limits) != 2 || h.limits[0] != core.MaxNetworkData || h.limits[1] != core.MaxNetworkData-size {
		t.Errorf("limits %v, size %d", h.limits, size)
	}
	files := 0
	err := filepath.WalkDir(s.OutputDir(), func(path string, e os.DirEntry, err error) error {
		if err != nil || e.IsDir() {
			return err
		}
		files++
		data, err := os.ReadFile(path)
		if strings.Contains(string(data), netSecret) {
			t.Errorf("%s holds the secret", path)
		}
		return err
	})
	if err != nil || files == 0 {
		t.Fatalf("%d report files, %v", files, err)
	}
}
