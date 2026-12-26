package hub

import (
	"encoding/json"
	"testing"
)

// S10: a step result's data is the caller's, at any depth of the answer.
func TestQualifyLeavesStepDataAlone(t *testing.T) {
	const in = `{"ok":true,"device":"web-1","results":[{"step":"getNetworkLog","type":"getNetworkLog","durationMs":1,"device":"web-1",
		"data":{"entries":[{"headers":{"device":"phone","lease":"abc"}}]}}],"data":{"device":"web-1"}}`
	var got struct {
		Device  string
		Data    struct{ Device string }
		Results []struct {
			Device string
			Data   struct {
				Entries []struct{ Headers map[string]string }
			}
		}
	}
	if err := json.Unmarshal(qualifyJSON([]byte(in), "h", true), &got); err != nil {
		t.Fatal(err)
	}
	h := got.Results[0].Data.Entries[0].Headers
	if h["device"] != "phone" || h["lease"] != "abc" {
		t.Errorf("a header was rewritten: %v", h)
	}
	if got.Device != "web-1@h" || got.Results[0].Device != "web-1@h" || got.Data.Device != "web-1@h" {
		t.Errorf("ids outside a step's data: %+v", got)
	}
}
