package hub

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/aicheck"
	"github.com/devicelab-dev/maestro-runner/pkg/aicheck/aichecktest"
	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
)

const (
	hubOwnJevKey  = "jev-FAKE-HUB-A-KEY"
	clientJevKey  = "jev-FAKE-CLIENT-KEY"
	clientAnthKey = "sk-ant-FAKE-CLIENT-KEY"
)

// An AI check on a peer's device is answered by the hub that owns it,
// with its own keys; the keys the client sent to the other hub are never
// forwarded.
func TestMesh_AICheckRunsOnTheOwnerWithItsKeys(t *testing.T) {
	for _, ownKeys := range []bool{true, false} {
		setupHome(t)
		fake := aichecktest.New(t, map[string]aichecktest.Answer{aicheck.ModelJev: {Noul: aichecktest.Noul(0.9)}})
		prevJ, prevA := daemon.AIJevURL, daemon.AIAnthropicURL
		daemon.AIJevURL, daemon.AIAnthropicURL = fake.JevURL(), fake.AnthropicURL()
		t.Cleanup(func() { daemon.AIJevURL, daemon.AIAnthropicURL = prevJ, prevA })

		dir := t.TempDir()
		cfg := map[string]any{"hubDevices": []any{map[string]any{"id": "a1"}}}
		if ownKeys {
			if err := os.WriteFile(filepath.Join(dir, "jev.key"), []byte(hubOwnJevKey), 0o600); err != nil {
				t.Fatal(err)
			}
			cfg["ai"] = map[string]any{"jevKeyFile": "jev.key"}
		}
		data, _ := json.Marshal(cfg)
		aConfig := filepath.Join(dir, "config.json")
		if err := os.WriteFile(aConfig, data, 0o600); err != nil {
			t.Fatal(err)
		}
		a := startHub(t, "hub-a", testDevices("a"), withDeviceConfig(aConfig))
		b := startHub(t, "hub-b", testDevices("b"), withPeers(a.addr), withDeviceConfig(filepath.Join(dir, "none.json")))
		waitLinked(t, a, "hub-b")
		waitLinked(t, b, "hub-a")

		var mu sync.Mutex
		var bodies []string
		a.setHook(func(w http.ResponseWriter, r *http.Request) bool {
			if r.Method == http.MethodPost && r.Body != nil {
				body, _ := io.ReadAll(r.Body)
				r.Body = io.NopCloser(bytes.NewReader(body))
				mu.Lock()
				bodies = append(bodies, r.URL.Path+" "+string(body))
				mu.Unlock()
			}
			return false
		})

		c := b.client()
		ctx := context.Background()
		keys := &daemon.AttachAI{JevKey: clientJevKey, AnthropicKey: clientAnthKey}
		// Through a lease that attaches, then a plain attach.
		lr, err := c.AcquireLease(ctx, daemon.LeaseRequest{Device: "a1@hub-a", Holder: "tester", Attach: &daemon.AttachConfig{Platform: "mock", AI: keys}})
		if err != nil {
			t.Fatal(err)
		}
		c.SetLease("a1@hub-a", lr.Lease.ID)
		if _, err := c.Attach(ctx, "a1@hub-a", daemon.AttachConfig{Platform: "mock", AI: keys}); err != nil {
			t.Fatal(err)
		}
		res, err := c.Command(ctx, "a1@hub-a", "assertWithAI", "A sign-in form is on screen", true)
		if err != nil {
			t.Fatal(err)
		}
		out, _ := json.Marshal(res)
		var r aicheck.Result
		raw, _ := json.Marshal(res.Data)
		_ = json.Unmarshal(raw, &r)
		reqs := fake.Requests()
		if ownKeys {
			if r.Verdict != aicheck.Pass || len(reqs) != 1 || reqs[0].Header.Get("Authorization") != "Bearer "+hubOwnJevKey {
				t.Fatalf("own keys: %+v %d", r, len(reqs))
			}
		} else if r.Verdict != aicheck.Unsure || len(reqs) != 0 || r.Escalations[0].Reason != aicheck.ReasonNoKey {
			// hub-a has no keys of its own, and the client's stayed on hub-b.
			t.Fatalf("no keys: %+v %d", r, len(reqs))
		}
		mu.Lock()
		seen := strings.Join(bodies, "\n")
		mu.Unlock()
		if !strings.Contains(seen, "/attach") || !strings.Contains(seen, "/v1/leases") {
			t.Fatalf("owner saw: %s", seen)
		}
		for _, s := range []string{seen, string(out)} {
			if strings.Contains(s, clientJevKey) || strings.Contains(s, clientAnthKey) || strings.Contains(s, hubOwnJevKey) || strings.Contains(s, `"ai"`) {
				t.Fatalf("key forwarded or echoed: %s", s)
			}
		}
	}
}

func TestDropAIKeys(t *testing.T) {
	const raw = `"<b>&\u003c\/\n` + "\u2028" + `"`
	for _, tc := range []struct{ in, lease, reserve string }{
		{`{"platform":"mock","ai":{"jevKey":"k"}}`, `{"platform":"mock"}`, `{"ai":null,"platform":"mock"}`},
		{`{"device":"a1","attach":{"ai":{"jevKey":"k"}}}`, `{"attach":{},"device":"a1"}`, `{"attach":{},"device":"a1"}`},
		// A decoder takes a key in any case, spelling and number.
		{`{"AI":1,"\u0061i":2,"ai":3,"b":4}`, `{"b":4}`, `{"AI":null,"ai":null,"b":4}`},
		{`{"attach":{"Ai":1,"b":2},"attach":{"b":3}}`, `{"attach":{"b":3}}`, `{"attach":{"b":3}}`},
		{`{"x":[` + raw + `], "n": 1.50}`, `{"n":1.50,"x":[` + raw + `]}`, `{"n":1.50,"x":[` + raw + `]}`},
		{`{"attach":null}`, `{"attach":null}`, `{"attach":null}`},
		{`null`, `null`, `null`},
		{" ", " ", " "},
	} {
		for reserve, want := range map[bool]string{false: tc.lease, true: tc.reserve} {
			if got, e := dropAIKeys([]byte(tc.in), reserve); e != nil || string(got) != want {
				t.Errorf("%s: %s, %v; want %s", tc.in, got, e, want)
			}
		}
	}
	for _, in := range []string{`{"ai":"SECRET"} x`, `["SECRET"]`, `"SECRET"`, `{"attach":"SECRET"}`, `{"attach":[{"ai":"SECRET"}]}`} {
		if got, e := dropAIKeys([]byte(in), false); got != nil || e == nil || e.Code != daemon.CodeUsage || strings.Contains(e.Message, "SECRET") {
			t.Errorf("%s: %s, %v", in, got, e)
		}
	}
}

func TestCarriesAttach(t *testing.T) {
	for target, want := range map[string]bool{
		"/v1/devices/a1@hub-a/attach":      true,
		"/v1/devices/a1@hub-a/attach/":     true,
		"/v1/devices/a1@hub-a/attach/.":    true,
		"/v1/devices/a1@hub-a//attach":     true,
		"/v1/devices/a1%40hub-a/%61ttach":  true,
		"/v1/devices/a1@hub-a/attach%2F":   true,
		"/v1/leases":                       true,
		"/v1/reservations":                 true,
		"/v1/devices/a1@hub-a/detach":      false,
		"/v1/devices/a1@hub-a/steps":       false,
		"/v1/devices/a1@hub-a/apps":        false,
		"/v1/leases/l1@hub-a/renew":        false,
		"/v1/devices/a1@hub-a/attach/more": false,
	} {
		if got := carriesAttach(httptest.NewRequest(http.MethodPost, target, nil)); got != want {
			t.Errorf("POST %s: %v", target, got)
		}
	}
	if carriesAttach(httptest.NewRequest(http.MethodPut, "/v1/devices/a1@hub-a/attach", nil)) {
		t.Error("a PUT is no attach")
	}
}

// 1.harness-review.1: a body too large for a link's frame loses its keys
// too, whatever its framing and its path's spelling, and its scripts arrive
// byte for byte.
func TestMesh_LargeAttachLosesItsAIKeys(t *testing.T) {
	// The shipped ping interval: the harness's 100 ms takes a link that
	// carries a frame of 1 MiB, under the race detector, for dead.
	pings := func(c *Config, _ *daemon.Config) { c.PingEvery = 10 * time.Second }
	setupHome(t)
	a := startHub(t, "hub-a", testDevices("a"), pings)
	b := startHub(t, "hub-b", testDevices("b"), withPeers(a.addr), pings)
	waitLinked(t, a, "hub-b")
	waitLinked(t, b, "hub-a")
	var mu sync.Mutex
	var bodies [][]byte
	a.setHook(func(w http.ResponseWriter, r *http.Request) bool {
		if r.Method != http.MethodPost {
			return false
		}
		body, err := io.ReadAll(r.Body)
		if err != nil {
			t.Errorf("%s: %v", r.URL.Path, err)
		}
		mu.Lock()
		bodies = append(bodies, body)
		mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"ok":true}`)
		return true
	})
	received := func() [][]byte {
		mu.Lock()
		defer mu.Unlock()
		got := bodies
		bodies = nil
		return got
	}
	ai := `"ai":{"anthropicKey":"` + clientAnthKey + `","jevKey":"` + clientJevKey + `"}`
	script := func(size int) string {
		const piece = `<a href=\"x\">&\n\u003c` + "\u2028é"
		return `{"initScripts":[{"name":"n","source":"` + strings.Repeat(piece, size/len(piece)+1) + `"}]}`
	}
	send := func(path, body string, chunked bool) (int, []byte) {
		t.Helper()
		var rd io.Reader = strings.NewReader(body)
		if chunked {
			rd = io.MultiReader(rd) // hides the length
		}
		req, err := http.NewRequest(http.MethodPost, "http://"+b.addr+path, rd)
		if err != nil {
			t.Fatal(err)
		}
		if chunked != (req.ContentLength == 0) {
			t.Fatalf("chunked %v with length %d", chunked, req.ContentLength)
		}
		req.Header.Set("Authorization", "Bearer "+testToken)
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		data, _ := io.ReadAll(res.Body)
		return res.StatusCode, data
	}
	paths := []string{"/v1/devices/a1@hub-a/attach", "/v1/devices/a1/attach", "/v1/devices/a1@hub-a/attach/", "/v1/devices/a1%40hub-a/%61ttach"}
	for size, paths := range map[int][]string{1000: paths, maxInlineBody - 100: paths[:1], 2 << 20: paths, 24 << 20: paths[:1]} {
		extra := script(size)
		for _, path := range paths {
			for _, chunked := range []bool{false, true} {
				status, answer := send(path, `{`+ai+`,"extra":`+extra+`,"platform":"web"}`, chunked)
				got := received()
				if status != http.StatusOK || len(got) != 1 {
					t.Fatalf("%s, %d bytes, chunked %v: %d %.300s, %d requests", path, size, chunked, status, answer, len(got))
				}
				if bytes.Contains(got[0], []byte("FAKE-CLIENT-KEY")) {
					t.Errorf("%s, %d bytes, chunked %v: the owner has the client's keys", path, size, chunked)
				}
				if string(got[0]) != `{"extra":`+extra+`,"platform":"web"}` {
					t.Errorf("%s, %d bytes, chunked %v: the owner has another body (%d bytes)", path, size, chunked, len(got[0]))
				}
			}
		}
	}
	// A lease's, and a reservation's, which takes no attach.
	big := strings.Repeat("x", 2<<20)
	for _, path := range []string{"/v1/leases", "/v1/reservations"} {
		for _, target := range []string{`"device":"a1@hub-a"`, `"select":{"hub":"hub-a","platform":"mock"}`} {
			send(path, `{"attach":{`+ai+`,"env":{"BIG":"`+big+`"}},`+target+`}`, false)
			got := received()
			if len(got) == 0 {
				t.Fatalf("%s %s: nothing reached the owner", path, target)
			}
			for _, body := range got {
				if bytes.Contains(body, []byte("FAKE-CLIENT-KEY")) || !bytes.Contains(body, []byte(big)) {
					t.Errorf("%s %s: the owner has the keys, or not the rest (%d bytes)", path, target, len(body))
				}
			}
		}
	}
	// What cannot be checked goes nowhere.
	for name, tc := range map[string]struct{ body, want string }{
		"too large": {`{` + ai + `,"extra":` + script(maxBody) + `}`, "request body too large"},
		"cut short": {`{` + ai + `,"extra":` + strings.TrimSuffix(script(2<<20), "}"), "invalid JSON body"},
	} {
		for _, chunked := range []bool{false, true} {
			status, answer := send("/v1/devices/a1@hub-a/attach", tc.body, chunked)
			if status != http.StatusBadRequest || codeIn(answer) != daemon.CodeUsage || !strings.Contains(string(answer), tc.want) || strings.Contains(string(answer), "FAKE") {
				t.Errorf("%s: %d %.300s", name, status, answer)
			}
			if got := received(); len(got) != 0 {
				t.Errorf("%s: it reached the owner", name)
			}
		}
	}
}
