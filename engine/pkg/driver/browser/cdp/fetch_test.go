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

// pausedID is the paused request a call answers, "" for none. The params start
// with it, and a large body after it is not looked at.
func (c fakeCall) pausedID() string {
	rest, ok := strings.CutPrefix(string(c.Params[:min(len(c.Params), 100)]), `{"requestId":"`)
	if !ok || !strings.HasPrefix(c.Method, "Fetch.") {
		return ""
	}
	id, _, _ := strings.Cut(rest, `"`)
	return id
}

// answers are the calls session got for the paused request id.
func (g *fetchRig) answers(session, id string) []string {
	g.chrome.mu.Lock()
	defer g.chrome.mu.Unlock()
	var out []string
	for _, c := range g.chrome.calls {
		if c.SessionID == session && c.pausedID() == id {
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
// what it takes on the connection, so a new tab's set-up waits behind them. Few
// of them are on the connection at a time.
func TestFetchBurst(t *testing.T) {
	shorten(t, &recordCallWait, 50*time.Millisecond)
	out := captureLog(t)
	g := newFetchRig(t)
	rec := startRecorder(g.client, g.l, nil, func(context.Context) {})
	t.Cleanup(rec.stop)
	const requests, size = 12, maxAnswerBytes / 4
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
	shared := 0
	g.socket.mu.Lock()
	for _, m := range g.socket.queue {
		if m.posted == nil {
			continue
		}
		if p, ok := m.posted.Params.(*fulfillRequest); ok && &p.Body[0] == body {
			shared++
		}
	}
	g.socket.mu.Unlock()
	g.i.mu.Lock()
	for _, q := range g.i.queued {
		if &q.params.Body[0] == body {
			shared++
		}
	}
	posted := requests - len(g.i.queued)
	g.i.mu.Unlock()
	if shared < requests-1 { // one is being written
		t.Errorf("%d of %d waiting answers share the mock's body", shared, requests)
	}
	if want := int(maxAnswerBytes / each); posted != want {
		t.Errorf("%d answers of %d bytes are on the connection, want %d", posted, each, want)
	}
	// Past its own time, the set-up still waits for the bodies ahead of it.
	time.Sleep(3 * recordCallWait)
	if strings.Contains(out.String(), "not fully recorded") {
		t.Errorf("the tab's set-up did not wait for the bodies ahead of it: %s", out.String())
	}
	unlock()
	wantNothingHeld(t, g.socket)
	if got := g.count("s1", "Fetch.fulfillRequest"); got != requests {
		t.Errorf("%d answers reached Chrome", got)
	}
}

// bodyMock answers */a with a body of over half the bound, so one is alone on the
// connection.
func bodyMock() *flow.MockNetworkStep {
	return &flow.MockNetworkStep{URL: "*/a", Response: flow.MockResponseSpec{Body: largeBody()}}
}

func largeBody() string { return strings.Repeat("b", maxAnswerBytes*2/5) }

// fulfilled are the requests whose answer has a body, in the order Chrome got
// the answers, and wantFulfilled waits for them.
func (g *fetchRig) fulfilled() string {
	g.chrome.mu.Lock()
	defer g.chrome.mu.Unlock()
	var ids []string
	for _, c := range g.chrome.calls {
		if c.Method == "Fetch.fulfillRequest" {
			ids = append(ids, c.pausedID())
		}
	}
	return strings.Join(ids, " ")
}

func (g *fetchRig) wantFulfilled(want string) {
	g.t.Helper()
	for start := time.Now(); g.fulfilled() != want; time.Sleep(time.Millisecond) {
		if time.Since(start) > 10*time.Second {
			g.t.Fatalf("Chrome got the answers of %q, want %q", g.fulfilled(), want)
		}
	}
}

// wantQueued waits until n answers wait for their turn.
func (g *fetchRig) wantQueued(n int) {
	g.t.Helper()
	eventually(g.t, fmt.Sprint(n, " answers to wait"), func() bool {
		g.i.mu.Lock()
		defer g.i.mu.Unlock()
		return len(g.i.queued) == n
	})
}

// An answer that waits has its turn however the one before it ends, and nothing
// else waits for it.
func TestFetchAnswersTakeTurns(t *testing.T) {
	// burst has the answer to 1 on the connection, with no answer of Chrome's,
	// and those to 2 and 3 waiting, of which 3 is on another session.
	burst := func(t *testing.T) *fetchRig {
		g := newFetchRig(t)
		g.mock("s1", bodyMock())
		g.mock("s2", bodyMock())
		g.chrome.hold("s1")
		g.pause("s1", "1", "a")
		g.pause("s1", "2", "a")
		g.pause("s2", "3", "a")
		g.wantQueued(2)
		g.wantFulfilled("1")
		return g
	}
	t.Run("answered", func(t *testing.T) {
		g := burst(t)
		// What has no body does not wait.
		g.pause("s2", "4", "other")
		g.wantAnswered("s2", "4", "continue")
		g.mock("s2", mockStep("*/empty"))
		g.pause("s2", "5", "empty")
		g.wantAnswered("s2", "5", "fulfill")
		g.wantFulfilled("1 5")
		g.chrome.release("s1")
		g.wantFulfilled("1 5 2 3")
		wantNothingHeld(t, g.socket)
	})
	t.Run("refused", func(t *testing.T) {
		g := burst(t)
		g.chrome.refuses(func(c fakeCall) error {
			if c.Method == "Fetch.fulfillRequest" {
				return errors.New("no")
			}
			return nil
		})
		g.chrome.release("s1")
		g.wantFulfilled("1 2 3")
		eventually(t, "the three to go on", func() bool { return g.count("*", "Fetch.continueRequest") == 3 })
		wantNothingHeld(t, g.socket)
	})
	t.Run("session ends", func(t *testing.T) {
		g := burst(t)
		g.chrome.end("", "s1")
		g.wantFulfilled("1 3") // 2 is gone with its session
		wantNothingHeld(t, g.socket)
	})
	t.Run("connection ends", func(t *testing.T) {
		g := burst(t)
		g.chrome.hangUp()
		g.wantQueued(0)
		wantNothingHeld(t, g.socket)
	})
	t.Run("clear", func(t *testing.T) {
		g := burst(t)
		done := make(chan struct{})
		go func() { g.i.clear(context.Background()); close(done) }()
		// Turned off first, interception would let them go to their server.
		g.wantFulfilled("1 2 3")
		g.chrome.release("s1")
		<-done
		for _, s := range []string{"s1", "s2"} {
			if got := g.chrome.methods(s); got[len(got)-1] != "Fetch.disable" {
				t.Errorf("the last call of %s is %s", s, got[len(got)-1])
			}
		}
	})
	t.Run("close", func(t *testing.T) {
		g := burst(t)
		if why := g.i.unsafeToClose(""); why != "" {
			t.Error(why)
		}
		g.wantAnswered("s1", "2", "fail")
		g.wantAnswered("s2", "3", "fail")
		g.pause("s2", "4", "a") // none may wait now
		g.wantAnswered("s2", "4", "fail")
	})
}

// wantAnswered is wantAnswers while other calls wait.
func (g *fetchRig) wantAnswered(session, id string, want ...string) {
	g.t.Helper()
	eventually(g.t, fmt.Sprintf("%v for %s", want, id), func() bool { return slices.Equal(g.answers(session, id), want) })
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
