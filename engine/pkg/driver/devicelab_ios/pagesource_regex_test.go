package devicelab_ios

import (
	"testing"

	"github.com/devicelab-dev/maestro-runner/pkg/flow"
)

// TestMatchesTextBackslashEscapes checks that a selector with an RE2 escape is
// a regex: `Welcome to\nFinancial Freedom` (a backslash and n, as single-quoted
// YAML gives it) matches two-line text in any of the node's texts
// (EdgeApp/mason#20).
func TestMatchesTextBackslashEscapes(t *testing.T) {
	const pattern = `Welcome to\nFinancial Freedom`
	const twoLines = "Welcome to\nFinancial Freedom"
	cases := []struct {
		name    string
		pattern string
		node    SnapshotNode
		want    bool
	}{
		{"newline in value", pattern, SnapshotNode{Value: twoLines}, true},
		{"newline in label", pattern, SnapshotNode{Label: twoLines}, true},
		{"newline in placeholder", pattern, SnapshotNode{PlaceholderValue: twoLines}, true},
		{"plain text in any case", "Hello World", SnapshotNode{Label: "say HELLO world"}, true},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			if got := matchesText(c.pattern, c.node.Value, c.node.Label, c.node.PlaceholderValue); got != c.want {
				t.Errorf("matchesText(%q) on %+v = %v, want %v", c.pattern, c.node, got, c.want)
			}
			if got := matchesSelector(&c.node, flow.Selector{Text: c.pattern}); got != c.want {
				t.Errorf("matchesSelector(%q) on %+v = %v, want %v", c.pattern, c.node, got, c.want)
			}
		})
	}
}

// TestMatchesIDSharedRules checks that ids follow the shared classifier: a '$'
// inside an id is plain text (a substring match), while an RE2 escape makes a
// regex.
func TestMatchesIDSharedRules(t *testing.T) {
	if !matchesID("price$usd", "total-price$usd-row") {
		t.Error(`matchesID("price$usd") should match "total-price$usd-row" by substring`)
	}
	if !matchesID(`row\d+`, "row12") {
		t.Error(`matchesID("row\d+") should match "row12" as a regex`)
	}
	exact := SnapshotNode{Identifier: "enriched-text"}
	button := SnapshotNode{Identifier: "set-enriched-text-button"}
	got := preferExactID([]SnapshotNode{button, exact}, flow.Selector{ID: "enriched-text"})
	if len(got) != 1 || got[0].Identifier != "enriched-text" {
		t.Errorf("preferExactID = %+v, want the exact id alone", got)
	}
}

// TestSimpleSelectorKeyValueSharedRules checks which selectors take the
// runner's query path: plain text and ids do, regex ones (an RE2 escape
// included) go to snapshot plus filter.
func TestSimpleSelectorKeyValueSharedRules(t *testing.T) {
	cases := []struct {
		sel      flow.Selector
		key, val string
		ok       bool
	}{
		{flow.Selector{Text: "price$usd"}, "text", "price$usd", true},
		{flow.Selector{ID: "price$usd"}, "id", "price$usd", true},
		{flow.Selector{Text: `Welcome to\nFinancial Freedom`}, "", "", false},
		{flow.Selector{ID: `row\d+`}, "", "", false},
	}
	for _, c := range cases {
		key, val, ok := simpleSelectorKeyValue(c.sel)
		if key != c.key || val != c.val || ok != c.ok {
			t.Errorf("simpleSelectorKeyValue(%+v) = (%q, %q, %v), want (%q, %q, %v)",
				c.sel, key, val, ok, c.key, c.val, c.ok)
		}
	}
}
