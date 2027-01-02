package audit

// recorder.go: the one place every record is built. The daemon's handlers,
// its step recorder and hubd's lease actions hand it an Entry (who, on
// what, what happened); it adds the node's mesh name, the device's model
// and platform, puts the device and lease ids in the client's
// <id>@<node> form, redacts the arguments, typed text included, and caps the
// error, and appends the record to its sink.

import (
	"fmt"
	"strings"
	"sync"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/aicheck"
	"github.com/devicelab-dev/maestro-runner/pkg/logger"
)

// Origin is who sent a request and under what: the request's record
// context.
type Origin struct {
	// Principal is the caller's sub ("key:<id>", "account:<id>"), or the
	// description of a caller without one.
	Principal string
	// Label is the client's label (X-Mason-Client-Label, cleaned).
	Label string
	// Address is the client's IP address, no port.
	Address string
	// EntryNode is the node the principal was signed for (the entry node
	// across the mesh); it is recorded only when it is not this node.
	EntryNode string
	// LeaseID is the lease the request runs under, in its local form.
	LeaseID string
	// FlowID is the flow id of a step list or flow request.
	FlowID string
	// Secrets, when set, are the secret-named and typed variables of the
	// call: the typed ones are reduced in the record's env, and the values of
	// both are taken out of its error text. They are never recorded.
	Secrets *Secrets
}

// Entry is one action to record.
type Entry struct {
	Origin
	// Device is the device's local id on this node.
	Device string
	Kind   Kind
	Name   string
	// Args are the arguments, redacted by the recorder (recordArgs).
	Args     any
	Result   Result
	Error    string
	Start    time.Time
	Duration time.Duration
	CostUSD  *float64
}

// DeviceLookup gives a device's model and platform by its local id.
type DeviceLookup func(id string) (model, platform string, ok bool)

// Recorder builds records and appends them to a sink. A nil Recorder, or
// one on Nop, records nothing.
type Recorder struct {
	sink   Sink
	node   func() string
	lookup DeviceLookup
	now    func() time.Time

	mu    sync.Mutex
	known map[string][2]string
}

// NewRecorder records to sink, naming node as the owning node at the time
// of each record and asking lookup for a device's model and platform.
func NewRecorder(sink Sink, node func() string, lookup DeviceLookup) *Recorder {
	if sink == nil {
		sink = Nop
	}
	return &Recorder{sink: sink, node: node, lookup: lookup, now: time.Now, known: map[string][2]string{}}
}

// Enabled reports whether r writes records.
func (r *Recorder) Enabled() bool { return r != nil && r.sink != Nop }

// Sink is the sink r appends to.
func (r *Recorder) Sink() Sink {
	if r == nil {
		return Nop
	}
	return r.sink
}

// Now is the recorder's clock.
func (r *Recorder) Now() time.Time {
	if r == nil || r.now == nil {
		return time.Now()
	}
	return r.now()
}

// Record builds e's record and appends it. A sink error is logged: a
// record that cannot be written never fails the step it describes.
func (r *Recorder) Record(e Entry) {
	if !r.Enabled() {
		return
	}
	rec := r.Build(e)
	if err := r.sink.Append(&rec); err != nil {
		logger.Warn("audit: record %s %s on %s: %v", rec.Kind, rec.Name, rec.DeviceID, err)
	}
}

// Build is e's record, before the sink gives it its seq and id.
func (r *Recorder) Build(e Entry) Record {
	node := ""
	if r.node != nil {
		node = r.node()
	}
	start := e.Start
	if start.IsZero() {
		start = r.Now()
	}
	model, platform := r.device(e.Device)
	rec := Record{
		At:            FormatTime(start),
		Node:          node,
		DeviceID:      Qualify(e.Device, node),
		DeviceModel:   model,
		Platform:      platform,
		LeaseID:       Qualify(e.LeaseID, node),
		Principal:     e.Principal,
		ClientLabel:   e.Label,
		ClientAddress: e.Address,
		Kind:          e.Kind,
		Name:          e.Name,
		ArgsRedacted:  recordArgs(e.Kind, e.Name, e.Args, e.Secrets),
		Result:        e.Result,
		Error:         CapError(e.Secrets.Scrub(e.Error)),
		DurationMs:    e.Duration.Milliseconds(),
		FlowID:        e.FlowID,
		CostUSD:       e.CostUSD,
	}
	if e.EntryNode != "" && e.EntryNode != node {
		rec.EntryNode = e.EntryNode
	}
	if rec.Result == "" {
		rec.Result = ResultOK
	}
	return rec
}

// device is a device's model and platform, cached once the model is
// known: a device registered but not listed yet (offline, or booting)
// answers no model, and is looked up again at its next record.
func (r *Recorder) device(id string) (model, platform string) {
	r.mu.Lock()
	k, ok := r.known[id]
	r.mu.Unlock()
	if ok {
		return k[0], k[1]
	}
	if r.lookup == nil || id == "" {
		return "", ""
	}
	model, platform, ok = r.lookup(id)
	if ok && model != "" {
		r.mu.Lock()
		r.known[id] = [2]string{model, platform}
		r.mu.Unlock()
	}
	return model, platform
}

// Qualify is id in the client's form, <id>@<node>, by the mesh router's
// rule: an empty id, or one that already names a node, is kept.
func Qualify(id, node string) string {
	if id == "" || node == "" || strings.Contains(id, "@") {
		return id
	}
	return id + "@" + node
}

// Outcome maps a step's result to a record's: result, error text and AI
// spend. A failed step is failed; an AI check (data an *aicheck.Result,
// which answers every verdict as a success) is unsure, failed or ok by its
// verdict, with costUsd the sum of its escalations' costs. An unsure or
// failing verdict with no error text of the step's own gives its reason as
// the error: what the model observed, or the verdict and its confidence.
func Outcome(success bool, errText string, data any) (Result, string, *float64) {
	ai, _ := data.(*aicheck.Result)
	var cost *float64
	if ai != nil {
		sum := 0.0
		for _, esc := range ai.Escalations {
			sum += esc.CostUSD
		}
		cost = &sum
	}
	switch {
	case !success:
		return ResultFailed, errText, cost
	case ai != nil && ai.Verdict == aicheck.Unsure:
		return ResultUnsure, verdictError(errText, ai), cost
	case ai != nil && ai.Verdict == aicheck.Fail:
		return ResultFailed, verdictError(errText, ai), cost
	}
	return ResultOK, errText, cost
}

// verdictError is errText, or, when it is empty, an AI verdict's reason:
// its observed text cut at MaxErrorChars, or "verdict <v> (confidence <c>)".
func verdictError(errText string, ai *aicheck.Result) string {
	if errText != "" {
		return errText
	}
	if observed := strings.TrimSpace(ai.Observed); observed != "" {
		return CapError(observed)
	}
	return fmt.Sprintf("verdict %s (confidence %g)", ai.Verdict, ai.Confidence)
}
