package flow

import (
	"strings"
	"testing"
)

func parseOne(t *testing.T, y string) (Step, error) {
	t.Helper()
	return ParseStep([]byte(y), "test.yaml")
}

func TestGetNetworkLogParsing(t *testing.T) {
	for _, c := range []struct {
		yaml, since, output, describe string
		mark                          bool
	}{
		{"getNetworkLog", "", "", "getNetworkLog", false},
		{"getNetworkLog: LOG", "", "LOG", "getNetworkLog", false},
		{`getNetworkLog: {since: 12, url: "*/api", types: [request, webSocket], output: LOG}`, "12", "LOG", "getNetworkLog: */api", false},
		{"getNetworkLog: {since: 1.234567e+06}", "1234567", "", "getNetworkLog", false},
		{"getNetworkLog: {since: 9007199254740991}", "9007199254740991", "", "getNetworkLog", false},
		{`getNetworkLog: {since: "${MARK}", types: ["${KIND}"]}`, "${MARK}", "", "getNetworkLog", false},
		{"getNetworkLog: {since: $MARK, types: [$KIND]}", "$MARK", "", "getNetworkLog", false},
		{"getNetworkLog: {entries: false, output: MARK}", "", "MARK", "getNetworkLog", true},
	} {
		step, err := parseOne(t, c.yaml)
		if err != nil {
			t.Errorf("%s: %v", c.yaml, err)
			continue
		}
		s := step.(*GetNetworkLogStep)
		if s.Type() != StepGetNetworkLog || s.Since != c.since || s.Output != c.output || s.Describe() != c.describe || s.MarkOnly() != c.mark {
			t.Errorf("%s: %+v", c.yaml, s)
		}
	}
	for y, want := range map[string]string{
		"getNetworkLog: {types: [reply]}":               "types must be of request, response, failed, webSocket",
		"getNetworkLog: {since: 1.5}":                   "whole number",
		"getNetworkLog: {since: -1}":                    "whole number",
		"getNetworkLog: {since: soon}":                  "whole number",
		"getNetworkLog: {since: 9007199254740992}":      "whole number",
		"getNetworkLog: {since: 1e999999999}":           "whole number",
		"getNetworkLog: {since: 1e+}":                   "whole number",
		"getNetworkLog: {entries: false, since: 3}":     "takes no since, url or types",
		`getNetworkLog: {entries: false, url: "*/api"}`: "takes no since, url or types",
		"getNetworkLog: [a]":                            "",
	} {
		if _, err := parseOne(t, y); err == nil || !strings.Contains(err.Error(), want) {
			t.Errorf("%s: error %v, want %q", y, err, want)
		}
	}
	step, err := parseOne(t, "clearNetworkLog")
	if err != nil || step.Type() != StepClearNetworkLog {
		t.Errorf("clearNetworkLog: %+v %v", step, err)
	}
	step, err = parseOne(t, "clearNetworkLog: {platform: web, optional: true, label: empty}")
	if err != nil || step.Type() != StepClearNetworkLog || step.PlatformGate() != "web" || !step.IsOptional() || step.Label() != "empty" {
		t.Errorf("clearNetworkLog's fields: %+v %v", step, err)
	}
	for _, y := range []string{"clearNetworkLog:", "clearNetworkLog: {}"} {
		if step, err := parseOne(t, y); err != nil || step.Type() != StepClearNetworkLog {
			t.Errorf("%s: %+v %v", y, step, err)
		}
	}
	for _, y := range []string{"clearNetworkLog: [a]", "clearNetworkLog: foo"} {
		if _, err := parseOne(t, y); err == nil {
			t.Errorf("%s was taken", y)
		}
	}
	if ParseSince("") != 0 || ParseSince("42") != 42 {
		t.Error("ParseSince")
	}
}

// A JSON number reaches the step as its digits, whatever its size.
func TestGetNetworkLogBuildStep(t *testing.T) {
	for _, c := range []struct {
		since any
		want  string
	}{{float64(7), "7"}, {float64(1_000_000), "1000000"}, {float64(1_234_567), "1234567"}, {"${MARK}", "${MARK}"}} {
		step, err := BuildStep("getNetworkLog", map[string]any{"since": c.since}, "test.yaml")
		if err != nil {
			t.Errorf("since %v: %v", c.since, err)
			continue
		}
		if got := step.(*GetNetworkLogStep).Since; got != c.want {
			t.Errorf("since %v = %q, want %q", c.since, got, c.want)
		}
	}
}
