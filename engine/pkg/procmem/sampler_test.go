package procmem

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"strings"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/core"
)

// script is a source whose readings tests write down.
type script struct {
	read      func(n int, targets []Target) (Reading, error)
	n         int
	sustained bool
	closed    int
}

func (s *script) Measure() string { return MeasurePSS }
func (s *script) Close() error    { s.closed++; return nil }
func (s *script) Sustain()        { s.sustained = true }
func (s *script) Read(ctx context.Context, targets []Target) (Reading, error) {
	s.n++
	return s.read(s.n, targets)
}

// one is a usage of processes of 1 MiB with these pids.
func one(pids ...int) Usage {
	var ps []Process
	for _, pid := range pids {
		ps = append(ps, Process{PID: pid, Name: "x", Bytes: 1 << 20})
	}
	return summarize(ps)
}

func labeled(names ...string) []LabeledTarget {
	var ts []LabeledTarget
	for _, n := range names {
		ts = append(ts, LabeledTarget{Target: Target{AppID: n}, Label: n})
	}
	return ts
}

func samples(t *testing.T, p SamplePage) []Sample {
	t.Helper()
	out := make([]Sample, len(p.Samples))
	for i, raw := range p.Samples {
		if err := json.Unmarshal(raw, &out[i]); err != nil {
			t.Fatal(err)
		}
	}
	return out
}

func TestSampler_ReadingsAndSummary(t *testing.T) {
	base := time.Date(2027, 1, 2, 3, 4, 5, 0, time.UTC)
	done := make(chan struct{})
	src := &script{read: func(n int, _ []Target) (Reading, error) {
		r := Reading{At: base.Add(time.Duration(n) * time.Second), Took: 7 * time.Millisecond}
		switch n {
		case 1, 2:
			r.Usages = []Usage{one(1, 2), one(9)}
		case 3:
			return Reading{}, errors.New("gone for a moment")
		case 4:
			r.Usages = []Usage{one(), one(9)} // not running
		case 5:
			r.Usages = []Usage{one(3, 4, 5), one(9, 10)} // started again; a second process
		case 7:
			r.Usages = []Usage{one(3), one(9)}
			close(done) // the sixth is kept: a stop drops the reading it interrupts
		default:
			r.Usages = []Usage{one(3), one(9)}
		}
		return r, nil
	}}
	ended := 0
	s := StartSampler(src, labeled("app", "page"), time.Millisecond, func() { ended++ })
	<-done
	s.Stop()
	s.Stop()
	if !src.sustained || src.closed != 1 {
		t.Errorf("sustained %v, closed %d", src.sustained, src.closed)
	}
	p := s.Page(0, 6, 1<<20)
	got := samples(t, p)
	if len(got) != 6 || got[0].Seq != 1 || got[0].At != "2027-01-02T03:04:06.000Z" || got[0].ReadMs != 7 || got[0].Targets["app"].Bytes != 2<<20 ||
		got[2].Error != "gone for a moment" || got[2].Targets != nil || got[3].Targets["app"].Processes == nil || p.Next != 6 || p.Running {
		t.Errorf("%+v %+v", p.Next, got)
	}
	sum := s.Summary()
	app, page := sum.Targets["app"], sum.Targets["page"]
	if sum.Failed != 1 || sum.LongestGapMs != 2000 || sum.Running || sum.EndedBy != "stop" || sum.Measure != MeasurePSS {
		t.Errorf("%+v", sum)
	}
	if app.Absent != 1 || app.Restarts != 1 || app.First != 2<<20 || app.Min != 1<<20 || app.Max != 3<<20 || app.Last != 1<<20 || app.AppID != "app" {
		t.Errorf("app %+v", app)
	}
	if page.Restarts != 0 || page.Absent != 0 || page.Max != 2<<20 {
		t.Errorf("page %+v", page)
	}
	if ended != 1 {
		t.Errorf("ended %d times", ended)
	}
}

// A reading that left processes out counts as partial only.
func TestTargetSummary_PartialReadings(t *testing.T) {
	var s TargetSummary
	usage := func(pid int, n int64, more int) Usage {
		u := Usage{Bytes: n, More: more}
		if n > 0 {
			u.Processes = []Process{{PID: pid, Bytes: n}}
		}
		return u
	}
	for _, u := range []Usage{usage(0, 0, 1), usage(1, 4, 0), usage(0, 0, 1), usage(2, 1, 2), usage(3, 6, 0), usage(0, 0, 0)} {
		s.add(u)
	}
	if s.Count != 2 || s.Partial != 3 || s.Absent != 1 || s.Restarts != 1 || s.First != 4 || s.Min != 4 || s.Max != 6 || s.Mean != 5 || s.Last != 6 {
		t.Errorf("%+v", s)
	}
}

// fill is a sampler with n readings and no loop.
func fill(n int, u Usage) *Sampler {
	s := &Sampler{targets: labeled("a"), summary: SamplerSummary{Targets: map[string]*TargetSummary{"a": {}}}}
	for range n {
		s.add(Reading{At: time.Unix(1, 0), Usages: []Usage{u}}, nil)
	}
	return s
}

func TestSampler_Pages(t *testing.T) {
	s := fill(10, one(1))
	size := len(s.ring[0])
	for _, c := range []struct {
		since        int64
		limit, bytes int
		first, n     int64
		more         bool
	}{
		{0, 4, 1 << 20, 1, 4, true},
		{4, 100, 1 << 20, 5, 6, false},
		{10, 5, 1 << 20, 0, 0, false},
		{99, 5, 1 << 20, 0, 0, false},
		{0, 100, 3*size + 5, 1, 3, true},
		{0, 100, 0, 0, 0, true},
	} {
		p := s.Page(c.since, c.limit, c.bytes)
		got := samples(t, p)
		if int64(len(got)) != c.n || p.More != c.more || (c.n > 0 && (got[0].Seq != c.first || p.Next != got[c.n-1].Seq)) || (c.n == 0 && p.Next != min(c.since, 10)) {
			t.Errorf("%+v: %d samples, next %d, more %v", c, len(got), p.Next, p.More)
		}
	}
}

func TestSampler_RingLimits(t *testing.T) {
	s := fill(maxSamples+5, one(1))
	p := s.Page(0, 2, 1<<20)
	if got := samples(t, p); len(s.ring) != maxSamples || p.Dropped != 5 || got[0].Seq != 6 || p.Next != 7 {
		t.Errorf("%d kept, %d dropped, %+v", len(s.ring), p.Dropped, got)
	}
	// 32 processes for each of 16 targets, the most a reading holds.
	pids := make([]int, MaxProcesses)
	for i := range pids {
		pids[i] = 10000 + i
	}
	s = fill(maxSampleBytes/1000+50, one(pids...))
	if s.bytes > maxSampleBytes || s.summary.Dropped == 0 || s.summary.Targets["a"].Count != s.summary.Readings {
		t.Errorf("%d bytes, %d dropped, %+v", s.bytes, s.summary.Dropped, s.summary.Targets["a"])
	}
}

func TestSampler_TimeLimitAndPause(t *testing.T) {
	// A clock that only reading moves: each takes 7 hours.
	at := time.Unix(1000, 0)
	now = func() time.Time { return at }
	defer func() { now = time.Now }()
	src := &script{}
	src.read = func(int, []Target) (Reading, error) {
		at = at.Add(7 * time.Hour)
		return Reading{At: at, Usages: []Usage{one(1)}}, nil
	}
	s := StartSampler(src, labeled("a"), time.Millisecond, nil)
	select {
	case <-s.done:
		t.Fatal("it did not pause for as long as the reading took")
	case <-time.After(50 * time.Millisecond):
	}
	s.Stop()
	if sum := s.Summary(); sum.Readings != 1 || sum.EndedBy != "stop" {
		t.Errorf("%+v", sum)
	}
	at = time.Unix(1000, 0)
	src.n = 0
	src.read = func(n int, _ []Target) (Reading, error) {
		return Reading{At: at, Usages: []Usage{one(1)}}, nil
	}
	s = &Sampler{src: src, targets: labeled("a"), interval: time.Millisecond, started: at.Add(-maxSampling), done: make(chan struct{}), summary: SamplerSummary{Running: true, Targets: map[string]*TargetSummary{"a": {}}}}
	s.loop(context.Background())
	if sum := s.Summary(); sum.EndedBy != "limit" || sum.Running || src.n != 0 {
		t.Errorf("%+v", sum)
	}
}

// A reading cut short by Stop is not one of the readings.
func TestSampler_StopDuringAReading(t *testing.T) {
	reading := make(chan struct{})
	src := &blocked{reading: reading}
	s := StartSampler(src, labeled("a"), time.Millisecond, nil)
	<-reading
	s.Stop()
	if sum := s.Summary(); sum.Readings != 0 || sum.Running {
		t.Errorf("%+v", sum)
	}
}

type blocked struct {
	script
	reading chan struct{}
}

func (b *blocked) Read(ctx context.Context, _ []Target) (Reading, error) {
	close(b.reading)
	<-ctx.Done()
	return Reading{}, ctx.Err()
}

func TestCheckSampling(t *testing.T) {
	ts := []LabeledTarget{{Target: Target{AppID: "a"}}, {Target: Target{AppID: "a", Process: "p"}}, {Target: Target{Process: "p"}, Label: "q"}}
	if err := CheckSampling(ts, time.Second); err != nil || ts[0].Label != "a" || ts[1].Label != "p" || ts[2].Label != "q" {
		t.Errorf("%+v %v", ts, err)
	}
	for want, c := range map[string]struct {
		ts []LabeledTarget
		in time.Duration
	}{
		"not 0":            {nil, time.Second},
		"not 17":           {make([]LabeledTarget, 17), time.Second},
		"not 999":          {labeled("a"), 999 * time.Millisecond},
		"not 60001":        {labeled("a"), 60001 * time.Millisecond},
		"target 2 has":     {append(labeled("a"), LabeledTarget{Label: "x"}), time.Second},
		"two targets have": {[]LabeledTarget{{Target: Target{AppID: "a"}}, {Target: Target{Process: "a"}}}, time.Second},
	} {
		if err := CheckSampling(c.ts, c.in); err == nil || !strings.Contains(err.Error(), want) {
			t.Errorf("%s: %v", want, err)
		}
	}
}

func TestSlot(t *testing.T) {
	held, released := 0, 0
	slot := &Slot{Hold: func() func() { held++; return func() { released++ } }}
	open := func() (Source, error) {
		return &script{read: func(int, []Target) (Reading, error) { return Reading{Usages: []Usage{one(1)}}, nil }}, nil
	}
	if slot.Sampler() != nil {
		t.Error("a sampler before the first")
	}
	if _, err := slot.Start(func() (Source, error) { return nil, errors.New("no source") }, labeled("a"), time.Hour); err == nil || held != 0 {
		t.Errorf("%v, held %d", err, held)
	}
	// Targets the source can never read are refused, not sampled in vain.
	sim := func() (Source, error) { return NewSimulator("SIM"), nil }
	both := []LabeledTarget{{Target: Target{AppID: "a", Process: "b"}}}
	var unsupported *core.UnsupportedError
	if _, err := slot.Start(sim, both, time.Hour); !errors.As(err, &unsupported) || held != 0 || slot.Sampler() != nil {
		t.Errorf("%v, held %d", err, held)
	}
	first, err := slot.Start(open, labeled("a"), time.Hour)
	if err != nil || slot.Sampler() != first {
		t.Fatal(err)
	}
	if _, err := slot.Start(open, labeled("a"), time.Hour); !errors.Is(err, ErrSampling) {
		t.Errorf("second: %v", err)
	}
	first.Stop()
	second, err := slot.Start(open, labeled("a"), time.Hour)
	if err != nil || second == first {
		t.Fatal(err)
	}
	slot.Close()
	slot.Close()
	if second.Summary().Running || slot.Sampler() != nil {
		t.Error("still there after the close")
	}
	if _, err := slot.Start(open, labeled("a"), time.Hour); !errors.Is(err, ErrSlotClosed) {
		t.Errorf("after the close: %v", err)
	}
	waitUntil(t, func() bool { return held == 2 && released == 2 })
}

func waitUntil(t *testing.T, ok func() bool) {
	t.Helper()
	for range 1000 {
		if ok() {
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatal("timed out")
}

// A sustained iOS source holds the tunnel once, goes on through a lost
// connection, and waits longer before each try that fails.
func TestInstruments_Sustained(t *testing.T) {
	at := time.Unix(5000, 0)
	now = func() time.Time { return at }
	defer func() { now = time.Now }()
	p, s := newFakePhone(t)
	s.Sustain()
	firstTable(p)
	read(t, s, myApp)
	_ = p.conn.Close()
	ctx := context.Background()
	if _, err := s.Read(ctx, []Target{myApp}); err == nil || !strings.Contains(err.Error(), "stream ended") {
		t.Fatalf("%v", err)
	}
	dial := s.dial
	dials := 0
	var firsts []bool
	s.dial = func(_ context.Context, first bool) (net.Conn, error) {
		dials++
		firsts = append(firsts, first)
		return nil, fmt.Errorf("refused %d", dials)
	}
	// 1 s after the loss, then 2, 4, 8, 16, 30, 30 s after each failure.
	for i, wait := range []time.Duration{1, 2, 4, 8, 16, 30, 30} {
		at = at.Add(wait*time.Second - time.Millisecond)
		if _, err := s.Read(ctx, nil); err == nil || !strings.Contains(err.Error(), "connecting again in 1 s") || dials != i {
			t.Fatalf("try %d too early: %v, %d dials", i, err, dials)
		}
		at = at.Add(time.Millisecond)
		if _, err := s.Read(ctx, nil); err == nil || dials != i+1 {
			t.Fatalf("try %d: %v, %d dials", i, err, dials)
		}
	}
	at = at.Add(time.Minute)
	s.dial = dial
	firstTable(p)
	if u := read(t, s, myApp); !u[0].Running() || s.retryIn != 0 {
		t.Errorf("back: %+v, retry in %v", u, s.retryIn)
	}
	if firsts[0] || p.count("hold") != 1 || p.count("release") != 0 {
		t.Errorf("first %v, calls %v", firsts, p.calls)
	}
	_ = s.Close()
	_ = s.Close()
	if p.count("release") != 1 {
		t.Errorf("released %d times", p.count("release"))
	}
}

// A healthy phone that skips a second, or whose clock drifts against the
// sampler's, fails no reading.
func TestInstruments_SkipsAndLags(t *testing.T) {
	oldPeriod, oldWait := streamPeriod, newValuesWait
	streamPeriod, newValuesWait = 20*time.Millisecond, 500*time.Millisecond
	defer func() { streamPeriod, newValuesWait = oldPeriod, oldWait }()
	for _, interval := range []time.Duration{20 * time.Millisecond, 200 * time.Millisecond} {
		p, s := newFakePhone(t)
		firstTable(p)
		stop := make(chan struct{})
		go func() {
			for i := 0; ; i++ {
				select {
				case <-stop:
					return
				case <-time.After(23 * time.Millisecond):
				}
				if i%5 != 3 && i > 2 {
					p.table(nil, row(20, "Example", 50+i, 8, 31, 1))
				}
			}
		}()
		sampler := StartSampler(s, []LabeledTarget{{myApp, "app"}}, interval, nil)
		waitUntil(t, func() bool { return sampler.Summary().Readings >= 6 })
		sampler.Stop()
		close(stop)
		if sum := sampler.Summary(); sum.Failed != 0 {
			t.Errorf("%v: %+v", interval, sum)
		}
	}
}
