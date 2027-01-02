package procmem

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"sync"
	"time"
)

// Limits of a sampler. What a full ring drops is counted, and the summary
// keeps it.
const (
	MaxTargets       = 16
	MinInterval      = time.Second
	MaxInterval      = time.Minute
	maxSamples       = 20000 // 5.5 hours at one a second
	maxSampleBytes   = 16 << 20
	maxSampling      = 12 * time.Hour
	endedByStop      = "stop"
	endedByTimeLimit = "limit"
)

// Sustained is a source that is about to be read for a long time. The
// device's connection is then kept up between readings and made again
// after a loss.
type Sustained interface{ Sustain() }

// LabeledTarget is a target of a sampler, under the label its samples have.
type LabeledTarget struct {
	Target
	Label string `json:"label"`
}

// Sample is one reading. Error stands in for the values of a failed one.
type Sample struct {
	Seq int64 `json:"seq"`
	// At is when the values were measured, by this computer's clock.
	At      string                 `json:"at"`
	ReadMs  int64                  `json:"readMs,omitempty"`
	Targets map[string]SampleUsage `json:"targets,omitempty"`
	Error   string                 `json:"error,omitempty"`
}

// SampleUsage is Usage without what does not change from one reading to
// the next.
type SampleUsage struct {
	Bytes     int64           `json:"bytes"`
	Processes []SampleProcess `json:"processes"`
	More      int             `json:"more,omitempty"`
	SharedUID bool            `json:"sharedUid,omitempty"`
}

// SampleProcess is one process in a sample.
type SampleProcess struct {
	PID        int   `json:"pid"`
	Bytes      int64 `json:"bytes"`
	Foreground *bool `json:"foreground,omitempty"`
}

// TargetSummary sums up a target's good readings. Min, max, mean, first
// and last are of the readings that Count counts.
type TargetSummary struct {
	Target
	// Count is the readings that measured all its processes, Partial those
	// that left some out (Usage.More), Absent those in which it did not run.
	Count   int64 `json:"count"`
	Partial int64 `json:"partial"`
	Absent  int64 `json:"absent"`
	// Restarts is how often a process had gone and another had come since
	// the last reading that Count counts.
	Restarts int64 `json:"restarts"`
	Min      int64 `json:"min"`
	Max      int64 `json:"max"`
	Mean     int64 `json:"mean"`
	First    int64 `json:"first"`
	Last     int64 `json:"last"`

	sum  float64
	pids []int
}

// SamplerSummary is what a sampler did so far.
type SamplerSummary struct {
	Measure    string `json:"measure"`
	StartedAt  string `json:"startedAt"`
	IntervalMs int64  `json:"intervalMs"`
	Running    bool   `json:"running"`
	// EndedBy is stop, or limit after 12 hours.
	EndedBy  string `json:"endedBy,omitempty"`
	Readings int64  `json:"readings"` // the failed ones included
	Failed   int64  `json:"failed"`
	Dropped  int64  `json:"dropped"` // the oldest readings, no longer kept
	// LongestGapMs is the longest time between two good readings in turn.
	LongestGapMs int64                     `json:"longestGapMs"`
	Targets      map[string]*TargetSummary `json:"targets"`
}

// SamplePage is a part of a sampler's readings, oldest first.
type SamplePage struct {
	Samples []json.RawMessage `json:"samples"`
	// Next is the since that reads on from here.
	Next    int64 `json:"next"`
	More    bool  `json:"more"`
	Running bool  `json:"running"`
	Dropped int64 `json:"dropped"`
}

// Sampler reads a source's targets at an interval and keeps the readings.
type Sampler struct {
	src      Source
	targets  []LabeledTarget
	interval time.Duration
	started  time.Time
	cancel   context.CancelFunc
	done     chan struct{} // closed when the sampling is over: the source closed, ended called

	mu      sync.Mutex
	summary SamplerSummary
	ring    []json.RawMessage // the newest readings; the last has seq summary.Readings
	bytes   int
	lastAt  time.Time // of the last good reading
}

// CheckSampling checks a sampler's targets and interval, and labels the
// targets that have no label.
func CheckSampling(targets []LabeledTarget, interval time.Duration) error {
	if len(targets) == 0 || len(targets) > MaxTargets {
		return fmt.Errorf("give 1 to %d targets, not %d", MaxTargets, len(targets))
	}
	if interval < MinInterval || interval > MaxInterval {
		return fmt.Errorf("intervalMs must be %d to %d, not %d", MinInterval.Milliseconds(), MaxInterval.Milliseconds(), interval.Milliseconds())
	}
	seen := map[string]bool{}
	for i := range targets {
		t := &targets[i]
		if t.Target == (Target{}) {
			return fmt.Errorf("target %d has neither appId nor process", i+1)
		}
		if t.Label == "" {
			t.Label = t.Process
		}
		if t.Label == "" {
			t.Label = t.AppID
		}
		if seen[t.Label] {
			return fmt.Errorf("two targets have the label %q: give each its own", t.Label)
		}
		seen[t.Label] = true
	}
	return nil
}

// StartSampler reads src's targets, checked by CheckSampling, every
// interval until Stop, and closes src then. ended is called once the
// sampling is over, for whatever reason; it may be nil.
func StartSampler(src Source, targets []LabeledTarget, interval time.Duration, ended func()) *Sampler {
	if s, ok := src.(Sustained); ok {
		s.Sustain()
	}
	ctx, cancel := context.WithCancel(context.Background())
	s := &Sampler{src: src, targets: targets, interval: interval, started: now(), cancel: cancel, done: make(chan struct{})}
	s.summary = SamplerSummary{Measure: src.Measure(), StartedAt: FormatTime(s.started), IntervalMs: interval.Milliseconds(), Running: true,
		Targets: make(map[string]*TargetSummary, len(targets))}
	for _, t := range targets {
		s.summary.Targets[t.Label] = &TargetSummary{Target: t.Target}
	}
	go func() {
		defer close(s.done)
		if ended != nil {
			defer ended()
		}
		defer cancel()
		s.loop(ctx)
		_ = src.Close()
	}()
	return s
}

func (s *Sampler) loop(ctx context.Context) {
	targets := plain(s.targets)
	timer := time.NewTimer(0)
	defer timer.Stop()
	for {
		select {
		case <-ctx.Done():
			s.end(endedByStop)
			return
		case <-timer.C:
		}
		start := now()
		if start.Sub(s.started) >= maxSampling {
			s.end(endedByTimeLimit)
			return
		}
		rctx, cancel := context.WithTimeout(ctx, ReadTimeout)
		r, err := s.src.Read(rctx, targets)
		cancel()
		if ctx.Err() != nil {
			continue // stopped meanwhile: not a reading
		}
		s.add(r, err)
		// The device is left alone for as long as the reading took.
		took := now().Sub(start)
		timer.Reset(max(s.interval-took, took))
	}
}

func (s *Sampler) end(by string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.summary.Running, s.summary.EndedBy = false, by
}

// add keeps a reading.
func (s *Sampler) add(r Reading, err error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.summary.Readings++
	sample := Sample{Seq: s.summary.Readings}
	if err != nil {
		s.summary.Failed++
		sample.At, sample.Error = FormatTime(now()), err.Error()
	} else {
		if !s.lastAt.IsZero() {
			s.summary.LongestGapMs = max(s.summary.LongestGapMs, r.At.Sub(s.lastAt).Milliseconds())
		}
		s.lastAt = r.At
		sample.At, sample.ReadMs, sample.Targets = FormatTime(r.At), r.Took.Milliseconds(), make(map[string]SampleUsage, len(s.targets))
		for i, t := range s.targets {
			u := r.Usages[i]
			s.summary.Targets[t.Label].add(u)
			su := SampleUsage{Bytes: u.Bytes, Processes: make([]SampleProcess, len(u.Processes)), More: u.More, SharedUID: u.SharedUID}
			for j, p := range u.Processes {
				su.Processes[j] = SampleProcess{p.PID, p.Bytes, p.Foreground}
			}
			sample.Targets[t.Label] = su
		}
	}
	raw, _ := json.Marshal(sample) // numbers, strings and maps of them: it cannot fail
	s.ring = append(s.ring, raw)
	s.bytes += len(raw)
	for len(s.ring) > maxSamples || s.bytes > maxSampleBytes {
		s.bytes -= len(s.ring[0])
		s.ring[0] = nil
		s.ring = s.ring[1:]
		s.summary.Dropped++
	}
}

func (t *TargetSummary) add(u Usage) {
	if !u.Running() {
		t.Absent++
		return
	}
	if u.More > 0 { // its sum is too low, and a missing pid may be there
		t.Partial++
		return
	}
	pids := make([]int, len(u.Processes))
	for i, p := range u.Processes {
		pids[i] = p.PID
	}
	lacks := func(in []int) func(int) bool { return func(pid int) bool { return !slices.Contains(in, pid) } }
	if slices.ContainsFunc(t.pids, lacks(pids)) && slices.ContainsFunc(pids, lacks(t.pids)) {
		t.Restarts++
	}
	t.pids = pids
	if t.Count == 0 {
		t.First, t.Min = u.Bytes, u.Bytes
	}
	t.Count++
	t.sum += float64(u.Bytes)
	t.Min, t.Max, t.Last = min(t.Min, u.Bytes), max(t.Max, u.Bytes), u.Bytes
	t.Mean = int64(t.sum / float64(t.Count))
}

// Stop ends the sampling and waits until the source is closed. The
// readings stay. A second Stop changes nothing.
func (s *Sampler) Stop() {
	s.cancel()
	<-s.done
}

// Summary is what the sampler did so far.
func (s *Sampler) Summary() SamplerSummary {
	s.mu.Lock()
	defer s.mu.Unlock()
	sum := s.summary
	sum.Targets = make(map[string]*TargetSummary, len(s.summary.Targets))
	for label, t := range s.summary.Targets {
		c := *t
		sum.Targets[label] = &c
	}
	return sum
}

// Page returns the readings after sequence number since: at most limit,
// and at most maxBytes of them.
func (s *Sampler) Page(since int64, limit, maxBytes int) SamplePage {
	s.mu.Lock()
	defer s.mu.Unlock()
	oldest := s.summary.Readings - int64(len(s.ring)) + 1
	from := min(max(since+1-oldest, 0), int64(len(s.ring)))
	p := SamplePage{Samples: []json.RawMessage{}, Next: min(max(since, oldest-1), s.summary.Readings), Running: s.summary.Running, Dropped: s.summary.Dropped}
	for _, raw := range s.ring[from:] {
		if len(p.Samples) == limit || len(raw) > maxBytes {
			p.More = true
			break
		}
		maxBytes -= len(raw)
		p.Samples = append(p.Samples, raw)
		p.Next++
	}
	return p
}

// FormatTime is how memory answers write a time.
func FormatTime(t time.Time) string { return t.UTC().Format("2006-01-02T15:04:05.000Z") }

// Slot is the place for a device's sampler: one runs at a time, and the
// last one's readings stay until the next starts. The zero value is ready.
type Slot struct {
	// Hold, when set, is called as a sampling starts, and what it returns
	// as it ends.
	Hold func() (release func())

	mu     sync.Mutex
	last   *Sampler
	closed bool
}

// ErrSampling is a start while a sampler runs.
var ErrSampling = errors.New("a memory sampler is running on this device already: read it with getMemorySamples or end it with stopMemorySampler")

// ErrSlotClosed is a start after the slot's owner ended, such as a lease.
var ErrSlotClosed = errors.New("the lease that the memory sampler would belong to has ended")

// Start starts a sampler in place of the last one. open opens its source.
func (s *Slot) Start(open func() (Source, error), targets []LabeledTarget, interval time.Duration) (*Sampler, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return nil, ErrSlotClosed
	}
	if s.last != nil && s.last.Summary().Running {
		return nil, ErrSampling
	}
	src, err := open()
	if err != nil {
		return nil, err
	}
	if c, ok := src.(Checker); ok {
		if err := c.Check(plain(targets)); err != nil {
			_ = src.Close()
			return nil, err
		}
	}
	var release func()
	if s.Hold != nil {
		release = s.Hold()
	}
	s.last = StartSampler(src, targets, interval, release)
	return s.last, nil
}

// Sampler is the running or the last sampler, nil before the first.
func (s *Slot) Sampler() *Sampler {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.last
}

// Close ends the sampling, drops the readings and refuses another start.
func (s *Slot) Close() {
	s.mu.Lock()
	last := s.last
	s.last, s.closed = nil, true
	s.mu.Unlock()
	if last != nil {
		last.Stop()
	}
}

func plain(targets []LabeledTarget) []Target {
	out := make([]Target, len(targets))
	for i, t := range targets {
		out[i] = t.Target
	}
	return out
}
