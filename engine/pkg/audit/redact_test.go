package audit

import (
	"encoding/json"
	"fmt"
	"reflect"
	"sort"
	"strings"
	"testing"
	"unicode"

	"github.com/devicelab-dev/maestro-runner/pkg/flow"
)

// jsonOf is v as compact JSON with sorted keys.
func jsonOf(t *testing.T, v any) string {
	t.Helper()
	data, err := json.Marshal(v)
	if err != nil {
		t.Fatalf("marshal %v: %v", v, err)
	}
	return string(data)
}

// mustParse parses one step of a flow file.
func mustParse(t *testing.T, y string) flow.Step {
	t.Helper()
	step, err := flow.ParseStep([]byte(y), "redact_test.yaml")
	if err != nil {
		t.Fatalf("parse %q: %v", y, err)
	}
	return step
}

func TestRedactIsSecretName(t *testing.T) {
	cases := []struct {
		name   string
		secret bool
	}{
		{"password", true},
		{"Password", true},
		{"E1_PASSWORD", true},
		{"apiToken", true},
		{"API_TOKEN", true},
		{"client_secret", true},
		{"passphrase", true},
		{"apikey", true},
		{"X_APIKEY", true},
		{"api_key", true},
		{"credentials", true},
		{"PIN", true},
		{"pin", true},
		{"Pin", true},
		{"tokenizer", true},
		{"pinned", false},
		{"spin", false},
		{"pin_hint", false},
		{"title", false},
		{"key", false},
		{"text", false},
		{"API_HOST", false},
		{"", false},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			if got := IsSecretName(c.name); got != c.secret {
				t.Errorf("IsSecretName(%q) = %v, want %v", c.name, got, c.secret)
			}
			t.Logf("name %q secret=%v", c.name, c.secret)
		})
	}
}

func TestRedactArgs(t *testing.T) {
	type flowRequest struct {
		File string            `json:"file"`
		Env  map[string]string `json:"env"`
		YAML string            `json:"-"`
	}
	cases := []struct {
		name    string
		in      any
		want    string
		secrets []string
	}{
		{
			name: "secret names at any depth keep only their length",
			in: map[string]any{
				"user":     "ada",
				"password": "pw-12345",
				"nested": map[string]any{
					"apiToken": "tok-abcdef",
					"list":     []any{map[string]any{"client_secret": "cs-xyz", "label": "one"}},
				},
				"PIN":         1234,
				"credentials": map[string]any{"key": "ck-9876", "user": "ada"},
			},
			want:    `{"PIN":{"redacted":4},"credentials":{"redacted":30},"nested":{"apiToken":{"redacted":10},"list":[{"client_secret":{"redacted":6},"label":"one"}]},"password":{"redacted":8},"user":"ada"}`,
			secrets: []string{"pw-12345", "tok-abcdef", "cs-xyz", "ck-9876", "1234"},
		},
		{
			name:    "nested credentials.key is reduced with its parent",
			in:      map[string]any{"config": map[string]any{"credentials": map[string]any{"key": "ck-5555"}}},
			want:    `{"config":{"credentials":{"redacted":17}}}`,
			secrets: []string{"ck-5555"},
		},
		{
			name: "pinned spin and title are kept while tokenizer is redacted",
			in:   map[string]any{"pinned": true, "spin": "fast", "title": "Home", "tokenizer": "bpe-v2"},
			want: `{"pinned":true,"spin":"fast","title":"Home","tokenizer":{"redacted":6}}`,
		},
		{
			name: "flow env keeps API_HOST and reduces API_TOKEN and E1_PASSWORD",
			in: map[string]any{"env": map[string]string{
				"API_HOST": "staging.example", "API_TOKEN": "tok-flow-123", "E1_PASSWORD": "e1-pass",
			}},
			want:    `{"env":{"API_HOST":"staging.example","API_TOKEN":{"redacted":12},"E1_PASSWORD":{"redacted":7}}}`,
			secrets: []string{"tok-flow-123", "e1-pass"},
		},
		{
			name: "runScript env follows the name rule",
			in: map[string]any{"script": "output.x = 1", "env": map[string]any{
				"API_HOST": "staging.example", "API_TOKEN": "tok-script-1",
			}},
			want:    `{"env":{"API_HOST":"staging.example","API_TOKEN":{"redacted":12}},"script":"output.x = 1"}`,
			secrets: []string{"tok-script-1"},
		},
		{
			name: "FlowRequest env struct is encoded and follows the name rule",
			in: flowRequest{File: "login.yaml", YAML: "appId: x", Env: map[string]string{
				"API_HOST": "staging.example", "EXTRA_TOKEN": "tok-extra-77",
			}},
			want:    `{"env":{"API_HOST":"staging.example","EXTRA_TOKEN":{"redacted":12}},"file":"login.yaml"}`,
			secrets: []string{"tok-extra-77"},
		},
		{
			name:    "vars entries follow the name rule",
			in:      map[string]string{"API_HOST": "staging.example", "E1_PASSWORD": "e1-vars-pass"},
			want:    `{"API_HOST":"staging.example","E1_PASSWORD":{"redacted":12}}`,
			secrets: []string{"e1-vars-pass"},
		},
		{
			name: "inputText keeps its text",
			in:   map[string]any{"text": "hunter2"},
			want: `{"text":"hunter2"}`,
		},
		{
			name: "inputRandomText is kept as written",
			in:   map[string]any{"type": "TEXT", "length": 8},
			want: `{"length":8,"type":"TEXT"}`,
		},
		{
			name: "evalScript body is kept",
			in:   map[string]any{"script": "output.total = input.a + input.b"},
			want: `{"script":"output.total = input.a + input.b"}`,
		},
		{
			name: "a PASSWORD reference is kept as written",
			in:   map[string]any{"text": "${PASSWORD}"},
			want: `{"text":"${PASSWORD}"}`,
		},
		{
			name: "a secret string's length counts characters not bytes",
			in:   map[string]any{"secret": "äöü"},
			want: `{"secret":{"redacted":3}}`,
		},
		{
			name: "a null secret has length zero",
			in:   map[string]any{"token": nil},
			want: `{"token":{"redacted":0}}`,
		},
		{
			name: "a string list is kept",
			in:   map[string]any{"files": []string{"a.png", "b.png"}},
			want: `{"files":["a.png","b.png"]}`,
		},
		{
			name: "nil is an empty object",
			in:   nil,
			want: `{}`,
		},
		{
			name: "a scalar is kept under value",
			in:   "plain",
			want: `{"value":"plain"}`,
		},
		{
			name: "a list is kept under value",
			in:   []any{"a", map[string]any{"password": "pw-list"}},
			want: `{"value":["a",{"password":{"redacted":7}}]}`,
		},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			got := jsonOf(t, RedactArgs(c.in))
			t.Logf("input %s", describeInput(c.in))
			t.Logf("recorded %s", got)
			if got != c.want {
				t.Errorf("RedactArgs = %s, want %s", got, c.want)
			}
			for _, s := range c.secrets {
				if strings.Contains(got, s) {
					t.Errorf("secret %q appears in %s", s, got)
				}
			}
			again := jsonOf(t, RedactArgs(RedactArgs(c.in)))
			if again != got {
				t.Errorf("redacting twice = %s, want %s", again, got)
			}
			var decoded map[string]any
			if err := json.Unmarshal([]byte(got), &decoded); err != nil {
				t.Fatal(err)
			}
			if fromJSON := jsonOf(t, RedactArgs(decoded)); fromJSON != got {
				t.Errorf("redacting the decoded record = %s, want %s", fromJSON, got)
			}
		})
	}
}

// describeInput is a test input as text for the log.
func describeInput(v any) string {
	data, err := json.Marshal(v)
	if err != nil {
		return "<unencodable>"
	}
	return string(data)
}

func TestRedactArgsUnencodable(t *testing.T) {
	got := RedactArgs(make(chan int))
	if _, ok := got["value"].(string); !ok || len(got) != 1 {
		t.Fatalf("RedactArgs(chan) = %v, want a single string value", got)
	}
	t.Logf("recorded %s", jsonOf(t, got))
}

func TestRedactIdempotentKeepsRedactedForms(t *testing.T) {
	for _, n := range []any{7, int64(7), float64(7)} {
		in := map[string]any{"apiToken": map[string]any{"redacted": n}}
		got := jsonOf(t, RedactArgs(in))
		if got != `{"apiToken":{"redacted":7}}` {
			t.Errorf("RedactArgs(%T redacted) = %s", n, got)
		}
	}
	// A one-key object that is not a redacted form is reduced to its length.
	in := map[string]any{"apiToken": map[string]any{"redacted": "seven"}}
	if got := jsonOf(t, RedactArgs(in)); got != `{"apiToken":{"redacted":20}}` {
		t.Errorf("RedactArgs(string redacted) = %s", got)
	}
}

func TestRedactSizeCap(t *testing.T) {
	cases := []struct {
		name string
		in   string
		want string
	}{
		{"a 5000 character string is cut at 4096", strings.Repeat("a", 5000), strings.Repeat("a", 4096) + "…(+904 chars)"},
		{"a 4096 character string is kept whole", strings.Repeat("b", 4096), strings.Repeat("b", 4096)},
		{"multibyte characters are counted as characters", strings.Repeat("é", 4100), strings.Repeat("é", 4096) + "…(+4 chars)"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			got := RedactArgs(map[string]any{"script": c.in, "list": []any{c.in}})
			if got["script"] != c.want {
				t.Errorf("script: got %d characters, want %d", len([]rune(got["script"].(string))), len([]rune(c.want)))
			}
			if got["list"].([]any)[0] != c.want {
				t.Errorf("list entry not cut the same way")
			}
			s := got["script"].(string)
			t.Logf("input %d characters; recorded %d characters ending %q", len([]rune(c.in)), len([]rune(s)), tail(s, 14))
		})
	}
	// RedactStep keeps the text whole; the recorder's Build cuts it once,
	// with the step's own count.
	step := RedactStep(mustParse(t, "inputText: "+strings.Repeat("a", 5000)))
	if got := step["text"]; got != strings.Repeat("a", 5000) {
		t.Errorf("RedactStep cut the text: ends %q", tail(fmt.Sprint(got), 14))
	}
	build := NewRecorder(&captureSink{}, func() string { return "n1" }, (&countingLookup{}).lookup).Build
	rec := build(Entry{Device: "d1", Kind: KindStep, Name: "inputText", Args: step})
	if got := rec.ArgsRedacted["text"]; got != strings.Repeat("a", 4096)+"…(+904 chars)" {
		t.Errorf("step record text ends %q", tail(fmt.Sprint(got), 14))
	}
	// Text a caller sends that looks cut is cut like any other: a false
	// note, and one whose count runs past the cap, by command and by step.
	long := strings.Repeat("e", 4096) + "…(+1" + strings.Repeat("9", 20000) + " chars)"
	looksCut := []struct{ in, want string }{
		{strings.Repeat("c", 4096) + "…(+x chars)", strings.Repeat("c", 4096) + "…(+11 chars)"},
		{strings.Repeat("d", 4096) + "…(+5 chars)", strings.Repeat("d", 4096) + "…(+11 chars)"},
		{long, strings.Repeat("e", 4096) + "…(+20011 chars)"},
	}
	for _, c := range looksCut {
		if got := RedactArgs(map[string]any{"s": c.in})["s"]; got != c.want {
			t.Errorf("RedactArgs of text that looks cut: %d characters ending %q", len([]rune(fmt.Sprint(got))), tail(fmt.Sprint(got), 16))
		}
		text := strings.ReplaceAll(c.in, `"`, `\"`)
		rec := build(Entry{Device: "d1", Kind: KindStep, Name: "inputText", Args: RedactStep(mustParse(t, `inputText: "`+text+`"`))})
		if got := rec.ArgsRedacted["text"]; got != c.want {
			t.Errorf("step record of text that looks cut: %d characters ending %q", len([]rune(fmt.Sprint(got))), tail(fmt.Sprint(got), 16))
		}
	}
}

// Arguments over MaxArgsBytes as JSON, once each string is cut, are kept
// only as their size, so one record fits a link message; at the bound they
// are kept whole (2.harness-review.3).
func TestRedactArgsTotalCap(t *testing.T) {
	vars := map[string]any{}
	for i := 0; i < 40; i++ {
		vars[fmt.Sprintf("V%02d", i)] = strings.Repeat("x", 5000)
	}
	got := RedactArgs(map[string]any{"vars": vars})
	n, ok := got["truncated"].(int)
	if len(got) != 1 || !ok || n <= MaxArgsBytes || n > 40*(MaxStringChars+40)+100 {
		t.Fatalf("40 long vars: %v", got)
	}
	if again := RedactArgs(got); !reflect.DeepEqual(again, got) {
		t.Errorf("redacting a truncated record again: %v", again)
	}
	build := NewRecorder(&captureSink{}, func() string { return "n1" }, (&countingLookup{}).lookup).Build
	rec := build(Entry{Device: "d1", Kind: KindCommand, Name: "vars", Args: map[string]any{"vars": vars}})
	if !reflect.DeepEqual(rec.ArgsRedacted, got) {
		t.Errorf("record args: %v", rec.ArgsRedacted)
	}
	// Exactly at the bound, kept whole; one byte over, its size.
	at := map[string]any{}
	for {
		data, _ := json.Marshal(at)
		if len(data) >= MaxArgsBytes-2000 {
			break
		}
		at[fmt.Sprintf("k%03d", len(at))] = strings.Repeat("y", 1000)
	}
	data, _ := json.Marshal(at)
	pad := MaxArgsBytes - len(data) - len(`,"zz":""`)
	at["zz"] = strings.Repeat("z", pad)
	if data, _ = json.Marshal(at); len(data) != MaxArgsBytes {
		t.Fatalf("fixture is %d bytes", len(data))
	}
	if got := RedactArgs(at); !reflect.DeepEqual(got, at) {
		t.Errorf("args of exactly MaxArgsBytes were not kept whole")
	}
	at["zz"] = strings.Repeat("z", pad+1)
	if got := RedactArgs(at); got["truncated"] != MaxArgsBytes+1 {
		t.Errorf("args one byte over: %v", got["truncated"])
	}
}

// tail is the last n characters of s.
func tail(s string, n int) string {
	r := []rune(s)
	if len(r) <= n {
		return s
	}
	return string(r[len(r)-n:])
}

func TestRedactCapError(t *testing.T) {
	cases := []struct {
		name string
		in   string
		want string
	}{
		{"a short error is kept", "boom", "boom"},
		{"an error of 1000 characters is kept", strings.Repeat("e", 1000), strings.Repeat("e", 1000)},
		{"an error of 1500 characters is cut at 1000", strings.Repeat("e", 1500), strings.Repeat("e", 1000)},
		{"multibyte errors are cut at 1000 characters", strings.Repeat("ß", 1001), strings.Repeat("ß", 1000)},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			if got := CapError(c.in); got != c.want {
				t.Errorf("CapError: got %d characters, want %d", len([]rune(got)), len([]rune(c.want)))
			}
			t.Logf("input %d characters; recorded %d", len([]rune(c.in)), len([]rune(CapError(c.in))))
		})
	}
}

// stepExamples is a minimal example of every step type the flow package
// parses.
var stepExamples = map[flow.StepType]string{
	flow.StepTapOn:                  "tapOn: Login",
	flow.StepDoubleTapOn:            "doubleTapOn: {id: btn}",
	flow.StepLongPressOn:            "longPressOn: {text: Hold, duration: 900}",
	flow.StepTapOnPoint:             `tapOnPoint: {point: "50%, 50%"}`,
	flow.StepDragAndDrop:            "dragAndDrop: {from: {id: a}, to: {id: b}}",
	flow.StepSwipe:                  "swipe: {direction: UP}",
	flow.StepScroll:                 "scroll",
	flow.StepScrollUntilVisible:     "scrollUntilVisible: {element: {text: Footer}, direction: DOWN}",
	flow.StepBack:                   "back",
	flow.StepHideKeyboard:           "hideKeyboard",
	flow.StepOpenNotifications:      "openNotifications",
	flow.StepAcceptAlert:            "acceptAlert",
	flow.StepDismissAlert:           "dismissAlert",
	flow.StepInputText:              "inputText: hunter2",
	flow.StepInputRandom:            "inputRandom: {type: EMAIL, length: 8}",
	flow.StepInputRandomEmail:       "inputRandomEmail",
	flow.StepInputRandomNumber:      "inputRandomNumber",
	flow.StepInputRandomPersonName:  "inputRandomPersonName",
	flow.StepInputRandomText:        "inputRandomText",
	flow.StepEraseText:              "eraseText: 4",
	flow.StepCopyTextFrom:           "copyTextFrom: {id: field}",
	flow.StepPasteText:              "pasteText",
	flow.StepSetClipboard:           "setClipboard: hello",
	flow.StepAssertVisible:          "assertVisible: {id: y}",
	flow.StepAssertNotVisible:       "assertNotVisible: Error",
	flow.StepAssertTrue:             "assertTrue: ${a == 1}",
	flow.StepAssertCondition:        "assertCondition: {visible: {text: Ok}}",
	flow.StepAssertNoDefectsWithAI:  "assertNoDefectsWithAI: {budgetUsd: 0.5}",
	flow.StepAssertWithAI:           "assertWithAI: ok?",
	flow.StepExtractTextWithAI:      "extractTextWithAI: {query: total, variable: TOTAL}",
	flow.StepWaitUntil:              "extendedWaitUntil: {visible: {text: Done}, timeout: 5000}",
	flow.StepLaunchApp:              "launchApp: {appId: com.example.app, arguments: {mode: test}}",
	flow.StepStopApp:                "stopApp: com.example.app",
	flow.StepKillApp:                "killApp: com.example.app",
	flow.StepClearState:             "clearState: com.example.app",
	flow.StepClearKeychain:          "clearKeychain",
	flow.StepSetPermissions:         "setPermissions: {appId: com.example.app, permissions: {camera: allow}}",
	flow.StepSetLocation:            `setLocation: {latitude: "52.37", longitude: "4.89"}`,
	flow.StepSetOrientation:         "setOrientation: LANDSCAPE_LEFT",
	flow.StepSetAirplaneMode:        "setAirplaneMode: {enabled: true}",
	flow.StepToggleAirplaneMode:     "toggleAirplaneMode",
	flow.StepSetDarkMode:            "setDarkMode: {enabled: true}",
	flow.StepToggleDarkMode:         "toggleDarkMode",
	flow.StepAssertDarkMode:         "assertDarkMode",
	flow.StepAssertLightMode:        "assertLightMode",
	flow.StepTravel:                 `travel: {points: ["52.37, 4.89", "52.38, 4.90"], speed: 10}`,
	flow.StepOpenLink:               "openLink: https://example.com",
	flow.StepOpenBrowser:            "openBrowser: https://example.com",
	flow.StepRepeat:                 "repeat: {times: 2, commands: [tapOn: A]}",
	flow.StepRetry:                  "retry: {maxRetries: 2, commands: [tapOn: A]}",
	flow.StepRunFlow:                "runFlow: {file: a.yaml, env: {API_TOKEN: s, API_HOST: h}}",
	flow.StepRunScript:              "runScript: {file: s.js, env: {API_HOST: h, API_TOKEN: tok-run-1}}",
	flow.StepRunShell:               "runShell: {command: echo hi}",
	flow.StepEvalScript:             "evalScript: ${output.x = 1}",
	flow.StepEvalBrowserScript:      "evalBrowserScript: {script: 1+1, output: R}",
	flow.StepRunBrowserScript:       "runBrowserScript: {file: s.js}",
	flow.StepEvalWebViewScript:      "evalWebViewScript: {script: 1+1, output: R}",
	flow.StepRunWebViewScript:       "runWebViewScript: {file: s.js}",
	flow.StepGetConsoleLogs:         "getConsoleLogs: {output: LOGS}",
	flow.StepClearConsoleLogs:       "clearConsoleLogs",
	flow.StepAssertNoJSErrors:       "assertNoJSErrors",
	flow.StepSetCookies:             "setCookies: {cookies: [{name: sid, value: abc, domain: example.com}]}",
	flow.StepGetCookies:             "getCookies: {output: C}",
	flow.StepSaveAuthState:          "saveAuthState: state.json",
	flow.StepLoadAuthState:          "loadAuthState: state.json",
	flow.StepUploadFile:             "uploadFile: {id: file, path: a.png}",
	flow.StepWaitForDownload:        "waitForDownload: {saveTo: out}",
	flow.StepGrantPermissions:       "grantPermissions: {permissions: [camera]}",
	flow.StepResetPermissions:       "resetPermissions",
	flow.StepOpenTab:                "openTab: {url: https://example.com, tabLabel: second}",
	flow.StepSwitchTab:              "switchTab: {tabLabel: second}",
	flow.StepCloseTab:               "closeTab",
	flow.StepMockNetwork:            `mockNetwork: {url: "*/api", response: {status: 200, body: "{}"}}`,
	flow.StepBlockNetwork:           `blockNetwork: {patterns: ["*.png"]}`,
	flow.StepSetNetworkConditions:   "setNetworkConditions: {latency: 100}",
	flow.StepWaitForRequest:         `waitForRequest: {url: "*/api"}`,
	flow.StepClearNetworkMocks:      "clearNetworkMocks",
	flow.StepTakeScreenshot:         "takeScreenshot: shot",
	flow.StepAssertScreenshot:       "assertScreenshot: {path: base.png}",
	flow.StepStartRecording:         "startRecording: rec",
	flow.StepStopRecording:          "stopRecording: rec",
	flow.StepAddMedia:               "addMedia: [a.png]",
	flow.StepRemoveMedia:            "removeMedia",
	flow.StepPressKey:               "pressKey: Enter",
	flow.StepWaitForAnimationToEnd:  "waitForAnimationToEnd",
	flow.StepDefineVariables:        "defineVariables: {API_HOST: h, API_TOKEN: tok-def-1}",
	flow.StepSetTrafficShape:        "setTrafficShape: {mbit: 5, latencyMs: 100}",
	flow.StepResetTrafficShape:      "resetTrafficShape",
	flow.StepSetStatusBar:           `setStatusBar: {mode: demo, time: "9:41", battery: 100}`,
	flow.StepKeyboardVisible:        "keyboardVisible",
	flow.StepStartSampler:           "startSampler: {kind: cpu}",
	flow.StepStopSampler:            "stopSampler: {kind: cpu}",
	flow.StepSetDisplayDensity:      "setDisplayDensity: 420",
	flow.StepResetDisplayDensity:    "resetDisplayDensity",
	flow.StepSetTextSize:            "setTextSize: accessibilityLarge",
	flow.StepResetTextSize:          "resetTextSize",
	flow.StepSetDeviceEmulation:     "setDeviceEmulation: {timezone: Asia/Tokyo, locale: en-GB, appId: com.example.app, mediaFeatures: {prefers-contrast: more}, media: print, touch: {enabled: true, maxTouchPoints: 5}, safeAreaInsets: {top: 59, bottom: 34, left: 1, right: 2}}",
	flow.StepSetViewport:            "setViewport: {width: 1440, height: 900, deviceScaleFactor: 2, mobile: true}",
	flow.StepResetDeviceEmulation:   "resetDeviceEmulation: {keys: [timezone, prefers-contrast]}",
	flow.StepGetDeviceEmulation:     "getDeviceEmulation",
	flow.StepPointerDown:            `pointerDown: {point: "100, 100", pointerType: mouse}`,
	flow.StepPointerMove:            `pointerMove: {point: "200, 140", steps: 5}`,
	flow.StepPointerUp:              `pointerUp: {point: "200, 140"}`,
	flow.StepKeyDown:                "keyDown: shift",
	flow.StepKeyUp:                  "keyUp: shift",
	flow.StepJavascriptDialog:       "javascriptDialog: {type: confirm, output: DIALOG}",
	flow.StepAnswerJavascriptDialog: "answerJavascriptDialog: {accept: true, promptText: later}",
	flow.StepGetNetworkLog:          `getNetworkLog: {since: 4, url: "*/api", types: [response], output: LOG}`,
	flow.StepClearNetworkLog:        "clearNetworkLog",
	flow.StepWaitForResponse:        `waitForResponse: {since: 4, url: "*/api", method: POST, outcome: any, body: true, output: RES}`,
	flow.StepHoldNetwork:            `holdNetwork: {name: save, url: "*/api", method: POST, count: all, holdTimeoutMs: 5000}`,
	flow.StepWaitForHeldRequest:     `waitForHeldRequest: {name: save, index: 1, output: HELD}`,
	flow.StepReleaseNetwork:         `releaseNetwork: {name: save, action: fulfill, count: 1, response: {status: 503, headers: {X-Key: "1"}, body: "{}"}}`,
	flow.StepWaitForNetworkIdle:     `waitForNetworkIdle: {idleMs: 100, maxInflight: 1, ignore: ["*/poll"], output: IDLE}`,
	flow.StepAddInitScript:          "addInitScript: {name: mic, file: fakeMic.js, allFrames: true}",
	flow.StepRemoveInitScript:       "removeInitScript: mic",
	flow.StepSwitchFrame:            "switchFrame: {selector: {css: iframe}, index: 1, timeout: 5000}",
	flow.StepHoverOn:                "hoverOn: {id: menu}",
	flow.StepHoldOn:                 "holdOn: {id: btn, duration: 500}",
	flow.StepDragPath:               `dragPath: {points: ["10%,10%", "50%,50%"]}`,
	flow.StepMoveMouse:              `moveMouse: {point: "100,200"}`,
	flow.StepClickOn:                `clickOn: {point: "100,200"}`,
	flow.StepScrollAt:               `scrollAt: {point: "100,200", y: 3}`,
}

// yamlNames collects the key names a flow file can use in t and the Go
// field names that differ from them, following inline, nested, pointer,
// slice and map types.
func yamlNames(t reflect.Type, names, goNames map[string]bool, seen map[reflect.Type]bool) {
	for t.Kind() == reflect.Pointer || t.Kind() == reflect.Slice || t.Kind() == reflect.Array || t.Kind() == reflect.Map {
		t = t.Elem()
	}
	if t.Kind() != reflect.Struct || seen[t] {
		return
	}
	seen[t] = true
	for i := 0; i < t.NumField(); i++ {
		f := t.Field(i)
		if !f.IsExported() {
			continue
		}
		name, inline, skip := yamlName(f)
		if !skip && !inline {
			names[name] = true
		}
		if name != f.Name {
			goNames[f.Name] = true
		}
		yamlNames(f.Type, names, goNames, seen)
	}
}

// checkShape fails when args hold a Go field name or a zero value at any
// depth, or a top-level key that is no yaml name of the step.
func checkShape(t *testing.T, path string, v any, names, goNames map[string]bool, top bool) {
	t.Helper()
	switch x := v.(type) {
	case map[string]any:
		for k, e := range x {
			if goNames[k] {
				t.Errorf("%s: Go field name %q in args", path, k)
			}
			if top && !names[k] {
				t.Errorf("%s: key %q is no yaml name of the step", path, k)
			}
			if k != "" && unicode.IsUpper(rune(k[0])) && top {
				t.Errorf("%s: key %q starts upper case", path, k)
			}
			checkShape(t, path+"."+k, e, names, goNames, false)
		}
		if len(x) == 0 && !top {
			t.Errorf("%s: empty object", path)
		}
	case []any:
		if len(x) == 0 {
			t.Errorf("%s: empty list", path)
		}
		for i, e := range x {
			checkShape(t, path+"["+string(rune('0'+i))+"]", e, names, goNames, false)
		}
	default:
		if isZero(v) {
			t.Errorf("%s: zero value %#v", path, v)
		}
	}
}

func TestRedactStepEveryStepType(t *testing.T) {
	listed := map[flow.StepType]bool{}
	for _, st := range flow.StepTypes() {
		listed[st] = true
	}
	for st := range stepExamples {
		if !listed[st] {
			t.Errorf("example for %s, which flow.StepTypes does not list", st)
		}
	}
	for _, st := range flow.StepTypes() {
		t.Run(string(st), func(t *testing.T) {
			y, ok := stepExamples[st]
			if !ok {
				t.Fatalf("no example for step type %s", st)
			}
			step := mustParse(t, y)
			args := RedactStep(step)
			got := jsonOf(t, args)
			t.Logf("step %s", y)
			t.Logf("recorded %s", got)
			names, goNames := map[string]bool{}, map[string]bool{}
			yamlNames(reflect.TypeOf(step), names, goNames, map[reflect.Type]bool{})
			checkShape(t, string(st), args, names, goNames, true)
			for _, bad := range []string{"Text", "StepType", "BaseStep", "Selector", "StepLabel", "TimeoutMs"} {
				if strings.Contains(got, `"`+bad+`"`) {
					t.Errorf("Go name %s in %s", bad, got)
				}
			}
			for _, secret := range []string{"tok-run-1", "tok-def-1"} {
				if strings.Contains(got, secret) {
					t.Errorf("secret %q in %s", secret, got)
				}
			}
		})
	}
}

func TestRedactStepShapes(t *testing.T) {
	cases := []struct {
		name string
		step string
		want string
	}{
		{"inputText keeps its text", "inputText: hunter2", `{"text":"hunter2"}`},
		{"inputText keeps a PASSWORD reference as written", "inputText: ${PASSWORD}", `{"text":"${PASSWORD}"}`},
		{"inputText keeps an API_TOKEN reference as written", "inputText: ${API_TOKEN}", `{"text":"${API_TOKEN}"}`},
		{"tapOn a text", "tapOn: Login", `{"text":"Login"}`},
		{"tapOn an id keeps a written false", "tapOn: {id: x, optional: true, waitUntilVisible: false}", `{"id":"x","optional":true,"waitUntilVisible":false}`},
		{"assertVisible an id", "assertVisible: {id: y}", `{"id":"y"}`},
		{"assertWithAI an assertion", "assertWithAI: ok?", `{"assertion":"ok?"}`},
		{"repeat keeps its times and not its commands", "repeat: {times: 2, commands: [tapOn: A]}", `{"times":"2"}`},
		{"runFlow env reduces the secret entry", "runFlow: {file: a.yaml, env: {API_TOKEN: s, API_HOST: h}}", `{"env":{"API_HOST":"h","API_TOKEN":{"redacted":1}},"file":"a.yaml"}`},
		{"runFlow nested env reduces DB_PASSWORD", "runFlow: {file: b.yaml, env: {DB_PASSWORD: db-pass-1}}", `{"env":{"DB_PASSWORD":{"redacted":9}},"file":"b.yaml"}`},
		{"runFlow inline commands are left out", "runFlow: {when: {visible: Login}, commands: [tapOn: A]}", `{"when":{"visible":{"text":"Login"}}}`},
		{"runScript env follows the name rule", "runScript: {file: s.js, env: {API_HOST: staging.example, E1_PASSWORD: e1-pass}}", `{"env":{"API_HOST":"staging.example","E1_PASSWORD":{"redacted":7}},"file":"s.js"}`},
		{"evalScript keeps its body", "evalScript: ${output.total = 1 + 2}", `{"script":"${output.total = 1 + 2}"}`},
		{"inputRandomText as written", "inputRandomText", `{"type":"TEXT"}`},
		{"base step fields use their yaml names", "tapOn: {text: Next, label: Go on, timeout: 3000, platform: ios}", `{"label":"Go on","platform":"ios","text":"Next","timeout":3000}`},
		{"back is empty", "back", `{}`},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			got := jsonOf(t, RedactStep(mustParse(t, c.step)))
			t.Logf("step %s", c.step)
			t.Logf("recorded %s", got)
			if got != c.want {
				t.Errorf("RedactStep(%s) = %s, want %s", c.step, got, c.want)
			}
			for _, secret := range []string{"db-pass-1", "e1-pass"} {
				if strings.Contains(got, secret) {
					t.Errorf("secret %q in %s", secret, got)
				}
			}
		})
	}
}

func TestRedactStepIsASnapshot(t *testing.T) {
	step := mustParse(t, "runFlow: {file: a.yaml, env: {API_HOST: h}}").(*flow.RunFlowStep)
	args := RedactStep(step)
	step.Env["API_HOST"] = "expanded.example"
	step.File = "b.yaml"
	got := jsonOf(t, args)
	t.Logf("recorded before the step changed %s", got)
	if got != `{"env":{"API_HOST":"h"},"file":"a.yaml"}` {
		t.Errorf("record changed with the step: %s", got)
	}
}

func TestRedactStepUntaggedField(t *testing.T) {
	step := &flow.UnsupportedStep{Reason: "unknown step type"}
	got := jsonOf(t, RedactStep(step))
	t.Logf("recorded %s", got)
	if got != `{"reason":"unknown step type"}` {
		t.Errorf("RedactStep(unsupported) = %s", got)
	}
}

type oddInner struct {
	Deep string `yaml:"deep"`
}

// oddStep holds every kind of field the walk handles.
type oddStep struct {
	flow.BaseStep `yaml:",inline"`
	Inner         *oddInner      `yaml:",inline"`
	Missing       *oddInner      `yaml:",inline"`
	Scalar        string         `yaml:",inline"`
	U             uint16         `yaml:"u"`
	Bytes         []byte         `yaml:"bytes"`
	Arr           [2]int         `yaml:"arr"`
	Any           any            `yaml:"any"`
	NilAny        any            `yaml:"nilAny"`
	NilPtrAny     any            `yaml:"nilPtrAny"`
	F32           float32        `yaml:"f32"`
	Hidden        string         `yaml:"-"`
	hidden        string         //nolint:unused
	ZeroPtr       *int           `yaml:"zeroPtr"`
	PtrSel        *flow.Selector `yaml:"ptrSel"`
	EmptySel      *flow.Selector `yaml:"emptySel"`
	IntMap        map[int]string `yaml:"intMap"`
	Ptrs          []*int         `yaml:"ptrs"`
	Complex       complex64      `yaml:"complex"`
	Children      []flow.Step    `yaml:"commands"`
	Else          *flow.Step     `yaml:"else"`
	APIToken      string         `yaml:"apiToken"`
	Dup           string         `yaml:"deep"`
}

type mapStep map[string]any

func (mapStep) Type() flow.StepType  { return "mapStep" }
func (mapStep) IsOptional() bool     { return false }
func (mapStep) Label() string        { return "" }
func (mapStep) Describe() string     { return "mapStep" }
func (mapStep) PlatformGate() string { return "" }

func TestRedactStepWalk(t *testing.T) {
	zero := 0
	var nilInt *int
	child := flow.Step(&flow.BackStep{})
	step := &oddStep{
		Inner:     &oddInner{Deep: "inner"},
		Scalar:    "ignored",
		U:         7,
		Bytes:     []byte("raw"),
		Arr:       [2]int{1, 0},
		Any:       map[string]any{"k": "v"},
		NilPtrAny: nilInt,
		F32:       1.5,
		Hidden:    "hidden",
		hidden:    "hidden",
		ZeroPtr:   &zero,
		PtrSel:    &flow.Selector{ID: "sel", Enabled: new(bool)},
		EmptySel:  &flow.Selector{},
		IntMap:    map[int]string{2: "b", 1: "a"},
		Ptrs:      []*int{&zero, nil},
		Complex:   complex(1, 2),
		Children:  []flow.Step{child},
		Else:      &child,
		APIToken:  "tok-odd-1",
		Dup:       "later",
	}
	got := jsonOf(t, RedactStep(step))
	t.Logf("recorded %s", got)
	want := `{"any":{"k":"v"},"apiToken":{"redacted":9},"arr":[1,0],"bytes":"raw","complex":"(1+2i)","deep":"inner","f32":1.5,"intMap":{"1":"a","2":"b"},"ptrSel":{"enabled":false,"id":"sel"},"ptrs":[0,null],"u":7,"zeroPtr":0}`
	if got != want {
		t.Errorf("RedactStep(odd) =\n%s\nwant\n%s", got, want)
	}
}

func TestRedactStepNilAndNonStruct(t *testing.T) {
	var typedNil *flow.TapOnStep
	cases := []struct {
		name string
		step flow.Step
		want string
	}{
		{"a nil step is empty", nil, `{}`},
		{"a typed nil step is empty", typedNil, `{}`},
		{"a map step keeps its keys and the name rule", mapStep{"text": "hi", "password": "pw-map"}, `{"password":{"redacted":6},"text":"hi"}`},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			got := jsonOf(t, RedactStep(c.step))
			t.Logf("recorded %s", got)
			if got != c.want {
				t.Errorf("RedactStep = %s, want %s", got, c.want)
			}
		})
	}
}

func TestRedactStepExamplesCoverEveryType(t *testing.T) {
	var missing []string
	for _, st := range flow.StepTypes() {
		if _, ok := stepExamples[st]; !ok {
			missing = append(missing, string(st))
		}
	}
	sort.Strings(missing)
	if len(missing) > 0 {
		t.Fatalf("step types without an example: %v", missing)
	}
	t.Logf("%d step types, each with an example", len(flow.StepTypes()))
}

// Secrets keep only secret-named, non-empty values and take each out of
// text whole, the longest first; a nil *Secrets changes nothing.
func TestSecretsScrub(t *testing.T) {
	var none *Secrets
	none.AddVars(map[string]string{"API_TOKEN": "x"})
	if got := none.Scrub("x y"); got != "x y" {
		t.Fatalf("nil Secrets scrubbed: %q", got)
	}
	s := &Secrets{}
	if got := s.Scrub("tok-1"); got != "tok-1" {
		t.Fatalf("empty Secrets scrubbed: %q", got)
	}
	s.AddVars(map[string]string{"API_TOKEN": "tok-1", "DB_PASSWORD": "tok-1-long", "API_HOST": "host.example", "PIN": "", "pin": "4321"})
	got := s.Scrub("Element not found: tok-1-long, tok-1 at host.example, pin 4321")
	want := "Element not found: [redacted], [redacted] at host.example, pin [redacted]"
	if got != want {
		t.Fatalf("Scrub = %q, want %q", got, want)
	}
	if s.Scrub("") != "" {
		t.Fatal("empty text changed")
	}
}

// A record built with an Origin's Secrets has their values out of its
// error text, before the cut.
func TestRecorderScrubsErrorText(t *testing.T) {
	r := NewRecorder(Nop, nil, nil)
	sec := &Secrets{}
	sec.AddVars(map[string]string{"MY_SECRET": "s-value"})
	rec := r.Build(Entry{Origin: Origin{Secrets: sec}, Kind: KindStep, Name: "tapOn", Result: ResultFailed,
		Error: "Element not found: s-value"})
	if rec.Error != "Element not found: [redacted]" {
		t.Fatalf("error %q", rec.Error)
	}
}
