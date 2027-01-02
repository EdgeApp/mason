// Package audit is the engine's record of every device step: the record
// itself, the redaction of typed text and secret-named values, the disk
// spool masond reads over the admin socket, and the recorder that builds a record from a
// request's context and its outcome (Mason's engine). A daemon without an
// audit sink (maestro-d's own daemon and hub) records nothing.
package audit

import (
	"time"
)

// Kind is what a record describes.
type Kind string

// The kinds of record.
const (
	// KindCommand is one POST …/commands/<name>, an eval or a vars call.
	KindCommand Kind = "command"
	// KindStep is one step of a step list or of a flow, at any depth.
	KindStep Kind = "step"
	// KindFlow is one flow run or test case.
	KindFlow Kind = "flow"
	// KindInstall is an installApp or an uninstallApp.
	KindInstall Kind = "install"
	// KindLease is a lease action, or a request the lease gate refused.
	KindLease Kind = "lease"
)

// Result is how a recorded action ended.
type Result string

// The results.
const (
	ResultOK      Result = "ok"
	ResultFailed  Result = "failed"
	ResultUnsure  Result = "unsure"
	ResultRefused Result = "refused"
)

// The lease record names.
const (
	LeaseAcquire = "lease.acquire"
	LeaseReserve = "lease.reserve"
	LeaseStart   = "lease.start"
	LeaseRenew   = "lease.renew"
	LeaseRelease = "lease.release"
	LeaseExpire  = "lease.expire"
	LeaseEnd     = "lease.end"
	LeaseRefused = "lease.refused"
)

// MaxErrorChars bounds a record's error text.
const MaxErrorChars = 1000

// Record is one audit record, the same shape on every hop: the spool, the
// node's outbox, the link, the master's store and its API. Seq is the
// spool's sequence number; ID is "<spool id>:<seq>", unique in the cluster.
type Record struct {
	Seq           uint64         `json:"seq"`
	ID            string         `json:"id"`
	At            string         `json:"at"`
	Node          string         `json:"node"`
	EntryNode     string         `json:"entryNode,omitempty"`
	DeviceID      string         `json:"deviceId"`
	DeviceModel   string         `json:"deviceModel"`
	Platform      string         `json:"platform"`
	LeaseID       string         `json:"leaseId,omitempty"`
	Principal     string         `json:"principal"`
	ClientLabel   string         `json:"clientLabel,omitempty"`
	ClientAddress string         `json:"clientAddress,omitempty"`
	Kind          Kind           `json:"kind"`
	Name          string         `json:"name"`
	ArgsRedacted  map[string]any `json:"argsRedacted"`
	Result        Result         `json:"result"`
	Error         string         `json:"error,omitempty"`
	DurationMs    int64          `json:"durationMs"`
	FlowID        string         `json:"flowId,omitempty"`
	CostUSD       *float64       `json:"costUsd,omitempty"`
	SpoolDropped  int64          `json:"spoolDropped,omitempty"`
}

// FormatTime is a record's time: ISO 8601 in UTC with milliseconds.
func FormatTime(t time.Time) string { return t.UTC().Format("2006-01-02T15:04:05.000Z") }

// Sink takes records. The spool is one; Nop drops them.
type Sink interface {
	Append(rec *Record) error
}

// Source reads back what a sink holds, for the admin socket's GET
// /v1/audit and POST /v1/audit/ack.
type Source interface {
	// ID is the source's id, the prefix of its record ids. Its seqs
	// count within it: a reader that sees another id starts over at 0.
	ID() string
	// Read returns the records after seq after, at most limit, waiting up
	// to wait when there are none, as their spooled JSON lines, and the
	// last seq the spool holds.
	Read(after uint64, limit int, wait time.Duration, stop <-chan struct{}) (records [][]byte, last uint64, err error)
	// Ack lets go of every record up to seq.
	Ack(seq uint64) error
}

type nopSink struct{}

func (nopSink) Append(*Record) error { return nil }

// Nop is the sink of a daemon that keeps no records.
var Nop Sink = nopSink{}
