package cdp

// maestro-d: the steps that wait on the network log (netlog.go).

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/core"
	"github.com/devicelab-dev/maestro-runner/pkg/flow"
)

const (
	// maxNamedRequests is how many requests a wait's error names.
	maxNamedRequests = 5
	// extraInfoWait is how long a matched response waits for the headers
	// Chrome tells of apart (Set-Cookie), which come with it.
	extraInfoWait = 500 * time.Millisecond
	// partialPoll is how often waitForNetworkIdle looks again whether all of
	// its tab is recorded.
	partialPoll = 100 * time.Millisecond
)

// requestMatch chooses a tab's requests by URL pattern, method and, unless
// since is 0, the seq of the request entry. A CORS preflight has the URL of
// the request it asks for, so only method OPTIONS chooses one.
type requestMatch struct {
	tab         *netTab
	url, method string
	since       int64
}

func (m *requestMatch) match(rec *netRecord, e *netEntry, seq int64) bool {
	if rec.preflight && m.method != http.MethodOptions {
		return false
	}
	return rec.tab == m.tab && seq >= m.since && (m.method == "" || e.Method == m.method) && matchURLPattern(e.URL, m.url)
}

// watchSignal is what every watch has: a channel that says to look again.
type watchSignal struct {
	changed chan struct{}
	stopped error // why no more comes: the log or the tab ended
}

func newWatchSignal() watchSignal { return watchSignal{changed: make(chan struct{}, 1)} }

func (w *watchSignal) signal() {
	select {
	case w.changed <- struct{}{}:
	default:
	}
}

func (w *watchSignal) endedFor(tab, mine *netTab, why error) bool {
	if tab != nil && tab != mine {
		return false
	}
	if w.stopped == nil {
		w.stopped = why
		w.signal()
	}
	return true
}

// requestWatch waits for the first request that matches.
type requestWatch struct {
	watchSignal
	requestMatch
	found *netEntry // a copy
}

func (w *requestWatch) recorded(rec *netRecord, e *netEntry) {
	if w.found == nil && e.Type == entryRequest && w.match(rec, e, e.Seq) {
		c := e.copy()
		w.found = &c
		w.signal()
	}
}
func (w *requestWatch) flight(*netRecord, bool) {}
func (w *requestWatch) over(*netRecord, bool)   {}
func (w *requestWatch) ended(tab *netTab, why error) bool {
	return w.endedFor(tab, w.tab, why)
}

// watchRequest starts a watch over the entries in the log and those to come.
func (l *networkLog) watchRequest(target, url, method string, since int64) *requestWatch {
	l.mu.Lock()
	defer l.mu.Unlock()
	tab, over := l.watchedTab(target)
	w := &requestWatch{watchSignal: newWatchSignal(), requestMatch: requestMatch{tab, url, method, since}}
	w.stopped = over
	for _, e := range l.from(since) {
		w.recorded(e.rec, e)
	}
	l.watch(w, over)
	return w
}

// from is the ring's entries from since on. mu is held.
func (l *networkLog) from(since int64) []*netEntry {
	if len(l.ring) == 0 {
		return nil
	}
	return l.ring[min(max(0, since-l.ring[0].Seq), int64(len(l.ring))):]
}

// responseWatch waits for how a matching request ended.
type responseWatch struct {
	watchSignal
	requestMatch
	log     *networkLog
	outcome string
	body    bool
	start   int64 // the seq of the first entry recorded after the watch began

	// The match: rec is pinned, so its hop's entries stay.
	rec      *netRecord
	hop      *netHop
	response *netEntry
	noBody   string    // why the body will not come
	matched  time.Time // when response was

	request, answer *netEntry // copies: the result

	failures int
	named    []string
}

func (l *networkLog) watchResponse(m requestMatch, target, outcome string, body bool) *responseWatch {
	l.mu.Lock()
	defer l.mu.Unlock()
	tab, over := l.watchedTab(target)
	m.tab = tab
	w := &responseWatch{watchSignal: newWatchSignal(), requestMatch: m, log: l, outcome: outcome, body: body, start: l.next}
	w.stopped = over
	if m.since > 0 {
		for _, e := range l.from(m.since) {
			w.look(e.rec, e, false)
		}
	}
	l.watch(w, over)
	return w
}

// stop ends the watch and lets go of what it matched.
func (w *responseWatch) stop() {
	w.log.unwatch(w)
	w.log.mu.Lock()
	defer w.log.mu.Unlock()
	if w.rec != nil {
		w.log.unpin(w.rec)
		w.rec = nil
	}
}

func (w *responseWatch) recorded(rec *netRecord, e *netEntry) { w.look(rec, e, true) }

// look takes e, new or changed. live is false for one already in the log.
func (w *responseWatch) look(rec *netRecord, e *netEntry, live bool) {
	switch {
	case w.answer != nil:
	case w.rec != nil:
		if rec == w.rec && e.Type == entryFailed {
			if w.brokeOff(rec, w.hop) {
				w.resume()
				return
			}
			if w.hop == rec.hop() { // else a redirect's answer, which was whole
				w.noBody = "the response broke off: " + e.ErrorText
				w.signal()
			}
		} else if e == w.response || e == w.hop.request {
			w.signal()
		}
	case live && e.Seq < w.start: // an older entry that changed
	case e.Type == entryFailed:
		hop := rec.hop()
		if !w.match(rec, e, hop.seq) {
			return
		}
		if w.outcome == flow.OutcomeResponse {
			w.failures++
			if len(w.named) < maxNamedRequests {
				w.named = append(w.named, fmt.Sprintf("%s %s %s", e.Method, RedactedURL(e.URL), e.ErrorText))
			}
			return
		}
		w.settle(rec, hop, e)
	case e.Type == entryResponse && w.outcome != flow.OutcomeFailed:
		hop := rec.hopOf(e)
		if hop == nil || !w.match(rec, e, hop.seq) || w.brokeOff(rec, hop) {
			return
		}
		w.rec, w.hop, w.response, w.matched = rec, hop, e, w.log.now()
		w.log.pin(rec)
		switch {
		case !w.body:
		case live && *e.Finished || hop != rec.hop():
			// Only a redirect's answer is over when it is recorded.
			w.noBody = "a redirect's body is not kept"
		case !hasBody(rec.resourceType):
			w.noBody = fmt.Sprintf("the log keeps no bodies of type %s", rec.resourceType)
		case !rec.inflight && !*e.Finished:
			w.noBody = bodyLeft
		}
		w.signal()
	}
}

// brokeOff reports whether hop's response is that of a request which failed,
// so outcome response waits on for a retry. A page that cancels a request
// has had its answer, and a redirect's answer is whole.
func (w *responseWatch) brokeOff(rec *netRecord, hop *netHop) bool {
	return w.outcome == flow.OutcomeResponse && rec.failed && hop == rec.hop()
}

// resume lets go of the match and takes up the entries that came after it,
// which look passed over. mu is held.
func (w *responseWatch) resume() {
	next := w.response.Seq + 1
	w.log.unpin(w.rec)
	w.rec, w.hop, w.response, w.noBody = nil, nil, nil, ""
	for _, e := range w.log.from(next) {
		w.look(e.rec, e, false)
	}
}

const bodyLeft = "the response had not ended when it stopped counting as running: it is a stream, or its page was left"

func (w *responseWatch) flight(rec *netRecord, in bool) {
	if w.body && rec == w.rec && !in && w.hop == rec.hop() && !*w.response.Finished && w.noBody == "" {
		w.noBody = bodyLeft
		w.signal()
	}
}

func (w *responseWatch) over(*netRecord, bool) {}

// ended takes the answer if it is whole by now, though the headers told apart
// may not be in. The entries can change after this.
func (w *responseWatch) ended(tab *netTab, why error) bool {
	if !w.endedFor(tab, w.tab, why) {
		return false
	}
	if w.whole() {
		w.settle(w.rec, w.hop, w.response)
	}
	return true
}

// whole reports whether there is a match, not settled yet, that has its body,
// or why there is none, where one is asked for. mu is held.
func (w *responseWatch) whole() bool {
	return w.answer == nil && w.rec != nil &&
		(!w.body || w.noBody != "" || w.response.Body != nil || w.response.BodyError != "")
}

// settle takes the answer: copies, so the log may move on. mu is held.
func (w *responseWatch) settle(rec *netRecord, hop *netHop, e *netEntry) {
	answer := e.copy()
	if w.body && answer.Type == entryResponse && answer.Body == nil && answer.BodyError == "" {
		answer.BodyError = w.noBody
	}
	request := &netEntry{Seq: hop.seq, Time: hop.time, Type: entryRequest, RequestID: answer.RequestID, URL: answer.URL,
		Source: answer.Source, Tab: answer.Tab, TabLabel: answer.TabLabel, Method: answer.Method, ResourceType: rec.resourceType}
	if hop.request != nil { // else the ring let it go before the watch began
		c := hop.request.copy()
		request = &c
	}
	w.request, w.answer = request, &answer
	w.signal()
}

// state answers the result once there is one. again, when not zero, is when
// to ask again if nothing changes. last says there is no asking again: a
// match then does without the headers told apart. Once the watch is over, the
// answer is the one it had at that moment, if any.
func (w *responseWatch) state(last bool) (request, answer *netEntry, again time.Duration, over error) {
	w.log.mu.Lock()
	defer w.log.mu.Unlock()
	if w.stopped == nil && w.whole() {
		if !last && (!w.hop.gotRequest || !w.hop.gotResponse) {
			again = max(0, extraInfoWait-w.log.now().Sub(w.matched))
		}
		if again == 0 {
			w.settle(w.rec, w.hop, w.response)
		}
	}
	return w.request, w.answer, again, w.stopped
}

// missing says what did not come, and which matching requests failed.
func (w *responseWatch) missing() (what, failed string) {
	w.log.mu.Lock()
	defer w.log.mu.Unlock()
	switch {
	case w.rec != nil:
		what = "end of the response to"
	case w.outcome == flow.OutcomeFailed:
		what = "failure of"
	case w.outcome == flow.OutcomeAny:
		what = "response to or failure of"
	default:
		what = "response to"
	}
	if w.failures > 0 {
		failed = fmt.Sprintf("; %s failed: %s", count(w.failures, "matching request"), named(w.named, w.failures))
	}
	return what, failed
}

// count is n things: "1 request", "2 requests".
func count(n int, thing string) string {
	if n != 1 {
		thing += "s"
	}
	return fmt.Sprintf("%d %s", n, thing)
}

func named(names []string, total int) string {
	out := strings.Join(names, ", ")
	if total > len(names) {
		out += fmt.Sprintf(" and %d more", total-len(names))
	}
	return out
}

// running names the requests an idle watch counts, oldest first.
func (w *idleWatch) running() string {
	w.log.mu.Lock()
	defer w.log.mu.Unlock()
	var names []string
	for el := w.log.live.Front(); el != nil && len(names) < maxNamedRequests; el = el.Next() {
		if rec := el.Value.(*netRecord); w.counted[rec] {
			names = append(names, rec.method+" "+RedactedURL(rec.url))
		}
	}
	return named(names, len(w.counted))
}

// ---- the steps ----

// WaitForResponse implements core.NetworkLogger.
func (d *Driver) WaitForResponse(step *flow.WaitForResponseStep, limit int) *core.CommandResult {
	return d.watchStep(step, func() *core.CommandResult { return d.waitForResponse(step, limit) })
}

// WaitForNetworkIdle implements core.NetworkLogger.
func (d *Driver) WaitForNetworkIdle(step *flow.WaitForNetworkIdleStep) *core.CommandResult {
	return d.watchStep(step, func() *core.CommandResult { return d.waitForNetworkIdle(step) })
}

// KeepsNetworkBodies implements core.NetworkLogger.
func (d *Driver) KeepsNetworkBodies() bool { return d.netlog.cfg.Bodies }

// networkWait calls look at once, after each change, and when look asks,
// until it is done, the log or tab ended, the call was cancelled, or the
// timeout. At the timeout it looks once more, with last set: what came by
// then counts, and select may take the timer before a change.
func (d *Driver) networkWait(changed <-chan struct{}, timeoutMs int, look func(last bool) (done bool, over error, again time.Duration)) error {
	timeout := time.NewTimer(msDuration(timeoutMs))
	defer timeout.Stop()
	call := d.stepContext()
	for last := false; ; {
		done, over, again := look(last)
		switch {
		case done:
			return nil
		case over != nil:
			return over
		case last:
			return errNetworkWait
		}
		var soon <-chan time.Time
		if again > 0 {
			soon = time.After(again)
		}
		select {
		case <-changed:
		case <-soon:
		case <-timeout.C:
			last = true
		case <-call.Done():
			return call.Err()
		case <-d.page.GetContext().Done():
			return d.page.GetContext().Err()
		}
	}
}

var errNetworkWait = fmt.Errorf("timed out")

// ranOutError is a wait's timeout in the step's words. It is a
// context.DeadlineExceeded, by which a headed browser keeps the run-out
// evidence (stall.go).
type ranOutError string

func (e ranOutError) Error() string { return string(e) }
func (ranOutError) Unwrap() error   { return context.DeadlineExceeded }

// maybeMissed ends a wait's timeout when requests of the tab may be missing.
func (d *Driver) maybeMissed() string {
	if why := d.netlog.whyPartial(string(d.page.TargetID)); why != nil {
		return "; requests may be missing from the log: " + why.Error()
	}
	return ""
}

func ranOutResult(format string, args ...any) *core.CommandResult {
	return errorResult(ranOutError(fmt.Sprintf(format, args...)), "")
}

// waitForRequestSince is waitForRequest with since: the first matching
// request of the tab from there on, logged already or still to come.
func (d *Driver) waitForRequestSince(step *flow.WaitForRequestStep) *core.CommandResult {
	if err := d.netlog.whyOff(); err != nil {
		return offResult(step, err)
	}
	ms := orDefault(step.TimeoutMs, defaultWaitForRequestMs)
	w := d.netlog.watchRequest(string(d.page.TargetID), step.URL, strings.ToUpper(step.Method), flow.ParseSince(step.Since))
	defer d.netlog.unwatch(w)
	var found *netEntry
	err := d.networkWait(w.changed, ms, func(bool) (bool, error, time.Duration) {
		d.netlog.mu.Lock()
		defer d.netlog.mu.Unlock()
		found = w.found
		return found != nil, w.stopped, 0
	})
	switch {
	case err == errNetworkWait:
		return ranOutResult("waitForRequest: no request matching %q from %s on within %dms%s", step.URL, step.Since, ms, d.maybeMissed())
	case err != nil:
		return errorResult(fmt.Errorf("waitForRequest: %w", err), "")
	}
	body, msg := "", "Request matched: "+step.URL
	switch {
	case found.PostData == nil && found.PostDataTruncated:
		msg += " (its body was too long for the network log)"
	case found.PostDataTruncated:
		msg += fmt.Sprintf(" (its body was cut at %d bytes)", d.netlog.cfg.MaxPayloadBytes)
	}
	if found.PostData != nil {
		body = *found.PostData
	}
	return dataResult(msg, body)
}

func (d *Driver) waitForResponse(step *flow.WaitForResponseStep, limit int) *core.CommandResult {
	ms := step.EffectiveTimeoutMs()
	outcome := step.Outcome
	if outcome == "" {
		outcome = flow.OutcomeResponse
	}
	m := requestMatch{url: step.URL, method: strings.ToUpper(step.Method), since: flow.ParseSince(step.Since)}
	if step.Since != "" {
		m.since = max(1, m.since) // since: 0 is the whole log too
	}
	w := d.netlog.watchResponse(m, string(d.page.TargetID), outcome, step.Body)
	defer w.stop()
	var request, answer *netEntry
	err := d.networkWait(w.changed, ms, func(last bool) (bool, error, time.Duration) {
		var again time.Duration
		var over error
		request, answer, again, over = w.state(last)
		return answer != nil, over, again
	})
	switch {
	case err == errNetworkWait:
		what, failed := w.missing()
		return ranOutResult("waitForResponse: no %s a request matching %q within %dms%s%s", what, step.URL, ms, failed, d.maybeMissed())
	case err != nil:
		return errorResult(fmt.Errorf("waitForResponse: %w", err), "")
	}
	res, err := responseResult(request, answer, limit)
	if err != nil {
		return errorResult(fmt.Errorf("waitForResponse: %w", err), "")
	}
	if answer.Type == entryFailed {
		return dataResult("Request failed: "+step.URL, res)
	}
	return dataResult(fmt.Sprintf("Response matched: %s (%d)", step.URL, answer.Status), res)
}

// responseResult is the step's data. When it would pass limit bytes it goes
// without the response's body, and then without the request's.
func responseResult(request, answer *netEntry, limit int) (*core.NetworkResponseResult, error) {
	req, err := json.Marshal(request)
	if err != nil {
		return nil, err
	}
	ans, err := json.Marshal(answer)
	if err != nil {
		return nil, err
	}
	if answer.Body != nil && len(req)+len(ans) > limit {
		answer.Body, answer.BodyBase64, answer.BodyTruncated = nil, false, false
		answer.BodyError = fmt.Sprintf("the body does not fit: one answer holds at most %d bytes of network data", core.MaxNetworkData)
		if ans, err = json.Marshal(answer); err != nil {
			return nil, err
		}
	}
	if request.PostData != nil && len(req)+len(ans) > limit {
		request.PostData, request.PostDataTruncated = nil, true
		if req, err = json.Marshal(request); err != nil {
			return nil, err
		}
	}
	if answer.Type == entryFailed {
		return &core.NetworkResponseResult{Request: req, Failed: ans}, nil
	}
	return &core.NetworkResponseResult{Request: req, Response: ans}, nil
}

func (d *Driver) waitForNetworkIdle(step *flow.WaitForNetworkIdleStep) *core.CommandResult {
	ms, idle := step.EffectiveTimeoutMs(), step.EffectiveIdleMs()
	w := d.netlog.watchIdle(string(d.page.TargetID), step.Ignore, step.MaxInflight, msDuration(idle))
	defer d.netlog.unwatch(w)
	inflight := 0
	var partial error // while set, a quiet log says nothing of the network
	err := d.networkWait(w.changed, ms, func(bool) (done bool, over error, again time.Duration) {
		inflight, done, again, partial, over = w.state()
		return done, over, again
	})
	switch {
	case err == errNetworkWait && partial != nil:
		return ranOutResult("waitForNetworkIdle: whether the network was quiet within %dms is not known: %v", ms, partial)
	case err == errNetworkWait && inflight == 0:
		return ranOutResult("waitForNetworkIdle: the network was not quiet for %dms within %dms; no request is running now", idle, ms)
	case err == errNetworkWait:
		return ranOutResult("waitForNetworkIdle: the network was not quiet for %dms within %dms; still running: %s: %s", idle, ms, count(inflight, "request"), w.running())
	case err != nil:
		return errorResult(fmt.Errorf("waitForNetworkIdle: %w", err), "")
	}
	return dataResult(fmt.Sprintf("The network was quiet for %dms", idle), &core.NetworkIdleResult{IdleMs: idle, Inflight: inflight, NextSeq: d.netlog.position()})
}
