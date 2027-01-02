package cdp

// maestro-d: the interceptor (fetch.go) against a fake browser's connection.

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/flow"
	rodcdp "github.com/go-rod/rod/lib/cdp"
	"github.com/go-rod/rod/lib/proto"
)

// fetchRig is an interceptor on a fake browser. rod gets what go-rod would.
type fetchRig struct {
	t      *testing.T
	chrome *sessionChrome
	socket *cdpSocket
	client *recordingClient
	l      *networkLog
	i      *interceptor
	rod    chan *rodcdp.Event
}

func newFetchRig(t *testing.T, keep ...NetworkLogConfig) *fetchRig {
	t.Helper()
	g := &fetchRig{t: t, chrome: newSessionChrome(t), l: newNetworkLog(append(keep, NetworkLogConfig{})[0]), rod: make(chan *rodcdp.Event, 100)}
	c := newSocketClient(g.chrome)
	g.socket = c.socket
	g.client = newRecordingClient(c)
	g.i = startInterceptor(g.client, g.l)
	t.Cleanup(g.i.stop)
	go func() {
		for e := range g.client.Event() {
			g.rod <- e
		}
	}()
	return g
}

func (g *fetchRig) mock(session string, step *flow.MockNetworkStep) {
	g.t.Helper()
	if err := g.i.mock(context.Background(), session, strings.Replace(session, "s", "T", 1), &networkMock{pattern: step.URL, method: step.Method, answer: newCannedAnswer(step.Response)}); err != nil {
		g.t.Fatal(err)
	}
}

// pause tells of a paused GET of http://x/<path>, with network id n<id>.
func (g *fetchRig) pause(session, id, path string) {
	g.chrome.out <- fmt.Appendf(nil, `{"method":"Fetch.requestPaused","sessionId":%q,"params":{"requestId":%q,"networkId":%q,"request":{"url":%q,"method":"GET","headers":{"X-Key":"request-secret"}}}}`,
		session, id, "n"+id, "http://x/"+path)
}

// answers are the calls session got for the paused request id.
func (g *fetchRig) answers(session, id string) []string {
	g.chrome.mu.Lock()
	defer g.chrome.mu.Unlock()
	var out []string
	for _, c := range g.chrome.calls {
		var p struct {
			ID string `json:"requestId"`
		}
		if c.SessionID == session && strings.HasPrefix(c.Method, "Fetch.") && json.Unmarshal(c.Params, &p) == nil && p.ID == id {
			out = append(out, strings.TrimSuffix(strings.TrimPrefix(c.Method, "Fetch."), "Request"))
		}
	}
	return out
}

// wantAnswers waits for the calls for id, and wants those and no more.
func (g *fetchRig) wantAnswers(session, id string, want ...string) {
	g.t.Helper()
	eventually(g.t, "an answer to "+id, func() bool { return len(g.answers(session, id)) >= len(want) })
	wantNothingHeld(g.t, g.socket)
	if got := g.answers(session, id); !slices.Equal(got, want) {
		g.t.Errorf("request %s got %v, want %v", id, got, want)
	}
}

func (g *fetchRig) count(session, method string) int {
	n := 0
	for _, m := range g.chrome.methods(session) {
		if m == method {
			n++
		}
	}
	return n
}

// A block comes before a mock and an older mock before a newer one, each
// request is answered on its own session, and go-rod sees the pauses of other
// sessions alone.
func TestFetchRules(t *testing.T) {
	g := newFetchRig(t)
	g.mock("s1", &flow.MockNetworkStep{URL: "*/a", Response: flow.MockResponseSpec{Body: "older"}})
	g.mock("s1", &flow.MockNetworkStep{URL: "*/a*", Response: flow.MockResponseSpec{Status: 404, Body: "newer"}})
	g.mock("s2", &flow.MockNetworkStep{URL: "*/post", Method: "post"})
	if err := g.i.block(context.Background(), "s2", "T2", &networkBlock{patterns: []string{"*/b", "*/a/blocked"}}); err != nil {
		t.Fatal(err)
	}
	for _, c := range []struct{ session, id, path, want string }{
		{"s1", "1", "a", "fulfill"}, {"s2", "2", "a", "fulfill"}, {"s1", "3", "b", "fail"},
		{"s2", "4", "a/blocked", "fail"}, {"s1", "5", "c", "continue"}, {"s2", "6", "post", "continue"},
	} {
		g.pause(c.session, c.id, c.path)
		g.wantAnswers(c.session, c.id, c.want)
	}
	if on, off := g.count("s1", "Fetch.enable"), g.count("s2", "Fetch.enable"); on != 1 || off != 1 {
		t.Errorf("interception was turned on %d and %d times", on, off)
	}
	g.chrome.mu.Lock()
	var answer proto.FetchFulfillRequest
	for _, c := range g.chrome.calls {
		if c.Method == "Fetch.fulfillRequest" && c.SessionID == "s1" {
			_ = json.Unmarshal(c.Params, &answer)
		}
	}
	g.chrome.mu.Unlock()
	if string(answer.Body) != "older" || answer.ResponseCode != 200 || answer.ResponsePhrase != "OK" {
		t.Errorf("the mock answered %+v", answer)
	}
	if len(g.rod) != 0 {
		t.Errorf("go-rod saw %s", (<-g.rod).Method)
	}
	g.pause("other", "7", "a")
	if e := <-g.rod; e.Method != "Fetch.requestPaused" || e.SessionID != "other" {
		t.Errorf("go-rod got %s of %s", e.Method, e.SessionID)
	}
	if got := g.answers("other", "7"); got != nil {
		t.Errorf("another's request got %v", got)
	}
}

// A request that pauses before Chrome has answered Fetch.enable is answered,
// and one whose answer is slow holds up no other.
func TestFetchPausesDoNotWait(t *testing.T) {
	g := newFetchRig(t)
	g.chrome.hold("s1")
	done := make(chan error, 1)
	go func() {
		done <- g.i.mock(context.Background(), "s1", "T1", &networkMock{pattern: "*/a", answer: newCannedAnswer(flow.MockResponseSpec{})})
	}()
	eventually(t, "Fetch.enable", func() bool { return g.count("s1", "Fetch.enable") == 1 })
	for _, id := range []string{"1", "2"} {
		g.pause("s1", id, "a")
	}
	eventually(t, "both answers", func() bool { return len(g.answers("s1", "1")) == 1 && len(g.answers("s1", "2")) == 1 })
	select {
	case err := <-done:
		t.Fatalf("the mock did not wait for Fetch.enable: %v", err)
	default:
	}
	g.chrome.release("s1")
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	wantNothingHeld(t, g.socket)
}

// Interception turned off and on again answers a request once.
func TestFetchMockClearMock(t *testing.T) {
	g := newFetchRig(t)
	(*interceptor)(nil).clear(context.Background())
	(*interceptor)(nil).stop()
	for range 3 {
		g.mock("s1", mockStep("*/a"))
		g.mock("s2", mockStep("*/a"))
		g.i.clear(context.Background())
	}
	g.pause("s1", "1", "a") // one that was on its way
	g.wantAnswers("s1", "1", "continue")
	g.mock("s1", mockStep("*/a"))
	g.pause("s1", "2", "a")
	g.wantAnswers("s1", "2", "fulfill")
	g.pause("s2", "3", "a")
	g.wantAnswers("s2", "3", "continue")
	if on, off := g.count("s1", "Fetch.enable"), g.count("s1", "Fetch.disable"); on != 4 || off != 3 {
		t.Errorf("%d times on and %d times off", on, off)
	}
}

func mockStep(url string) *flow.MockNetworkStep { return &flow.MockNetworkStep{URL: url} }

// A refused Fetch.enable fails the step and leaves no rule, and the next one
// asks again. A refused Fetch.disable is only logged.
func TestFetchRefusals(t *testing.T) {
	out := captureLog(t)
	g := newFetchRig(t)
	g.chrome.refuses(func(c fakeCall) error {
		if c.Method == "Fetch.enable" || c.Method == "Fetch.disable" {
			return errors.New("not now")
		}
		return nil
	})
	for name, err := range map[string]error{
		"mock":  g.i.mock(context.Background(), "s1", "T1", &networkMock{pattern: "*"}),
		"block": g.i.block(context.Background(), "s1", "T1", &networkBlock{patterns: []string{"*"}}),
	} {
		if err == nil || !strings.Contains(err.Error(), "not now") {
			t.Errorf("%s: %v", name, err)
		}
	}
	if len(g.i.mocks) != 0 || len(g.i.blocks) != 0 {
		t.Error("a rule is left of a step that failed")
	}
	g.chrome.refuses(func(c fakeCall) error {
		if c.Method == "Fetch.disable" {
			return errors.New("not now")
		}
		return nil
	})
	g.mock("s1", mockStep("*/a"))
	g.pause("s1", "1", "a")
	g.wantAnswers("s1", "1", "fulfill")
	g.i.clear(context.Background())
	if !strings.Contains(out.String(), "failed to disable Fetch") {
		t.Errorf("the log: %s", out.String())
	}
	// A pause that cannot be read is logged, and the next one is taken.
	g.chrome.out <- []byte(`{"method":"Fetch.requestPaused","sessionId":"s1","params":{"requestId":7}}`)
	g.pause("s1", "2", "a")
	g.wantAnswers("s1", "2", "continue")
	if !strings.Contains(out.String(), "Fetch.requestPaused: ") {
		t.Errorf("the log: %s", out.String())
	}
}

// A step that ends while Chrome does not answer leaves no rule.
func TestFetchStepEnds(t *testing.T) {
	g := newFetchRig(t)
	g.chrome.hold("s1")
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { done <- g.i.mock(ctx, "s1", "T1", &networkMock{pattern: "*/a"}) }()
	eventually(t, "Fetch.enable", func() bool { return g.count("s1", "Fetch.enable") == 1 })
	cancel()
	if err := <-done; !errors.Is(err, context.Canceled) {
		t.Errorf("the mock ended with %v", err)
	}
	g.chrome.release("s1")
	// Chrome did turn it on: what pauses goes on.
	g.pause("s1", "1", "a")
	g.wantAnswers("s1", "1", "continue")
}

// The end of a session ends the calls that wait on it, and no other's.
func TestFetchSessionEnds(t *testing.T) {
	g := newFetchRig(t)
	g.mock("s1", &flow.MockNetworkStep{URL: "*/a", Response: flow.MockResponseSpec{Body: "body"}})
	g.mock("s2", mockStep("*/b"))
	g.chrome.hold("s1")
	g.pause("s1", "1", "a")
	eventually(t, "the answer", func() bool { return len(g.answers("s1", "1")) == 1 })
	if n, bytes := g.socket.held(); n != 1 || bytes != 8 {
		t.Errorf("%d calls of %d bytes wait", n, bytes)
	}
	g.chrome.end("", "s1")
	wantNothingHeld(t, g.socket)
	if e := <-g.rod; e.Method != "Target.detachedFromTarget" {
		t.Errorf("go-rod got %s", e.Method)
	}
	g.pause("s2", "2", "a")
	g.wantAnswers("s2", "2", "fulfill")

	// One whose end nobody told of before it was used.
	g.chrome.refuses(func(fakeCall) error { return rodcdp.ErrSessionNotFound })
	if err := g.i.mock(context.Background(), "s3", "T3", &networkMock{pattern: "*"}); !errors.Is(err, rodcdp.ErrSessionNotFound) {
		t.Errorf("a mock on a session that is gone: %v", err)
	}
	g.i.mu.Lock()
	defer g.i.mu.Unlock()
	if len(g.i.sessions) != 1 || g.i.sessions["s2"] == nil || len(g.i.mocks) != 2 {
		t.Errorf("left: sessions %v, %d mocks", g.i.sessions, len(g.i.mocks))
	}
}

// A request whose mock Chrome refuses goes to its server and is not marked. One
// that is gone is left alone.
func TestFetchMockRefused(t *testing.T) {
	for _, c := range []struct {
		name   string
		err    error
		want   []string
		mocked bool
	}{
		{"refused", &rodcdp.Error{Code: -32602, Message: "Invalid header: header-secret"}, []string{"fulfill", "continue"}, false},
		{"gone", errInterceptionGone, []string{"fulfill"}, true},
		{"session gone", rodcdp.ErrSessionNotFound, []string{"fulfill"}, true},
	} {
		t.Run(c.name, func(t *testing.T) {
			out := captureLog(t)
			g := newFetchRig(t)
			g.chrome.refuses(func(call fakeCall) error {
				if call.Method == "Fetch.fulfillRequest" {
					return c.err
				}
				return nil
			})
			g.l.requestSent(&netSession{kind: sourcePage}, &cdpNetworkEvent{RequestID: "n1", Type: "Fetch", Request: &cdpRequest{URL: "http://x/a?token=url-secret", Method: "GET"}})
			g.mock("s1", &flow.MockNetworkStep{URL: "*/a*", Response: flow.MockResponseSpec{Headers: map[string]string{"X-Key": "header-secret"}, Body: "body-secret"}})
			g.pause("s1", "1", "a?token=url-secret")
			g.wantAnswers("s1", "1", c.want...)
			found, _, _, _ := g.l.snapshot(networkFilter{}, 1<<40)
			if len(found) != 1 || found[0].Mocked != c.mocked {
				t.Errorf("entries: %+v", found)
			}
			if logged := strings.Contains(out.String(), "refused the answer of a mock for http://x/a"); logged == c.mocked {
				t.Errorf("the log: %s", out.String())
			}
			if strings.Contains(out.String(), "secret") {
				t.Errorf("the log has a secret: %s", out.String())
			}
		})
	}
}

// Mocked requests that wait to be answered share one copy of the body and weigh
// what it takes on the connection, so a new tab's set-up waits behind them.
func TestFetchBurst(t *testing.T) {
	shorten(t, &recordCallWait, 50*time.Millisecond)
	out := captureLog(t)
	g := newFetchRig(t)
	rec := startRecorder(g.client, g.l, nil, func(context.Context) {})
	t.Cleanup(rec.stop)
	const requests, size = 8, 1 << 20
	g.mock("s1", &flow.MockNetworkStep{URL: "*/a", Response: flow.MockResponseSpec{Body: strings.Repeat("b", size)}})
	wantNothingHeld(t, g.socket)

	g.chrome.gate.Lock()
	open := true
	unlock := func() {
		if open {
			open = false
			g.chrome.gate.Unlock()
		}
	}
	defer unlock()
	for n := range requests {
		g.pause("s1", fmt.Sprint(n), "a")
	}
	g.chrome.announce("", "rec", "T1", "page")
	each := int64(base64.StdEncoding.EncodedLen(size))
	eventually(t, "the calls to be posted", func() bool {
		_, bytes := g.socket.held()
		g.l.mu.Lock()
		defer g.l.mu.Unlock()
		return bytes == requests*each && g.l.tabs["T1"] != nil
	})
	g.i.mu.Lock()
	body := &g.i.mocks[0].answer.body[0]
	g.i.mu.Unlock()
	g.socket.mu.Lock()
	shared := 0
	for _, m := range g.socket.queue {
		if m.posted == nil {
			continue
		}
		if p, ok := m.posted.Params.(*fulfillRequest); ok && &p.Body[0] == body {
			shared++
		}
	}
	g.socket.mu.Unlock()
	if shared < requests-1 { // one is being written
		t.Errorf("%d of %d waiting answers share the mock's body", shared, requests)
	}
	// Past its own time, the set-up still waits for the bodies ahead of it.
	time.Sleep(3 * recordCallWait)
	if strings.Contains(out.String(), "not fully recorded") {
		t.Errorf("the tab's set-up did not wait for the bodies ahead of it: %s", out.String())
	}
	unlock()
	wantNothingHeld(t, g.socket)
	for n := range requests {
		g.wantAnswers("s1", fmt.Sprint(n), "fulfill")
	}
}

// The interceptor's calls outlast the recorder, and end once the browser has.
func TestFetchOutlastsBrowserClose(t *testing.T) {
	d, f := fakeNetworkDriver(t)
	d.netlog = newNetworkLog(NetworkLogConfig{})
	d.fetch = startInterceptor(&recordingClient{postingClient: f}, d.netlog)
	if r := d.mockNetwork(mockStep("*/a")); !r.Success {
		t.Fatal(r.Error)
	}
	atClose := errors.New("the browser was not closed")
	f.mu.Lock()
	f.hook = func(method string) {
		if method == "Browser.close" {
			atClose = d.fetch.ctx.Err()
		}
	}
	f.mu.Unlock()
	if err := d.Close(); err != nil {
		t.Fatal(err)
	}
	if atClose != nil || d.fetch.ctx.Err() == nil {
		t.Errorf("the calls' context: %v at Browser.close, %v after", atClose, d.fetch.ctx.Err())
	}
}
