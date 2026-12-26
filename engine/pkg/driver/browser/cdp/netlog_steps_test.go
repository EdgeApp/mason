package cdp

import (
	"encoding/json"
	"fmt"
	"strings"
	"testing"

	"github.com/devicelab-dev/maestro-runner/pkg/core"
	"github.com/devicelab-dev/maestro-runner/pkg/flow"
)

// S2 to S5 on the driver, over the fake transport.
func TestNetworkLogSteps(t *testing.T) {
	g := newLogRig(t, NetworkLogConfig{MaxEntries: 6}, nil)
	d := &Driver{netlog: g.l, stopCh: make(chan struct{})}
	get := func(s flow.GetNetworkLogStep) *core.NetworkLogResult {
		t.Helper()
		s.StepType = flow.StepGetNetworkLog
		r := d.GetNetworkLog(&s, core.MaxNetworkData)
		if !r.Success {
			t.Fatal(r.Error)
		}
		return r.Data.(*core.NetworkLogResult)
	}
	seqs := func(r *core.NetworkLogResult) string {
		var out []string
		for _, raw := range r.Entries {
			var e struct{ Seq int }
			_ = json.Unmarshal(raw, &e)
			out = append(out, fmt.Sprint(e.Seq))
		}
		return strings.Join(out, " ")
	}
	for _, id := range []string{"a", "b", "c"} {
		g.fetch(id)
		g.respond("s1", id, 200, "")
	}
	for _, c := range []struct {
		step flow.GetNetworkLogStep
		want string
	}{
		{flow.GetNetworkLogStep{}, "1 2 3 4 5 6"},
		{flow.GetNetworkLogStep{Since: "4"}, "4 5 6"},
		{flow.GetNetworkLogStep{URL: "*/b"}, "3 4"},
		{flow.GetNetworkLogStep{Types: []string{"response"}}, "2 4 6"},
		{flow.GetNetworkLogStep{Since: "3", URL: "x/", Types: []string{"request"}}, "3 5"},
	} {
		if r := get(c.step); seqs(r) != c.want || r.NextSeq != 7 || r.Dropped != 0 || r.More {
			t.Errorf("%+v: %s, %+v", c.step, seqs(r), r)
		}
	}
	g.fetch("d")
	if r := get(flow.GetNetworkLogStep{}); r.Dropped != 1 || r.NextSeq != 8 {
		t.Errorf("after a drop: %+v", r)
	}
	if r := get(flow.GetNetworkLogStep{Since: "2"}); r.Dropped != 0 {
		t.Errorf("since past the drop: %+v", r)
	}
	no := false
	if r := get(flow.GetNetworkLogStep{Entries: &no}); r.NextSeq != 8 || len(r.Entries) != 0 || r.Entries == nil || r.Dropped != 0 {
		t.Errorf("a mark: %+v", r)
	}
	r := d.ClearNetworkLog(&flow.ClearNetworkLogStep{BaseStep: flow.BaseStep{StepType: flow.StepClearNetworkLog}})
	if pos, ok := r.Data.(*core.NetworkLogPosition); !r.Success || !ok || pos.NextSeq != 8 {
		t.Fatalf("clear: %+v", r)
	}
	g.fetch("e")
	if r := get(flow.GetNetworkLogStep{}); seqs(r) != "8" || r.Dropped != 0 {
		t.Errorf("after clear: %s %+v", seqs(r), r)
	}
}

// S4: a log over 8 MB is read in parts that hold every entry once.
func TestNetworkLogStepsReadInParts(t *testing.T) {
	g := newLogRig(t, NetworkLogConfig{}, nil)
	d := &Driver{netlog: g.l, stopCh: make(chan struct{})}
	// A body of quotes doubles in JSON.
	post := strings.Repeat(`"`, 60_000)
	for i := range 150 {
		g.l.requestSent(g.r.sessions["s1"], &cdpNetworkEvent{RequestID: fmt.Sprint(i), FrameID: "T1", LoaderID: "L1", Type: "Fetch",
			Request: &cdpRequest{URL: "http://x/", Method: "POST", PostData: &post}})
	}
	next, reads := int64(1), 0
	for more := true; more; reads++ {
		r := d.GetNetworkLog(&flow.GetNetworkLogStep{BaseStep: flow.BaseStep{StepType: flow.StepGetNetworkLog}, Since: fmt.Sprint(next)}, core.MaxNetworkData)
		data := r.Data.(*core.NetworkLogResult)
		if data.Size() > core.MaxNetworkData || len(data.Entries) == 0 {
			t.Fatalf("a read of %d entries, %d bytes", len(data.Entries), data.Size())
		}
		for i, raw := range data.Entries {
			var e struct{ Seq int64 }
			if json.Unmarshal(raw, &e) != nil || e.Seq != next+int64(i) {
				t.Fatalf("entry %d is seq %d, want %d", i, e.Seq, next+int64(i))
			}
		}
		if next, more = data.NextSeq, data.More; more != strings.Contains(r.Message, "more from") {
			t.Errorf("message %q", r.Message)
		}
	}
	if next != 151 || reads < 3 {
		t.Errorf("%d reads ended at %d", reads, next)
	}
}
