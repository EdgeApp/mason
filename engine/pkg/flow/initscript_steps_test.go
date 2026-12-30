package flow

import (
	"strings"
	"testing"
)

func TestInitScriptStepsDescribe(t *testing.T) {
	add := &AddInitScriptStep{Name: "mic", Script: "secretText", File: "fake.js"}
	if got := add.Describe(); got != "addInitScript: mic" || strings.Contains(got, "secret") {
		t.Errorf("addInitScript: %q", got)
	}
	if got := (&RemoveInitScriptStep{Name: "mic"}).Describe(); got != "removeInitScript: mic" {
		t.Errorf("removeInitScript: %q", got)
	}
}
