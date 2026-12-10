package flow

import "testing"

// U27: assertWithAI's mapping form sets Reference; the scalar form still
// sets only the assertion; BuildStep (REST, the CLI) builds the same step.
func TestParse_AssertWithAIReference(t *testing.T) {
	step, err := ParseStep([]byte("assertWithAI:\n  assertion: the same rows\n  reference: refs/settings.png\n  budgetUsd: 0.25"), "test")
	if err != nil {
		t.Fatal(err)
	}
	s := step.(*AssertWithAIStep)
	if s.Assertion != "the same rows" || s.Reference != "refs/settings.png" || s.BudgetUSD != 0.25 {
		t.Fatalf("%+v", s)
	}
	step, err = ParseStep([]byte("assertWithAI: \"reference: x.png\""), "test")
	if err != nil {
		t.Fatal(err)
	}
	if s := step.(*AssertWithAIStep); s.Assertion != "reference: x.png" || s.Reference != "" {
		t.Fatalf("%+v", s)
	}
	built, err := BuildStep("assertWithAI", map[string]any{"assertion": "the same rows", "reference": "refs/settings.png"}, "test")
	if err != nil {
		t.Fatal(err)
	}
	if b := built.(*AssertWithAIStep); b.Reference != "refs/settings.png" || b.Assertion != "the same rows" {
		t.Fatalf("%+v", b)
	}
}
