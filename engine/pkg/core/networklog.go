package core

// maestro-d: the network log of a browser session, which only the browser
// driver keeps.

import "encoding/json"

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
