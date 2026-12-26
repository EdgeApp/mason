package core

// maestro-d: the network log of a browser session, which only the browser
// driver keeps: the executor asks for this interface and answers
// UNSUPPORTED for any other driver.

import (
	"encoding/json"

	"github.com/devicelab-dev/maestro-runner/pkg/flow"
)

// MaxNetworkData is the most network data one answer to a caller holds, in
// bytes of JSON.
const MaxNetworkData = 8 << 20

// NetworkLogger is a driver that records its session's network traffic.
type NetworkLogger interface {
	// GetNetworkLog answers a *NetworkLogResult of at most limit bytes of
	// entries. With the whole of MaxNetworkData to use it answers at least
	// one entry.
	GetNetworkLog(step *flow.GetNetworkLogStep, limit int) *CommandResult
	// ClearNetworkLog answers a *NetworkLogPosition.
	ClearNetworkLog(step *flow.ClearNetworkLogStep) *CommandResult
	// WaitForResponse answers a *NetworkResponseResult, without the bodies
	// that would take it over limit bytes.
	WaitForResponse(step *flow.WaitForResponseStep, limit int) *CommandResult
	// WaitForNetworkIdle answers a *NetworkIdleResult.
	WaitForNetworkIdle(step *flow.WaitForNetworkIdleStep) *CommandResult
	// KeepsNetworkBodies reports whether the log keeps response bodies.
	KeepsNetworkBodies() bool
}

// NetworkLogResult is getNetworkLog's data.
type NetworkLogResult struct {
	Entries []json.RawMessage `json:"entries"`
	// NextSeq is the since that reads on from here.
	NextSeq int64 `json:"nextSeq"`
	// Dropped counts the entries from since on that the log let go.
	Dropped int64 `json:"dropped"`
	// More is true when the answer stopped at its size limit.
	More bool `json:"more,omitempty"`
}

// Size is the entries' length in bytes of JSON.
func (r *NetworkLogResult) Size() int {
	n := 0
	for _, e := range r.Entries {
		n += len(e)
	}
	return n
}

// NetworkResponseResult is waitForResponse's data: Response, or Failed.
type NetworkResponseResult struct {
	Request  json.RawMessage `json:"request"`
	Response json.RawMessage `json:"response,omitempty"`
	Failed   json.RawMessage `json:"failed,omitempty"`
}

// Size is the entries' length in bytes of JSON.
func (r *NetworkResponseResult) Size() int { return len(r.Request) + len(r.Response) + len(r.Failed) }

// NetworkIdleResult is waitForNetworkIdle's data.
type NetworkIdleResult struct {
	IdleMs   int   `json:"idleMs"`
	Inflight int   `json:"inflight"`
	NextSeq  int64 `json:"nextSeq"`
}

// NetworkLogPosition is clearNetworkLog's data.
type NetworkLogPosition struct {
	NextSeq int64 `json:"nextSeq"`
}
