package daemon

// review_findings_test.go: one test per finding of P1's code review in this
// package, each named for its finding. It uses only identifiers that also
// exist before the fix, so it can run against that code to show the finding.

import (
	"strings"
	"testing"
)

// A config id is qualified at its last @, as the mesh splits ids, so a
// local id that contains @ reaches config.json whole; an @ at either end is
// part of the id, a blank suffix leaves it unqualified, as splitID does,
// and a qualified id must name this hub.
func TestReviewFinding6HR3_ConfigIDSplitsAtTheLastAt(t *testing.T) {
	for _, tc := range []struct {
		raw, want string
		refusal   string // a substring of the refusal; "" when accepted
	}{
		{raw: "a@b@lab-a", want: "a@b"},
		{raw: "a@b@LAB-A", want: "a@b"},
		{raw: "mock-1@lab-a", want: "mock-1"},
		{raw: "mock-1", want: "mock-1"},
		{raw: " mock-1 @lab-a", want: "mock-1"},
		{raw: "@lab-a", want: "@lab-a"},
		{raw: "mock-1@", want: "mock-1@"},
		{raw: "mock-1@ ", want: "mock-1"},
		{raw: "a@b@\t", want: "a@b"},
		{raw: "a@b", refusal: "hub b"},
		{raw: "a@lab-a@b", refusal: "hub b"},
		{raw: "mock-1@other", refusal: "hub other"},
		{raw: " @lab-a", refusal: "lab-a"},
		{raw: "", refusal: "lab-a"},
	} {
		got, err := LocalConfigID(tc.raw, "lab-a")
		if tc.refusal == "" {
			if err != nil || got != tc.want {
				t.Errorf("LocalConfigID(%q) = %q, %v; want %q", tc.raw, got, err, tc.want)
			}
			continue
		}
		if err == nil || err.Code != CodeUsage || !strings.Contains(err.Message, tc.refusal) {
			t.Errorf("LocalConfigID(%q) = %q, %v; want a usage refusal naming %q", tc.raw, got, err, tc.refusal)
		}
	}
}
