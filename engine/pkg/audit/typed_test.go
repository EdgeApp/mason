package audit

import (
	"encoding/json"
	"fmt"
	"os"
	"reflect"
	"sort"
	"strings"
	"testing"

	"github.com/devicelab-dev/maestro-runner/pkg/flow"
)

// typedCases is testdata/typed-text.json, which masond's tests read too.
type typedCases struct {
	Fields map[string]struct {
		Field string `json:"field"`
		Key   bool   `json:"key"`
	} `json:"fields"`
	Records []struct {
		Name    string         `json:"name"`
		Kind    Kind           `json:"kind"`
		Command string         `json:"command"`
		Before  map[string]any `json:"before"`
		After   map[string]any `json:"after"`
	} `json:"records"`
	Keys []struct {
		Key   string   `json:"key"`
		Typed bool     `json:"typed"`
		Forms []string `json:"forms"`
	} `json:"keys"`
}

func readTypedCases(t *testing.T) typedCases {
	t.Helper()
	data, err := os.ReadFile("testdata/typed-text.json")
	if err != nil {
		t.Fatal(err)
	}
	var c typedCases
	if err := json.Unmarshal(data, &c); err != nil {
		t.Fatal(err)
	}
	if len(c.Records) == 0 || len(c.Keys) == 0 {
		t.Fatalf("no cases in %s", data)
	}
	return c
}

// buildArgs is the argsRedacted of a record as the recorder builds it.
func buildArgs(kind Kind, name string, args any, s *Secrets) map[string]any {
	return NewRecorder(Nop, nil, nil).Build(Entry{Origin: Origin{Secrets: s}, Kind: kind, Name: name, Args: args}).ArgsRedacted
}

func TestTypedTextRecords(t *testing.T) {
	for _, c := range readTypedCases(t).Records {
		t.Run(c.Name, func(t *testing.T) {
			before, want := jsonOf(t, c.Before), jsonOf(t, c.After)
			got := buildArgs(c.Kind, c.Command, c.Before, nil)
			if jsonOf(t, got) != want {
				t.Errorf("Build(%s) = %s, want %s", before, jsonOf(t, got), want)
			}
			if again := jsonOf(t, buildArgs(c.Kind, c.Command, got, nil)); again != want {
				t.Errorf("Build of its own args = %s, want %s", again, want)
			}
			if jsonOf(t, c.Before) != before {
				t.Errorf("Build changed its input: %s", jsonOf(t, c.Before))
			}
			if c.Kind == KindFlow || strings.Contains(before, `"redacted"`) {
				return // no step gives these args
			}
			var value any
			if len(c.Before) > 0 {
				value = c.Before
			}
			step, err := flow.BuildStep(c.Command, value, "typed_test.yaml")
			if err != nil {
				t.Fatal(err)
			}
			if got := jsonOf(t, RedactStep(step)); got != want {
				t.Errorf("RedactStep(%s) = %s, want %s", before, got, want)
			}
		})
	}
	// An empty text is left out of a step's args, as any empty field is.
	if got := jsonOf(t, RedactStep(&flow.InputTextStep{BaseStep: flow.BaseStep{StepType: flow.StepInputText}})); got != `{}` {
		t.Errorf("an empty text: %s", got)
	}
	// A long text's length is its own: it is counted before the cut.
	long := mustParse(t, "inputText: "+strings.Repeat("a", 5000))
	if got := jsonOf(t, buildArgs(KindStep, "inputText", RedactStep(long), nil)); got != `{"text":{"redacted":5000}}` {
		t.Errorf("a 5000 character text: %s", got)
	}
	if got := jsonOf(t, buildArgs(KindStep, "inputText", map[string]any{"text": strings.Repeat("a", 5000)}, nil)); got != `{"text":{"redacted":5000}}` {
		t.Errorf("a 5000 character text in Build: %s", got)
	}
}

// A key as long as a request can send is read once, not once for each part.
func TestTypedKeyOfAnyLength(t *testing.T) {
	long := strings.Repeat("shift+", 5<<20)
	if !flow.IsTypedKey(long+"a") || flow.IsTypedKey(long+"enter") {
		t.Error("a long key is not read as a short one")
	}
}

func TestTypedKeys(t *testing.T) {
	for _, c := range readTypedCases(t).Keys {
		if got := flow.IsTypedKey(c.Key); got != c.Typed {
			t.Errorf("IsTypedKey(%q) = %v", c.Key, got)
		}
		for _, step := range []flow.Step{&flow.PressKeyStep{Key: c.Key}, &flow.KeyDownStep{Key: c.Key}, &flow.KeyUpStep{Key: c.Key}} {
			if got := flow.TypedTexts(step); len(got) != len(c.Forms) || len(got) > 0 && !reflect.DeepEqual(got, c.Forms) {
				t.Errorf("TypedTexts(%T %q) = %q, want %q", step, c.Key, got, c.Forms)
			}
		}
		want := jsonOf(t, c.Key)
		if c.Typed {
			want = fmt.Sprintf(`{"redacted":%d}`, len([]rune(c.Key)))
		}
		if got := jsonOf(t, buildArgs(KindStep, "pressKey", map[string]any{"key": c.Key}, nil)["key"]); got != want {
			t.Errorf("a pressKey of %q is recorded %s, want %s", c.Key, got, want)
		}
	}
}

// typesNothing are the step fields whose name could be typed text's and is
// not: a new field of such a name belongs here or in typedFields.
var typesNothing = map[string]string{
	"setCookies.cookies.value":  "a cookie's value, set by script",
	"resetDeviceEmulation.keys": "the names of the settings to reset",
}

// The table, flow.TypedField and the step types agree, and agree with the
// file masond reads.
func TestTypedFieldsMatchTheSteps(t *testing.T) {
	fromFile := map[string]typedField{}
	for name, f := range readTypedCases(t).Fields {
		fromFile[name] = typedField{name: f.Field, key: f.Key}
	}
	if !reflect.DeepEqual(fromFile, typedFields) {
		t.Errorf("typed-text.json has %v, typedFields %v", fromFile, typedFields)
	}
	suspects := map[string]bool{"text": true, "promptText": true, "key": true, "keys": true, "value": true, "content": true}
	placed := map[string]bool{}
	for _, st := range flow.StepTypes() {
		step := mustParse(t, stepExamples[st])
		f, listed := typedFields[string(st)]
		if _, key, ok := flow.TypedField(step); ok != listed || key != f.key {
			t.Errorf("%s: TypedField says %v (key %v), typedFields %+v", st, ok, key, f)
		}
		for _, path := range yamlPaths(reflect.TypeOf(step).Elem(), string(st)) {
			name := path[strings.LastIndex(path, ".")+1:]
			if !suspects[name] {
				continue
			}
			placed[path] = true
			if path != string(st)+"."+f.name && typesNothing[path] == "" {
				t.Errorf("%s may be typed text: add it to typedFields or to this test's typesNothing", path)
			}
		}
	}
	for path := range typesNothing {
		if !placed[path] {
			t.Errorf("no step has a field %s", path)
		}
	}
}

// yamlPaths are the yaml names of t's fields at any depth, under prefix. A
// selector names an element, so its fields are left out.
func yamlPaths(t reflect.Type, prefix string) []string {
	var out []string
	for i := 0; i < t.NumField(); i++ {
		f := t.Field(i)
		name, inline, skip := yamlName(f)
		ft := f.Type
		for ft.Kind() == reflect.Pointer || ft.Kind() == reflect.Slice {
			ft = ft.Elem()
		}
		if !f.IsExported() || skip || ft == reflect.TypeOf(flow.Selector{}) {
			continue
		}
		path := prefix + "." + name
		if inline {
			path = prefix
		} else {
			out = append(out, path)
		}
		if ft.Kind() == reflect.Struct && ft.PkgPath() == reflect.TypeOf(flow.Selector{}).PkgPath() {
			out = append(out, yamlPaths(ft, path)...)
		}
	}
	return out
}

// Every []Step field of a step or a flow's config is walked, so no typed text
// inside a compound step is missed.
func TestChildStepsWalksEveryStepsField(t *testing.T) {
	for _, st := range flow.StepTypes() {
		step := mustParse(t, stepExamples[st])
		v := reflect.New(reflect.TypeOf(step).Elem())
		want := 0
		for i := 0; i < v.Elem().NumField(); i++ {
			if f := v.Elem().Field(i); f.Type() == reflect.TypeOf([]flow.Step(nil)) {
				want++
				f.Set(reflect.ValueOf([]flow.Step{&flow.InputTextStep{Text: fmt.Sprintf("text-%d", i)}}))
			}
		}
		compound := v.Interface().(flow.Step)
		if got := len(flow.ChildSteps(compound)); got != want {
			t.Errorf("%s has %d fields of steps, ChildSteps gives %d", st, want, got)
		}
		if got := len(flow.TypedTextsIn([]flow.Step{compound})); got != want {
			t.Errorf("%s: TypedTextsIn gives %d texts, want %d", st, got, want)
		}
	}
}

// parseFlow parses a flow's text.
func parseFlow(t *testing.T, yaml string) *flow.Flow {
	t.Helper()
	f, err := flow.Parse([]byte(yaml), "typed_test.yaml")
	if err != nil {
		t.Fatalf("parse %q: %v", yaml, err)
	}
	return f
}

// typedIn is which of names s reduces when they hold values.
func typedIn(s *Secrets, values map[string]string) string {
	args := buildArgs(KindFlow, "f", map[string]any{"env": values}, s)
	var out []string
	for name, v := range args["env"].(map[string]any) {
		if _, kept := v.(string); !kept {
			out = append(out, name)
		}
	}
	sort.Strings(out)
	return strings.Join(out, " ")
}

func TestVariablesIn(t *testing.T) {
	for text, want := range map[string]string{
		"":                            "",
		"plain NAME":                  "",
		"${NAME}":                     "NAME",
		"$NAME":                       "NAME",
		"$NAME, and $OTHER.":          "NAME OTHER",
		`${NAME || "x"}`:              "NAME x",
		"${A}${B} ${ C }":             "A B C",
		"${output.pin}":               "output",
		"${user?.name + LAST}":        "user LAST",
		"${[...PW].reverse()}":        "PW",
		"${({a: A}).a + B}":           "a A B",
		"${open + NAME":               "open NAME",
		"${ключ}":                     "ключ",
		"$PWé":                        "PWé PW",
		"costs $5":                    "5",
		"${$x}":                       "$x x",
		"{not} a ${} variable $ here": "",
	} {
		if got := strings.Join(variablesIn(text), " "); got != want {
			t.Errorf("variablesIn(%q) = %q, want %q", text, got, want)
		}
	}
}

func TestSecretsTypedNames(t *testing.T) {
	values := map[string]string{"PW": "pw-value", "BASE": "base-value", "ROOT": "root-value", "HOST": "host.example", "K": "a"}
	for _, c := range []struct {
		name, flow, want string
	}{
		{"nothing typed", "- tapOn: ${PW}\n", ""},
		{"braces", "- inputText: ${PW}\n", "PW"},
		{"a dollar name", "- setClipboard: $PW\n", "PW"},
		{"a default", "- inputText: ${PW || \"x\"}\n", "PW"},
		{"two in one text", "- inputText: ${PW} ${BASE}\n", "BASE PW"},
		{"a property", "- inputText: ${HOST.PW}\n", "HOST"},
		{"a prompt", "- answerJavascriptDialog: {accept: true, promptText: \"${PW}\"}\n", "PW"},
		{"runFlow", "- runFlow:\n    commands:\n      - inputText: ${PW}\n", "PW"},
		{"the else branch", "- runFlow:\n    when: {visible: A}\n    commands: [back]\n    else:\n      - inputText: ${PW}\n", "PW"},
		{"repeat and retry", "- repeat:\n    times: 2\n    commands:\n      - retry:\n          commands:\n            - inputText: ${PW}\n", "PW"},
		{"a hook", "onFlowStart:\n  - inputText: ${PW}\nonFlowComplete:\n  - inputText: ${BASE}\n---\n- back\n", "BASE PW"},
		{"through the flow's env", "env:\n  PW: ${BASE}\n  BASE: ${ROOT}\n---\n- inputText: ${PW}\n", "BASE PW ROOT"},
		{"through runFlow's env", "- runFlow:\n    env: {PW: \"${BASE}\"}\n    commands:\n      - inputText: ${PW}\n", "BASE PW"},
		{"through retry's env", "- retry:\n    env: {PW: \"${BASE}\"}\n    commands:\n      - inputText: ${PW}\n", "BASE PW"},
		{"through defineVariables", "- inputText: ${PW}\n- defineVariables: {PW: \"${BASE}\"}\n", "BASE PW"},
		{"through runScript's env", "- inputText: ${PW}\n- runScript: {file: s.js, env: {PW: \"${BASE}\"}}\n", "BASE PW"},
		{"a shell's env is no variable", "- inputText: ${PW}\n- runShell: {command: ls, env: {PW: \"${BASE}\"}}\n", "PW"},
		{"a cycle", "env:\n  PW: ${BASE}\n  BASE: ${PW}\n---\n- inputText: ${PW}\n", "BASE PW"},
		{"a typed key", "- pressKey: ${K}\n- keyDown: ${HOST}\n", "K"},
		{"a key and a text", "env:\n  K: ${HOST}\n---\n- pressKey: ${K}\n- inputText: ${K}\n", "HOST K"},
	} {
		t.Run(c.name, func(t *testing.T) {
			if !strings.Contains(c.flow, "---") {
				c.flow = "appId: a\n---\n" + c.flow
			}
			f := parseFlow(t, c.flow)
			s := &Secrets{}
			s.AddSteps(f.Config.OnFlowStart, f.Config.Env)
			s.AddSteps(f.Steps)
			s.AddSteps(f.Config.OnFlowComplete)
			if got := typedIn(s, values); got != c.want {
				t.Errorf("typed %q, want %q", got, c.want)
			}
		})
	}

	// The maps given are followed whichever comes first, map or step.
	s := &Secrets{}
	s.AddSteps([]flow.Step{mustParse(t, "inputText: ${PW}")})
	s.AddSteps(nil, map[string]string{"PW": "${BASE}"}, map[string]string{"BASE": "$ROOT"})
	if got := typedIn(s, values); got != "BASE PW ROOT" {
		t.Errorf("maps after the steps: %q", got)
	}
	// The test options' env is reduced too, and nothing else of the args.
	got := jsonOf(t, buildArgs(KindFlow, "f", map[string]any{"env": map[string]string{"HOST": "h"}, "appId": "PW",
		"test": map[string]any{"env": map[string]string{"PW": "1234", "HOST": "h"}, "stepDelay": 5}}, s))
	if want := `{"appId":"PW","env":{"HOST":"h"},"test":{"env":{"HOST":"h","PW":{"redacted":4}},"stepDelay":5}}`; got != want {
		t.Errorf("args %s, want %s", got, want)
	}
	var none *Secrets
	none.AddSteps([]flow.Step{mustParse(t, "inputText: ${PW}")})
	if got := typedIn(none, values); got != "" {
		t.Errorf("a nil *Secrets types %q", got)
	}
}

// A name only keys use counts while its value is a typed key, and so does
// one reached only through it.
func TestSecretsTypedKeyNames(t *testing.T) {
	for value, redacted := range map[string]int{"a": 1, "shift+a": 7, "enter": 0, "shift": 0, "cmd+a": 0} {
		s := &Secrets{}
		s.AddSteps([]flow.Step{mustParse(t, "pressKey: ${K}")}, map[string]string{"K": "${BASE}"})
		want := jsonOf(t, value)
		if redacted > 0 {
			want = fmt.Sprintf(`{"redacted":%d}`, redacted)
		}
		for _, name := range []string{"K", "BASE"} {
			if got := jsonOf(t, buildArgs(KindStep, "defineVariables", map[string]any{"env": map[string]string{name: value}}, s)); got != `{"env":{"`+name+`":`+want+`}}` {
				t.Errorf("%s: %q is recorded %s", name, value, got)
			}
		}
		s.AddVars(map[string]string{"K": value, "OTHER": "other"})
		wantError := "Element not found: " + value + ", other"
		if redacted > 0 {
			wantError = "Element not found: " + flow.RedactText(value) + ", other"
		}
		if got := s.Scrub("Element not found: " + value + ", other"); got != wantError {
			t.Errorf("Scrub with %q = %q, want %q", value, got, wantError)
		}
	}
}

// The same steps and maps, added again, add nothing.
func TestSecretsKeepsNamesOnce(t *testing.T) {
	s := &Secrets{}
	add := func() {
		f := parseFlow(t, "env:\n  PW: ${BASE}\n  BASE: ${ROOT}${PW}\n---\n- inputText: ${PW}\n- runFlow:\n    env: {ROOT: \"${TOP}\"}\n    commands:\n      - pressKey: ${K}\n")
		s.AddSteps(f.Steps, f.Config.Env)
		s.AddVars(map[string]string{"PW": "pw-value", "BASE": "base-value", "K": "q", "API_TOKEN": "tok"})
	}
	reads := func() int {
		n := 0
		for _, v := range s.names {
			n += len(v.reads)
		}
		return n
	}
	add()
	names, followed, values := s.Counts()
	refs := reads()
	if names != 5 || refs != 4 || followed == 0 || values != 4 {
		t.Fatalf("after one pass: %d names, %d references, %d followed, %d values", names, refs, followed, values)
	}
	for i := 0; i < 1000; i++ {
		add()
	}
	if n, f, v := s.Counts(); n != names || f != followed || v != values || reads() != refs {
		t.Errorf("after 1001 passes: %d names, %d references, %d followed, %d values; after one %d, %d, %d, %d", n, reads(), f, v, names, refs, followed, values)
	}
}

// typedSecrets types every variable of vars and holds their values.
func typedSecrets(vars map[string]string) *Secrets {
	s := &Secrets{}
	for name := range vars {
		s.AddSteps([]flow.Step{&flow.InputTextStep{Text: "${" + name + "}"}})
	}
	s.AddVars(vars)
	return s
}

func TestSecretsScrubTypedValues(t *testing.T) {
	s := typedSecrets(map[string]string{"QTY": "1", "USER_EMAIL": "ada@host.example", "QUOTED": `pa"ss`, "EMPTY": ""})
	s.AddVars(map[string]string{"API_TOKEN": "red", "PIN": "4321"})
	for in, want := range map[string]string{
		"no ada@host.example here":                   "no <redacted, 16 chars> here",
		`typed "pa\"ss"`:                             `typed "<redacted, 5 chars>"`,
		"Type '1' at x1":                             "Type '<redacted, 1 chars>' at x1",
		"<redacted, 1 chars>":                        "<redacted, 1 chars>",
		"<redacted, 1 chars> then '1', red and 4321": "<redacted, 1 chars> then '<redacted, 1 chars>', [redacted] and [redacted]",
		"": "",
	} {
		got := s.Scrub(in)
		if got != want {
			t.Errorf("Scrub(%q) = %q, want %q", in, got, want)
		}
	}
	// A value that is both secret-named and typed is a secret.
	both := typedSecrets(map[string]string{"A": "same-value"})
	both.AddVars(map[string]string{"API_TOKEN": "same-value"})
	if got := both.Scrub("got same-value"); got != "got [redacted]" {
		t.Errorf("a value held twice: %q", got)
	}
	if got := typedSecrets(map[string]string{"API_TOKEN": "tok"}).Scrub("got tok"); got != "got [redacted]" {
		t.Errorf("a secret-named typed variable: %q", got)
	}
}

func TestSecretsTypedValueBound(t *testing.T) {
	typed := func(s *Secrets, v string) { s.AddVars(map[string]string{"V": v}) }
	for name, c := range map[string]struct {
		n    int
		pad  string
		last string
	}{
		"by number": {maxTypedValues, "", "one-more"},
		"by size":   {16, strings.Repeat("x", maxTypedValueBytes/16-len("value-00;")), "y"},
	} {
		t.Run(name, func(t *testing.T) {
			s := typedSecrets(map[string]string{"V": ""})
			var all []string
			for i := 0; i < c.n; i++ {
				v := fmt.Sprintf("value-%02d;%s", i, c.pad)
				all = append(all, v)
				typed(s, v)
			}
			typed(s, all[0]) // held already
			for _, v := range []string{all[0], all[c.n/2], all[c.n-1]} {
				if got := s.Scrub("got " + v); got != "got "+flow.RedactText(v) {
					t.Fatalf("below the bound Scrub gives %.60q", got)
				}
			}
			typed(s, c.last)
			typed(s, "and-another")
			s.AddVars(map[string]string{"API_TOKEN": "tok-late"})
			if _, _, values := s.Counts(); values != c.n+1 {
				t.Errorf("%d values held, want %d and the secret one", values, c.n)
			}
			rec := NewRecorder(Nop, nil, nil).Build(Entry{Origin: Origin{Secrets: s}, Kind: KindStep, Name: "back",
				Error: "got " + c.last, Args: map[string]any{"env": map[string]string{"V": c.last}}})
			if rec.Error != ErrorLeftOut || jsonOf(t, rec.ArgsRedacted) != fmt.Sprintf(`{"env":{"V":{"redacted":%d}}}`, len(c.last)) {
				t.Errorf("past the bound: error %q, args %s", rec.Error, jsonOf(t, rec.ArgsRedacted))
			}
			if got := s.Scrub(""); got != "" {
				t.Errorf("an empty error became %q", got)
			}
		})
	}
}
