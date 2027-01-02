package cdp

// maestro-d addition. This file is not part of upstream maestro-runner.
// How the network log (netlog.go) hears of the browser's traffic: CDP
// sessions of its own, one per tab, frame and worker, which Chrome opens
// itself (Target.setAutoAttach) and holds until each is set up, so a
// target's first request is recorded. A target gets its whole set-up at once,
// ending with the call that lets it run (setUp): a tab opened by
// target=_blank or noopener answers nothing before that. The init scripts
// (initscript.go) are installed on the same sessions.
//
// recordingClient sits between go-rod and the real CDP client. Its one
// goroutine reads the events in arrival order and hands those of the
// recorder's sessions to the recorder: go-rod would copy each to every
// subscriber of every tab. That goroutine makes no CDP call, because the
// replies come through the same reader. The same goroutine hands the paused
// requests to the interceptor (fetch.go).

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"math"
	"net/http"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/core"
	rodcdp "github.com/go-rod/rod/lib/cdp"
	"github.com/go-rod/rod/lib/proto"
)

// recordCallWait bounds each call the recorder makes: a session's set-up, a
// body read, and one pass over the network conditions. Tests shorten it.
var recordCallWait = 5 * time.Second

const (
	// recordStopWait bounds how long Close waits for the recorder.
	recordStopWait = time.Second

	// maxPostData is the longest request body Chrome sends with its event.
	maxPostData = 1 << 20

	// What Chrome may keep of response bodies: for all the sessions of a
	// browser, for a tab, for a frame or worker, and for one body.
	bodyBudget       = 128 << 20
	bodyShareTab     = 32 << 20
	bodyShareOther   = 8 << 20
	maxBodyResource  = 8 << 20
	maxBodyReaders   = 4
	maxBodyReadQueue = 1000
)

// recordingClient is the CDP client go-rod gets.
type recordingClient struct {
	postingClient
	events chan *rodcdp.Event
	rec    atomic.Pointer[networkRecorder]
	fetch  atomic.Pointer[interceptor]
	tap    *devtoolsTap // under the client (devtools_tap.go)
	mice   *mousePlaces // pointerhold.go
}

func newRecordingClient(real postingClient) *recordingClient {
	c := &recordingClient{postingClient: real, events: make(chan *rodcdp.Event), mice: &mousePlaces{}}
	go func() {
		defer close(c.events)
		var nth int64 // as the connection counts them (eventsRead)
		for e := range real.Event() {
			nth++
			i := c.fetch.Load()
			if i != nil && i.take(e, nth) {
				continue
			}
			r := c.rec.Load()
			recorded := r != nil && r.take(e)
			if i != nil {
				i.hearNews()
			}
			if !recorded {
				c.events <- e
			}
		}
		if i := c.fetch.Load(); i != nil {
			i.lose()
		}
		// With no recorder yet, startRecorder's call fails instead.
		if r := c.rec.Load(); r != nil {
			r.log.browserGone()
		}
	}()
	return c
}

// Call notes where each mouse event that Chrome took left its tab's mouse. A
// node whose document is gone is answered as an object that is: go-rod takes the
// other answer for a frame between two documents, and asks for the document in
// the node, an <iframe>, again and again, past the end of the caller's context.
func (c *recordingClient) Call(ctx context.Context, sessionID, method string, params any) ([]byte, error) {
	res, err := c.postingClient.Call(ctx, sessionID, method, params)
	switch asked := params.(type) {
	case proto.InputDispatchMouseEvent:
		if err == nil {
			c.mice.moved(sessionID, proto.NewPoint(asked.X, asked.Y))
		}
	case proto.DOMDescribeNode:
		if asked.ObjectID != "" && errors.Is(err, rodcdp.ErrCtxNotFound) {
			err = rodcdp.ErrObjNotFound
		}
	}
	return res, err
}

// Event is what go-rod reads: every event but the recorder's sessions' and the
// interceptor's pauses.
func (c *recordingClient) Event() <-chan *rodcdp.Event { return c.events }

// netSession is one recorded CDP session.
type netSession struct {
	id     string
	target string
	kind   string // a source: page, iframe, worker, shared_worker, service_worker
	parent *netSession
	tab    *netTab // nil for a shared or service worker, and what is under one

	ctx    context.Context // ends with the session
	cancel context.CancelFunc
	share  int // of bodyBudget
}

// under says whether s is target's session or one below it.
func (s *netSession) under(target string) bool {
	for ; s != nil; s = s.parent {
		if s.target == target {
			return true
		}
	}
	return false
}

// networkRecorder feeds a networkLog. sessions, targets and shared belong
// to the goroutine that calls take.
type networkRecorder struct {
	client  postingClient
	log     *networkLog
	scripts *initScripts
	fetch   *interceptor // told of the frames with a session of their own
	// reapply applies the network conditions in force again; conditions asks
	// for it, once however many ask.
	reapply    func(context.Context)
	conditions chan struct{}

	ctx    context.Context
	cancel context.CancelFunc
	// mu guards stopped: run adds nothing to wg once stop waits on it.
	mu      sync.Mutex
	stopped bool
	wg      sync.WaitGroup
	// off is set when auto-attach failed: nothing more is recorded, but a
	// target that waits is still let run.
	off atomic.Bool

	sessions map[string]*netSession
	targets  map[string]*netSession
	shared   int // of bodyBudget

	bodies bodyReader
}

// startRecorder records the browser behind client into l, and installs scripts
// in every tab from the first on. When auto-attach fails nothing is recorded
// or installed, and the browser works as before: Chrome may still do what it
// did not answer in time, so the recorder goes on letting the targets run that
// wait for it.
func startRecorder(client *recordingClient, l *networkLog, scripts []core.InitScript, reapply func(context.Context)) *networkRecorder {
	ctx, cancel := context.WithCancel(context.Background())
	r := &networkRecorder{client: client.postingClient, log: l, scripts: newInitScripts(client.postingClient, scripts),
		fetch: client.fetch.Load(), reapply: reapply, conditions: make(chan struct{}, 1),
		ctx: ctx, cancel: cancel, sessions: map[string]*netSession{}, targets: map[string]*netSession{}}
	r.bodies.r = r
	r.run(func() {
		for {
			select {
			case <-ctx.Done():
				return
			case <-r.conditions:
				r.reapply(ctx)
			}
		}
	})
	client.rec.Store(r)
	if _, err := r.call(ctx, "", "Target.setAutoAttach", autoAttach([]targetFilter{{Type: "page"}, {Type: "shared_worker"}, {Type: "service_worker"}})); err != nil {
		r.off.Store(true)
		l.turnedOff(err)
		log.Printf("[browser] the network log records nothing: %v", err)
	}
	return r
}

// run starts fn on a goroutine that stop waits for. It says no, and starts
// nothing, once the recorder has stopped.
func (r *networkRecorder) run(fn func()) bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.stopped {
		return false
	}
	r.wg.Add(1)
	go func() {
		defer r.wg.Done()
		fn()
	}()
	return true
}

// stop ends the recorder's goroutines and calls.
func (r *networkRecorder) stop() {
	if r == nil {
		return
	}
	r.cancel()
	r.mu.Lock()
	r.stopped = true
	r.mu.Unlock()
	done := make(chan struct{})
	go func() {
		r.wg.Wait()
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(recordStopWait):
	}
}

// call makes one CDP call within recordCallWait and the allowance of the
// scripts that share the connection. One whose time is up is given up, and is
// not sent any more if it was still to be.
func (r *networkRecorder) call(ctx context.Context, session, method string, params any) ([]byte, error) {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	c := r.client.post(ctx, session, method, params, nil)
	r.client.load().wait(ctx, recordCallWait, []*pendingCall{c})
	if !c.ended() && ctx.Err() != nil {
		return nil, fmt.Errorf("%s: %w", method, ctx.Err())
	}
	if err := c.failure(); err != nil {
		return nil, err
	}
	return c.result, nil
}

// allowance is what a wait for a call made now may take beyond its own time:
// the calls posted before it are written first.
func (r *networkRecorder) allowance() time.Duration {
	if r == nil {
		return 0
	}
	return r.client.load().now()
}

type targetFilter struct {
	Type    string `json:"type,omitempty"`
	Exclude bool   `json:"exclude,omitempty"`
}

// autoAttach is Target.setAutoAttach's parameters.
func autoAttach(filter []targetFilter) map[string]any {
	return map[string]any{"autoAttach": true, "waitForDebuggerOnStart": true, "flatten": true, "filter": filter}
}

// The events the recorder reads, with the fields it uses.
type (
	cdpHeaders map[string]string

	cdpResponse struct {
		URL          string     `json:"url"`
		Status       int        `json:"status"`
		StatusText   string     `json:"statusText"`
		Headers      cdpHeaders `json:"headers"`
		MimeType     string     `json:"mimeType"`
		FromDisk     bool       `json:"fromDiskCache"`
		FromPrefetch bool       `json:"fromPrefetchCache"`
		Timing       *cdpTiming `json:"timing"`
		Opcode       float64    `json:"opcode"`
		PayloadData  string     `json:"payloadData"`
	}

	cdpTiming struct {
		RequestTime  float64 `json:"requestTime"`
		DNSStart     float64 `json:"dnsStart"`
		DNSEnd       float64 `json:"dnsEnd"`
		ConnectStart float64 `json:"connectStart"`
		ConnectEnd   float64 `json:"connectEnd"`
		SSLStart     float64 `json:"sslStart"`
		SSLEnd       float64 `json:"sslEnd"`
		SendEnd      float64 `json:"sendEnd"`
		HeadersEnd   float64 `json:"receiveHeadersEnd"`
	}

	cdpRequest struct {
		URL         string     `json:"url"`
		Method      string     `json:"method"`
		Headers     cdpHeaders `json:"headers"`
		PostData    *string    `json:"postData"`
		HasPostData bool       `json:"hasPostData"`
	}

	// cdpNetworkEvent holds the fields of every Network event used here.
	cdpNetworkEvent struct {
		RequestID            string       `json:"requestId"`
		LoaderID             string       `json:"loaderId"`
		FrameID              string       `json:"frameId"`
		Type                 string       `json:"type"`
		Timestamp            float64      `json:"timestamp"`
		Request              *cdpRequest  `json:"request"`
		RedirectResponse     *cdpResponse `json:"redirectResponse"`
		RedirectHasExtraInfo bool         `json:"redirectHasExtraInfo"`
		Response             *cdpResponse `json:"response"`
		HasExtraInfo         bool         `json:"hasExtraInfo"`
		Headers              cdpHeaders   `json:"headers"`
		ErrorText            string       `json:"errorText"`
		Canceled             bool         `json:"canceled"`
		BlockedReason        string       `json:"blockedReason"`
		URL                  string       `json:"url"`
		ErrorMessage         string       `json:"errorMessage"`
	}

	cdpFrameEvent struct {
		FrameID       string `json:"frameId"`
		ParentFrameID string `json:"parentFrameId"`
		Reason        string `json:"reason"`
		Frame         *struct {
			ID       string `json:"id"`
			ParentID string `json:"parentId"`
			LoaderID string `json:"loaderId"`
		} `json:"frame"`
	}

	cdpTargetEvent struct {
		SessionID  string `json:"sessionId"`
		TargetInfo struct {
			TargetID string `json:"targetId"`
			Type     string `json:"type"`
			URL      string `json:"url"`
		} `json:"targetInfo"`
		TargetID string `json:"targetId"` // targetDestroyed's and targetCrashed's
		Waiting  bool   `json:"waitingForDebugger"`
	}
)

// take handles e when it is a recorded session's, and says so. An attach or
// detach outside those sessions is go-rod's to see too.
func (r *networkRecorder) take(e *rodcdp.Event) bool {
	s := r.sessions[e.SessionID]
	if s == nil {
		if e.SessionID == "" {
			r.targetEvent(nil, e)
		}
		return false
	}
	switch {
	case strings.HasPrefix(e.Method, "Target."):
		r.targetEvent(s, e)
	case strings.HasPrefix(e.Method, "Page.frame"):
		r.frameEvent(s, e)
	case strings.HasPrefix(e.Method, "Network."):
		if record := networkEvents[e.Method]; record != nil {
			var ev cdpNetworkEvent
			if err := json.Unmarshal(e.Params, &ev); err != nil {
				log.Printf("[browser] network log: %s: %v", e.Method, err)
				return true
			}
			record(r, s, &ev)
		}
	}
	return true
}

func (r *networkRecorder) targetEvent(parent *netSession, e *rodcdp.Event) {
	switch e.Method {
	case "Target.attachedToTarget", "Target.detachedFromTarget":
	case "Target.targetDestroyed", "Target.targetCrashed": // go-rod has the browser announce these
	default:
		return
	}
	var ev cdpTargetEvent
	if err := json.Unmarshal(e.Params, &ev); err != nil {
		log.Printf("[browser] network log: %s: %v", e.Method, err)
		return
	}
	switch e.Method {
	case "Target.targetDestroyed":
		r.log.targetDestroyed(ev.TargetID)
		return
	case "Target.targetCrashed":
		r.log.targetCrashed(ev.TargetID)
		return
	case "Target.detachedFromTarget":
		if s := r.sessions[ev.SessionID]; s != nil {
			r.detached(s)
		}
		return
	}
	r.attached(parent, &ev)
}

// attached takes on a session Chrome opened for the recorder. go-rod's own
// are announced too, on the browser's session: the recorder's came first,
// because a new target waits for it.
func (r *networkRecorder) attached(parent *netSession, ev *cdpTargetEvent) {
	kind := ev.TargetInfo.Type
	recorded := false
	switch kind {
	case sourcePage, sourceSharedWorker, sourceServiceWorker:
		recorded = parent == nil
	case sourceIframe, sourceWorker:
		recorded = parent != nil
	}
	if !recorded || r.targets[ev.TargetInfo.TargetID] != nil || r.off.Load() || r.ctx.Err() != nil {
		if ev.Waiting {
			r.goCall(ev.SessionID, "Runtime.runIfWaitingForDebugger")
		}
		return
	}
	s := &netSession{id: ev.SessionID, target: ev.TargetInfo.TargetID, kind: kind, parent: parent}
	s.ctx, s.cancel = context.WithCancel(r.ctx)
	if r.log.cfg.Bodies {
		share := bodyShareOther
		if kind == sourcePage {
			share = bodyShareTab
		}
		if r.shared+share <= bodyBudget {
			s.share = share
			r.shared += share
		}
	}
	r.sessions[s.id] = s
	r.targets[s.target] = s
	r.log.sessionStarted(s)
	r.setUp(s, ev.TargetInfo.URL)
}

// goCall makes a call nobody waits for.
func (r *networkRecorder) goCall(session, method string) {
	r.client.post(r.ctx, session, method, nil, nil)
}

// setUp turns on the events of s, installs the init scripts and lets its
// target run. It posts all the calls and waits for none: Chrome does them in
// order, so the events are on and the scripts there before the target runs,
// and it runs whatever failed before. A failure costs the target's log, never
// the page. What a hold asks of a frame is the interceptor's call, and its
// failure costs the log nothing. url is the target's as it started.
func (r *networkRecorder) setUp(s *netSession, url string) {
	post := func(method string, params any) *pendingCall { return r.client.post(s.ctx, s.id, method, params, nil) }
	calls := []*pendingCall{post("Network.enable", map[string]any{
		"maxTotalBufferSize": s.share, "maxResourceBufferSize": min(s.share, maxBodyResource), "maxPostDataSize": maxPostData,
	})}
	var scripts *scriptSession
	if s.kind == sourcePage || s.kind == sourceIframe {
		calls = append(calls, post("Page.enable", nil))
		scripts = r.scripts.open(s)
	}
	if s.kind == sourceIframe {
		r.fetch.frameStarted(s, url)
	}
	calls = append(calls, post("Target.setAutoAttach", autoAttach([]targetFilter{
		{Type: "browser", Exclude: true}, {Type: "tab", Exclude: true},
		{Type: sourceServiceWorker, Exclude: true}, {Type: sourceSharedWorker, Exclude: true}, {},
	})), post("Runtime.runIfWaitingForDebugger", nil))
	r.run(func() { r.awaitSetUp(s, calls, scripts) })
}

// awaitSetUp waits for the answers to s's set-up. The log knows of a failure
// (networkLog.broken), and of calls that are not answered in time until they
// are.
func (r *networkRecorder) awaitSetUp(s *netSession, calls []*pendingCall, scripts *scriptSession) {
	all := calls
	if scripts != nil {
		all = slices.Concat(scripts.setUp, calls)
	}
	inTime := r.client.load().wait(s.ctx, recordCallWait, all)
	if scripts != nil {
		close(scripts.settled)
	}
	failure := func() error {
		var errs []error
		for _, c := range calls {
			errs = append(errs, c.failure())
		}
		return errors.Join(errs...)
	}
	err := failure()
	if err == nil || s.ctx.Err() != nil {
		return
	}
	log.Printf("[browser] network log: a %s is not fully recorded: %v", s.kind, err)
	r.log.setUpEnded(s, err)
	if !inTime {
		for _, c := range calls {
			<-c.done // s.ctx ends it too
		}
		r.log.setUpEnded(s, failure())
	}
}

// detached forgets s and the sessions under it. A tab's watches end first:
// what its end does to the rest is no answer to a wait.
func (r *networkRecorder) detached(s *netSession) {
	r.log.tabEnded(s)
	for _, c := range r.sessions {
		if c.parent == s {
			r.detached(c)
		}
	}
	delete(r.sessions, s.id)
	delete(r.targets, s.target)
	r.shared -= s.share
	r.scripts.close(s)
	s.cancel()
	r.bodies.end(s, "its page or worker ended first")
	r.log.sessionEnded(s)
	// The end of a session with Network on clears the connection override
	// of its renderer process, except a dedicated worker's.
	if s.kind != sourceWorker {
		r.reapplyConditions()
	}
}

// reapplyConditions asks for the network conditions in force to be applied
// again. It never waits.
func (r *networkRecorder) reapplyConditions() {
	select {
	case r.conditions <- struct{}{}:
	default:
	}
}

func (r *networkRecorder) frameEvent(s *netSession, e *rodcdp.Event) {
	var ev cdpFrameEvent
	if err := json.Unmarshal(e.Params, &ev); err != nil {
		log.Printf("[browser] network log: %s: %v", e.Method, err)
		return
	}
	switch e.Method {
	case "Page.frameAttached":
		r.log.frameAttached(s, ev.FrameID, ev.ParentFrameID)
	case "Page.frameNavigated":
		if ev.Frame != nil {
			r.log.frameNavigated(s, ev.Frame.ID, ev.Frame.ParentID, ev.Frame.LoaderID)
		}
	case "Page.frameDetached":
		if ev.Reason != "swap" { // moved to a session of its own
			r.log.frameDetached(ev.FrameID)
		}
	}
}

// networkEvents are the Network events recorded. The others, dataReceived
// above all, are dropped undecoded.
var networkEvents = map[string]func(*networkRecorder, *netSession, *cdpNetworkEvent){
	"Network.requestWillBeSent": func(r *networkRecorder, s *netSession, ev *cdpNetworkEvent) { r.log.requestSent(s, ev) },
	"Network.requestWillBeSentExtraInfo": func(r *networkRecorder, _ *netSession, ev *cdpNetworkEvent) {
		r.log.extraInfo(ev, false)
	},
	"Network.requestServedFromCache": func(r *networkRecorder, _ *netSession, ev *cdpNetworkEvent) {
		r.log.servedFromCache(ev.RequestID)
	},
	"Network.responseReceived": func(r *networkRecorder, _ *netSession, ev *cdpNetworkEvent) { r.log.responseReceived(ev) },
	"Network.responseReceivedExtraInfo": func(r *networkRecorder, _ *netSession, ev *cdpNetworkEvent) {
		r.log.extraInfo(ev, true)
	},
	"Network.loadingFinished": func(r *networkRecorder, s *netSession, ev *cdpNetworkEvent) {
		if e := r.log.loadingFinished(ev); e != nil {
			r.bodies.add(s, e)
		}
	},
	"Network.loadingFailed":    func(r *networkRecorder, _ *netSession, ev *cdpNetworkEvent) { r.log.loadingFailed(ev) },
	"Network.webSocketCreated": func(r *networkRecorder, s *netSession, ev *cdpNetworkEvent) { r.log.socketCreated(s, ev) },
	"Network.webSocketHandshakeResponseReceived": func(r *networkRecorder, _ *netSession, ev *cdpNetworkEvent) {
		r.log.socketEvent(ev, "handshake")
	},
	"Network.webSocketFrameSent": func(r *networkRecorder, _ *netSession, ev *cdpNetworkEvent) {
		r.log.socketEvent(ev, "frameSent")
	},
	"Network.webSocketFrameReceived": func(r *networkRecorder, _ *netSession, ev *cdpNetworkEvent) {
		r.log.socketEvent(ev, "frameReceived")
	},
	"Network.webSocketFrameError": func(r *networkRecorder, _ *netSession, ev *cdpNetworkEvent) {
		r.log.socketEvent(ev, "error")
	},
	"Network.webSocketClosed": func(r *networkRecorder, _ *netSession, ev *cdpNetworkEvent) {
		r.log.socketEvent(ev, "closed")
	},
}

// ---- the log's side of the events ----

// newRecord is a record for a request s reported.
func (s *netSession) newRecord(ev *cdpNetworkEvent) *netRecord {
	rec := &netRecord{id: ev.RequestID, session: s, tab: s.tab, source: s.kind}
	if s.kind == sourcePage || s.kind == sourceIframe {
		rec.frame, rec.loader = ev.FrameID, ev.LoaderID
		if ev.FrameID != "" && s.tab != nil {
			rec.source = sourceIframe
			if ev.FrameID == s.tab.id {
				rec.source = sourcePage
			}
		}
	}
	return rec
}

// navigates says whether rec is a navigation of its frame, whose document is
// loader, that has not committed yet.
func (rec *netRecord) navigates(loader string) bool {
	return rec.id == rec.loader && rec.loader != loader && rec.resourceType == "Document"
}

func (l *networkLog) requestSent(s *netSession, ev *cdpNetworkEvent) {
	if ev.Request == nil || strings.HasPrefix(ev.Request.URL, "data:") {
		return
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.closed {
		return
	}
	rec := l.records[ev.RequestID]
	switch {
	case ev.RedirectResponse != nil:
		if rec == nil { // gone: past a limit
			return
		}
		l.respond(rec, ev.RedirectResponse, ev.Timestamp, ev.RedirectHasExtraInfo, true)
		l.land(rec)
		if rec.gone { // its answer alone was over the ring's bounds
			return
		}
		rec.hops = append(rec.hops, &netHop{})
		rec.redirects++
		rec.mocked, rec.blocked, rec.cached = false, false, false
	case rec != nil && rec.session != s && rec.url == ev.Request.URL:
		return // one request, told by a second session too
	default:
		rec = s.newRecord(ev)
		l.follow(rec)
		if rec.frame != "" && l.frames[rec.frame] == nil {
			parent := s.target
			if rec.frame == parent && s.parent != nil {
				parent = s.parent.target
			}
			l.frameLocked(rec.frame, parent, s)
		}
	}
	rec.url, rec.method, rec.resourceType = ev.Request.URL, ev.Request.Method, ev.Type
	rec.preflight = isPreflight(rec.method, ev.Request.Headers)
	rec.started = ev.Timestamp
	e := &netEntry{Type: entryRequest, Method: rec.method, ResourceType: rec.resourceType, Headers: ev.Request.Headers}
	switch post := ev.Request.PostData; {
	case post != nil:
		text, cut := cutText(*post, l.cfg.MaxPayloadBytes, false)
		e.PostData, e.PostDataTruncated = &text, cut
	case ev.Request.HasPostData:
		e.PostDataTruncated = true // Chrome left it out: over maxPostData
	}
	hop := rec.hop()
	hop.request, hop.seq, hop.time = e, l.next, entryTime(l.now())
	if m := l.holds.unheardMark(rec.id, rec.url, rec.redirects > 0); m != nil {
		l.showHold(rec, hop, m)
	}
	l.append(rec, e)
	if rec.gone {
		return
	}
	rec.seq, rec.time = e.Seq, time.Time(e.Time)
	l.takeWaiting(rec)
	// One already over (its document was replaced) stays out.
	if !rec.finished && rec.resourceType != "WebSocket" && rec.resourceType != "EventSource" {
		l.takeOff(rec)
	}
}

// isPreflight reports whether a request is the OPTIONS the browser sends
// before a cross-origin one. Chrome gives it no type of its own, and lets no
// script set this header.
func isPreflight[V any](method string, headers map[string]V) bool {
	if method != http.MethodOptions {
		return false
	}
	for k := range headers {
		if strings.EqualFold(k, "Access-Control-Request-Method") {
			return true
		}
	}
	return false
}

// respond records r as the answer of rec's current hop. mu is held.
func (l *networkLog) respond(rec *netRecord, r *cdpResponse, at float64, extraInfo, finished bool) {
	h := rec.hop()
	cached := rec.cached || r.FromDisk || r.FromPrefetch
	e := &netEntry{Type: entryResponse, Method: rec.method, Status: r.Status, StatusText: r.StatusText,
		Headers: mergeHeaders(r.Headers, h.early), MimeType: r.MimeType, FromCache: &cached, Finished: &finished,
		Mocked: rec.mocked, Timing: responseTiming(rec, r.Timing, at)}
	h.early = nil
	if !extraInfo {
		h.gotRequest, h.gotResponse = true, true
	}
	if finished {
		e.Timing.FinishedMs = &e.Timing.ResponseMs
	}
	h.response = e
	l.append(rec, e)
}

// responseTiming is a response's timing in milliseconds. Chrome stamps the
// event when the page's thread gets to it, which on a busy page is after the
// response ended, so the time the headers came is the network's own.
func responseTiming(rec *netRecord, t *cdpTiming, at float64) *netTiming {
	if t != nil && t.RequestTime > 0 && t.HeadersEnd >= 0 {
		if came := t.RequestTime + t.HeadersEnd/1000; came >= rec.started {
			at = min(at, came)
		}
	}
	out := &netTiming{ResponseMs: sinceMs(rec.started, at)}
	if t == nil {
		return out
	}
	span := func(start, end float64) *float64 {
		if start < 0 || end < start {
			return nil // Chrome's -1: the step did not happen
		}
		v := roundMs(end - start)
		return &v
	}
	out.DNSMs, out.ConnectMs = span(t.DNSStart, t.DNSEnd), span(t.ConnectStart, t.ConnectEnd)
	out.TLSMs, out.WaitMs = span(t.SSLStart, t.SSLEnd), span(t.SendEnd, t.HeadersEnd)
	return out
}

func sinceMs(start, end float64) float64 { return roundMs(max(0, end-start) * 1000) }
func roundMs(ms float64) float64         { return math.Round(ms*1000) / 1000 }

func (l *networkLog) responseReceived(ev *cdpNetworkEvent) {
	l.mu.Lock()
	defer l.mu.Unlock()
	rec := l.records[ev.RequestID]
	if rec == nil || rec.socket || ev.Response == nil {
		return
	}
	if ev.Response.MimeType == "text/event-stream" {
		l.land(rec)
	}
	l.respond(rec, ev.Response, ev.Timestamp, ev.HasExtraInfo, false)
}

func (l *networkLog) servedFromCache(id string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if rec := l.records[id]; rec != nil {
		rec.cached = true
	}
}

// extraInfo merges the headers Chrome's network service saw, which are the
// ones with cookies.
func (l *networkLog) extraInfo(ev *cdpNetworkEvent, response bool) {
	if ev.Headers == nil {
		return
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.closed {
		return
	}
	w := waitingEvent{id: ev.RequestID, response: response, headers: ev.Headers}
	if rec := l.records[ev.RequestID]; rec != nil {
		for _, h := range rec.hops {
			if !response && !h.gotRequest || response && !h.gotResponse {
				l.addHeaders(h, w)
				return
			}
		}
	}
	l.wait(w)
}

// loadingFinished ends a request. It answers the response entry whose body
// is to be read, nil when none is.
func (l *networkLog) loadingFinished(ev *cdpNetworkEvent) *netEntry {
	l.mu.Lock()
	defer l.mu.Unlock()
	rec := l.records[ev.RequestID]
	if rec == nil {
		return nil
	}
	e := rec.hop().response
	if e != nil {
		done, at := true, sinceMs(rec.started, ev.Timestamp)
		timing := *e.Timing
		timing.ResponseMs = min(timing.ResponseMs, at) // a response with no network times
		timing.FinishedMs = &at
		e.Finished, e.Timing = &done, &timing
	}
	read := e != nil && l.cfg.Bodies && hasBody(rec.resourceType)
	l.finish(rec)
	if e != nil {
		l.changed(e)
	}
	if !read {
		return nil
	}
	return e
}

// hasBody reports whether a response of this type has its body in the log.
func hasBody(resourceType string) bool {
	return resourceType == "Document" || resourceType == "XHR" || resourceType == "Fetch"
}

func (l *networkLog) loadingFailed(ev *cdpNetworkEvent) {
	l.mu.Lock()
	defer l.mu.Unlock()
	rec := l.records[ev.RequestID]
	if rec == nil {
		return
	}
	canceled := ev.Canceled
	rec.failed, rec.canceled = !canceled, canceled
	l.append(rec, &netEntry{Type: entryFailed, Method: rec.method, ErrorText: ev.ErrorText, Canceled: &canceled,
		BlockedReason: ev.BlockedReason, Mocked: rec.mocked, Blocked: rec.blocked})
	l.finish(rec)
}

func (l *networkLog) socketCreated(s *netSession, ev *cdpNetworkEvent) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.closed {
		return
	}
	rec := s.newRecord(ev)
	rec.url, rec.resourceType, rec.socket = ev.URL, "WebSocket", true
	l.follow(rec)
	e := &netEntry{Type: entryWebSocket, Event: "created"}
	l.append(rec, e)
	if !rec.gone {
		rec.seq, rec.time = e.Seq, time.Time(e.Time)
		l.takeWaiting(rec)
	}
}

func (l *networkLog) socketEvent(ev *cdpNetworkEvent, event string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	rec := l.records[ev.RequestID]
	if rec == nil {
		return
	}
	e := &netEntry{Type: entryWebSocket, Event: event, ErrorText: ev.ErrorMessage}
	if r := ev.Response; r != nil {
		if event == "handshake" {
			h := rec.hop()
			e.Status, e.StatusText, e.Headers = r.Status, r.StatusText, mergeHeaders(r.Headers, h.early)
			h.early, h.response = nil, e
		} else {
			opcode := int(r.Opcode)
			text, cut := cutText(r.PayloadData, l.cfg.MaxPayloadBytes, opcode == 2)
			e.Opcode, e.Payload, e.PayloadTruncated = &opcode, &text, cut
		}
	}
	l.append(rec, e)
	if event == "closed" {
		l.finish(rec)
	}
}

// setBody puts a body, or why there is none, in its entry. A body: true
// wait ends with it.
func (l *networkLog) setBody(e *netEntry, body string, base64 bool, failed string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.closed {
		return
	}
	if failed != "" {
		e.BodyError = failed
	} else {
		text, cut := cutText(body, l.cfg.MaxBodyBytes, base64)
		e.Body, e.BodyBase64, e.BodyTruncated = &text, base64, cut
	}
	l.changed(e)
}

// ---- bodies ----

type bodyRead struct {
	s *netSession
	e *netEntry
}

// bodyReader reads response bodies, maxBodyReaders at a time. Chrome may
// never answer a read, so each has a limit, and each ends with a body or a
// bodyError.
type bodyReader struct {
	r       *networkRecorder
	mu      sync.Mutex
	queue   []bodyRead
	readers int
}

// add reads the body of e, whose request s reported the end of.
func (b *bodyReader) add(s *netSession, e *netEntry) {
	refuse := ""
	b.mu.Lock()
	switch {
	case s.share == 0:
		refuse = "this browser's tabs and frames already hold all the memory for response bodies"
	case len(b.queue) >= maxBodyReadQueue:
		refuse = "too many response bodies were waiting to be read"
	case b.r.ctx.Err() != nil:
	default:
		b.queue = append(b.queue, bodyRead{s: s, e: e})
		if b.readers < maxBodyReaders && b.r.run(b.work) {
			b.readers++
		}
	}
	b.mu.Unlock()
	if refuse != "" {
		b.r.log.setBody(e, "", false, refuse)
	}
}

// work reads until the queue is empty.
func (b *bodyReader) work() {
	for {
		b.mu.Lock()
		if len(b.queue) == 0 {
			b.readers--
			b.mu.Unlock()
			return
		}
		job := b.queue[0]
		b.queue[0] = bodyRead{}
		b.queue = b.queue[1:]
		b.mu.Unlock()
		b.read(job)
	}
}

func (b *bodyReader) read(job bodyRead) {
	var body struct {
		Body   string `json:"body"`
		Base64 bool   `json:"base64Encoded"`
	}
	start := time.Now()
	data, err := b.r.call(job.s.ctx, job.s.id, "Network.getResponseBody", map[string]any{"requestId": job.e.RequestID})
	var refusal *rodcdp.Error // Chrome's own answer
	unanswered := err != nil && !errors.As(err, &refusal)
	if err == nil {
		err = json.Unmarshal(data, &body)
	}
	switch {
	case err == nil:
		b.r.log.setBody(job.e, body.Body, body.Base64, "")
	case job.s.ctx.Err() != nil:
		b.r.log.setBody(job.e, "", false, "the body was not read: its page or worker ended first")
	case errors.Is(err, rodcdp.ErrSessionNotFound): // the event that says so is on its way
		b.r.log.tabEnded(job.s)
		b.r.log.setBody(job.e, "", false, "the body was not read: its page or worker ended first")
	case errors.Is(err, context.DeadlineExceeded):
		why := fmt.Sprintf("the browser did not answer within %s", time.Since(start).Round(100*time.Millisecond))
		b.r.log.setBody(job.e, "", false, "the body was not read: "+why)
		b.end(job.s, why)
	case unanswered:
		// The connection ended. Its calls learn of it before its reader does.
		b.r.log.browserGone()
		b.r.log.setBody(job.e, "", false, "the body was not read: "+errBrowserGone.Error())
	default:
		b.r.log.setBody(job.e, "", false, "the browser did not keep the body: "+err.Error())
	}
}

// end gives up on the reads queued for s.
func (b *bodyReader) end(s *netSession, why string) {
	var ended []bodyRead
	b.mu.Lock()
	kept := b.queue[:0]
	for _, job := range b.queue {
		if job.s == s {
			ended = append(ended, job)
		} else {
			kept = append(kept, job)
		}
	}
	clear(b.queue[len(kept):])
	b.queue = kept
	b.mu.Unlock()
	for _, job := range ended {
		b.r.log.setBody(job.e, "", false, "the body was not read: "+why)
	}
}
