package core

// maestro-d: the network log of a browser session, and the requests held in
// it, which only the browser driver has: the executor asks for these
// interfaces and answers UNSUPPORTED for any other driver.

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

// NetworkHolder is a driver that can hold its session's requests, for a later
// step to settle.
type NetworkHolder interface {
	// HoldNetwork answers no data.
	HoldNetwork(step *flow.HoldNetworkStep) *CommandResult
	// WaitForHeldRequest answers a *HeldRequest, without the body that would
	// take it over limit bytes.
	WaitForHeldRequest(step *flow.WaitForHeldRequestStep, limit int) *CommandResult
	// ReleaseNetwork answers a *NetworkReleaseResult.
	ReleaseNetwork(step *flow.ReleaseNetworkStep) *CommandResult
	// EndHolds fails what is held, as the session ends: no request that a hold
	// matches goes out from then on. It waits for no step, and can be called
	// again.
	EndHolds()
}

// HeldRequest is waitForHeldRequest's data: the request as the page sent it.
type HeldRequest struct {
	URL      string            `json:"url"`
	Method   string            `json:"method"`
	Headers  map[string]string `json:"headers"`
	PostData *string           `json:"postData,omitempty"`
	// PostDataTruncated says that PostData was cut, or left out.
	PostDataTruncated bool `json:"postDataTruncated,omitempty"`
}

// Size is the request's length in bytes of JSON.
func (r *HeldRequest) Size() int {
	data, err := json.Marshal(r)
	if err != nil { // strings always encode
		return 0
	}
	return len(data)
}

// NetworkReleaseResult is releaseNetwork's data.
type NetworkReleaseResult struct {
	// Released is how many requests the step settled.
	Released int `json:"released"`
}
