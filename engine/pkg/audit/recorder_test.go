package audit

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/aicheck"
	"github.com/devicelab-dev/maestro-runner/pkg/logger"
)

// captureSink keeps every record it is given, or fails with err.
type captureSink struct {
	mu   sync.Mutex
	recs []Record
	err  error
}

func (c *captureSink) Append(rec *Record) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.err != nil {
		return c.err
	}
	c.recs = append(c.recs, *rec)
	return nil
}

func (c *captureSink) records() []Record {
	c.mu.Lock()
	defer c.mu.Unlock()
	return append([]Record(nil), c.recs...)
}

// countingLookup knows one device and counts its calls.
type countingLookup struct {
	mu    sync.Mutex
	calls map[string]int
	// listed makes "booting", registered with no model, listed as a Pixel 7.
	listed bool
}

func (l *countingLookup) lookup(id string) (string, string, bool) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.calls == nil {
		l.calls = map[string]int{}
	}
	l.calls[id]++
	switch id {
	case "emulator-5554":
		return "Pixel 8", "android", true
	case "ios-1":
		return "", "ios", true
	case "booting":
		if l.listed {
			return "Pixel 7", "android", true
		}
		return "", "android", true
	}
	return "", "", false
}

func (l *countingLookup) count(id string) int {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.calls[id]
}

func TestRecorderRecord(t *testing.T) {
	sink := &captureSink{}
	lk := &countingLookup{}
	r := NewRecorder(sink, func() string { return "node-a" }, lk.lookup)
	if !r.Enabled() || r.Sink() != sink {
		t.Fatal("a recorder on a sink is not enabled")
	}
	start := time.Date(2026, 12, 2, 12, 30, 45, 123456789, time.FixedZone("CET", 3600))
	r.Record(Entry{
		Origin: Origin{
			Principal: "key:k1", Label: "ci", Address: "192.0.2.10",
			EntryNode: "node-b", LeaseID: "lease-1", FlowID: "flow-1",
		},
		Device:   "emulator-5554",
		Kind:     KindStep,
		Name:     "inputText",
		Args:     map[string]any{"text": "hunter2", "password": "pw-rec-1"},
		Error:    strings.Repeat("x", 1200),
		Start:    start,
		Duration: 1500 * time.Millisecond,
	})
	recs := sink.records()
	if len(recs) != 1 {
		t.Fatalf("%d records", len(recs))
	}
	got := recs[0]
	want := Record{
		At: "2026-12-02T11:30:45.123Z", Node: "node-a", EntryNode: "node-b",
		DeviceID: "emulator-5554@node-a", DeviceModel: "Pixel 8", Platform: "android",
		LeaseID: "lease-1@node-a", Principal: "key:k1", ClientLabel: "ci", ClientAddress: "192.0.2.10",
		Kind: KindStep, Name: "inputText", Result: ResultOK, DurationMs: 1500, FlowID: "flow-1",
	}
	gotArgs := jsonOf(t, got.ArgsRedacted)
	if gotArgs != `{"password":{"redacted":8},"text":{"redacted":7}}` {
		t.Errorf("args %s", gotArgs)
	}
	if len(got.Error) != MaxErrorChars {
		t.Errorf("error of %d characters", len(got.Error))
	}
	got.ArgsRedacted, got.Error = nil, ""
	if jsonOf(t, got) != jsonOf(t, want) {
		t.Errorf("record\n%s\nwant\n%s", jsonOf(t, got), jsonOf(t, want))
	}
}

func TestRecorderBuild(t *testing.T) {
	lk := &countingLookup{}
	node := "node-a"
	r := NewRecorder(&captureSink{}, func() string { return node }, lk.lookup)
	fixed := time.Date(2026, 1, 2, 3, 4, 5, 6_000_000, time.UTC)
	r.now = func() time.Time { return fixed }

	t.Run("ids with an @ are kept as they are", func(t *testing.T) {
		rec := r.Build(Entry{Device: "ios-1@node-c", Origin: Origin{LeaseID: "lease-2@node-c"}})
		if rec.DeviceID != "ios-1@node-c" || rec.LeaseID != "lease-2@node-c" {
			t.Errorf("ids %q %q", rec.DeviceID, rec.LeaseID)
		}
	})
	t.Run("no lease leaves leaseId empty", func(t *testing.T) {
		rec := r.Build(Entry{Device: "ios-1"})
		if rec.LeaseID != "" || rec.DeviceID != "ios-1@node-a" || rec.Platform != "ios" || rec.DeviceModel != "" {
			t.Errorf("record %+v", rec)
		}
	})
	t.Run("entryNode only when it differs from node", func(t *testing.T) {
		if rec := r.Build(Entry{Origin: Origin{EntryNode: "node-a"}}); rec.EntryNode != "" {
			t.Errorf("entryNode %q", rec.EntryNode)
		}
		if rec := r.Build(Entry{Origin: Origin{EntryNode: "node-b"}}); rec.EntryNode != "node-b" {
			t.Errorf("entryNode %q", rec.EntryNode)
		}
	})
	t.Run("empty result is ok and a set one is kept", func(t *testing.T) {
		if rec := r.Build(Entry{}); rec.Result != ResultOK {
			t.Errorf("result %q", rec.Result)
		}
		if rec := r.Build(Entry{Result: ResultRefused}); rec.Result != ResultRefused {
			t.Errorf("result %q", rec.Result)
		}
	})
	t.Run("a zero start is the recorder's clock", func(t *testing.T) {
		if rec := r.Build(Entry{}); rec.At != "2026-01-02T03:04:05.006Z" {
			t.Errorf("at %q", rec.At)
		}
	})
	t.Run("nil args are an empty object and cost is kept", func(t *testing.T) {
		cost := 0.25
		rec := r.Build(Entry{CostUSD: &cost})
		if rec.ArgsRedacted == nil || len(rec.ArgsRedacted) != 0 {
			t.Errorf("args %v", rec.ArgsRedacted)
		}
		if rec.CostUSD == nil || *rec.CostUSD != 0.25 {
			t.Errorf("cost %v", rec.CostUSD)
		}
	})
	t.Run("the node is read at each record", func(t *testing.T) {
		node = "node-renamed"
		defer func() { node = "node-a" }()
		if rec := r.Build(Entry{Device: "d1"}); rec.Node != "node-renamed" || rec.DeviceID != "d1@node-renamed" {
			t.Errorf("record %+v", rec)
		}
	})
	t.Run("the lookup is called once per known device", func(t *testing.T) {
		for i := 0; i < 3; i++ {
			rec := r.Build(Entry{Device: "emulator-5554"})
			if rec.DeviceModel != "Pixel 8" || rec.Platform != "android" {
				t.Errorf("model %q platform %q", rec.DeviceModel, rec.Platform)
			}
		}
		if n := lk.count("emulator-5554"); n != 1 {
			t.Errorf("lookup called %d times", n)
		}
		// An unknown device is asked again, as it may appear later.
		r.Build(Entry{Device: "gone"})
		r.Build(Entry{Device: "gone"})
		if n := lk.count("gone"); n != 2 {
			t.Errorf("lookup of an unknown device called %d times", n)
		}
		// A device registered with no model yet (offline, booting) is
		// asked again until its model is known, then kept
		// (1.harness-review.6).
		if rec := r.Build(Entry{Device: "booting"}); rec.DeviceModel != "" || rec.Platform != "android" {
			t.Errorf("booting: model %q platform %q", rec.DeviceModel, rec.Platform)
		}
		lk.mu.Lock()
		lk.listed = true
		lk.mu.Unlock()
		for i := 0; i < 2; i++ {
			if rec := r.Build(Entry{Device: "booting"}); rec.DeviceModel != "Pixel 7" {
				t.Errorf("listed: model %q", rec.DeviceModel)
			}
		}
		if n := lk.count("booting"); n != 2 {
			t.Errorf("lookup of a device with no model yet called %d times", n)
		}
		// No device asks nothing.
		r.Build(Entry{})
		if n := lk.count(""); n != 0 {
			t.Errorf("lookup of no device called %d times", n)
		}
	})
	t.Run("no node function and no lookup", func(t *testing.T) {
		bare := NewRecorder(&captureSink{}, nil, nil)
		rec := bare.Build(Entry{Device: "d1", Origin: Origin{LeaseID: "l1", EntryNode: "node-b"}})
		if rec.Node != "" || rec.DeviceID != "d1" || rec.LeaseID != "l1" || rec.EntryNode != "node-b" || rec.Platform != "" {
			t.Errorf("record %+v", rec)
		}
		if rec.At == "" {
			t.Error("no at")
		}
	})
}

func TestRecorderDisabled(t *testing.T) {
	var nilRecorder *Recorder
	if nilRecorder.Enabled() {
		t.Error("a nil recorder is enabled")
	}
	if nilRecorder.Sink() != Nop {
		t.Error("a nil recorder's sink is not Nop")
	}
	if nilRecorder.Now().IsZero() {
		t.Error("a nil recorder has no clock")
	}
	nilRecorder.Record(Entry{Name: "tapOn"})

	for name, r := range map[string]*Recorder{
		"Nop":      NewRecorder(Nop, func() string { return "node-a" }, nil),
		"nil sink": NewRecorder(nil, func() string { return "node-a" }, nil),
	} {
		t.Run(name, func(t *testing.T) {
			if r.Enabled() {
				t.Error("enabled")
			}
			if r.Sink() != Nop {
				t.Error("sink is not Nop")
			}
			r.Record(Entry{Name: "tapOn"})
		})
	}
	if err := Nop.Append(&Record{}); err != nil {
		t.Errorf("Nop.Append: %v", err)
	}
	zero := &Recorder{}
	if zero.Now().IsZero() {
		t.Error("a recorder without a clock has no time")
	}
}

func TestRecorderRecordsNothingWhenDisabled(t *testing.T) {
	sink := &captureSink{}
	r := NewRecorder(sink, nil, nil)
	r.sink = Nop
	r.Record(Entry{Name: "tapOn"})
	if n := len(sink.records()); n != 0 {
		t.Errorf("%d records", n)
	}
}

func TestRecorderSinkErrorIsLogged(t *testing.T) {
	logPath := filepath.Join(t.TempDir(), "engine.log")
	if err := logger.Init(logPath); err != nil {
		t.Fatal(err)
	}
	defer logger.Close()
	sink := &captureSink{err: errors.New("spool closed")}
	r := NewRecorder(sink, func() string { return "node-a" }, nil)
	r.Record(Entry{Device: "d1", Kind: KindCommand, Name: "tapOn"})
	data, err := os.ReadFile(logPath)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(data), "audit: record command tapOn on d1@node-a: spool closed") {
		t.Errorf("log %q", data)
	}
}

func TestRecorderToSpool(t *testing.T) {
	s, _ := openTest(t)
	r := NewRecorder(s, func() string { return "node-a" }, nil)
	r.Record(Entry{Device: "d1", Kind: KindStep, Name: "runFlow", Args: RedactStep(mustParse(t, "runFlow: {file: a.yaml, env: {API_TOKEN: tok-spool-1}}"))})
	lines, _, err := s.Read(0, 10, 0, nil)
	if err != nil || len(lines) != 1 {
		t.Fatalf("read %d, %v", len(lines), err)
	}
	if strings.Contains(string(lines[0]), "tok-spool-1") {
		t.Errorf("secret in the spool: %s", lines[0])
	}
	if !strings.Contains(string(lines[0]), `"API_TOKEN":{"redacted":11}`) {
		t.Errorf("line %s", lines[0])
	}
}

func TestOutcome(t *testing.T) {
	ai := func(verdict string, costs ...float64) *aicheck.Result {
		res := &aicheck.Result{Verdict: verdict}
		for _, c := range costs {
			res.Escalations = append(res.Escalations, aicheck.Escalation{CostUSD: c})
		}
		return res
	}
	observed := func(verdict, text string) *aicheck.Result {
		return &aicheck.Result{Verdict: verdict, Confidence: 0.85, Observed: text}
	}
	wantErr := map[string]string{
		"a failing AI check is failed":                           "verdict fail (confidence 0)",
		"an unsure AI check is unsure":                           "verdict unsure (confidence 0)",
		"a failing AI check gives what it observed as its error": "The Login button is missing.",
		"an unsure AI check gives what it observed as its error": "The screen is blank.",
		"an observed text is cut at MaxErrorChars":               strings.Repeat("é", MaxErrorChars),
		"a step's own error text is kept over the verdict's":     "own",
	}
	cases := []struct {
		name    string
		success bool
		errText string
		data    any
		result  Result
		cost    *float64
	}{
		{"a failed step is failed", false, "not found", nil, ResultFailed, nil},
		{"a passed step is ok", true, "", nil, ResultOK, nil},
		{"other data has no cost", true, "", map[string]any{"x": 1}, ResultOK, nil},
		{"an unsure AI check is unsure", true, "", ai(aicheck.Unsure, 0.01, 0.02), ResultUnsure, ptr(0.03)},
		{"a failing AI check is failed", true, "", ai(aicheck.Fail, 0.5), ResultFailed, ptr(0.5)},
		{"a failing AI check gives what it observed as its error", true, "", observed(aicheck.Fail, "  The Login button is missing.  "), ResultFailed, ptr(0)},
		{"an unsure AI check gives what it observed as its error", true, "", observed(aicheck.Unsure, "The screen is blank."), ResultUnsure, ptr(0)},
		{"an observed text is cut at MaxErrorChars", true, "", observed(aicheck.Fail, strings.Repeat("é", MaxErrorChars+5)), ResultFailed, ptr(0)},
		{"a step's own error text is kept over the verdict's", true, "own", observed(aicheck.Fail, "observed"), ResultFailed, ptr(0)},
		{"a passing AI check is ok", true, "", ai(aicheck.Pass, 0.25, 0.25), ResultOK, ptr(0.5)},
		{"an AI check without escalations costs zero", true, "", ai(aicheck.Pass), ResultOK, ptr(0)},
		{"a failed AI step is failed and keeps its cost", false, "timeout", ai(aicheck.Pass, 0.1), ResultFailed, ptr(0.1)},
		{"a nil AI result has no cost", true, "", (*aicheck.Result)(nil), ResultOK, nil},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			result, errText, cost := Outcome(c.success, c.errText, c.data)
			want, ok := wantErr[c.name]
			if !ok {
				want = c.errText
			}
			if result != c.result || errText != want {
				t.Errorf("Outcome = %q %.80q, want %q %.80q", result, errText, c.result, want)
			}
			switch {
			case c.cost == nil && cost != nil:
				t.Errorf("cost %v, want none", *cost)
			case c.cost != nil && cost == nil:
				t.Errorf("no cost, want %v", *c.cost)
			case c.cost != nil && (*cost-*c.cost > 1e-9 || *c.cost-*cost > 1e-9):
				t.Errorf("cost %v, want %v", *cost, *c.cost)
			}
		})
	}
}

func ptr(f float64) *float64 { return &f }

func TestQualify(t *testing.T) {
	cases := []struct{ id, node, want string }{
		{"d1", "node-a", "d1@node-a"},
		{"d1@node-b", "node-a", "d1@node-b"},
		{"", "node-a", ""},
		{"d1", "", "d1"},
		{"@", "node-a", "@"},
	}
	for _, c := range cases {
		if got := Qualify(c.id, c.node); got != c.want {
			t.Errorf("Qualify(%q, %q) = %q, want %q", c.id, c.node, got, c.want)
		}
	}
}

func TestFormatTime(t *testing.T) {
	cases := []struct {
		in   time.Time
		want string
	}{
		{time.Date(2026, 12, 2, 23, 59, 59, 999_999_999, time.FixedZone("X", -5*3600)), "2026-12-03T04:59:59.999Z"},
		{time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC), "2026-01-01T00:00:00.000Z"},
		{time.Date(2026, 6, 1, 8, 0, 0, 40_000_000, time.FixedZone("Y", 2*3600)), "2026-06-01T06:00:00.040Z"},
	}
	for _, c := range cases {
		if got := FormatTime(c.in); got != c.want {
			t.Errorf("FormatTime(%v) = %q, want %q", c.in, got, c.want)
		}
	}
}
