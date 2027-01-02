package cdp

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"strings"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/core"
	"github.com/devicelab-dev/maestro-runner/pkg/flow"
	rodcdp "github.com/go-rod/rod/lib/cdp"
)

// waitRig is a driver whose current tab is the rig's "T1".
func waitRig(t *testing.T, cfg NetworkLogConfig, answer func(context.Context, string, string, any) ([]byte, error)) (*logRig, *Driver) {
	g := newLogRig(t, cfg, answer)
	d, _ := fakeNetworkDriver(t)
	d.netlog, d.page.TargetID = g.l, "T1"
	return g, d
}

type waited struct {
	Request, Response, Failed *struct {
		Seq       int64
		Type      string
		RequestID string
		URL       string
		Status    int
		Method    string
		Body      *string
		BodyError string
		ErrorText string
		Headers   map[string]string
	}
}

func readWait(t *testing.T, r *core.CommandResult) waited {
	t.Helper()
	if !r.Success {
		t.Fatalf("the step failed: %v", r.Error)
	}
	raw, _ := json.Marshal(r.Data)
	var out waited
	if err := json.Unmarshal(raw, &out); err != nil {
		t.Fatal(err)
	}
	return out
}

// during starts run, waits until it watches the log, then calls act.
func (g *logRig) during(run func() *core.CommandResult, act func()) *core.CommandResult {
	g.t.Helper()
	done := make(chan *core.CommandResult, 1)
	go func() { done <- run() }()
	g.await("the step to watch", func() bool { g.l.mu.Lock(); defer g.l.mu.Unlock(); return len(g.l.watches) == 1 })
	act()
	select {
	case r := <-done:
		g.l.mu.Lock()
		defer g.l.mu.Unlock()
		if len(g.l.watches) != 0 {
			g.t.Error("the step left its watch")
		}
		return r
	case <-time.After(20 * time.Second):
		g.t.Fatal("the step did not end")
		return nil
	}
}

func (g *logRig) answered(id string) {
	g.emit("s1", "Network.responseReceived", fmt.Sprintf(`{"requestId":%q,"timestamp":10.5,"response":{"status":200,"headers":{},"mimeType":"text/plain"}}`, id))
}

func response(url string, ms int) *flow.WaitForResponseStep {
	return &flow.WaitForResponseStep{BaseStep: flow.BaseStep{StepType: flow.StepWaitForResponse, TimeoutMs: ms}, URL: url}
}

func (d *Driver) respondsTo(s *flow.WaitForResponseStep) func() *core.CommandResult {
	return func() *core.CommandResult { return d.WaitForResponse(s, core.MaxNetworkData) }
}

// W1 and W3
func TestWaitForRequestSince(t *testing.T) {
	g, d := waitRig(t, NetworkLogConfig{MaxPayloadBytes: 1024}, nil)
	step := func(since, url string) *flow.WaitForRequestStep {
		return &flow.WaitForRequestStep{BaseStep: flow.BaseStep{StepType: flow.StepWaitForRequest, TimeoutMs: 5000}, URL: url, Method: "post", Since: since}
	}
	post := func(id, body string) {
		g.emit("s1", "Network.requestWillBeSent", fmt.Sprintf(`{"requestId":%q,"type":"Fetch","request":{"url":"http://x/%s","method":"POST","headers":{},"hasPostData":true%s}}`, id, id, body))
	}
	post("old", `,"postData":"old"`)
	g.fetch("get")
	post("a", `,"postData":"first"`)
	if r := d.waitForRequest(step("2", "x/")); !r.Success || r.Data != "first" {
		t.Errorf("logged already: %+v", r)
	}
	r := g.during(func() *core.CommandResult { return d.waitForRequest(step("4", "x/")) }, func() {
		g.fetch("get2")
		post("b", `,"postData":"`+strings.Repeat("b", 2000)+`"`)
	})
	if body, _ := r.Data.(string); !r.Success || len(body) != 1024 || !strings.Contains(r.Message, "cut at 1024 bytes") {
		t.Errorf("still to come, and cut: %+v", r)
	}
	post("c", "")
	if r := d.waitForRequest(step("0", "*/c")); !r.Success || r.Data != "" || !strings.Contains(r.Message, "too long") {
		t.Errorf("a body Chrome left out: %+v", r)
	}
	late := step("1", "*/none")
	late.TimeoutMs = 20
	if r := d.waitForRequest(late); r.Success || !strings.Contains(r.Error.Error(), `no request matching "*/none" from 1 on within 20ms`) {
		t.Errorf("none: %v", r.Error)
	}
}

// W4, W5 and W8
func TestWaitForResponse(t *testing.T) {
	g, d := waitRig(t, NetworkLogConfig{}, nil)
	g.fetch("a")
	g.answered("a")
	s := response("*/a", 5000)
	s.Since = "0"
	if w := readWait(t, d.WaitForResponse(s, core.MaxNetworkData)); w.Request.Seq != 1 || w.Response.Seq != 2 || w.Response.Status != 200 || w.Failed != nil {
		t.Errorf("already answered: %+v", w)
	}
	// Without since one answered earlier does not count, not even when it
	// ends now.
	short := response("*/a", 100)
	if r := g.during(d.respondsTo(short), func() { g.finish("s1", "a") }); r.Success {
		t.Errorf("an old response matched: %+v", r.Data)
	}
	g.fetch("slow")
	w := readWait(t, g.during(d.respondsTo(response("*/slow", 5000)), func() { g.answered("slow") }))
	if w.Request.RequestID != "slow" || w.Response.Type != "response" {
		t.Errorf("a response after the start: %+v", w)
	}
	// Headers told apart are waited for, for a moment.
	g.fetch("cookie")
	w = readWait(t, g.during(d.respondsTo(response("*/cookie", 5000)), func() {
		g.respond("s1", "cookie", 200, "")
		g.emit("s1", "Network.requestWillBeSentExtraInfo", `{"requestId":"cookie","headers":{"Cookie":"c"}}`)
		g.emit("s1", "Network.responseReceivedExtraInfo", `{"requestId":"cookie","headers":{"Set-Cookie":"s"}}`)
	}))
	if w.Response.Headers["Set-Cookie"] != "s" || w.Request.Headers["Cookie"] != "c" {
		t.Errorf("headers: %+v %+v", w.Request, w.Response)
	}
	g.fetch("bare")
	if w = readWait(t, g.during(d.respondsTo(response("*/bare", 5000)), func() { g.respond("s1", "bare", 200, "") })); w.Response.Status != 200 {
		t.Errorf("headers that never come: %+v", w.Response)
	}

	for outcome, want := range map[string]string{"": "ok", flow.OutcomeFailed: "bad", flow.OutcomeAny: "bad"} {
		s := response("x/retry", 5000)
		s.Outcome, s.Method = outcome, "get"
		w := readWait(t, g.during(d.respondsTo(s), func() {
			g.send("s1", "bad", "http://x/retry", "Fetch", "T1", "L1", "")
			g.emit("s1", "Network.loadingFailed", `{"requestId":"bad","errorText":"net::ERR_X"}`)
			g.send("s1", "ok", "http://x/retry", "Fetch", "T1", "L1", "")
			g.answered("ok")
		}))
		if w.Request.RequestID != want || (w.Failed != nil) != (want == "bad") {
			t.Errorf("outcome %q: %+v", outcome, w)
		}
	}

	// Another tab's does not match; a frame's and a worker's do.
	g.attach("", "s2", "T2", "page")
	for _, id := range []string{"f", "w"} {
		kind := map[string]string{"f": "iframe", "w": "worker"}[id]
		g.attach("s1", id, "X"+id, kind)
		w := readWait(t, g.during(d.respondsTo(response("x/tabs", 5000)), func() {
			g.send("s2", "other"+id, "http://x/tabs", "Fetch", "T2", "L", "")
			g.answered("other" + id)
			g.send(id, "mine"+id, "http://x/tabs", "Fetch", "", "", "")
			g.answered("mine" + id)
		}))
		if w.Request.RequestID != "mine"+id {
			t.Errorf("%s: %+v", kind, w.Request)
		}
	}
}

// A CORS preflight, which has the URL of the request it asks for, is no match
// unless the step names its method.
func TestNetworkWaitsPassOverAPreflight(t *testing.T) {
	g, d := waitRig(t, NetworkLogConfig{Bodies: true}, func(_ context.Context, _, method string, _ any) ([]byte, error) {
		if method == "Network.getResponseBody" {
			return []byte(`{"body":"made"}`), nil
		}
		return []byte(`{}`), nil
	})
	sent := func(id, method, headers string) {
		g.emit("s1", "Network.requestWillBeSent", fmt.Sprintf(`{"requestId":%q,"type":"Other","timestamp":10,"request":{"url":"http://y/api","method":%q,"headers":{%s}}}`, id, method, headers))
	}
	answered := func(id string, status int) {
		g.emit("s1", "Network.responseReceived", fmt.Sprintf(`{"requestId":%q,"timestamp":10.5,"response":{"status":%d,"headers":{}}}`, id, status))
	}
	ask := `"access-control-request-method":"POST"`
	exchange := func() {
		sent("ask", "OPTIONS", ask)
		g.emit("s1", "Network.requestWillBeSent", `{"requestId":"post","type":"Fetch","timestamp":10,"request":{"url":"http://y/api","method":"POST","headers":{}}}`)
		answered("ask", 204)
		g.finish("s1", "ask")
		answered("post", 201)
		g.finish("s1", "post")
	}
	step := func(since, method string) *flow.WaitForResponseStep {
		s := response("y/api", 5000)
		s.Since, s.Method = since, method
		return s
	}
	live := step("", "")
	live.Body = true
	if w := readWait(t, g.during(d.respondsTo(live), exchange)); w.Request.RequestID != "post" || w.Response.Status != 201 || w.Response.Body == nil {
		t.Errorf("live: %+v %+v", w.Request, w.Response)
	}
	if w := readWait(t, d.WaitForResponse(step("0", ""), core.MaxNetworkData)); w.Response.Status != 201 {
		t.Errorf("since: %+v", w.Response)
	}
	if w := readWait(t, d.WaitForResponse(step("0", "options"), core.MaxNetworkData)); w.Response.Status != 204 {
		t.Errorf("method OPTIONS: %+v", w.Response)
	}
	w := d.netlog.watchRequest("T1", "y/api", "", 1)
	d.netlog.unwatch(w)
	if w.found == nil || w.found.RequestID != "post" {
		t.Errorf("waitForRequest found %+v", w.found)
	}

	// A preflight that fails is not the failure, and a script's own OPTIONS
	// is a request like any.
	s := step("", "")
	s.Outcome = flow.OutcomeAny
	r := g.during(d.respondsTo(s), func() {
		sent("ask2", "OPTIONS", ask)
		g.emit("s1", "Network.loadingFailed", `{"requestId":"ask2","errorText":"net::ERR_FAILED"}`)
		sent("own", "OPTIONS", "")
		answered("own", 200)
	})
	if w := readWait(t, r); w.Request.RequestID != "own" {
		t.Errorf("a script's OPTIONS: %+v", w.Request)
	}
}

// B7: a request that fails after its headers does not satisfy outcome
// response, whether the log has the failure already or it is still to come.
func TestWaitForResponsePassesOverABrokenOne(t *testing.T) {
	for _, body := range []bool{false, true} {
		g, d := waitRig(t, NetworkLogConfig{Bodies: true}, func(_ context.Context, _, method string, _ any) ([]byte, error) {
			if method != "Network.getResponseBody" {
				return nil, nil
			}
			return []byte(`{"body":"text"}`), nil
		})
		send := func(id string) { g.send("s1", id, "http://x/retry", "Fetch", "T1", "L1", "") }
		breaks := func(id string) {
			g.emit("s1", "Network.loadingFailed", fmt.Sprintf(`{"requestId":%q,"errorText":"net::ERR_CONTENT_LENGTH_MISMATCH"}`, id))
		}
		step := func(outcome, since string, ms int) *flow.WaitForResponseStep {
			s := response("x/retry", ms)
			s.Body, s.Outcome, s.Since = body, outcome, since
			return s
		}
		check := func(how, want string, r *core.CommandResult) {
			t.Helper()
			w := readWait(t, r)
			if w.Request.RequestID != want || w.Response == nil || w.Response.RequestID != want || body && w.Response.Body == nil {
				t.Errorf("%s, body %t: %+v %+v", how, body, w.Request, w.Response)
			}
		}
		// The headers told apart have not come, so the match is still open
		// without a body too when the request breaks off.
		check("live", "ok", g.during(d.respondsTo(step("", "", 5000)), func() {
			send("bad")
			g.respond("s1", "bad", 200, "")
			breaks("bad")
			send("ok")
			g.answered("ok")
			g.finish("s1", "ok")
		}))
		// The retry was answered before the first request broke off.
		check("live, overlapping", "ok2", g.during(d.respondsTo(step("", "", 5000)), func() {
			send("bad2")
			g.respond("s1", "bad2", 200, "")
			send("ok2")
			g.answered("ok2")
			g.finish("s1", "ok2")
			breaks("bad2")
		}))
		check("since", "ok", d.WaitForResponse(step("", "1", 5000), core.MaxNetworkData))
		if w := readWait(t, d.WaitForResponse(step(flow.OutcomeFailed, "1", 5000), core.MaxNetworkData)); w.Failed == nil || w.Failed.RequestID != "bad" {
			t.Errorf("outcome failed: %+v", w)
		}
		mark := fmt.Sprint(g.l.position())
		send("alone")
		g.answered("alone")
		breaks("alone")
		r := d.WaitForResponse(step("", mark, 50), core.MaxNetworkData)
		if r.Success || !strings.Contains(r.Error.Error(), "no response to") || !strings.Contains(r.Error.Error(), "; 1 matching request failed: GET http://x/retry net::ERR_CONTENT_LENGTH_MISMATCH") {
			t.Errorf("no retry, body %t: %+v", body, r)
		}
	}
}

// W6
func TestWaitForResponseNamesFailures(t *testing.T) {
	g, d := waitRig(t, NetworkLogConfig{}, nil)
	fail := func() {
		for i := range 1000 {
			id := fmt.Sprint("f", i)
			g.send("s1", id, fmt.Sprintf("http://x/api/%d?token=secret", i), "Fetch", "T1", "L1", "")
			g.emit("s1", "Network.loadingFailed", fmt.Sprintf(`{"requestId":%q,"errorText":"net::ERR_FAILED"}`, id))
		}
	}
	check := func(how string, r *core.CommandResult) {
		t.Helper()
		if r.Success {
			t.Fatalf("%s: succeeded", how)
		}
		msg := r.Error.Error()
		if !strings.Contains(msg, "1000 matching requests failed: GET http://x/api/0 net::ERR_FAILED") || strings.Count(msg, "ERR_FAILED") != 5 ||
			!strings.HasSuffix(msg, "and 995 more") || strings.Contains(msg, "secret") {
			t.Errorf("%s: %s", how, msg)
		}
	}
	check("live", g.during(d.respondsTo(response("*/api/*", 400)), fail))
	s := response("*/api/*", 20)
	s.Since = "1"
	check("since", d.WaitForResponse(s, core.MaxNetworkData))
	w := g.l.watchResponse(requestMatch{url: "*/api/*", since: 1}, "T1", flow.OutcomeResponse, false)
	defer w.stop()
	if w.failures != 1000 || len(w.named) != 5 || w.rec != nil {
		t.Errorf("the waiter holds %d names, record %v", len(w.named), w.rec)
	}
}

// W7 and the ruling on bodies that are never read.
func TestWaitForResponseBody(t *testing.T) {
	release := make(chan struct{})
	g, d := waitRig(t, NetworkLogConfig{Bodies: true, MaxEntries: 5}, func(_ context.Context, _, method string, _ any) ([]byte, error) {
		if method != "Network.getResponseBody" {
			return nil, nil
		}
		<-release
		return []byte(`{"body":"text"}`), nil
	})
	step := func(url string) *flow.WaitForResponseStep {
		s := response(url, 5000)
		s.Body = true
		return s
	}
	// The ring lets go of the entries while the step waits for the body.
	w := readWait(t, g.during(d.respondsTo(step("*/slow")), func() {
		g.fetch("slow")
		g.answered("slow")
		g.finish("s1", "slow")
		for i := range 10 {
			g.fetch(fmt.Sprint("n", i))
		}
		close(release)
	}))
	if w.Response.Body == nil || *w.Response.Body != "text" || w.Request.URL != "http://x/slow" || w.Request.Headers["Accept"] == "" {
		t.Errorf("a body read late: %+v %+v", w.Request, w.Response)
	}
	for name, c := range map[string]struct {
		act  func()
		want string
	}{
		"a redirect": {func() {
			g.send("s1", "r", "http://x/a", "Document", "T1", "r", "")
			g.send("s1", "r", "http://x/b", "Document", "T1", "r", strings.Replace(redirect, "true", "false", 1))
		}, "redirect"},
		"an image": {func() {
			g.send("s1", "i", "http://x/a", "Image", "T1", "L1", "")
			g.answered("i")
		}, "no bodies of type Image"},
		"a response the page canceled": {func() {
			g.send("s1", "b", "http://x/a", "Fetch", "T1", "L1", "")
			g.answered("b")
			g.emit("s1", "Network.loadingFailed", `{"requestId":"b","errorText":"net::ERR_ABORTED","canceled":true}`)
		}, "broke off: net::ERR_ABORTED"},
		"an event stream": {func() {
			g.send("s1", "e", "http://x/a", "Fetch", "T1", "L1", "")
			g.emit("s1", "Network.responseReceived", `{"requestId":"e","response":{"status":200,"headers":{},"mimeType":"text/event-stream"}}`)
		}, "it is a stream"},
		"a page left": {func() {
			g.send("s1", "p", "http://x/a", "Fetch", "T1", "L1", "")
			g.answered("p")
			g.navigated("s1", "T1", "", "L"+fmt.Sprint(time.Now().UnixNano()))
		}, "its page was left"},
	} {
		start := time.Now()
		w := readWait(t, g.during(d.respondsTo(step("*/a")), c.act))
		if w.Response.Body != nil || !strings.Contains(w.Response.BodyError, c.want) || time.Since(start) > 2*time.Second {
			t.Errorf("%s: %+v after %s", name, w.Response, time.Since(start))
		}
	}
	// A redirect and a canceled response already in the log.
	for _, url := range []string{"*/a", "*/late"} {
		g.l.clear()
		if url == "*/a" {
			g.send("s1", "r2", "http://x/a", "Document", "T1", "r2", "")
			g.send("s1", "r2", "http://x/b", "Document", "T1", "r2", strings.Replace(redirect, "true", "false", 1))
		} else {
			g.fetch("late")
			g.answered("late")
			g.emit("s1", "Network.loadingFailed", `{"requestId":"late","errorText":"net::ERR_ABORTED","canceled":true}`)
		}
		s := step(url)
		s.Since = fmt.Sprint(g.l.cleared)
		if w := readWait(t, d.WaitForResponse(s, core.MaxNetworkData)); w.Response.BodyError == "" {
			t.Errorf("%s in the log: %+v", url, w.Response)
		}
	}
	// One that never ends times out saying so.
	s := step("*/never")
	s.TimeoutMs = 100
	r := g.during(d.respondsTo(s), func() { g.fetch("never"); g.answered("never") })
	if r.Success || !strings.Contains(r.Error.Error(), "no end of the response to") {
		t.Errorf("never ends: %+v", r)
	}
	// W17: a body with no room in the answer.
	g.fetch("big")
	s = step("*/big")
	r = g.during(func() *core.CommandResult { return d.WaitForResponse(s, 100) }, func() { g.answered("big"); g.finish("s1", "big") })
	if w := readWait(t, r); w.Response.Body != nil || !strings.Contains(w.Response.BodyError, "does not fit") {
		t.Errorf("no room: %+v", w.Response)
	}
	// Then the request's body goes too; with room for it, it stays.
	post, body := strings.Repeat("p", 1000), strings.Repeat("b", 1000)
	for limit, want := range map[int]string{100: "", 1500: "post", 5000: "post body"} {
		req, ans := &netEntry{Type: entryRequest, PostData: &post}, &netEntry{Type: entryResponse, Body: &body}
		res, err := responseResult(req, ans, limit)
		if err != nil {
			t.Fatal(err)
		}
		got := ""
		if strings.Contains(string(res.Request), post) {
			got = "post"
		} else if !strings.Contains(string(res.Request), `"postDataTruncated":true`) {
			t.Errorf("limit %d: the cut is not marked: %s", limit, res.Request)
		}
		if strings.Contains(string(res.Response), body) {
			got += " body"
		}
		if got != want || limit > 1000 && res.Size() > limit {
			t.Errorf("limit %d: %q in %d bytes, want %q", limit, got, res.Size(), want)
		}
	}
}

func idleStep(idle, ms int) *flow.WaitForNetworkIdleStep {
	return &flow.WaitForNetworkIdleStep{BaseStep: flow.BaseStep{StepType: flow.StepWaitForNetworkIdle, TimeoutMs: ms}, IdleMs: &idle}
}

// W9 to W12
func TestWaitForNetworkIdle(t *testing.T) {
	g, d := waitRig(t, NetworkLogConfig{MaxEntries: 20}, nil)
	g.emit("s1", "Network.webSocketCreated", `{"requestId":"ws","url":"ws://x/"}`)
	g.send("s1", "es", "http://x/", "EventSource", "T1", "L1", "")
	g.fetch("stream")
	g.emit("s1", "Network.responseReceived", `{"requestId":"stream","response":{"status":200,"headers":{},"mimeType":"text/event-stream"}}`)
	start := time.Now()
	r := d.WaitForNetworkIdle(idleStep(100, 5000))
	res, _ := r.Data.(*core.NetworkIdleResult)
	if !r.Success || res.IdleMs != 100 || res.Inflight != 0 || res.NextSeq != 5 || time.Since(start) < 100*time.Millisecond {
		t.Fatalf("with streams open: %+v %+v after %s", r, res, time.Since(start))
	}
	// Two short requests, 60 ms apart, restart 150 ms of quiet.
	start = time.Now()
	r = g.during(func() *core.CommandResult { return d.WaitForNetworkIdle(idleStep(150, 5000)) }, func() {
		for i := range 2 {
			time.Sleep(60 * time.Millisecond)
			g.fetch(fmt.Sprint("s", i))
			g.finish("s1", fmt.Sprint("s", i))
		}
	})
	if took := time.Since(start); !r.Success || took < 270*time.Millisecond {
		t.Errorf("restarted: %v after %s", r.Error, took)
	}
	// A slow request whose entry the ring let go still counts.
	g.send("s1", "slow", "http://user:pw@x/slow?token=secret", "Fetch", "T1", "L1", "")
	for i := range 30 {
		g.fetch(fmt.Sprint("q", i))
		g.finish("s1", fmt.Sprint("q", i))
	}
	r = d.WaitForNetworkIdle(idleStep(50, 150))
	if r.Success || !strings.Contains(r.Error.Error(), "still running: 1 request: GET http://x/slow") || strings.Contains(r.Error.Error(), "secret") || strings.Contains(r.Error.Error(), "pw") {
		t.Errorf("a slow request: %v", r.Error)
	}
	w := readWait(t, g.during(d.respondsTo(response("*/slow*", 5000)), func() { g.answered("slow") }))
	if w.Request.URL != "http://user:pw@x/slow?token=secret" || w.Request.Method != "GET" || w.Request.Seq == 0 || w.Response.Status != 200 {
		t.Errorf("the slow request's answer: %+v %+v", w.Request, w.Response)
	}
	step := idleStep(50, 1000)
	step.MaxInflight = 1
	if r := d.WaitForNetworkIdle(step); !r.Success || r.Data.(*core.NetworkIdleResult).Inflight != 1 {
		t.Errorf("maxInflight 1: %+v", r)
	}
	step = idleStep(50, 1000)
	step.Ignore = []string{"*/slow*"}
	if r := d.WaitForNetworkIdle(step); !r.Success {
		t.Errorf("ignore: %v", r.Error)
	}
	for i := range 8 {
		g.fetch(fmt.Sprint("many", i))
	}
	if r := d.WaitForNetworkIdle(idleStep(50, 50)); r.Success || !strings.HasSuffix(r.Error.Error(), "GET http://x/many3 and 4 more") || !strings.Contains(r.Error.Error(), "9 requests: ") {
		t.Errorf("many: %v", r.Error)
	}
	step = idleStep(1000, 50)
	step.MaxInflight = 20
	if r := d.WaitForNetworkIdle(step); r.Success {
		t.Error("quiet for less than idleMs")
	}
	g.navigated("s1", "T1", "", "L2") // takes them all
	if r := d.WaitForNetworkIdle(idleStep(1000, 50)); r.Success || !strings.Contains(r.Error.Error(), "no request is running now") {
		t.Errorf("not quiet long enough: %v", r.Error)
	}
}

// W13 and W14
func TestNetworkWaitsEndWithTheTab(t *testing.T) {
	for how, end := range map[string]func(*logRig, context.CancelFunc){
		"the tab":     func(g *logRig, _ context.CancelFunc) { g.detach("", "s1") },
		"the driver":  func(g *logRig, _ context.CancelFunc) { g.l.close() },
		"the session": func(_ *logRig, cancel context.CancelFunc) { cancel() },
		"the call":    nil,
	} {
		for i := range 3 {
			g, d := waitRig(t, NetworkLogConfig{}, nil)
			ctx, cancel := context.WithCancel(context.Background())
			end := end
			if end == nil {
				d.SetContext(ctx)
				end = func(*logRig, context.CancelFunc) { cancel() }
			} else {
				d.page = d.page.Context(ctx)
			}
			g.fetch("running")
			run := []func() *core.CommandResult{
				d.respondsTo(response("*/none", 30000)),
				func() *core.CommandResult { return d.WaitForNetworkIdle(idleStep(100, 30000)) },
				func() *core.CommandResult {
					return d.waitForRequest(&flow.WaitForRequestStep{BaseStep: flow.BaseStep{TimeoutMs: 30000}, URL: "*/none", Since: "1"})
				},
			}[i]
			if r := g.during(run, func() { end(g, cancel) }); r.Success {
				t.Errorf("%s closed: step %d succeeded", how, i)
			}
			cancel()
		}
	}
	d := &Driver{}
	for _, c := range []struct {
		step flow.Step
		want time.Duration
	}{
		{response("a", 0), 30 * time.Second},
		{response("a", 7000), 7 * time.Second},
		{idleStep(1, 0), 30 * time.Second},
		{idleStep(1, 31000), 31 * time.Second},
	} {
		if got := d.stepWait(c.step); got != c.want {
			t.Errorf("%s waits %s, want %s", c.step.Type(), got, c.want)
		}
	}
}

// A wait on a tab that closed before it began says so, whatever the log
// holds, and takes no tab number.
func TestNetworkWaitsOnAClosedTab(t *testing.T) {
	g, d := waitRig(t, NetworkLogConfig{}, nil)
	g.attach("", "sw", "S1", "shared_worker")
	g.send("sw", "s", "http://x/a", "Fetch", "", "", "") // of no tab
	g.answered("s")
	g.detach("", "s1")
	since := response("*/a", 5000)
	since.Since = "1"
	for name, r := range map[string]*core.CommandResult{
		"waitForResponse":    d.WaitForResponse(since, core.MaxNetworkData),
		"waitForNetworkIdle": d.WaitForNetworkIdle(idleStep(0, 5000)),
		"waitForRequest":     d.waitForRequest(&flow.WaitForRequestStep{BaseStep: flow.BaseStep{TimeoutMs: 5000}, URL: "*/a", Since: "1"}),
	} {
		if r.Success || !strings.Contains(r.Error.Error(), "the tab or the browser closed") {
			t.Errorf("%s: %+v", name, r)
		}
	}
	g.attach("", "s2", "T2", "page")
	if n := g.l.tabs["T2"].n; n != 2 || len(g.l.tabs) != 1 {
		t.Errorf("the next tab is number %d, of %d tabs", n, len(g.l.tabs))
	}
}

// A wait whose timeout ran out says so to the stall watchdog, which keeps a
// headed browser's screen and windows for it; one that ended otherwise does
// not.
func TestNetworkWaitsThatRunOutKeepEvidence(t *testing.T) {
	g, d := waitRig(t, NetworkLogConfig{}, nil)
	g.fetch("running")
	request := &flow.WaitForRequestStep{BaseStep: flow.BaseStep{TimeoutMs: 20}, URL: "*/none", Since: "1"}
	d.fetch = startInterceptor(newRecordingClient(&recordTransport{events: make(chan *rodcdp.Event)}), g.l)
	if err := d.fetch.arm(context.Background(), &networkHold{name: "h", tab: "T1", session: "s1", url: "*"}); err != nil {
		t.Fatal(err)
	}
	steps := map[string]func() *core.CommandResult{
		"waitForHeldRequest": func() *core.CommandResult {
			return d.WaitForHeldRequest(&flow.WaitForHeldRequestStep{BaseStep: flow.BaseStep{TimeoutMs: 20}, Name: "h"}, core.MaxNetworkData)
		},
		"waitForRequest":            func() *core.CommandResult { return d.waitForRequest(request) },
		"waitForResponse":           func() *core.CommandResult { return d.waitForResponse(response("*/none", 20), core.MaxNetworkData) },
		"waitForNetworkIdle":        func() *core.CommandResult { return d.waitForNetworkIdle(idleStep(10, 20)) },
		"waitForNetworkIdle, quiet": func() *core.CommandResult { s := idleStep(1000, 20); s.MaxInflight = 1; return d.waitForNetworkIdle(s) },
	}
	for name, run := range steps {
		if r := run(); !d.keepRunOut(r) {
			t.Errorf("%s: %v keeps no evidence", name, r.Error)
		}
	}
	d.fetch.close()
	g.l.close()
	for name, run := range steps {
		if r := run(); r.Success || d.keepRunOut(r) {
			t.Errorf("%s with the log closed: %v", name, r.Error)
		}
	}
}

// The steps of a log that could not start fail, and say why.
func TestNetworkStepsWithoutARecorder(t *testing.T) {
	f := &recordTransport{events: make(chan *rodcdp.Event), answer: func(context.Context, string, string, any) ([]byte, error) {
		return nil, errors.New("refused")
	}}
	d, _ := fakeNetworkDriver(t)
	d.netlog = newNetworkLog(NetworkLogConfig{})
	d.recorder = startRecorder(newRecordingClient(f), d.netlog, nil, func(context.Context) {})
	defer func() { d.recorder.stop(); close(f.events) }()
	no := false
	for name, r := range map[string]*core.CommandResult{
		"getNetworkLog":        d.GetNetworkLog(&flow.GetNetworkLogStep{BaseStep: flow.BaseStep{StepType: flow.StepGetNetworkLog}}, core.MaxNetworkData),
		"getNetworkLog's mark": d.GetNetworkLog(&flow.GetNetworkLogStep{BaseStep: flow.BaseStep{StepType: flow.StepGetNetworkLog}, Entries: &no}, core.MaxNetworkData),
		"clearNetworkLog":      d.ClearNetworkLog(&flow.ClearNetworkLogStep{BaseStep: flow.BaseStep{StepType: flow.StepClearNetworkLog}}),
		"waitForResponse":      d.WaitForResponse(response("a", 5000), core.MaxNetworkData),
		"waitForNetworkIdle":   d.WaitForNetworkIdle(idleStep(0, 5000)),
		"waitForRequest": d.waitForRequest(&flow.WaitForRequestStep{
			BaseStep: flow.BaseStep{StepType: flow.StepWaitForRequest, TimeoutMs: 5000}, URL: "a", Since: "1"}),
		"holdNetwork":        d.HoldNetwork(&flow.HoldNetworkStep{BaseStep: flow.BaseStep{StepType: flow.StepHoldNetwork}, Name: "h", URL: "a"}),
		"waitForHeldRequest": d.WaitForHeldRequest(&flow.WaitForHeldRequestStep{BaseStep: flow.BaseStep{StepType: flow.StepWaitForHeldRequest}, Name: "h"}, core.MaxNetworkData),
		"releaseNetwork":     d.ReleaseNetwork(&flow.ReleaseNetworkStep{BaseStep: flow.BaseStep{StepType: flow.StepReleaseNetwork}, Name: "h"}),
	} {
		if r.Success || !strings.Contains(r.Error.Error(), "could not be started: Target.setAutoAttach: refused") {
			t.Errorf("%s: %+v", name, r)
		}
	}
}

// A frame whose recording was not turned on: the steps do not take the log
// for whole until the frame is gone, or Chrome answered after all.
func TestNetworkStepsWithAFrameNotRecorded(t *testing.T) {
	late := make(chan struct{})
	g, d := waitRig(t, NetworkLogConfig{}, func(_ context.Context, session, method string, _ any) ([]byte, error) {
		if method != "Network.enable" {
			return nil, nil
		}
		switch session {
		case "refuses":
			return nil, errors.New("refused")
		case "late":
			<-late
		}
		return nil, nil
	})
	read := func() *core.CommandResult {
		return d.GetNetworkLog(&flow.GetNetworkLogStep{BaseStep: flow.BaseStep{StepType: flow.StepGetNetworkLog}}, core.MaxNetworkData)
	}
	whole := func() bool { return g.l.whyPartial("T1") == nil }
	for _, c := range []struct {
		frame string
		mend  func()
	}{
		{"refuses", func() { g.detach("s1", "refuses") }},
		{"late", func() { close(late) }},
	} {
		if r := read(); !r.Success {
			t.Fatalf("before %s: %v", c.frame, r.Error)
		}
		g.attach("s1", c.frame, "F"+c.frame, "iframe")
		g.await("the failure of "+c.frame, func() bool { return !whole() })
		if r := read(); r.Success || !strings.Contains(r.Error.Error(), "the recording of one iframe: Network.enable: ") {
			t.Errorf("%s: getNetworkLog: %+v", c.frame, r)
		}
		no := false
		if r := d.GetNetworkLog(&flow.GetNetworkLogStep{Entries: &no}, core.MaxNetworkData); !r.Success {
			t.Errorf("%s: a mark: %v", c.frame, r.Error)
		}
		request := &flow.WaitForRequestStep{BaseStep: flow.BaseStep{TimeoutMs: 20}, URL: "*/none", Since: "1"}
		for name, r := range map[string]*core.CommandResult{
			"waitForNetworkIdle": d.WaitForNetworkIdle(idleStep(0, 50)),
			"waitForResponse":    d.WaitForResponse(response("*/none", 20), core.MaxNetworkData),
			"waitForRequest":     d.waitForRequest(request),
		} {
			if r.Success || !strings.Contains(r.Error.Error(), "did not turn on the recording of one iframe") {
				t.Errorf("%s: %s: %+v", c.frame, name, r)
			}
		}
		// Another tab's frame does not concern this tab's waits.
		if g.l.whyPartial("T2") != nil || g.l.whyPartial("") == nil {
			t.Error("the wrong tab is partial")
		}
		// What the frame did not break still matches, and the idle wait goes
		// on once the tab is whole.
		w := readWait(t, g.during(d.respondsTo(response("*/ok", 5000)), func() { g.fetch("ok"); g.answered("ok"); g.finish("s1", "ok") }))
		if w.Response == nil {
			t.Errorf("%s: %+v", c.frame, w)
		}
		if r := g.during(func() *core.CommandResult { return d.WaitForNetworkIdle(idleStep(50, 10000)) }, c.mend); !r.Success {
			t.Errorf("%s mended: %v", c.frame, r.Error)
		}
		g.await(c.frame+" to be whole", whole)
	}
}

// logWaits are the three waits on the log, for a request nothing makes.
func logWaits(d *Driver, ms int) map[string]func() *core.CommandResult {
	since := response("*/none", ms)
	since.Since = "1"
	return map[string]func() *core.CommandResult{
		"waitForResponse":    d.respondsTo(since),
		"waitForNetworkIdle": func() *core.CommandResult { return d.WaitForNetworkIdle(idleStep(ms/2, ms)) },
		"waitForRequest": func() *core.CommandResult {
			return d.waitForRequest(&flow.WaitForRequestStep{BaseStep: flow.BaseStep{StepType: flow.StepWaitForRequest, TimeoutMs: ms}, URL: "*/none", Since: "1"})
		},
	}
}

// A browser that died and a tab that crashed are not quiet: the waits fail
// at once, running or begun later. The log can still be read.
func TestNetworkWaitsOnADeadBrowser(t *testing.T) {
	ends := func(how, want string, end func(*logRig), after func(*logRig, *Driver)) {
		for name := range logWaits(nil, 0) {
			g, d := waitRig(t, NetworkLogConfig{}, nil)
			g.fetch("a")
			g.answered("a")
			g.finish("s1", "a")
			start := time.Now()
			check := func(when string, r *core.CommandResult) {
				t.Helper()
				if r.Success || !strings.Contains(r.Error.Error(), name+": "+want) || time.Since(start) > 5*time.Second {
					t.Errorf("%s, %s %s: %+v after %s", how, name, when, r, time.Since(start))
				}
			}
			check("running", g.during(logWaits(d, 20000)[name], func() { end(g) }))
			check("later", logWaits(d, 20000)[name]())
			if r := d.GetNetworkLog(&flow.GetNetworkLogStep{BaseStep: flow.BaseStep{StepType: flow.StepGetNetworkLog}}, core.MaxNetworkData); !r.Success || len(r.Data.(*core.NetworkLogResult).Entries) != 2 {
				t.Errorf("%s: the log reads %+v", how, r)
			}
			after(g, d)
		}
	}
	ends("the connection ended", "the browser is gone", (*logRig).hangUp, func(*logRig, *Driver) {})
	crash := func(target string) func(*logRig) {
		return func(g *logRig) {
			if g.emit("", "Target.targetCrashed", fmt.Sprintf(`{"targetId":%q,"status":"crashed","errorCode":5}`, target)) {
				t.Error("go-rod does not see the crash")
			}
		}
	}
	quiet := func(how string, d *Driver) {
		if r := d.WaitForNetworkIdle(idleStep(10, 5000)); !r.Success {
			t.Errorf("%s: %v", how, r.Error)
		}
	}
	ends("the tab crashed", "the tab crashed", crash("T1"), func(g *logRig, d *Driver) {
		g.attach("", "s2", "T2", "page")
		d.page.TargetID = "T2"
		quiet("another tab", d)
		d.page.TargetID = "T1"
		g.navigated("s1", "T1", "", "L2")
		quiet("navigated again", d)
		// One that is only sent may never commit: a 204, a download.
		crash("T1")(g)
		g.send("s1", "L3", "http://x/", "Document", "T1", "L3", "")
		g.answered("L3")
		if r := d.WaitForNetworkIdle(idleStep(10, 5000)); r.Success || !errors.Is(r.Error, errTabCrashed) {
			t.Errorf("a navigation that has not committed: %+v", r)
		}
		g.navigated("s1", "T1", "", "L3")
		g.finish("s1", "L3")
		quiet("committed", d)
	})
	g, d := waitRig(t, NetworkLogConfig{}, nil)
	g.attach("s1", "f", "F1", "iframe")
	if r := g.during(func() *core.CommandResult { return d.WaitForNetworkIdle(idleStep(50, 5000)) }, func() { crash("F1")(g) }); !r.Success {
		t.Errorf("a crashed frame ended the tab's wait: %v", r.Error)
	}
	// What ran in the frame and in its worker is over. What runs in the page,
	// and a navigation of the frame, which the browser goes on with, is not.
	g.navigated("f", "F1", "T1", "FL")
	g.attach("f", "w", "W1", "worker")
	g.send("f", "in-frame", "http://y/a", "Fetch", "F1", "FL", "")
	g.send("w", "in-worker", "http://y/b", "Fetch", "", "", "")
	g.send("f", "FL2", "http://y/next", "Document", "F1", "FL2", "")
	g.fetch("in-page")
	crash("F1")(g)
	g.wantInflight("FL2 in-page")

	// So is a document still coming in, of the frame or of one under it,
	// though the page's session or a sibling's told it.
	g, _ = waitRig(t, NetworkLogConfig{}, nil)
	g.send("s1", "FL", "http://y/doc", "Document", "F1", "FL", "")
	g.send("s1", "GL", "http://z/doc", "Document", "G1", "GL", "")
	g.attach("s1", "f", "F1", "iframe")
	g.navigated("f", "F1", "T1", "FL")
	g.attach("s1", "g", "G1", "iframe")
	g.navigated("g", "G1", "T1", "GL")
	g.emit("f", "Page.frameAttached", `{"frameId":"N1","parentFrameId":"F1"}`)
	g.send("s1", "NL", "http://y/nested", "Document", "N1", "NL", "")
	g.navigated("f", "N1", "F1", "NL")
	g.wantInflight("FL GL NL")
	crash("F1")(g)
	g.wantInflight("GL")

	// A crashed tab's too, or its worker's request would hold up the waits on
	// the next page. The navigation under way goes on.
	g, d = waitRig(t, NetworkLogConfig{}, nil)
	g.attach("s1", "w", "W1", "worker")
	g.send("w", "in-worker", "http://x/b", "Fetch", "", "", "")
	g.fetch("in-page")
	g.navigated("s1", "T1", "", "L1")
	g.send("s1", "L2", "http://x/next", "Document", "T1", "L2", "")
	crash("T1")(g)
	g.wantInflight("L2")
	g.navigated("s1", "T1", "", "L2")
	g.finish("s1", "L2")
	quiet("the page after a crash with a worker", d)
}

// A response that came by the timeout counts, though the headers told apart
// have not; so does a change the timer raced.
func TestNetworkWaitsLookOnceMoreAtTheTimeout(t *testing.T) {
	g, d := waitRig(t, NetworkLogConfig{}, nil)
	g.fetch("late")
	start := time.Now()
	w := readWait(t, g.during(d.respondsTo(response("*/late", 200)), func() { g.respond("s1", "late", 200, "") }))
	if took := time.Since(start); w.Response.Status != 200 || took >= extraInfoWait {
		t.Errorf("%+v after %s", w.Response, took)
	}
	// The same when the tab ends meanwhile.
	g.fetch("last")
	w = readWait(t, g.during(d.respondsTo(response("*/last", 5000)), func() { g.respond("s1", "last", 200, ""); g.hangUp() }))
	if w.Response.Status != 200 {
		t.Errorf("the browser ended after it: %+v", w.Response)
	}
	// Each look but the last says no.
	for range 20 {
		changed := make(chan struct{}, 1)
		looks := 0
		if err := d.networkWait(changed, 1, func(last bool) (bool, error, time.Duration) {
			looks++
			if looks == 1 {
				time.Sleep(3 * time.Millisecond) // the timer and the change are both ready
				changed <- struct{}{}
			}
			return last, nil, 0
		}); err != nil {
			t.Fatalf("after %d looks: %v", looks, err)
		}
	}
}

// What Chrome told before the crash of the tab counts, though it was the
// crash's doing; the crash is the answer to a wait that had none by then,
// whatever is told or read after it.
func TestNetworkWaitsEndedByACrash(t *testing.T) {
	respond := func(url, outcome string, body bool) func(*Driver) *core.CommandResult {
		return func(d *Driver) *core.CommandResult {
			s := response(url, 15000)
			s.Body, s.Outcome = body, outcome
			return d.WaitForResponse(s, core.MaxNetworkData)
		}
	}
	idle := func(d *Driver) *core.CommandResult { return d.WaitForNetworkIdle(idleStep(0, 15000)) }
	request := func(d *Driver) *core.CommandResult {
		return d.waitForRequest(&flow.WaitForRequestStep{BaseStep: flow.BaseStep{TimeoutMs: 15000}, URL: "*/b", Since: "1"})
	}
	answered := func(g *logRig) { g.answered("a") }
	canceled := func(g *logRig) {
		g.emit("s1", "Network.loadingFailed", `{"requestId":"a","errorText":"net::ERR_ABORTED","canceled":true}`)
	}
	workerGone := func(g *logRig) { g.detach("s1", "w") }
	var read chan struct{} // closed when the browser answers the body's read
	const (
		never  = iota // the crash's doing answers nothing
		told          // it does when told before the crash
		always        // before was the answer
	)
	for name, c := range map[string]struct {
		run     func(*Driver) *core.CommandResult
		before  func(*logRig) // in before the crash and what it does
		does    func(*logRig) // the crash's doing
		answers int
	}{
		"idle":               {run: idle, does: func(g *logRig) { canceled(g); workerGone(g) }, answers: told},
		"a request":          {run: request, does: func(g *logRig) { canceled(g); workerGone(g) }, answers: never},
		"a response":         {run: respond("*/a", "", false), does: canceled, answers: never},
		"a failure":          {run: respond("*/a", flow.OutcomeFailed, false), does: canceled, answers: told},
		"either":             {run: respond("*/a", flow.OutcomeAny, false), does: canceled, answers: told},
		"a body":             {run: respond("*/a", "", true), before: answered, does: canceled, answers: told},
		"a body, either":     {run: respond("*/a", flow.OutcomeAny, true), before: answered, does: func(*logRig) {}, answers: never},
		"a body in a worker": {run: respond("*/w", "", true), before: func(g *logRig) { g.respond("w", "in-worker", 200, "") }, does: workerGone, answers: told},
		"a body that is read": {run: respond("*/a", "", true), before: func(g *logRig) { answered(g); g.finish("s1", "a") }, does: func(g *logRig) {
			close(read)
			g.await("the read to fail", func() bool {
				for _, e := range g.entries() {
					if e.BodyError != "" {
						return true
					}
				}
				return false
			})
		}, answers: told},
		"a request in before it":  {run: request, before: func(g *logRig) { g.fetch("b") }, does: canceled, answers: always},
		"a response in before it": {run: respond("*/a", "", false), before: answered, does: canceled, answers: always},
	} {
		for _, order := range []string{"after the crash", "before the crash"} {
			ch := make(chan struct{})
			read = ch
			g, d := waitRig(t, NetworkLogConfig{Bodies: true}, func(ctx context.Context, _, method string, _ any) ([]byte, error) {
				if method != "Network.getResponseBody" {
					return nil, nil
				}
				select {
				case <-ch:
				case <-ctx.Done():
				}
				return nil, &rodcdp.Error{Code: -32000, Message: "Target crashed"}
			})
			g.attach("s1", "w", "W1", "worker")
			g.send("w", "in-worker", "http://x/w", "Fetch", "", "", "")
			g.fetch("a")
			crash := func() {
				g.emit("", "Target.targetCrashed", `{"targetId":"T1","status":"crashed","errorCode":5}`)
			}
			r := g.during(func() *core.CommandResult { return c.run(d) }, func() {
				if c.before != nil {
					c.before(g)
				}
				if order == "after the crash" {
					crash()
					c.does(g)
				} else {
					c.does(g)
					crash()
				}
			})
			if c.answers == always || c.answers == told && order == "before the crash" {
				if !r.Success {
					t.Errorf("%s, its doing told %s: %v", name, order, r.Error)
				}
			} else if r.Success || !errors.Is(r.Error, errTabCrashed) {
				t.Errorf("%s, its doing told %s: %+v", name, order, r)
			}
			if r := d.WaitForNetworkIdle(idleStep(0, 15000)); r.Success || !errors.Is(r.Error, errTabCrashed) {
				t.Errorf("%s: the next step: %+v", name, r)
			}
		}
	}
}

// The close of the tab is the answer to a wait that had none by then,
// whatever that close does to its requests, workers and body reads.
func TestNetworkWaitsEndedByAClose(t *testing.T) {
	body := func(url string) func(*Driver) *core.CommandResult {
		return func(d *Driver) *core.CommandResult {
			s := response(url, 15000)
			s.Body = true
			return d.WaitForResponse(s, core.MaxNetworkData)
		}
	}
	idle := func(d *Driver) *core.CommandResult { return d.WaitForNetworkIdle(idleStep(0, 15000)) }
	ask := func(g *logRig, id string) { g.fetch(id); g.answered(id); g.finish("s1", id) }
	reading := func(g *logRig, n int) {
		g.await("the reads", func() bool { return g.f.count("s1", "Network.getResponseBody") == n })
	}
	closes := func(g *logRig) { g.detach("", "s1") }
	for name, c := range map[string]struct {
		run    func(*Driver) *core.CommandResult
		before func(*logRig)
		closes func(g *logRig, gone chan struct{})
	}{
		"a body that is read": {body("*/a"), func(g *logRig) { ask(g, "a"); reading(g, 1) }, func(g *logRig, _ chan struct{}) { closes(g) }},
		"a body in the queue": {body("*/a"), func(g *logRig) {
			for i := range maxBodyReaders {
				ask(g, fmt.Sprint("other", i))
			}
			reading(g, maxBodyReaders)
			ask(g, "a")
		}, func(g *logRig, _ chan struct{}) { closes(g) }},
		"a body in a worker": {body("*/w"), func(g *logRig) { g.respond("w", "in-worker", 200, "") }, func(g *logRig, _ chan struct{}) { closes(g) }},
		"idle":               {idle, func(*logRig) {}, func(g *logRig, _ chan struct{}) { closes(g) }},
		// Chrome refuses the read before the close is noted.
		"a body read too late": {body("*/a"), func(g *logRig) { ask(g, "a"); reading(g, 1) }, func(g *logRig, gone chan struct{}) {
			close(gone)
			g.await("the read to fail", func() bool {
				for _, e := range g.entries() {
					if e.BodyError != "" {
						return true
					}
				}
				return false
			})
			closes(g)
		}},
	} {
		for range 10 {
			gone := make(chan struct{})
			g, d := waitRig(t, NetworkLogConfig{Bodies: true}, func(ctx context.Context, _, method string, _ any) ([]byte, error) {
				if method != "Network.getResponseBody" {
					return nil, nil
				}
				select {
				case <-gone:
					return nil, &rodcdp.Error{Code: -32001, Message: "Session with given id not found."}
				case <-ctx.Done():
					return nil, ctx.Err()
				}
			})
			g.attach("s1", "w", "W1", "worker")
			g.send("w", "in-worker", "http://x/w", "Fetch", "", "", "")
			r := g.during(func() *core.CommandResult { return c.run(d) }, func() { c.before(g); c.closes(g, gone) })
			if r.Success || !errors.Is(r.Error, errTabClosed) {
				t.Errorf("%s: %+v", name, r)
			}
		}
	}
}

// deadSocket is the browser's end of go-rod's real client. It answers every
// call but a body's read, until down is closed; sent is told of that read.
type deadSocket struct {
	answers    chan []byte
	sent, down chan struct{}
}

func (s *deadSocket) Send(data []byte) error {
	var call struct {
		ID     int
		Method string
	}
	if err := json.Unmarshal(data, &call); err != nil {
		return err
	}
	if call.Method == "Network.getResponseBody" {
		close(s.sent)
		return nil
	}
	s.answers <- []byte(fmt.Sprintf(`{"id":%d,"result":{}}`, call.ID))
	return nil
}

func (s *deadSocket) Read() ([]byte, error) {
	select {
	case data := <-s.answers:
		return data, nil
	case <-s.down:
		return nil, io.EOF
	}
}

// A browser that dies while a body is read is no answer to the wait for it.
// go-rod tells the calls under way of it before the end of the events.
func TestNetworkWaitEndedWhileABodyIsRead(t *testing.T) {
	step := response("*/a", 15000)
	step.Body = true
	check := func(how string, g *logRig, r *core.CommandResult) {
		t.Helper()
		if r.Success || !errors.Is(r.Error, errBrowserGone) {
			t.Errorf("%s: %+v", how, r)
		}
		g.await("why there is no body", func() bool {
			for _, e := range g.entries() {
				if e.Type == entryResponse && strings.Contains(e.BodyError, "the browser is gone") {
					return true
				}
			}
			return false
		})
	}
	ask := func(g *logRig) { g.fetch("a"); g.answered("a"); g.finish("s1", "a") }
	g, d := waitRig(t, NetworkLogConfig{Bodies: true}, func(_ context.Context, _, method string, _ any) ([]byte, error) {
		if method == "Network.getResponseBody" {
			return nil, io.EOF
		}
		return nil, nil
	})
	check("the events go on", g, g.during(d.respondsTo(step), func() { ask(g) }))

	s := &deadSocket{answers: make(chan []byte, 64), sent: make(chan struct{}), down: make(chan struct{})}
	real := newSocketClient(s)
	l := newNetworkLog(NetworkLogConfig{Bodies: true})
	g = &logRig{t: t, l: l, r: startRecorder(newRecordingClient(real), l, nil, func(context.Context) {})}
	defer func() { l.close(); g.r.stop() }()
	g.attach("", "s1", "T1", "page")
	d.netlog = l
	check("go-rod's client", g, g.during(d.respondsTo(step), func() { ask(g); <-s.sent; close(s.down) }))
}

// A watch whose tab crashed, closed or lost its browser has the answer it had
// then, however late the step looks and whatever its entries became.
func TestNetworkWatchesKeepTheirLastAnswer(t *testing.T) {
	for how, end := range map[string]struct {
		do   func(*logRig)
		want error
	}{
		"crash": {func(g *logRig) { g.l.targetCrashed("T1") }, errTabCrashed},
		"close": {func(g *logRig) { g.detach("", "s1") }, errTabClosed},
		"gone":  {func(g *logRig) { g.l.browserGone() }, errBrowserGone},
	} {
		g := newLogRig(t, NetworkLogConfig{}, nil)
		now := time.Unix(100, 0)
		g.l.now = func() time.Time { return now }
		watch := func(id string, body bool) *responseWatch {
			return g.l.watchResponse(requestMatch{url: "*/" + id}, "T1", flow.OutcomeResponse, body)
		}
		idle := func(ms, inflight int) *idleWatch { return g.l.watchIdle("T1", nil, inflight, msDuration(ms)) }
		failed, late, running, plain := watch("failed", true), watch("late", true), watch("running", true), watch("plain", false)
		for _, id := range []string{"failed", "late", "running", "plain"} {
			g.fetch(id)
			g.respond("s1", id, 200, "")
		}
		quiet, short, busy := idle(1000, 4), idle(1001, 4), idle(0, 3)
		failedEntry, lateEntry := failed.response, late.response
		g.l.setBody(failedEntry, "", false, "too large")
		now = now.Add(time.Second)
		end.do(g)
		g.l.setBody(failedEntry, "", false, "changed")
		g.l.setBody(lateEntry, "", false, "changed")
		now = now.Add(time.Minute)

		for name, c := range map[string]struct {
			w        *responseWatch
			answered bool
			bodyErr  string
		}{"failed": {failed, true, "too large"}, "late": {late, false, ""}, "running": {running, false, ""}, "plain": {plain, true, ""}} {
			for _, last := range []bool{false, true} {
				_, answer, again, over := c.w.state(last)
				if over != end.want || again != 0 || (answer != nil) != c.answered || answer != nil && answer.BodyError != c.bodyErr {
					t.Errorf("%s, %s: %+v, %v, %v", how, name, answer, again, over)
				}
			}
			c.w.stop()
		}
		for name, c := range map[string]struct {
			w    *idleWatch
			done bool
		}{"quiet": {quiet, true}, "quiet too short": {short, false}, "busy": {busy, false}} {
			if _, done, again, _, over := c.w.state(); done != c.done || again != 0 || over != end.want {
				t.Errorf("%s, %s: %v, %v, %v", how, name, done, again, over)
			}
		}
	}

	// Quiet while a frame is not recorded says nothing.
	g := newLogRig(t, NetworkLogConfig{}, nil)
	w := g.l.watchIdle("T1", nil, 0, 0)
	g.l.mu.Lock()
	g.l.broken[&netSession{tab: g.l.tabs["T1"], kind: sourceIframe}] = errors.New("no")
	g.l.mu.Unlock()
	g.l.targetCrashed("T1")
	if _, done, _, _, over := w.state(); done || over != errTabCrashed {
		t.Errorf("a frame not recorded: %v, %v", done, over)
	}
	// A watch that was over before it began had none, whatever ends next.
	w = g.l.watchIdle("T1", nil, 0, 0)
	g.l.browserGone()
	if _, done, _, _, over := w.state(); done || over != errTabCrashed {
		t.Errorf("begun after the crash: %v, %v", done, over)
	}
}

// The failure of the request a redirect led to is not the redirect's.
func TestWaitForResponseKeepsARedirectsAnswer(t *testing.T) {
	g := newLogRig(t, NetworkLogConfig{}, nil)
	w := g.l.watchResponse(requestMatch{url: "*/a"}, "T1", flow.OutcomeAny, true)
	defer w.stop()
	g.fetch("a")
	g.send("s1", "a", "http://x/b", "Fetch", "T1", "L1", `,"redirectHasExtraInfo":true,"redirectResponse":{"status":302,"headers":{}}`)
	g.emit("s1", "Network.loadingFailed", `{"requestId":"a","errorText":"net::ERR_ABORTED","canceled":true}`)
	_, answer, _, _ := w.state(true)
	if answer == nil || answer.Status != 302 || answer.BodyError != "a redirect's body is not kept" {
		t.Errorf("the redirect: %+v", answer)
	}
}
