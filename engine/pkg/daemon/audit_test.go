package daemon

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/aicheck"
	"github.com/devicelab-dev/maestro-runner/pkg/audit"
	"github.com/devicelab-dev/maestro-runner/pkg/core"
	"github.com/devicelab-dev/maestro-runner/pkg/driver/mock"
	"github.com/devicelab-dev/maestro-runner/pkg/executor"
	"github.com/devicelab-dev/maestro-runner/pkg/flow"
	"github.com/devicelab-dev/maestro-runner/pkg/report"
)

// captureSink keeps every record, as the spool would number them.
type captureSink struct {
	mu   sync.Mutex
	recs []audit.Record
}

func (c *captureSink) Append(rec *audit.Record) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	rec.Seq = uint64(len(c.recs) + 1)
	rec.ID = "test:" + string(rune('0'+rec.Seq%10))
	c.recs = append(c.recs, *rec)
	return nil
}

func (c *captureSink) all() []audit.Record {
	c.mu.Lock()
	defer c.mu.Unlock()
	return append([]audit.Record(nil), c.recs...)
}

func (c *captureSink) reset() {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.recs = nil
}

// testPrincipal is the principal the audit tests' fake verifier names: the
// X-Mason-Principal header is its JSON.
var testPrincipal = Principal{Sub: "key:7", Role: "developer", Perms: []string{PermTestDevicesRead, PermTestDevicesLease},
	Node: "n1", Addr: "192.0.2.10", Label: "call-label"}

func auditVerify(key []byte, node, header string, now time.Time) (*Principal, error) {
	var p Principal
	if err := json.Unmarshal([]byte(header), &p); err != nil {
		return nil, err
	}
	if p.Perms == nil {
		p.Perms = []string{}
	}
	return &p, nil
}

type auditEnv struct {
	t     *testing.T
	s     *Server
	sink  *captureSink
	front http.Handler
	unix  http.Handler
	// lease, when set, is put on every front request's context as hubd's
	// lease gate would.
	lease *LeaseInfo
	calls appCalls
}

func auditDeps(cleanups *int32) Deps {
	d := testDeps(cleanups, 0)
	d.NewDriver = func(ctx context.Context, id string, cfg AttachConfig) (core.Driver, DriverInfo, func(), error) {
		mc := mock.Config{Platform: "mock", DeviceID: id}
		if strings.HasPrefix(id, "fail-") {
			mc.FailOnStep = 1
		}
		info := DriverInfo{DriverName: "mock", Device: report.Device{ID: id, Platform: "mock"}, App: report.App{ID: cfg.AppID},
			Platform: "mock", Kind: "device", Name: "Mock " + id}
		var drv core.Driver = mock.New(mc)
		if strings.HasPrefix(id, "echo-") {
			drv = notFoundDriver{mock.New(mc)}
		}
		return drv, info, func() { atomic.AddInt32(cleanups, 1) }, nil
	}
	d.ListDevices = func(platform string) []DeviceInfo {
		return []DeviceInfo{
			{ID: "mock-1", Platform: "mock", Model: "Mock Phone", Kind: "device", Ready: true, State: "Booted"},
			{ID: "mock-2", Platform: "mock", Model: "Mock Phone", Kind: "device", Ready: true, State: "Booted"},
			{ID: "fail-1", Platform: "mock", Model: "Mock Fail", Kind: "device", Ready: true, State: "Booted"},
			{ID: "echo-1", Platform: "mock", Model: "Mock Echo", Kind: "device", Ready: true, State: "Booted"},
		}
	}
	return d
}

// notFoundDriver fails every tapOn as a real driver does when the element
// is missing: its message quotes the selector, expanded. It fails every step
// that types, quoting the text.
type notFoundDriver struct{ *mock.Driver }

func (d notFoundDriver) Execute(step flow.Step) *core.CommandResult {
	if tap, ok := step.(*flow.TapOnStep); ok {
		msg := "Element not found: " + tap.Selector.Describe()
		return &core.CommandResult{Success: false, Error: errors.New(msg), Message: msg}
	}
	if texts := flow.TypedTexts(step); len(texts) > 0 {
		msg := "could not type: " + texts[0]
		return &core.CommandResult{Success: false, Error: errors.New(msg), Message: msg}
	}
	return d.Driver.Execute(step)
}

func newAuditEnv(t *testing.T, sink audit.Sink) *auditEnv {
	t.Helper()
	t.Setenv(EnvHome, t.TempDir())
	var n int32
	env := &auditEnv{t: t}
	if c, ok := sink.(*captureSink); ok {
		env.sink = c
	}
	env.s = New(Config{Name: "audit", HubName: "n1", ReportsDir: filepath.Join(t.TempDir(), "reports"),
		PrincipalKey: []byte("k"), VerifyPrincipal: auditVerify, Audit: sink}, auditDeps(&n))
	env.s.info = Info{Name: "audit", PID: os.Getpid(), APIVersion: APIVersion, Version: "test"}
	t.Cleanup(env.s.detachAll)
	front := env.s.FrontHandler()
	env.front = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if env.lease != nil {
			r = r.WithContext(WithLeaseInfo(r.Context(), *env.lease))
		}
		front.ServeHTTP(w, r)
	})
	env.unix = env.s.Handler()
	var calls appCalls
	appDeps(&callerEnv{s: env.s}, &calls)
	env.calls = calls
	return env
}

type answer struct {
	status int
	header http.Header
	body   []byte
}

func (a answer) json(t *testing.T) map[string]any {
	t.Helper()
	var m map[string]any
	if err := json.Unmarshal(a.body, &m); err != nil {
		t.Fatalf("answer %d is not JSON: %v\n%s", a.status, err, a.body)
	}
	return m
}

// do sends a request to h; body is JSON-encoded unless it is a string or
// []byte, which go as they are.
func do(t *testing.T, h http.Handler, method, path string, body any, headers map[string]string) answer {
	t.Helper()
	var rd io.Reader
	switch b := body.(type) {
	case nil:
	case string:
		rd = strings.NewReader(b)
	case []byte:
		rd = bytes.NewReader(b)
	default:
		data, err := json.Marshal(b)
		if err != nil {
			t.Fatal(err)
		}
		rd = bytes.NewReader(data)
	}
	req := httptest.NewRequest(method, path, rd)
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return answer{status: rec.Code, header: rec.Header(), body: rec.Body.Bytes()}
}

func principalHeader(t *testing.T, p Principal) map[string]string {
	t.Helper()
	data, _ := json.Marshal(p)
	return map[string]string{HeaderPrincipal: string(data)}
}

// fdo sends a front-socket request as testPrincipal.
func (e *auditEnv) fdo(method, path string, body any) answer {
	e.t.Helper()
	return do(e.t, e.front, method, path, body, principalHeader(e.t, testPrincipal))
}

func (e *auditEnv) attach(id string) {
	e.t.Helper()
	if a := do(e.t, e.unix, "POST", "/v1/devices/"+id+"/attach", AttachConfig{Platform: "mock", AppID: "com.example"}, nil); a.status != http.StatusOK {
		e.t.Fatalf("attach %s: %d %s", id, a.status, a.body)
	}
}

func argsJSON(t *testing.T, rec audit.Record) string {
	t.Helper()
	data, err := json.Marshal(rec.ArgsRedacted)
	if err != nil {
		t.Fatal(err)
	}
	return string(data)
}

func TestAudit_CommandRecord(t *testing.T) {
	env := newAuditEnv(t, &captureSink{})
	env.attach("mock-1")
	env.lease = &LeaseInfo{ID: "L1", Label: "lease-label"}
	if a := env.fdo("POST", "/v1/devices/mock-1/commands/tapOn", map[string]any{"text": "Login"}); a.status != http.StatusOK {
		t.Fatalf("tapOn: %d %s", a.status, a.body)
	}
	recs := env.sink.all()
	if len(recs) != 1 {
		t.Fatalf("records: %+v", recs)
	}
	r := recs[0]
	if r.Kind != audit.KindCommand || r.Name != "tapOn" || r.Node != "n1" || r.DeviceID != "mock-1@n1" ||
		r.DeviceModel != "Mock Phone" || r.Platform != "mock" || r.LeaseID != "L1@n1" || r.Principal != "key:7" ||
		r.ClientLabel != "call-label" || r.ClientAddress != "192.0.2.10" || r.EntryNode != "" ||
		r.Result != audit.ResultOK || r.Error != "" || r.DurationMs < 0 || r.FlowID != "" || r.At == "" {
		t.Errorf("record: %+v", r)
	}
	if got := argsJSON(t, r); got != `{"text":"Login"}` {
		t.Errorf("args: %s", got)
	}
	if a := env.fdo("POST", "/v1/devices/mock-1/commands/back", nil); a.status != http.StatusOK || a.header.Get(HeaderFlowID) != "" {
		t.Fatalf("back: %d %s flow id %q", a.status, a.body, a.header.Get(HeaderFlowID))
	}
	// A compound one-shot is its own command record plus one step record
	// per nested step, all under the flow id it answers
	// (1.harness-review.3).
	env.sink.reset()
	a := env.fdo("POST", "/v1/devices/mock-1/commands/runFlow", map[string]any{"commands": []any{map[string]any{"tapOn": "A"}, "back"}})
	if a.status != http.StatusOK {
		t.Fatalf("runFlow: %d %s", a.status, a.body)
	}
	flowID := a.header.Get(HeaderFlowID)
	recs = env.sink.all()
	if flowID == "" || len(recs) != 3 {
		t.Fatalf("compound one-shot flow id %q records: %+v", flowID, recs)
	}
	for i, want := range []struct {
		kind audit.Kind
		name string
		args string
	}{{audit.KindStep, "tapOn", `{"text":"A"}`}, {audit.KindStep, "back", `{}`}, {audit.KindCommand, "runFlow", ""}} {
		r := recs[i]
		if r.Kind != want.kind || r.Name != want.name || r.FlowID != flowID || r.LeaseID != "L1@n1" || r.ClientLabel != "call-label" || r.Result != audit.ResultOK {
			t.Errorf("record %d: %+v", i, r)
		}
		if want.args != "" && argsJSON(t, r) != want.args {
			t.Errorf("record %d args %s", i, argsJSON(t, r))
		}
	}
	// A one-shot repeat records each pass of its nested step.
	env.sink.reset()
	if a := env.fdo("POST", "/v1/devices/mock-1/commands/repeat", map[string]any{"times": 2, "commands": []any{"back"}}); a.status != http.StatusOK {
		t.Fatalf("repeat: %d %s", a.status, a.body)
	}
	if recs := env.sink.all(); len(recs) != 3 || recs[0].Name != "back" || recs[1].Name != "back" || recs[2].Name != "repeat" || recs[0].FlowID == "" || recs[2].FlowID != recs[0].FlowID {
		t.Errorf("repeat records: %+v", recs)
	}
}

func TestAudit_InputTextShapeAndFailure(t *testing.T) {
	env := newAuditEnv(t, &captureSink{})
	env.attach("mock-1")
	for _, body := range []any{`"hello"`, map[string]any{"text": "hello"}} {
		env.sink.reset()
		if a := env.fdo("POST", "/v1/devices/mock-1/commands/inputText", body); a.status != http.StatusOK {
			t.Fatalf("inputText %v: %d %s", body, a.status, a.body)
		}
		recs := env.sink.all()
		if len(recs) != 1 || argsJSON(t, recs[0]) != `{"text":{"redacted":5}}` {
			t.Errorf("inputText %v: %+v", body, recs)
		}
	}
	// A failing command records failed with its error, cut at 1,000.
	env.sink.reset()
	long := strings.Repeat("x", 1500)
	a := env.fdo("POST", "/v1/devices/mock-1/commands/evalScript", `"throw new Error('`+long+`')"`)
	if a.status == http.StatusOK {
		t.Fatalf("evalScript threw and answered 200: %s", a.body)
	}
	recs := env.sink.all()
	if len(recs) != 1 || recs[0].Result != audit.ResultFailed || recs[0].Error == "" || len([]rune(recs[0].Error)) > audit.MaxErrorChars {
		t.Fatalf("failed command: %+v", recs)
	}
	if !strings.Contains(argsJSON(t, recs[0]), "throw new Error") {
		t.Errorf("the script body is kept: %s", argsJSON(t, recs[0]))
	}
	// A remote ?cwd= is refused, and recorded refused.
	env.sink.reset()
	if a := env.fdo("POST", "/v1/devices/mock-1/commands/tapOn?cwd=/tmp", map[string]any{"text": "A"}); a.status != http.StatusForbidden {
		t.Fatalf("cwd: %d", a.status)
	}
	if recs := env.sink.all(); len(recs) != 1 || recs[0].Result != audit.ResultRefused {
		t.Errorf("refused: %+v", recs)
	}
}

func TestAudit_StepsShareTheFlowID(t *testing.T) {
	env := newAuditEnv(t, &captureSink{})
	env.attach("mock-1")
	a := env.fdo("POST", "/v1/devices/mock-1/steps", map[string]any{"yaml": "- tapOn: A\n- inputText: hunter2\n- back\n"})
	if a.status != http.StatusOK {
		t.Fatalf("steps: %d %s", a.status, a.body)
	}
	flowID := a.header.Get(HeaderFlowID)
	recs := env.sink.all()
	if len(recs) != 3 || flowID == "" || len(flowID) != 16 {
		t.Fatalf("flow id %q, records %+v", flowID, recs)
	}
	want := []string{`{"text":"A"}`, `{"text":{"redacted":7}}`, `{}`}
	for i, r := range recs {
		if r.Kind != audit.KindStep || r.FlowID != flowID || argsJSON(t, r) != want[i] || r.Principal != "key:7" {
			t.Errorf("step %d: %+v %s", i, r, argsJSON(t, r))
		}
	}
	// A repeat of one tapOn: one record for the repeat, two for the tapOn.
	env.sink.reset()
	a = env.fdo("POST", "/v1/devices/mock-1/steps", map[string]any{"yaml": "- repeat:\n    times: 2\n    commands:\n      - tapOn: B\n"})
	if a.status != http.StatusOK {
		t.Fatalf("repeat: %d %s", a.status, a.body)
	}
	names := map[string]int{}
	for _, r := range env.sink.all() {
		names[r.Name]++
		if r.FlowID != a.header.Get(HeaderFlowID) {
			t.Errorf("flow id: %+v", r)
		}
	}
	if names["repeat"] != 1 || names["tapOn"] != 2 || len(names) != 2 {
		t.Errorf("repeat records: %v", names)
	}
}

func TestAudit_FlowRecordAndSteps(t *testing.T) {
	env := newAuditEnv(t, &captureSink{})
	env.attach("mock-1")
	env.lease = &LeaseInfo{ID: "L2", Label: "e2"}
	yaml := "appId: com.example\nenv:\n  API_TOKEN: tok-secret-1\n  API_HOST: host.example\n  lease: y\nproperties:\n  device: x\n---\n" +
		"- tapOn: A\n- runFlow:\n    env:\n      DB_PASSWORD: db-secret-2\n    commands:\n      - inputText: ${API_TOKEN}\n      - back\n"
	a := env.fdo("POST", "/v1/devices/mock-1/flows", map[string]any{"yaml": yaml, "env": map[string]string{"EXTRA_TOKEN": "extra-secret-3"}})
	if a.status != http.StatusOK {
		t.Fatalf("flow: %d %s", a.status, a.body)
	}
	flowID := a.header.Get(HeaderFlowID)
	recs := env.sink.all()
	var flows, steps []audit.Record
	for _, r := range recs {
		if r.FlowID != flowID || r.LeaseID != "L2@n1" || r.Principal != "key:7" || r.ClientLabel != "call-label" {
			t.Errorf("record context: %+v", r)
		}
		switch r.Kind {
		case audit.KindFlow:
			flows = append(flows, r)
		case audit.KindStep:
			steps = append(steps, r)
		}
	}
	// tapOn, runFlow, inputText, back.
	if len(flows) != 1 || len(steps) != 4 {
		t.Fatalf("flows %d steps %d: %+v", len(flows), len(steps), recs)
	}
	f := flows[0]
	env2, _ := f.ArgsRedacted["env"].(map[string]any)
	if f.Name != "inline.yaml" || f.ArgsRedacted["yaml"] != nil || f.ArgsRedacted["source"] != "inline" || env2["API_HOST"] != "host.example" ||
		env2["lease"] != "y" || f.ArgsRedacted["appId"] != "com.example" {
		t.Errorf("flow record: %+v", f)
	}
	for _, k := range []string{"API_TOKEN", "EXTRA_TOKEN"} {
		if m, ok := env2[k].(map[string]any); !ok || m["redacted"] == nil {
			t.Errorf("flow env %s: %v", k, env2[k])
		}
	}
	if p, _ := f.ArgsRedacted["properties"].(map[string]any); p["device"] != "x" {
		t.Errorf("properties: %v", f.ArgsRedacted["properties"])
	}
	all, _ := json.Marshal(recs)
	for _, secret := range []string{"tok-secret-1", "db-secret-2", "extra-secret-3"} {
		if bytes.Contains(all, []byte(secret)) {
			t.Errorf("%s is in a record", secret)
		}
	}
	if !bytes.Contains(all, []byte(`{"text":{"redacted":12}}`)) || !bytes.Contains(all, []byte(`"DB_PASSWORD":{"redacted":11}`)) {
		t.Errorf("records: %s", all)
	}
	// A test case is a flow of its own, with its own flow id.
	env.sink.reset()
	a = env.fdo("POST", "/v1/devices/mock-1/flows", map[string]any{"yaml": "- inputText: case-typed\n", "test": map[string]any{}})
	if a.status != http.StatusOK {
		t.Fatalf("test case: %d %s", a.status, a.body)
	}
	recs = env.sink.all()
	if len(recs) != 2 || recs[0].Kind != audit.KindStep || argsJSON(t, recs[0]) != `{"text":{"redacted":10}}` ||
		recs[1].Kind != audit.KindFlow || recs[1].FlowID == flowID || recs[1].FlowID != a.header.Get(HeaderFlowID) {
		t.Errorf("test case records: %+v", recs)
	}
	if _, ok := recs[1].ArgsRedacted["test"]; !ok {
		t.Errorf("the test options: %+v", recs[1].ArgsRedacted)
	}
	// A remote file path is refused and recorded refused.
	env.sink.reset()
	if a := env.fdo("POST", "/v1/devices/mock-1/flows", map[string]any{"file": "/tmp/a.yaml"}); a.status != http.StatusForbidden {
		t.Fatalf("file: %d", a.status)
	}
	if recs := env.sink.all(); len(recs) != 1 || recs[0].Kind != audit.KindFlow || recs[0].Result != audit.ResultRefused || recs[0].Name != "a.yaml" {
		t.Errorf("refused flow: %+v", recs)
	}
}

// Neither step events nor records hold typed text: events show upstream's
// placeholder (flow.TypedTexts, InputTextStep.Describe), as reports, logs and
// answers do, and records its length in args. The three texts differ in
// length, so each placeholder and length names one of them.
func TestAudit_TypedTextInNeitherRecordsNorEvents(t *testing.T) {
	env := newAuditEnv(t, &captureSink{})
	env.attach("mock-1")
	ch, _, cancel := env.s.events.Subscribe("mock-1", 0)
	defer cancel()
	env.fdo("POST", "/v1/devices/mock-1/commands/inputText", map[string]any{"text": "typed-one"})
	env.fdo("POST", "/v1/devices/mock-1/flows", map[string]any{"yaml": "- inputText: typed-two-2\n"})
	env.fdo("POST", "/v1/devices/mock-1/flows", map[string]any{"yaml": "- inputText: typed-three-33\n", "test": map[string]any{}})
	typed := map[string]string{ // placeholder: the text it stands for
		flow.RedactText("typed-one"):      "typed-one",
		flow.RedactText("typed-two-2"):    "typed-two-2",
		flow.RedactText("typed-three-33"): "typed-three-33",
	}
	seen := map[string]string{}
	deadline := time.After(5 * time.Second)
	for len(seen) < 3 {
		select {
		case ev := <-ch:
			if strings.Contains(ev.Step, "typed-") {
				t.Errorf("an event carries typed text: %s %q", ev.Type, ev.Step)
			}
			for p, w := range typed {
				if strings.Contains(ev.Step, p) {
					seen[w] = ev.Type
				}
			}
		case <-deadline:
			t.Fatalf("events seen: %v", seen)
		}
	}
	if seen["typed-one"] != "step" || seen["typed-two-2"] != "nestedStep" || seen["typed-three-33"] != "step" {
		t.Errorf("event types: %v", seen)
	}
	all, _ := json.Marshal(env.sink.all())
	for _, w := range []string{"typed-one", "typed-two-2", "typed-three-33"} {
		if bytes.Contains(all, []byte(w)) || !bytes.Contains(all, []byte(fmt.Sprintf(`{"text":{"redacted":%d}}`, len(w)))) {
			t.Errorf("the records do not hold %s as its length: %s", w, all)
		}
	}
}

func TestAudit_EvalVarsAndReplay(t *testing.T) {
	env := newAuditEnv(t, &captureSink{})
	env.attach("mock-1")
	if a := env.fdo("POST", "/v1/devices/mock-1/eval", map[string]any{"script": "1+1"}); a.status != http.StatusOK {
		t.Fatalf("eval: %d %s", a.status, a.body)
	}
	if a := env.fdo("POST", "/v1/devices/mock-1/eval", map[string]any{"script": "throw new Error('no')"}); a.status == http.StatusOK {
		t.Fatalf("a throwing eval answered 200")
	}
	if a := env.fdo("PUT", "/v1/devices/mock-1/vars", map[string]any{"API_HOST": "h.example", "API_TOKEN": "s3cret-value"}); a.status != http.StatusOK {
		t.Fatalf("vars: %d %s", a.status, a.body)
	}
	recs := env.sink.all()
	if len(recs) != 3 || argsJSON(t, recs[0]) != `{"script":"1+1"}` || recs[0].Name != "eval" || recs[1].Result != audit.ResultFailed ||
		recs[2].Name != "vars" || argsJSON(t, recs[2]) != `{"vars":{"API_HOST":"h.example","API_TOKEN":{"redacted":12}}}` {
		t.Fatalf("records: %+v", recs)
	}
	// A replay of an idempotent request writes no second record.
	env.sink.reset()
	h := principalHeader(t, testPrincipal)
	h[HeaderRequestID] = "r-1"
	for i := 0; i < 2; i++ {
		if a := do(t, env.front, "POST", "/v1/devices/mock-1/commands/tapOn", map[string]any{"text": "A"}, h); a.status != http.StatusOK {
			t.Fatalf("tapOn %d: %d", i, a.status)
		}
	}
	if recs := env.sink.all(); len(recs) != 1 {
		t.Errorf("replayed records: %+v", recs)
	}
}

func TestAudit_RejectedEvalAndVarsAreRecorded(t *testing.T) {
	env := newAuditEnv(t, &captureSink{})
	env.attach("mock-1")
	calls := []struct {
		method, path string
		body         any
		name, args   string
	}{
		{"PUT", "/v1/devices/mock-1/vars", map[string]any{"config": map[string]any{"apiKey": "k-secret-1"}},
			"vars", `{"vars":{"config":{"apiKey":{"redacted":10}}}}`},
		{"PUT", "/v1/devices/mock-1/vars", map[string]any{"vars": map[string]any{"A": 1}}, "vars", `{"vars":{"A":1}}`},
		{"PUT", "/v1/devices/mock-1/vars", "{not json", "vars", `{}`},
		{"POST", "/v1/devices/mock-1/eval", "{not json", "eval", `{}`},
		{"POST", "/v1/devices/mock-1/eval", map[string]any{"script": "  "}, "eval", `{"script":"  "}`},
	}
	for _, c := range calls {
		a := env.fdo(c.method, c.path, c.body)
		if a.status != http.StatusBadRequest {
			t.Fatalf("%s %v: %d %s", c.path, c.body, a.status, a.body)
		}
	}
	recs := env.sink.all()
	if len(recs) != len(calls) {
		t.Fatalf("%d records for %d refused calls: %+v", len(recs), len(calls), recs)
	}
	for i, c := range calls {
		r := recs[i]
		if r.Name != c.name || r.Kind != audit.KindCommand || r.Result != audit.ResultFailed || r.Error == "" || argsJSON(t, r) != c.args {
			t.Errorf("record %d: %s %s %s %q %s", i, r.Kind, r.Name, r.Result, r.Error, argsJSON(t, r))
		}
	}
	if all, _ := json.Marshal(recs); bytes.Contains(all, []byte("k-secret-1")) {
		t.Error("a refused vars call's secret is in its record")
	}
}

func TestAudit_InstallAndUninstall(t *testing.T) {
	env := newAuditEnv(t, &captureSink{})
	env.attach("mock-1")
	apk := []byte("PK\x03\x04 an apk")
	h := sha(apk)
	if a := do(t, env.front, "PUT", "/v1/devices/mock-1/blobs/"+h, apk, principalHeader(t, testPrincipal)); a.status >= 300 {
		t.Fatalf("blob put: %d %s", a.status, a.body)
	}
	if recs := env.sink.all(); len(recs) != 0 {
		t.Fatalf("a blob upload recorded: %+v", recs)
	}
	ref := "blob:sha256:" + h + "/settings.apk"
	if a := env.fdo("POST", "/v1/devices/mock-1/apps", InstallRequest{App: ref}); a.status != http.StatusOK {
		t.Fatalf("install: %d %s", a.status, a.body)
	}
	// A remote host path is refused.
	if a := env.fdo("POST", "/v1/devices/mock-1/apps", InstallRequest{App: "/tmp/x.apk"}); a.status != http.StatusForbidden {
		t.Fatalf("host path: %d", a.status)
	}
	if a := env.fdo("DELETE", "/v1/devices/mock-1/apps/io.appium.settings", nil); a.status != http.StatusOK {
		t.Fatalf("uninstall: %d %s", a.status, a.body)
	}
	if a := env.fdo("DELETE", "/v1/devices/mock-1/apps/missing", nil); a.status == http.StatusOK {
		t.Fatalf("uninstall missing answered 200")
	}
	recs := env.sink.all()
	if len(recs) != 4 {
		t.Fatalf("records: %+v", recs)
	}
	if recs[0].Kind != audit.KindInstall || recs[0].Name != "installApp" || argsJSON(t, recs[0]) != `{"app":"`+ref+`"}` || recs[0].Result != audit.ResultOK {
		t.Errorf("install: %+v %s", recs[0], argsJSON(t, recs[0]))
	}
	if recs[1].Result != audit.ResultRefused || recs[1].Error == "" {
		t.Errorf("refused install: %+v", recs[1])
	}
	if recs[2].Name != "uninstallApp" || argsJSON(t, recs[2]) != `{"appId":"io.appium.settings"}` || recs[2].Result != audit.ResultOK {
		t.Errorf("uninstall: %+v", recs[2])
	}
	if recs[3].Result != audit.ResultFailed || !strings.Contains(recs[3].Error, "not installed") {
		t.Errorf("failed uninstall: %+v", recs[3])
	}
}

func TestAudit_InstallByURL(t *testing.T) {
	env := newAuditEnv(t, &captureSink{})
	env.attach("mock-1")
	apk := []byte("PK\x03\x04 from a url")
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("ETag", `"v1"`)
		_, _ = w.Write(apk)
	}))
	defer srv.Close()
	url := srv.URL + "/app.apk?token=url-secret#frag"
	for i := 0; i < 2; i++ {
		// A local caller may install from a URL; the second is the cached skip.
		if a := do(t, env.unix, "POST", "/v1/devices/mock-1/apps", InstallRequest{URL: url, AppID: "io.appium.settings"}, nil); a.status != http.StatusOK {
			t.Fatalf("install %d: %d %s", i, a.status, a.body)
		}
	}
	recs := env.sink.all()
	if len(recs) != 2 {
		t.Fatalf("records: %+v", recs)
	}
	for _, r := range recs {
		if got := argsJSON(t, r); got != `{"appId":"io.appium.settings","url":"`+srv.URL+`/app.apk"}` || r.Principal != "unix socket" {
			t.Errorf("url install: %+v %s", r, got)
		}
	}
}

func TestAudit_RecordCommandMapsAIVerdicts(t *testing.T) {
	env := newAuditEnv(t, &captureSink{})
	cost := func(r audit.Record) float64 {
		if r.CostUSD == nil {
			t.Fatalf("no cost: %+v", r)
		}
		return *r.CostUSD
	}
	esc := []aicheck.Escalation{{Model: "a", CostUSD: 0.01}, {Model: "b", CostUSD: 0.02}}
	for verdict, want := range map[string]audit.Result{aicheck.Unsure: audit.ResultUnsure, aicheck.Fail: audit.ResultFailed, aicheck.Pass: audit.ResultOK} {
		env.sink.reset()
		out := &executor.StepOutcome{Success: true, Data: &aicheck.Result{Verdict: verdict, Escalations: esc}}
		env.s.recordCommand(audit.Origin{Principal: "key:7"}, "mock-1", "assertWithAI", map[string]any{"assertion": "ok?"}, out, StepResult{Envelope: Envelope{OK: true}}, time.Now())
		recs := env.sink.all()
		if len(recs) != 1 || recs[0].Result != want || cost(recs[0]) < 0.0299 || cost(recs[0]) > 0.0301 {
			t.Errorf("%s: %+v", verdict, recs)
		}
	}
	// A forbidden step is refused; a failed one is failed with its message.
	env.sink.reset()
	env.s.recordCommand(audit.Origin{}, "mock-1", "runShell", nil, &executor.StepOutcome{}, StepResult{Envelope: Envelope{Error: &ErrorBody{Code: CodeForbidden, Message: "no shell"}}}, time.Now())
	env.s.recordCommand(audit.Origin{}, "mock-1", "tapOn", nil, nil, StepResult{Message: "gone"}, time.Now())
	recs := env.sink.all()
	if len(recs) != 2 || recs[0].Result != audit.ResultRefused || recs[0].Error != "no shell" || recs[1].Result != audit.ResultFailed || recs[1].Error != "gone" {
		t.Errorf("records: %+v", recs)
	}
}

func TestAudit_ConcurrentDevicesHaveTheirOwnSteps(t *testing.T) {
	env := newAuditEnv(t, &captureSink{})
	env.attach("mock-1")
	env.attach("mock-2")
	var wg sync.WaitGroup
	ids := make([]string, 2)
	for i, dev := range []string{"mock-1", "mock-2"} {
		wg.Add(1)
		go func() {
			defer wg.Done()
			a := env.fdo("POST", "/v1/devices/"+dev+"/steps", map[string]any{"yaml": "- tapOn: A\n- tapOn: B\n- back\n"})
			ids[i] = a.header.Get(HeaderFlowID)
		}()
	}
	wg.Wait()
	byFlow := map[string][]string{}
	for _, r := range env.sink.all() {
		byFlow[r.FlowID] = append(byFlow[r.FlowID], r.DeviceID)
	}
	for i, dev := range []string{"mock-1@n1", "mock-2@n1"} {
		got := byFlow[ids[i]]
		if len(got) != 3 || got[0] != dev || got[1] != dev || got[2] != dev {
			t.Errorf("%s: %v", dev, got)
		}
	}
}

func TestAudit_NopRecordsNothing(t *testing.T) {
	env := newAuditEnv(t, nil)
	env.attach("mock-1")
	if env.s.Audit().Enabled() {
		t.Fatal("a daemon without an audit sink records")
	}
	a := env.fdo("POST", "/v1/devices/mock-1/steps", map[string]any{"yaml": "- tapOn: A\n"})
	if a.status != http.StatusOK || a.header.Get(HeaderFlowID) != "" {
		t.Errorf("steps: %d flow id %q", a.status, a.header.Get(HeaderFlowID))
	}
	// No source: the admin socket has no audit route.
	if a := do(t, env.unix, "GET", "/v1/audit", nil, nil); a.status == http.StatusOK {
		t.Errorf("GET /v1/audit without a spool: %d %s", a.status, a.body)
	}
}

func TestAudit_AdminRoutes(t *testing.T) {
	spool, err := audit.OpenSpool(filepath.Join(t.TempDir(), "audit"))
	if err != nil {
		t.Fatal(err)
	}
	defer spool.Close()
	env := newAuditEnv(t, spool)
	env.attach("mock-1")
	env.fdo("PUT", "/v1/devices/mock-1/vars", map[string]any{"device": "x", "lease": "y"})
	env.fdo("POST", "/v1/devices/mock-1/commands/back", nil)
	a := do(t, env.unix, "GET", "/v1/audit?after=0&limit=10&wait=0", nil, nil)
	if a.status != http.StatusOK || a.header.Get("Content-Type") != AuditContentType {
		t.Fatalf("GET /v1/audit: %d %q %s", a.status, a.header.Get("Content-Type"), a.body)
	}
	var page struct {
		Records []audit.Record `json:"records"`
		Last    uint64         `json:"last"`
		Spool   string         `json:"spool"`
	}
	if err := json.Unmarshal(a.body, &page); err != nil {
		t.Fatal(err)
	}
	if len(page.Records) != 2 || page.Last != 2 || page.Spool != spool.ID() || page.Records[0].Seq != 1 || !strings.HasPrefix(page.Records[0].ID, spool.ID()+":") {
		t.Fatalf("page: %+v", page)
	}
	if got := argsJSON(t, page.Records[0]); got != `{"vars":{"device":"x","lease":"y"}}` {
		t.Errorf("vars args: %s", got)
	}
	// after and limit.
	a = do(t, env.unix, "GET", "/v1/audit?after=1&limit=1", nil, nil)
	if err := json.Unmarshal(a.body, &page); err != nil || len(page.Records) != 1 || page.Records[0].Seq != 2 {
		t.Errorf("after=1: %s", a.body)
	}
	// wait returns once a record is appended.
	go func() {
		time.Sleep(100 * time.Millisecond)
		env.fdo("POST", "/v1/devices/mock-1/commands/back", nil)
	}()
	start := time.Now()
	a = do(t, env.unix, "GET", "/v1/audit?after=2&wait=10", nil, nil)
	if err := json.Unmarshal(a.body, &page); err != nil || len(page.Records) != 1 || time.Since(start) > 5*time.Second {
		t.Errorf("wait: %s after %v", a.body, time.Since(start))
	}
	for _, q := range []string{"limit=x", "limit=0", "limit=1001", "after=-1", "wait=31", "wait=x"} {
		a := do(t, env.unix, "GET", "/v1/audit?"+q, nil, nil)
		if a.status != http.StatusBadRequest || !strings.HasPrefix(a.header.Get("Content-Type"), "application/json") {
			t.Errorf("%s: %d %q", q, a.status, a.header.Get("Content-Type"))
		}
	}
	// An ack naming another spool lets go of nothing (1.harness-review.2).
	if a := do(t, env.unix, "POST", "/v1/audit/ack", map[string]any{"seq": 3, "spool": "0000000000000000"}, nil); a.status != http.StatusBadRequest || !strings.Contains(string(a.body), "is not this engine's") {
		t.Errorf("ack of another spool: %d %s", a.status, a.body)
	}
	if recs, _ := readSpool(t, spool, 0); len(recs) != 3 {
		t.Errorf("records after a refused ack: %d", len(recs))
	}
	if a := do(t, env.unix, "POST", "/v1/audit/ack", map[string]any{"seq": 3, "spool": spool.ID()}, nil); a.status != http.StatusOK || a.json(t)["ok"] != true {
		t.Errorf("ack: %d %s", a.status, a.body)
	}
	if a := do(t, env.unix, "POST", "/v1/audit/ack", map[string]any{"seq": 3}, nil); a.status != http.StatusOK || a.json(t)["ok"] != true {
		t.Errorf("ack without a spool: %d %s", a.status, a.body)
	}
	for _, body := range []any{map[string]any{}, "{bad"} {
		if a := do(t, env.unix, "POST", "/v1/audit/ack", body, nil); a.status != http.StatusBadRequest {
			t.Errorf("ack %v: %d", body, a.status)
		}
	}
	// Every other listener refuses both.
	for _, h := range []http.Handler{env.front, env.s.MeshHandler(), env.s.TCPHandler()} {
		for _, req := range [][2]string{{"GET", "/v1/audit"}, {"POST", "/v1/audit/ack"}} {
			a := do(t, h, req[0], req[1], map[string]any{"seq": 1}, principalHeader(t, testPrincipal))
			if a.status != http.StatusForbidden || !strings.Contains(string(a.body), AuditAdminOnly) {
				t.Errorf("%s %s off the unix socket: %d %s", req[0], req[1], a.status, a.body)
			}
		}
	}
}

// readSpool is every record spool holds after after.
func readSpool(t *testing.T, spool *audit.Spool, after uint64) ([][]byte, uint64) {
	t.Helper()
	lines, last, err := spool.Read(after, 0, 0, nil)
	if err != nil {
		t.Fatal(err)
	}
	return lines, last
}

// failingSource is an audit source whose every call fails.
type failingSource struct{ captureSink }

func (f *failingSource) ID() string { return "0123456789abcdef" }

func (f *failingSource) Read(uint64, int, time.Duration, <-chan struct{}) ([][]byte, uint64, error) {
	return nil, 0, errors.New("disk gone")
}
func (f *failingSource) Ack(uint64) error { return errors.New("disk gone") }

func TestAudit_AdminRoutesSourceErrors(t *testing.T) {
	env := newAuditEnv(t, &failingSource{})
	if a := do(t, env.unix, "GET", "/v1/audit", nil, nil); a.status < 500 || !strings.Contains(string(a.body), "disk gone") {
		t.Errorf("read: %d %s", a.status, a.body)
	}
	if a := do(t, env.unix, "POST", "/v1/audit/ack", map[string]any{"seq": 1}, nil); a.status < 500 {
		t.Errorf("ack: %d %s", a.status, a.body)
	}
}

func TestAudit_RecordContext(t *testing.T) {
	ctx := WithLeaseInfo(context.Background(), LeaseInfo{ID: "L", Label: "x"})
	if o := RecordContext(ctx); o.Principal != "unix socket" || o.LeaseID != "L" || o.Label != "" {
		t.Errorf("local: %+v", o)
	}
	p := testPrincipal
	ctx = withCaller(ctx, Caller{Remote: true, Principal: &p})
	if o := RecordContext(ctx); o.Principal != "key:7" || o.Label != "call-label" || o.Address != "192.0.2.10" || o.EntryNode != "n1" {
		t.Errorf("principal: %+v", o)
	}
	if _, ok := LeaseInfoFrom(context.Background()); ok {
		t.Error("lease info from nothing")
	}
	if id := newFlowID(); len(id) != 16 || id == newFlowID() {
		t.Errorf("flow id %q", id)
	}
	s := New(Config{Name: "x"}, auditDeps(new(int32)))
	if m, p, ok := s.deviceModel("mock-2"); !ok || m != "Mock Phone" || p != "mock" {
		t.Errorf("model: %q %q %v", m, p, ok)
	}
	if _, _, ok := s.deviceModel("nope"); ok {
		t.Error("an unlisted device has a model")
	}
}

func TestAudit_FlowArgsAndWrappers(t *testing.T) {
	f := &flow.Flow{Config: flow.Config{Name: "Login", URL: "https://example.test", Tags: []string{"smoke"}}, SourcePath: "/x/login.yaml"}
	if flowName(f) != "Login" {
		t.Errorf("name: %q", flowName(f))
	}
	f.Config.Name = ""
	if flowName(f) != "login.yaml" || flowName(&flow.Flow{}) != "inline" {
		t.Errorf("names: %q %q", flowName(f), flowName(&flow.Flow{}))
	}
	args := flowRecordArgs(f, FlowRequest{Bundle: &BundleManifest{Root: "flows/a.yaml"}})
	if args["source"] != "bundle:flows/a.yaml" || args["url"] != "https://example.test" || args["appId"] != nil {
		t.Errorf("bundle args: %v", args)
	}
	if tags, _ := args["tags"].([]string); len(tags) != 1 {
		t.Errorf("tags: %v", args["tags"])
	}
	if args := flowRecordArgs(f, FlowRequest{File: "a/b.yaml"}); args["source"] != "a/b.yaml" {
		t.Errorf("file args: %v", args)
	}
	// Without a recorder the wrappers only call through.
	env := newAuditEnv(t, nil)
	called := 0
	h := func(w http.ResponseWriter, r *http.Request) {
		called++
		WriteJSON(w, http.StatusOK, Envelope{OK: true})
	}
	for _, wrapped := range []http.HandlerFunc{env.s.recordInstall(h), env.s.recordUninstall(h)} {
		wrapped(httptest.NewRecorder(), httptest.NewRequest("POST", "/", strings.NewReader("{}")))
	}
	if called != 2 {
		t.Errorf("calls: %d", called)
	}
	// The capture writer passes the response through and unwraps.
	rec := httptest.NewRecorder()
	cw := &captureWriter{ResponseWriter: rec}
	_, _ = cw.Write([]byte("body"))
	if cw.status != http.StatusOK || cw.Unwrap() != rec || rec.Body.String() != "body" {
		t.Errorf("capture: %d %q", cw.status, rec.Body.String())
	}
	if r, msg := stepResultOf(StepResult{Envelope: Envelope{Error: &ErrorBody{Code: CodeCommandFailed, Message: "boom"}}}); r != audit.ResultFailed || msg != "boom" {
		t.Errorf("stepResultOf: %s %q", r, msg)
	}
}

// A step the caller's policy denies, in a step list or inside a flow, is
// recorded refused with the denial's reason, as the one-shot is, and so is
// the compound step around it; the steps before it keep their own result.
func TestAudit_PolicyDenialInStepsAndFlowsIsRefused(t *testing.T) {
	env := newAuditEnv(t, &captureSink{})
	env.attach("mock-1")
	const reason = "runShell needs the " + PermTestDevicesShell + " permission"
	a := env.fdo("POST", "/v1/devices/mock-1/steps", map[string]any{"yaml": "- tapOn: A\n- runShell: echo x\n"})
	if a.status != http.StatusForbidden {
		t.Fatalf("steps: %d %s", a.status, a.body)
	}
	recs := env.sink.all()
	if len(recs) != 2 || recs[0].Name != "tapOn" || recs[0].Result != audit.ResultOK ||
		recs[1].Name != "runShell" || recs[1].Result != audit.ResultRefused || recs[1].Error != reason {
		t.Errorf("step list records: %+v", recs)
	}
	env.sink.reset()
	a = env.fdo("POST", "/v1/devices/mock-1/flows", map[string]any{"yaml": "- tapOn: A\n- runFlow:\n    commands:\n      - runShell: echo x\n"})
	if a.status != http.StatusForbidden {
		t.Fatalf("flow: %d %s", a.status, a.body)
	}
	got := map[string]string{}
	for _, r := range env.sink.all() {
		got[string(r.Kind)+":"+r.Name] = string(r.Result) + ":" + r.Error
	}
	want := map[string]string{"step:tapOn": "ok:", "step:runShell": "refused:" + reason, "step:runFlow": "refused:" + reason,
		"flow:inline.yaml": "refused:" + reason}
	if len(got) != len(want) {
		t.Errorf("flow records: %v", got)
	}
	for k, v := range want {
		if got[k] != v {
			t.Errorf("%s = %q, want %q", k, got[k], v)
		}
	}
}

// A secret-named variable's value that a failing step's error quotes
// (tapOn: ${API_TOKEN} is "Element not found: <the value>") is in no
// record: not the step's, the flow's, nor a one-shot's. Other values stay.
func TestAudit_SecretValuesLeaveErrorText(t *testing.T) {
	env := newAuditEnv(t, &captureSink{})
	env.attach("echo-1")
	const secret, host = "tok-ERRTEXT-SECRET-4410", "host.example"
	yaml := "env:\n  API_TOKEN: " + secret + "\n  API_HOST: " + host + "\n---\n- tapOn: ${API_HOST}\n"
	a := env.fdo("POST", "/v1/devices/echo-1/flows", map[string]any{"yaml": yaml})
	if a.status == http.StatusOK {
		t.Fatalf("flow passed: %s", a.body)
	}
	recs := env.sink.all()
	if len(recs) != 2 || !strings.Contains(recs[0].Error, host) || !strings.Contains(recs[1].Error, host) {
		t.Fatalf("a value not secret-named is kept: %+v", recs)
	}
	env.sink.reset()
	yaml = "env:\n  API_TOKEN: " + secret + "\n---\n- runFlow:\n    env:\n      DB_PASSWORD: db-ERRTEXT-5520\n    commands:\n" +
		"      - tapOn: ${DB_PASSWORD}\n- tapOn: ${API_TOKEN}\n"
	a = env.fdo("POST", "/v1/devices/echo-1/flows", map[string]any{"yaml": yaml})
	if a.status == http.StatusOK {
		t.Fatalf("flow passed: %s", a.body)
	}
	if a := env.fdo("PUT", "/v1/devices/echo-1/vars", map[string]any{"MY_SECRET": "var-ERRTEXT-6630"}); a.status != http.StatusOK {
		t.Fatalf("vars: %d %s", a.status, a.body)
	}
	if a := env.fdo("POST", "/v1/devices/echo-1/steps", map[string]any{"yaml": "- tapOn: ${MY_SECRET}\n"}); a.status == http.StatusOK {
		t.Fatalf("steps passed: %s", a.body)
	}
	if a := env.fdo("POST", "/v1/devices/echo-1/commands/tapOn", map[string]any{"text": "${MY_SECRET}"}); a.status == http.StatusOK {
		t.Fatalf("one-shot passed: %s", a.body)
	}
	all, _ := json.Marshal(env.sink.all())
	for _, v := range []string{secret, "db-ERRTEXT-5520", "var-ERRTEXT-6630"} {
		if bytes.Contains(all, []byte(v)) {
			t.Errorf("%s is in a record: %s", v, all)
		}
	}
	n := 0
	for _, r := range env.sink.all() {
		if r.Result == audit.ResultFailed && strings.Contains(r.Error, audit.RedactedValue) {
			n++
		}
	}
	// runFlow's tapOn and runFlow itself, the flow, the step list's tapOn, the one-shot.
	if n != 5 {
		t.Errorf("%d failed records name %s, want 5: %s", n, audit.RedactedValue, all)
	}
}

// typedEnv is an audit env with mock-1 and echo-1 (a notFoundDriver) attached,
// and a directory of flow files.
func typedEnv(t *testing.T, files map[string]string) (*auditEnv, string) {
	t.Helper()
	env := newAuditEnv(t, &captureSink{})
	env.attach("mock-1")
	env.attach("echo-1")
	dir := t.TempDir()
	for name, text := range files {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(text), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	return env, dir
}

// run sends a request as a local caller, which may name a directory, and
// gives the records it made.
func (e *auditEnv) run(wantOK bool, device, path string, body any) []audit.Record {
	e.t.Helper()
	e.sink.reset()
	a := do(e.t, e.unix, "POST", "/v1/devices/"+device+path, body, nil)
	if (a.status == http.StatusOK) != wantOK {
		e.t.Fatalf("%s: %d %s", path, a.status, a.body)
	}
	return e.sink.all()
}

// recordedEnv lists each record's env, and its test options' env, as
// kind:name=<env as JSON>.
func recordedEnv(t *testing.T, recs []audit.Record) []string {
	t.Helper()
	var out []string
	for _, r := range recs {
		for _, from := range []any{r.ArgsRedacted, r.ArgsRedacted["test"]} {
			m, _ := from.(map[string]any)
			if env, ok := m["env"]; ok {
				data, _ := json.Marshal(env)
				out = append(out, string(r.Kind)+":"+r.Name+"="+string(data))
			}
		}
	}
	return out
}

// A variable a call types is its length in every record of the call made once
// Mason knows that it is typed, and any other variable is kept.
func TestAudit_TypedVariables(t *testing.T) {
	env, dir := typedEnv(t, map[string]string{
		"types.yaml":  "appId: a\n---\n- inputText: ${USER_EMAIL}\n",
		"header.yaml": "appId: a\nenv:\n  USERNAME: ${ACCOUNT}\n---\n- inputText: ${USERNAME}\n",
	})
	const email = "ada@host.example"
	const header = `{"ACCOUNT":{"redacted":12},"API_HOST":"h.example","USERNAME":{"redacted":10}}`
	for _, c := range []struct {
		name, path string
		body       map[string]any
		want       []string
	}{
		{"a flow's env", "/flows", map[string]any{"yaml": "env:\n  USER_EMAIL: " + email + "\n  API_HOST: h.example\n---\n- inputText: ${USER_EMAIL}\n- tapOn: ${API_HOST}\n"},
			[]string{`flow:inline.yaml={"API_HOST":"h.example","USER_EMAIL":{"redacted":16}}`}},
		{"a flow's --env", "/flows", map[string]any{"yaml": "- inputText: $USER_EMAIL\n", "env": map[string]string{"USER_EMAIL": email}},
			[]string{`flow:inline.yaml={"USER_EMAIL":{"redacted":16}}`}},
		{"a hook", "/flows", map[string]any{"yaml": "onFlowComplete:\n  - inputText: ${USER_EMAIL}\nenv: {USER_EMAIL: " + email + "}\n---\n- back\n"},
			[]string{`flow:inline.yaml={"USER_EMAIL":{"redacted":16}}`}},
		{"a test case's env", "/flows", map[string]any{"yaml": "- inputText: ${USER_EMAIL}\n", "test": map[string]any{"env": map[string]string{"USER_EMAIL": email, "API_HOST": "h.example"}}},
			[]string{`flow:inline.yaml={"API_HOST":"h.example","USER_EMAIL":{"redacted":16}}`}},
		{"defineVariables", "/steps", map[string]any{"yaml": "- defineVariables: {USER_EMAIL: " + email + ", API_HOST: h.example}\n- inputText: ${USER_EMAIL}\n"},
			[]string{`step:defineVariables={"API_HOST":"h.example","USER_EMAIL":{"redacted":16}}`}},
		{"a sub-flow file that alone types it", "/flows", map[string]any{"cwd": dir, "yaml": "env: {USER_EMAIL: " + email + "}\n---\n- runFlow: {file: types.yaml, env: {USER_EMAIL: " + email + "}}\n"},
			[]string{`step:runFlow={"USER_EMAIL":{"redacted":16}}`, `flow:inline.yaml={"USER_EMAIL":{"redacted":16}}`}},
		{"through a sub-flow file's header", "/flows", map[string]any{"cwd": dir, "yaml": "env: {ACCOUNT: ada-lovelace}\n---\n- runFlow: {file: header.yaml, env: {ACCOUNT: ada-lovelace, USERNAME: overridden, API_HOST: h.example}}\n"},
			[]string{"step:runFlow=" + header, `flow:inline.yaml={"ACCOUNT":{"redacted":12}}`}},
		{"through an else file's header", "/flows", map[string]any{"cwd": dir, "yaml": "env: {ACCOUNT: ada-lovelace}\n---\n- runFlow: {when: {platform: nothing}, file: types.yaml, else: header.yaml, env: {ACCOUNT: ada-lovelace, USERNAME: overridden, API_HOST: h.example}}\n"},
			[]string{"step:runFlow=" + header, `flow:inline.yaml={"ACCOUNT":{"redacted":12}}`}},
		{"through a retried file's header", "/flows", map[string]any{"cwd": dir, "yaml": "env: {ACCOUNT: ada-lovelace}\n---\n- retry: {file: header.yaml, env: {ACCOUNT: ada-lovelace, USERNAME: overridden, API_HOST: h.example}}\n"},
			[]string{"step:retry=" + header, `flow:inline.yaml={"ACCOUNT":{"redacted":12}}`}},
		{"a one-shot runFlow", "/commands/runFlow", map[string]any{"file": filepath.Join(dir, "types.yaml"), "env": map[string]string{"USER_EMAIL": email, "API_HOST": "h.example"}},
			[]string{`command:runFlow={"API_HOST":"h.example","USER_EMAIL":{"redacted":16}}`}},
		{"a typed key", "/flows", map[string]any{"yaml": "env: {K: q, NAMED: enter}\n---\n- pressKey: ${K}\n- pressKey: ${NAMED}\n"},
			[]string{`flow:inline.yaml={"K":{"redacted":1},"NAMED":"enter"}`}},
	} {
		t.Run(c.name, func(t *testing.T) {
			recs := env.run(true, "mock-1", c.path, c.body)
			if got := recordedEnv(t, recs); strings.Join(got, "\n") != strings.Join(c.want, "\n") {
				t.Errorf("recorded\n%s\nwant\n%s", strings.Join(got, "\n"), strings.Join(c.want, "\n"))
			}
			all, _ := json.Marshal(recs)
			for _, typed := range []string{email, "ada-lovelace", "overridden"} {
				if bytes.Contains(all, []byte(typed)) {
					t.Errorf("%s is in a record: %s", typed, all)
				}
			}
		})
	}
	// A separate vars call knows nothing of what later calls type.
	env.sink.reset()
	if a := do(t, env.unix, "PUT", "/v1/devices/mock-1/vars", map[string]any{"USER_EMAIL": email, "API_TOKEN": "tok-1"}, nil); a.status != http.StatusOK {
		t.Fatalf("vars: %d %s", a.status, a.body)
	}
	if got := argsJSON(t, env.sink.all()[0]); got != `{"vars":{"API_TOKEN":{"redacted":5},"USER_EMAIL":"`+email+`"}}` {
		t.Errorf("vars recorded %s", got)
	}
}

// A failed step's error holds no text the call typed, however short, in its
// own record nor in those of the steps and flow that pass it on.
func TestAudit_TypedTextLeavesErrorText(t *testing.T) {
	env, _ := typedEnv(t, nil)
	for _, c := range []struct{ name, yaml, want string }{
		{"a short text", "env: {QTY: \"1\"}\n---\n- inputText: ${QTY}\n", "could not type: <redacted, 1 chars>"},
		{"a key, through a runFlow", "env: {K: Q}\n---\n- runFlow:\n    commands:\n      - pressKey: ${K}\n", "could not type: <redacted, 1 chars>"},
		{"a typed variable a later step quotes", "env: {QTY: \"12\", NICK: lovelace}\n---\n- inputText: {text: \"${NICK} ${QTY}\", optional: true}\n- tapOn: ${NICK} 12 a12\n",
			"<redacted, 8 chars> <redacted, 2 chars> a12"},
	} {
		t.Run(c.name, func(t *testing.T) {
			recs := env.run(false, "echo-1", "/flows", map[string]any{"yaml": c.yaml})
			failed := 0
			for i, r := range recs {
				if r.Error == "" {
					continue
				}
				failed++
				if i > 0 && r.Kind == audit.KindFlow && !strings.Contains(r.Error, c.want) {
					t.Errorf("%s %s: error %q, want %q in it", r.Kind, r.Name, r.Error, c.want)
				}
			}
			if failed < 2 || !strings.Contains(recs[len(recs)-2].Error, c.want) {
				t.Errorf("records: %+v", recs)
			}
		})
	}
}

// What is refused before a step runs quotes no typed text: a denied step's
// reason names a permission, and a refused eval or vars names its field.
func TestAudit_RefusalsHoldNoTypedText(t *testing.T) {
	env := newAuditEnv(t, &captureSink{})
	env.attach("mock-1")
	const typed = "refused-typed-text"
	env.fdo("POST", "/v1/devices/mock-1/steps", map[string]any{"yaml": "- inputText: " + typed + "\n- runShell: echo x\n"})
	env.fdo("POST", "/v1/devices/mock-1/flows", map[string]any{"yaml": "- runFlow:\n    env: {NICK: " + typed + "}\n    commands:\n      - runShell: echo x\n      - inputText: ${NICK}\n"})
	env.fdo("POST", "/v1/devices/mock-1/eval", map[string]any{"script": 1, "other": typed})
	env.fdo("PUT", "/v1/devices/mock-1/vars", map[string]any{"vars": map[string]any{"A": []string{typed}}})
	recs := env.sink.all()
	refused := 0
	for _, r := range recs {
		if r.Error != "" {
			refused++
		}
		if strings.Contains(r.Error, typed) {
			t.Errorf("%s %s: error %q", r.Kind, r.Name, r.Error)
		}
	}
	if refused < 6 {
		t.Errorf("%d records with an error, want the denied step, the three around the denied nested one, eval and vars: %+v", refused, recs)
	}
}
