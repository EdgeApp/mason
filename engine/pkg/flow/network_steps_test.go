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

// W15
func TestNetworkWaitParsing(t *testing.T) {
	step := func(y string) Step {
		t.Helper()
		s, err := parseOne(t, y)
		if err != nil {
			t.Fatalf("%s: %v", y, err)
		}
		return s
	}
	r := step(`waitForResponse: {url: "*/api", method: POST, since: 1.5e+03, outcome: any, body: true, timeout: 7000, output: RES}`).(*WaitForResponseStep)
	if r.Type() != StepWaitForResponse || r.URL != "*/api" || r.Method != "POST" || r.Since != "1500" || r.Outcome != "any" || !r.Body ||
		r.Output != "RES" || r.EffectiveTimeoutMs() != 7000 || r.Describe() != "waitForResponse: */api" {
		t.Errorf("waitForResponse %+v", r)
	}
	if r := step("waitForResponse: '*/api'").(*WaitForResponseStep); r.URL != "*/api" || r.EffectiveTimeoutMs() != DefaultNetworkWaitMs {
		t.Errorf("scalar %+v", r)
	}
	step(`waitForResponse: {url: a, since: "${MARK}", outcome: "${OUTCOME}"}`)
	step("waitForResponse: {url: a, since: $MARK, outcome: $OUTCOME}")
	step("waitForRequest: {url: a, since: $MARK}")
	if r := step("waitForRequest: {url: a, since: 12}").(*WaitForRequestStep); r.Since != "12" {
		t.Errorf("waitForRequest %+v", r)
	}
	for _, y := range []string{"waitForNetworkIdle", "waitForNetworkIdle:", "waitForNetworkIdle: {}"} {
		if i := step(y).(*WaitForNetworkIdleStep); i.Type() != StepWaitForNetworkIdle || i.EffectiveIdleMs() != DefaultNetworkIdleMs || i.EffectiveTimeoutMs() != DefaultNetworkWaitMs || i.Describe() != "waitForNetworkIdle" {
			t.Errorf("%s: %+v", y, i)
		}
	}
	i := step(`waitForNetworkIdle: {idleMs: 0, maxInflight: 2, ignore: ["*/poll"], timeout: 100, output: IDLE}`).(*WaitForNetworkIdleStep)
	if i.EffectiveIdleMs() != 0 || i.MaxInflight != 2 || len(i.Ignore) != 1 || i.EffectiveTimeoutMs() != 100 || i.Output != "IDLE" {
		t.Errorf("waitForNetworkIdle %+v", i)
	}
	for y, want := range map[string]string{
		"waitForResponse: {method: GET}":            "needs a url",
		"waitForResponse: {url: a, outcome: maybe}": "outcome must be response, failed or any",
		"waitForResponse: {url: a, since: -1}":      "waitForResponse",
		"waitForResponse: [a]":                      "",
		"waitForRequest: {url: a, since: soon}":     "waitForRequest",
		"waitForNetworkIdle: {idleMs: -1}":          "idleMs must be 0 or more",
		"waitForNetworkIdle: {maxInflight: -1}":     "maxInflight must be 0 or more",
		"waitForNetworkIdle: [a]":                   "",
		"waitForNetworkIdle: {timeout: 300}":        "idleMs (500; default 500) must be less than its timeout (300;",
		"waitForNetworkIdle: {idleMs: 30000}":       "less than its timeout (30000;",
	} {
		if _, err := parseOne(t, y); err == nil || !strings.Contains(err.Error(), want) {
			t.Errorf("%s: error %v, want %q", y, err, want)
		}
	}
}

// Once expanded, no field may still hold a variable.
func TestNetworkStepsExpandedHoldNoVariable(t *testing.T) {
	for _, v := range []string{"${json(MARKK).nextSeq}", "${MARK}", "$MARK"} {
		for name, check := range map[string]func(expanded bool) error{
			"getNetworkLog since":     func(x bool) error { return ValidateGetNetworkLog(&GetNetworkLogStep{Since: v}, x) },
			"getNetworkLog types":     func(x bool) error { return ValidateGetNetworkLog(&GetNetworkLogStep{Types: []string{v}}, x) },
			"waitForRequest since":    func(x bool) error { return ValidateWaitForRequest(&WaitForRequestStep{Since: v}, x) },
			"waitForResponse since":   func(x bool) error { return ValidateWaitForResponse(&WaitForResponseStep{URL: "a", Since: v}, x) },
			"waitForResponse outcome": func(x bool) error { return ValidateWaitForResponse(&WaitForResponseStep{URL: "a", Outcome: v}, x) },
			"holdNetwork count":       func(x bool) error { return ValidateHoldNetwork(&HoldNetworkStep{Name: "a", URL: "a", Count: v}, x) },
			"releaseNetwork action":   func(x bool) error { return ValidateReleaseNetwork(&ReleaseNetworkStep{Name: "a", Action: v}, x) },
			"releaseNetwork count":    func(x bool) error { return ValidateReleaseNetwork(&ReleaseNetworkStep{Name: "a", Count: v}, x) },
			"releaseNetwork reason": func(x bool) error {
				return ValidateReleaseNetwork(&ReleaseNetworkStep{Name: "a", Action: ReleaseFail, Reason: v}, x)
			},
		} {
			if err := check(false); err != nil {
				t.Errorf("%s %s before it is expanded: %v", name, v, err)
			}
			if err := check(true); err == nil || !strings.Contains(err.Error(), v) {
				t.Errorf("%s %s after: %v", name, v, err)
			}
		}
	}
}

func TestNetworkHoldParsing(t *testing.T) {
	step := func(y string) Step {
		t.Helper()
		s, err := parseOne(t, y)
		if err != nil {
			t.Fatalf("%s: %v", y, err)
		}
		return s
	}
	h := step(`holdNetwork: {name: save, url: "*/api?token=secret", method: POST, count: all, holdTimeoutMs: 600000}`).(*HoldNetworkStep)
	if h.Type() != StepHoldNetwork || h.Name != "save" || h.URL != "*/api?token=secret" || h.Method != "POST" || h.Count != HoldAll ||
		h.EffectiveHoldTimeoutMs() != 600_000 || h.Describe() != "holdNetwork: save" {
		t.Errorf("holdNetwork %+v", h)
	}
	if h := step("holdNetwork: {name: a, url: b}").(*HoldNetworkStep); h.EffectiveHoldTimeoutMs() != DefaultHoldTimeoutMs || h.Count != "" {
		t.Errorf("holdNetwork's defaults %+v", h)
	}
	for _, count := range []string{"1", `"1"`} {
		if h := step("holdNetwork: {name: a, url: b, count: " + count + ", holdTimeoutMs: 1}").(*HoldNetworkStep); h.Count != HoldOne || h.EffectiveHoldTimeoutMs() != 1 {
			t.Errorf("count %s: %+v", count, h)
		}
		if r := step("releaseNetwork: {name: a, count: " + count + "}").(*ReleaseNetworkStep); r.Count != HoldOne || r.All() {
			t.Errorf("count %s: %+v", count, r)
		}
	}
	w := step("waitForHeldRequest: {name: save, index: 2, timeout: 700, output: REQ}").(*WaitForHeldRequestStep)
	if w.Type() != StepWaitForHeldRequest || w.Name != "save" || w.Index != 2 || w.EffectiveTimeoutMs() != 700 || w.Output != "REQ" || w.Describe() != "waitForHeldRequest: save" {
		t.Errorf("waitForHeldRequest %+v", w)
	}
	if w := step("waitForHeldRequest: save").(*WaitForHeldRequestStep); w.Name != "save" || w.Index != 0 || w.EffectiveTimeoutMs() != DefaultNetworkWaitMs {
		t.Errorf("bare %+v", w)
	}
	r := step(`releaseNetwork: {name: save, action: fulfill, count: all, response: {status: 503, headers: {X-A: b}, body: no}}`).(*ReleaseNetworkStep)
	if r.Type() != StepReleaseNetwork || !r.All() || r.Describe() != "releaseNetwork: save" {
		t.Errorf("releaseNetwork %+v", r)
	}
	if m := r.Response.Mock(); m.Status != 503 || m.Headers["X-A"] != "b" || m.Body != "no" {
		t.Errorf("its answer %+v", m)
	}
	if r := step("releaseNetwork: save").(*ReleaseNetworkStep); r.Name != "save" || r.Action != "" || !r.All() || r.Response.Mock().Status != 0 {
		t.Errorf("bare %+v", r)
	}
	for _, status := range []string{"200", "599"} {
		step("releaseNetwork: {name: a, action: fulfill, response: {status: " + status + "}}")
	}
	if r := step("releaseNetwork: {name: a, action: fulfill, response: {body: b}}").(*ReleaseNetworkStep); r.Response.Mock().Status != 0 {
		t.Errorf("no status: %+v", r.Response.Mock())
	}
	for _, reason := range append([]string{"${WHY}", "$WHY"}, NetworkErrorReasons...) {
		step("releaseNetwork: {name: a, action: fail, reason: '" + reason + "'}")
	}
	step(`releaseNetwork: {name: a, action: "${HOW}", reason: Aborted}`)
	step(`holdNetwork: {name: a, url: b, count: $N}`)
	step(`holdNetwork: {name: a, url: "https://x/?u=ws://y"}`)

	for y, want := range map[string]string{
		"holdNetwork: {url: a}":                                                                  "holdNetwork needs a name",
		"holdNetwork: {name: a}":                                                                 "holdNetwork needs a url",
		"holdNetwork: {name: a, url: ' '}":                                                       "holdNetwork url is blank",
		"holdNetwork: {name: ' ', url: a}":                                                       "holdNetwork name is blank",
		"holdNetwork: {name: a, url: 'WSS://x/*'}":                                               "cannot hold a WebSocket",
		"holdNetwork: {name: a, url: 'ws://x'}":                                                  "cannot hold a WebSocket",
		"holdNetwork: {name: a, url: b, count: 2}":                                               `count must be 1 or all, got "2"`,
		"holdNetwork: {name: a, url: b, holdTimeoutMs: 0}":                                       "holdTimeoutMs must be from 1 to 600000, got 0",
		"holdNetwork: {name: a, url: b, holdTimeoutMs: 600001}":                                  "got 600001",
		"holdNetwork: a":                                                                         "",
		"holdNetwork: [a]":                                                                       "",
		"waitForHeldRequest: {index: 1}":                                                         "waitForHeldRequest needs a name",
		"waitForHeldRequest: {name: a, index: -1}":                                               "index must be 0 or more",
		"waitForHeldRequest: [a]":                                                                "",
		"releaseNetwork: {action: fail}":                                                         "releaseNetwork needs a name",
		"releaseNetwork: [a]":                                                                    "",
		"releaseNetwork: {name: a, action: drop}":                                                `action must be continue, fulfill or fail, got "drop"`,
		"releaseNetwork: {name: a, count: 0}":                                                    `count must be 1 or all, got "0"`,
		"releaseNetwork: {name: a, action: fail, reason: Nope}":                                  "reason must be Failed",
		"releaseNetwork: {name: a, reason: Failed}":                                              "a reason only with action: fail",
		"releaseNetwork: {name: a, action: fulfill, reason: Failed}":                             "a reason only with action: fail",
		"releaseNetwork: {name: a, response: {status: 200}}":                                     "a response only with action: fulfill",
		"releaseNetwork: {name: a, action: fulfill, response: {status: 199}}":                    "status must be from 200 to 599, got 199",
		"releaseNetwork: {name: a, action: fulfill, response: {status: 600}}":                    "got 600",
		"releaseNetwork: {name: a, action: fulfill, response: {status: 0}}":                      "got 0",
		"releaseNetwork: {name: a, action: fulfill, response: {headers: {'a b': c}}}":            "not an HTTP token",
		"releaseNetwork: {name: a, action: fulfill, response: {headers: {'': c}}}":               "not an HTTP token",
		`releaseNetwork: {name: a, action: fulfill, response: {headers: {a: "b\r\nsecret: d"}}}`: "line break or a NUL",
		`releaseNetwork: {name: a, action: fulfill, response: {headers: {a: "secret\0"}}}`:       "line break or a NUL",
	} {
		_, err := parseOne(t, y)
		if err == nil || !strings.Contains(err.Error(), want) {
			t.Errorf("%s: error %v, want %q", y, err, want)
		}
		if err != nil && strings.Contains(err.Error(), "secret") {
			t.Errorf("%s: the error tells a header's value: %v", y, err)
		}
	}
	// REST sends the count as a number.
	built, err := BuildStep("holdNetwork", map[string]any{"name": "a", "url": "b", "count": float64(1)}, "test.yaml")
	if err != nil || built.(*HoldNetworkStep).Count != HoldOne {
		t.Errorf("count 1 as a number: %+v %v", built, err)
	}
}
