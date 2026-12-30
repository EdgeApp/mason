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

// S1
func TestInitScriptSteps_Forms(t *testing.T) {
	for y, want := range map[string]AddInitScriptStep{
		"addInitScript: {name: a, script: 'x = `${1}`'}":               {Name: "a", Script: "x = `${1}`"},
		"addInitScript: {name: a, file: a.js, allFrames: true}":        {Name: "a", File: "a.js", AllFrames: true},
		"addInitScript:\n  name: 7\n  script: |\n    x = 1\n    y = 2": {Name: "7", Script: "x = 1\ny = 2"},
	} {
		step, err := ParseStep([]byte(y), "f.yaml")
		if err != nil {
			t.Errorf("%s: %v", y, err)
			continue
		}
		got := *step.(*AddInitScriptStep)
		if got.Type() != StepAddInitScript {
			t.Errorf("%s: type %s", y, got.Type())
		}
		got.BaseStep = BaseStep{}
		if got != want {
			t.Errorf("%s: %+v", y, got)
		}
	}
	for _, y := range []string{"removeInitScript: mic", "removeInitScript: {name: mic}"} {
		step, err := ParseStep([]byte(y), "f.yaml")
		if err != nil || step.Type() != StepRemoveInitScript || step.(*RemoveInitScriptStep).Name != "mic" {
			t.Errorf("%s: %+v %v", y, step, err)
		}
	}
	for y, want := range map[string]string{
		"addInitScript":                                            "needs a name",
		"addInitScript: secretText":                                "takes a map",
		"addInitScript: {script: secretText}":                      "needs a name",
		"addInitScript: {name: ' ', script: secretText}":           "needs a name",
		"addInitScript: {name: a}":                                 "needs a script or a file",
		"addInitScript: {name: a, script: ''}":                     "needs a script or a file",
		"addInitScript: {name: a, script: secretText, file: b.js}": "not both",
		"addInitScript: {name: a, script: {secretText: 1}}":        "cannot unmarshal",
		"removeInitScript":                                         "needs the script's name",
		"removeInitScript: ''":                                     "needs the script's name",
		"removeInitScript: [a]":                                    "cannot unmarshal",
	} {
		_, err := ParseStep([]byte(y), "f.yaml")
		if err == nil || !strings.Contains(err.Error(), want) || strings.Contains(err.Error(), "secretText") {
			t.Errorf("%s: %v", y, err)
		}
	}
}

// awkwardScripts are texts a YAML scalar of another style would change.
var awkwardScripts = map[string]string{
	"leading breaks":      "\n\n  a\nb",
	"breaks and template": "\nwindow.a = `\n  ${x}`\n",
	"CRLF and tabs":       "\r\n\ta()\r\n\tb()\r\n",
	"trailing blanks":     "a  \n b \t \n\n   ",
	"control characters":  "a = '\x00\x01\x1b\x7f\u0085\u009f'",
	"separators":          "a = ' \u2028 \u2029 \ufeff'",
	"quotes and emoji":    `\ "q" 'r' \n 😀 é # not a comment: {}`,
	"looks like a number": "1.50",
	"looks like null":     "~",
}

// S3
func TestBuildStep_KeepsAnInitScriptExactly(t *testing.T) {
	texts := map[string]string{"4 MiB": strings.Repeat("\n a b  c \t \n", 1<<22/12)}
	for k, v := range awkwardScripts {
		texts[k] = v
	}
	for name, text := range texts {
		t.Run(name, func(t *testing.T) {
			value := map[string]any{"name": "a", "script": text}
			nested := []any{map[string]any{"addInitScript": value}}
			for _, command := range []struct {
				name  string
				value any
				step  func(Step) Step
			}{
				{"addInitScript", value, func(s Step) Step { return s }},
				{"runFlow", map[string]any{"commands": nested}, func(s Step) Step { return s.(*RunFlowStep).Steps[0] }},
				{"repeat", map[string]any{"times": 2, "commands": nested}, func(s Step) Step { return s.(*RepeatStep).Steps[0] }},
				{"retry", map[string]any{"commands": nested}, func(s Step) Step { return s.(*RetryStep).Steps[0] }},
			} {
				step, err := BuildStep(command.name, command.value, "request")
				if err != nil {
					t.Fatalf("%s: %v", command.name, err)
				}
				if got := command.step(step).(*AddInitScriptStep).Script; got != text {
					t.Errorf("%s: %d bytes came back as %d, %.60q as %.60q", command.name, len(text), len(got), text, got)
				}
			}
			if value["script"] != any(text) {
				t.Error("the caller's value was changed")
			}
		})
	}
}
