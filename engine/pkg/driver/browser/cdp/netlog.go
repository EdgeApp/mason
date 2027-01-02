package cdp

// maestro-d addition. This file is not part of upstream maestro-runner.
// The session's network log: every request, response, failure and WebSocket
// event of the browser's tabs, frames and workers, as numbered entries in a
// bounded ring (netlog_record.go feeds it).
//
// Three things live under one mutex, which is never held across a CDP call.
// The one lock taken under it is the interceptor's (fetch.go), never the
// reverse: what holds the interceptor's must not call the log.
//
//   - the ring. seqs are consecutive in it, so an entry's place is its seq
//     less the first one's;
//   - a record per request (netRecord), which joins the events of one
//     request id. A finished request's record goes with its last entry. A
//     live one outlasts its entries, because its response needs it, but it
//     then holds only small fields, counted against maxSlimBytes;
//   - a record per live frame (netFrame), which tells the requests of a
//     document that was replaced: Chrome never ends those.

import (
	"container/list"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/devicelab-dev/maestro-runner/pkg/core"
)

// NetworkLogConfig is what a session's network log keeps. Zero fields take
// the defaults.
type NetworkLogConfig struct {
	// Bodies keeps the bodies of Document, XHR and Fetch responses.
	Bodies bool
	// MaxEntries and MaxBytes bound the ring; the oldest entries go first.
	MaxEntries int
	MaxBytes   int
	// MaxPayloadBytes cuts a request's postData and a WebSocket payload,
	// MaxBodyBytes a response's body.
	MaxPayloadBytes int
	MaxBodyBytes    int
}

// The defaults of NetworkLogConfig.
const (
	DefaultNetworkLogEntries = 10_000
	DefaultNetworkLogBytes   = 32 << 20
	DefaultNetworkLogPayload = 64 << 10
	DefaultNetworkLogBody    = 1 << 20
)

const (
	// entryOverhead is what an entry counts beside its strings.
	entryOverhead = 256
	// maxLiveRecords bounds the unfinished requests the log follows,
	// whatever MaxEntries is, and maxSlimBytes those with no entry left.
	maxLiveRecords = 10_000
	maxSlimBytes   = 4 << 20
	// maxWaiting bounds the ExtraInfo headers and the marks that came
	// before their request.
	maxWaiting = 256
	// maxReadBytes bounds the entries one read answers.
	maxReadBytes = 8 << 20
)

func (c NetworkLogConfig) withDefaults() NetworkLogConfig {
	set := func(v *int, def int) {
		if *v <= 0 {
			*v = def
		}
	}
	set(&c.MaxEntries, DefaultNetworkLogEntries)
	set(&c.MaxBytes, DefaultNetworkLogBytes)
	set(&c.MaxPayloadBytes, DefaultNetworkLogPayload)
	set(&c.MaxBodyBytes, DefaultNetworkLogBody)
	return c
}

// The entry types, and where a request came from.
const (
	entryRequest   = "request"
	entryResponse  = "response"
	entryFailed    = "failed"
	entryWebSocket = "webSocket"

	sourcePage          = "page"
	sourceIframe        = "iframe"
	sourceWorker        = "worker"
	sourceSharedWorker  = "shared_worker"
	sourceServiceWorker = "service_worker"
)

// The states of a hold: held, and then how it ended.
const (
	holdHeld      = "held"
	holdContinued = "continued"
	holdFulfilled = "fulfilled"
	holdFailed    = "failed"
	holdTimedOut  = "timedOut"
	holdCanceled  = "canceled"
	holdCleared   = "cleared"
)

// netHold is what a request's entry says of the hold that had it. It is
// replaced, never written through.
type netHold struct {
	Name   string `json:"name"`
	State  string `json:"state"`
	HeldMs *int64 `json:"heldMs,omitempty"` // once it ended
}

// is says whether the hold is in state; a request with no hold is in none.
func (h *netHold) is(state string) bool { return h != nil && h.State == state }

// entryTime is a time as the log's answers write it: RFC 3339, in
// milliseconds.
type entryTime time.Time

func (t entryTime) MarshalJSON() ([]byte, error) {
	return []byte(time.Time(t).UTC().Format(`"2006-01-02T15:04:05.000Z"`)), nil
}

// netTiming is a response's timing, in milliseconds. responseMs and
// finishedMs count from the request.
type netTiming struct {
	ResponseMs float64  `json:"responseMs"`
	FinishedMs *float64 `json:"finishedMs,omitempty"`
	DNSMs      *float64 `json:"dnsMs,omitempty"`
	ConnectMs  *float64 `json:"connectMs,omitempty"`
	TLSMs      *float64 `json:"tlsMs,omitempty"`
	WaitMs     *float64 `json:"waitMs,omitempty"`
}

// netEntry is one entry, as an answer writes it. It changes only under the
// log's mutex, and its maps and pointers are replaced, never written
// through, so a copy taken under the mutex stays as it was.
type netEntry struct {
	Seq       int64     `json:"seq"`
	Time      entryTime `json:"time"`
	Type      string    `json:"type"`
	RequestID string    `json:"requestId"`
	URL       string    `json:"url"`
	Source    string    `json:"source"`
	Tab       int       `json:"tab,omitempty"`
	TabLabel  string    `json:"tabLabel,omitempty"`

	Method       string            `json:"method,omitempty"`
	ResourceType string            `json:"resourceType,omitempty"`
	Headers      map[string]string `json:"headers,omitempty"`

	PostData          *string `json:"postData,omitempty"`
	PostDataTruncated bool    `json:"postDataTruncated,omitempty"`

	Event      string     `json:"event,omitempty"`
	Status     int        `json:"status,omitempty"`
	StatusText string     `json:"statusText,omitempty"`
	MimeType   string     `json:"mimeType,omitempty"`
	FromCache  *bool      `json:"fromCache,omitempty"`
	Timing     *netTiming `json:"timing,omitempty"`
	Finished   *bool      `json:"finished,omitempty"`

	Body          *string `json:"body,omitempty"`
	BodyBase64    bool    `json:"bodyBase64,omitempty"`
	BodyTruncated bool    `json:"bodyTruncated,omitempty"`
	BodyError     string  `json:"bodyError,omitempty"`

	ErrorText     string `json:"errorText,omitempty"`
	Canceled      *bool  `json:"canceled,omitempty"`
	BlockedReason string `json:"blockedReason,omitempty"`

	Mocked  bool `json:"mocked,omitempty"`
	Blocked bool `json:"blocked,omitempty"`

	Hold *netHold `json:"hold,omitempty"`

	Opcode           *int    `json:"opcode,omitempty"`
	Payload          *string `json:"payload,omitempty"`
	PayloadTruncated bool    `json:"payloadTruncated,omitempty"`

	rec    *netRecord
	size   int  // as the ring counts it
	inRing bool // false once dropped or cleared
}

// textSize is the length of the entry's strings.
func (e *netEntry) textSize() int {
	n := len(e.Type) + len(e.RequestID) + len(e.URL) + len(e.Source) + len(e.Method) +
		len(e.ResourceType) + len(e.Event) + len(e.StatusText) + len(e.MimeType) +
		len(e.BodyError) + len(e.ErrorText) + len(e.BlockedReason)
	for k, v := range e.Headers {
		n += len(k) + len(v)
	}
	for _, s := range []*string{e.PostData, e.Body, e.Payload} {
		if s != nil {
			n += len(*s)
		}
	}
	if e.Hold != nil {
		n += len(e.Hold.Name) + len(e.Hold.State)
	}
	return n
}

// netTab is one tab. Its entries point at it, so a label given later, or
// kept after the tab closed, is on all of them.
type netTab struct {
	id     string // the target id, which is also the main frame's id
	n      int
	label  string
	closed bool
	// crashed is set while the tab's page is dead: a navigation revives it.
	crashed bool
	// crash is closed by the tab's next crash (crash.go).
	crash chan struct{}
}

// netHop is one request of a redirect chain and its answer. The entries are
// nil once the ring let go of them (unless a watch pins the record).
type netHop struct {
	seq               int64 // the request entry's, and its time
	time              entryTime
	request, response *netEntry
	// gotRequest and gotResponse are set once the hop's ExtraInfo headers
	// came, or are known never to. early are response headers that came
	// before the response.
	gotRequest, gotResponse bool
	early                   map[string]string
	// held is the interceptor's side of the hold that had the hop's request,
	// and hold what it said last.
	held *heldMark
	hold *netHold
}

// netRecord joins the events of one request.
type netRecord struct {
	id           string
	session      *netSession
	frame        string
	loader       string
	url          string
	method       string
	resourceType string
	source       string
	tab          *netTab
	seq          int64 // the current hop's request entry
	redirects    int   // before the current hop
	time         time.Time
	started      float64 // Chrome's monotonic time, in seconds
	mocked       bool
	blocked      bool
	cached       bool
	socket       bool
	preflight    bool // the browser's own CORS question

	hops     []*netHop
	entries  int // in the ring
	pins     int // watches that keep the hops' entries
	inflight bool
	finished bool
	failed   bool // it broke off or was never answered, and not because the page canceled it
	canceled bool // the page canceled it
	over     bool // the watches were told that it is
	gone     bool // no longer followed

	live     *list.Element // in networkLog.live, until it finishes
	slim     *list.Element // in networkLog.slim: live, with no entry left
	slimSize int
}

func (r *netRecord) hop() *netHop { return r.hops[len(r.hops)-1] }

// paused says whether a request that paused at url, redirected there or not,
// is rec's current hop. A redirected request is paused again under the same
// id, perhaps before the log hears of the new hop: the URL tells them apart,
// and for a URL that redirects to itself, that the log knows of no redirect
// yet. (From the third hop of such a chain on, nothing does.)
func (r *netRecord) paused(url string, redirected bool) bool {
	return r.url == url && (!redirected || r.redirects > 0)
}

// hopOf is the hop whose response e is.
func (r *netRecord) hopOf(e *netEntry) *netHop {
	for _, h := range r.hops {
		if h.response == e {
			return h
		}
	}
	return nil
}

// netFrame is a live frame: its place in the tree and the document in it.
type netFrame struct {
	id       string
	parent   *netFrame
	children map[string]*netFrame
	loader   string
	session  *netSession // the last to report it
}

// under says whether f is the frame id or one below it.
func (f *netFrame) under(id string) bool {
	for ; f != nil; f = f.parent {
		if f.id == id {
			return true
		}
	}
	return false
}

// waitingEvent is ExtraInfo headers, or a mark, that came before the
// request they belong to.
type waitingEvent struct {
	id       string
	response bool              // the headers are a response's
	headers  map[string]string // nil for a mark
	url      string            // a mark's
	mocked   bool
	blocked  bool
}

// networkWatch is told of the log's changes, under the log's mutex: it
// must not call back into the log or block.
type networkWatch interface {
	// recorded: e is new, or an entry already recorded changed.
	recorded(rec *netRecord, e *netEntry)
	// flight: rec's request entered (in) or left the in-flight set.
	flight(rec *netRecord, in bool)
	// over: rec's request is over, which each is once, one that was never in
	// flight too. canceled says that the page canceled it. One the log stops
	// following at a limit is not over.
	over(rec *netRecord, canceled bool)
	// ended: the log closed, or tab did (nil when the log closed), and why.
	// It says whether the watch is over with that: it is told nothing more,
	// so it settles here whether it has its answer.
	ended(tab *netTab, why error) bool
}

// networkLog is a session's network log. Its methods accept a nil log,
// which records nothing.
type networkLog struct {
	cfg NetworkLogConfig
	now func() time.Time

	mu      sync.Mutex
	closed  bool
	gone    error // why no tab is left to record: the log or the browser ended
	next    int64 // the next entry's seq
	cleared int64 // the first seq not cleared by the caller
	ring    []*netEntry
	bytes   int

	records   map[string]*netRecord
	live      *list.List // of *netRecord, oldest first
	slim      *list.List // of *netRecord, oldest first
	slimBytes int

	tabs    map[string]*netTab
	tabsN   int
	frames  map[string]*netFrame
	waiting []waitingEvent
	// off is why nothing is recorded, nil when it is; broken are the live
	// sessions whose traffic may be missing, and why.
	off     error
	broken  map[*netSession]error
	watches map[networkWatch]struct{}
	// holds knows which requests are held; nil when nothing can hold one.
	holds *interceptor
}

func newNetworkLog(cfg NetworkLogConfig) *networkLog {
	return &networkLog{
		cfg: cfg.withDefaults(), now: time.Now, next: 1, cleared: 1,
		records: map[string]*netRecord{}, live: list.New(), slim: list.New(),
		tabs: map[string]*netTab{}, frames: map[string]*netFrame{},
		watches: map[networkWatch]struct{}{}, broken: map[*netSession]error{},
	}
}

// turnedOff notes why nothing is recorded.
func (l *networkLog) turnedOff(err error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.off = err
}

// whyOff is why the log records nothing, nil when it does record.
func (l *networkLog) whyOff() error {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.off
}

// setUpEnded notes that the recording of s could not be turned on, or, with
// a nil err, that it is on.
func (l *networkLog) setUpEnded(s *netSession, err error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	switch {
	case err == nil:
		delete(l.broken, s)
	case s.ctx.Err() == nil: // else it ended, which is no failure
		l.broken[s] = err
	}
}

// whyPartial is why requests of target's tab, its frames and workers, or
// with no target of the whole browser, may be missing; nil when none are.
func (l *networkLog) whyPartial(target string) error {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.partialLocked(target)
}

// partialLocked is whyPartial with mu held.
func (l *networkLog) partialLocked(target string) error {
	for s, err := range l.broken {
		if target == "" || s.tab != nil && s.tab.id == target {
			return fmt.Errorf("the browser did not turn on the recording of one %s: %w", strings.ReplaceAll(s.kind, "_", " "), err)
		}
	}
	return nil
}

// Why a wait on the log ends early.
var (
	errTabClosed   = errors.New("the tab or the browser closed")
	errTabCrashed  = errors.New("the tab crashed")
	errBrowserGone = errors.New("the browser is gone: it crashed, was killed, or closed the connection")
)

// browserGone notes that the browser's connection ended: nothing more
// comes, which must not read as quiet. What was recorded can still be read.
func (l *networkLog) browserGone() {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.gone == nil {
		l.gone = errBrowserGone
		l.endWatches(nil, errBrowserGone)
	}
}

// targetCrashed ends the watches on target when it is a tab; when a frame of
// another site crashes alone, the tab's waits go on. The requests of what
// crashed, of the frames under it and of their workers are over, whichever
// session told them (a frame's document is the parent page's to tell): Chrome
// ends none and keeps the sessions. A navigation that has not committed is the
// browser's, which goes on with it or ends it.
func (l *networkLog) targetCrashed(target string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if t := l.tabs[target]; t != nil {
		t.crashed = true
		close(t.crash)
		t.crash = make(chan struct{})
		l.endWatches(t, errTabCrashed)
	}
	var next *list.Element
	for el := l.live.Front(); el != nil; el = next {
		next = el.Next()
		rec := el.Value.(*netRecord)
		f := l.frames[rec.frame]
		if (rec.session.under(target) || f.under(target)) && (f == nil || !rec.navigates(f.loader)) {
			l.finish(rec)
		}
	}
}

// endWatches ends those on tab, or all for nil. They are told nothing more:
// what the end does to the records is no answer to a wait. mu is held.
func (l *networkLog) endWatches(tab *netTab, why error) {
	for w := range l.watches {
		if w.ended(tab, why) {
			delete(l.watches, w)
		}
	}
}

// close ends every watch and drops the log.
func (l *networkLog) close() {
	if l == nil {
		return
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.closed {
		return
	}
	l.closed = true
	if l.gone == nil {
		l.gone = errTabClosed
	}
	l.endWatches(nil, l.gone)
	l.ring, l.bytes, l.waiting = nil, 0, nil
	l.records, l.frames = map[string]*netRecord{}, map[string]*netFrame{}
	l.live.Init()
	l.slim.Init()
	l.slimBytes = 0
}

// ---- the ring ----

// append records e for rec and gives it its seq. mu is held.
func (l *networkLog) append(rec *netRecord, e *netEntry) {
	e.Seq, e.Time = l.next, entryTime(l.now())
	l.next++
	e.RequestID, e.URL, e.Source, e.rec = rec.id, rec.url, rec.source, rec
	if rec.tab != nil {
		e.Tab = rec.tab.n
	}
	e.inRing = true
	l.ring = append(l.ring, e)
	rec.entries++
	l.unslim(rec)
	e.size = e.textSize() + entryOverhead
	l.bytes += e.size
	l.tell(rec, e)
	l.trim()
}

// changed counts e again after a change and tells the watches. mu is held.
func (l *networkLog) changed(e *netEntry) {
	if e.inRing {
		size := e.textSize() + entryOverhead
		l.bytes += size - e.size
		e.size = size
	}
	l.tell(e.rec, e)
	l.trim()
}

func (l *networkLog) tell(rec *netRecord, e *netEntry) {
	for w := range l.watches {
		w.recorded(rec, e)
	}
}

// trim drops the oldest entries until the ring is within its bounds. mu is
// held.
func (l *networkLog) trim() {
	n := 0
	for ; n < len(l.ring) && (len(l.ring)-n > l.cfg.MaxEntries || l.bytes > l.cfg.MaxBytes); n++ {
		l.release(l.ring[n])
		l.ring[n] = nil // freed now; the array goes when append outgrows it
	}
	l.ring = l.ring[n:]
}

// release takes e out of its record as it leaves the ring. mu is held.
func (l *networkLog) release(e *netEntry) {
	e.inRing = false
	l.bytes -= e.size
	rec := e.rec
	rec.entries--
	if rec.pins == 0 {
		rec.drop(e)
	}
	if rec.entries == 0 && !rec.gone {
		if rec.finished {
			l.forget(rec)
		} else {
			l.slimDown(rec)
		}
	}
}

// drop lets go of e, and of the earlier hops with nothing left.
func (r *netRecord) drop(e *netEntry) {
	for _, h := range r.hops {
		if h.request == e {
			h.request = nil
		}
		if h.response == e {
			h.response = nil
		}
	}
	for len(r.hops) > 1 && r.hops[0].request == nil && r.hops[0].response == nil {
		r.hops = r.hops[1:]
	}
}

// clear empties the ring and answers the next seq. Requests still running
// are followed on.
func (l *networkLog) clear() int64 {
	l.mu.Lock()
	defer l.mu.Unlock()
	for _, e := range l.ring {
		l.release(e)
	}
	l.ring = nil
	l.cleared = l.next
	return l.next
}

// ---- records ----

// follow starts a record for a request, or replaces the one its id had.
// mu is held.
func (l *networkLog) follow(rec *netRecord) {
	if old := l.records[rec.id]; old != nil {
		l.finish(old)
		l.forget(old)
	}
	rec.hops = []*netHop{{}}
	l.records[rec.id] = rec
	rec.live = l.live.PushBack(rec)
	for l.live.Len() > maxLiveRecords {
		l.abandon(l.live.Front().Value.(*netRecord))
	}
}

// finish marks rec's request as over and tells the watches. mu is held.
func (l *networkLog) finish(rec *netRecord) {
	l.unfollow(rec)
	if !rec.over {
		rec.over = true
		for w := range l.watches {
			w.over(rec, rec.canceled)
		}
	}
}

// unfollow takes rec out of the live requests. mu is held.
func (l *networkLog) unfollow(rec *netRecord) {
	l.land(rec)
	if rec.finished {
		return
	}
	rec.finished = true
	if rec.live != nil {
		l.live.Remove(rec.live)
		rec.live = nil
	}
	l.unslim(rec)
	if rec.entries == 0 {
		l.forget(rec)
	}
}

// abandon stops following a live request, past a limit. mu is held.
func (l *networkLog) abandon(rec *netRecord) {
	l.unfollow(rec)
	l.forget(rec)
}

// forget drops rec: a later event of its request is not recorded. mu is
// held.
func (l *networkLog) forget(rec *netRecord) {
	rec.gone = true
	if l.records[rec.id] == rec {
		delete(l.records, rec.id)
	}
}

// slimDown counts a live record with no entry in the ring against
// maxSlimBytes. mu is held.
func (l *networkLog) slimDown(rec *netRecord) {
	rec.slimSize = entryOverhead + len(rec.id) + len(rec.frame) + len(rec.loader) + len(rec.url) +
		len(rec.method) + len(rec.resourceType) + len(rec.source)
	rec.slim = l.slim.PushBack(rec)
	l.slimBytes += rec.slimSize
	for l.slimBytes > maxSlimBytes {
		l.abandon(l.slim.Front().Value.(*netRecord))
	}
}

// unslim takes rec out of that count. mu is held.
func (l *networkLog) unslim(rec *netRecord) {
	if rec.slim != nil {
		l.slim.Remove(rec.slim)
		l.slimBytes -= rec.slimSize
		rec.slim, rec.slimSize = nil, 0
	}
}

// takeOff puts rec in the in-flight set, and land takes it out. mu is held.
func (l *networkLog) takeOff(rec *netRecord) {
	if !rec.inflight {
		rec.inflight = true
		for w := range l.watches {
			w.flight(rec, true)
		}
	}
}

func (l *networkLog) land(rec *netRecord) {
	if rec.inflight {
		rec.inflight = false
		for w := range l.watches {
			w.flight(rec, false)
		}
	}
}

// pin keeps the entries of rec's hops for a watch after the ring drops
// them; the watch calls unpin when it ends. mu is held.
func (l *networkLog) pin(rec *netRecord) { rec.pins++ }

func (l *networkLog) unpin(rec *netRecord) {
	rec.pins--
	if rec.pins > 0 {
		return
	}
	for _, h := range append([]*netHop(nil), rec.hops...) {
		for _, e := range []*netEntry{h.request, h.response} {
			if e != nil && !e.inRing {
				rec.drop(e)
			}
		}
	}
}

// ---- tabs ----

// tabLocked is the tab of a page target, made on first use. mu is held.
func (l *networkLog) tabLocked(target string) *netTab {
	t := l.tabs[target]
	if t == nil {
		l.tabsN++
		t = &netTab{id: target, n: l.tabsN, crash: make(chan struct{})}
		l.tabs[target] = t
	}
	return t
}

// watchedTab is the tab a wait is on, and why it is over before it starts,
// if it is: the log, the browser or the tab ended. It makes no tab: one that
// ended gets a stand-in, which no request has. mu is held.
func (l *networkLog) watchedTab(target string) (tab *netTab, over error) {
	t := l.tabs[target]
	switch {
	case l.gone != nil:
		over = l.gone
	case t == nil:
		over = errTabClosed
	case t.crashed:
		over = errTabCrashed
	default:
		return t, nil
	}
	return &netTab{id: target}, over
}

// label names a tab for all its entries, past ones included.
func (l *networkLog) label(target, label string) {
	if l == nil || label == "" {
		return
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	l.tabLocked(target).label = strings.Clone(label)
}

// ---- marks and headers that come early ----

// mark notes that Mason answers (mocked) or fails (blocked) the request id
// to url itself. redirected says a redirect led to the request. It is called
// before the browser is told, so the outcome's entry always has the mark.
func (l *networkLog) mark(id, url string, redirected, mocked, blocked bool) {
	if l == nil || id == "" {
		return
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.closed {
		return
	}
	if rec := l.records[id]; rec != nil && !rec.finished && rec.paused(url, redirected) {
		l.markRecord(rec, mocked, blocked)
		return
	}
	l.wait(waitingEvent{id: id, url: url, mocked: mocked, blocked: blocked})
}

// markRecord puts the marks on rec and its current request entry. mu is
// held.
func (l *networkLog) markRecord(rec *netRecord, mocked, blocked bool) {
	rec.mocked, rec.blocked = mocked, blocked
	if e := rec.hop().request; e != nil {
		e.Mocked, e.Blocked = mocked, blocked
		l.changed(e)
	}
}

// holdsFrom has the log ask i which requests are held.
func (l *networkLog) holdsFrom(i *interceptor) {
	if l == nil {
		return
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	l.holds = i
}

// holdChanged shows the state of m's hold, which changed, on its request. When
// the log has not heard of the request yet, requestSent shows it. It says
// whether the request is already over, and whether the page canceled it. The
// interceptor's mutex must be free.
func (l *networkLog) holdChanged(m *heldMark) (over, canceled bool) {
	if l == nil {
		return false, false
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	rec := l.records[m.id]
	if rec == nil { // a closed log has none
		return false, false
	}
	hop := rec.heldHop(m)
	if hop == nil {
		// Of a redirect that is over, the next hop is too, and the log does
		// not hear of it.
		return rec.finished && m.redirected, rec.canceled
	}
	l.showHold(rec, hop, m)
	if hop.request != nil {
		l.changed(hop.request)
	}
	return rec.finished, rec.canceled
}

// heldHop is the hop whose request m is about: the one that has m, or the
// current one when the log did not know of m yet. The log's mu is held.
func (r *netRecord) heldHop(m *heldMark) *netHop {
	for _, h := range r.hops {
		if h.held == m {
			return h
		}
	}
	if h := r.hop(); !m.heard && h.held == nil && r.paused(m.url, m.redirected) {
		return h
	}
	return nil
}

// showHold puts what m says now on hop, a hop of rec's. A request a release
// fulfilled is mocked too, and one it failed blocked, and no longer when the
// browser refused that. mu is held.
func (l *networkLog) showHold(rec *netRecord, hop *netHop, m *heldMark) {
	was, now := hop.hold, l.holds.hear(m)
	hop.held, hop.hold = m, now
	marks := func(mocked, blocked *bool) {
		*mocked = *mocked && !was.is(holdFulfilled) || now.is(holdFulfilled)
		*blocked = *blocked && !was.is(holdFailed) || now.is(holdFailed)
	}
	if hop == rec.hop() {
		marks(&rec.mocked, &rec.blocked)
	}
	if e := hop.request; e != nil {
		e.Hold = now
		marks(&e.Mocked, &e.Blocked)
	}
}

func (l *networkLog) wait(w waitingEvent) {
	if len(l.waiting) >= maxWaiting {
		copy(l.waiting, l.waiting[1:])
		l.waiting[len(l.waiting)-1] = w
		return
	}
	l.waiting = append(l.waiting, w)
}

// takeWaiting gives rec's new hop what came before it. mu is held.
func (l *networkLog) takeWaiting(rec *netRecord) {
	kept := l.waiting[:0]
	for _, w := range l.waiting {
		h := rec.hop()
		switch {
		case w.id != rec.id:
			kept = append(kept, w)
		case w.headers == nil:
			if w.url == rec.url {
				l.markRecord(rec, w.mocked, w.blocked)
			} else {
				kept = append(kept, w)
			}
		case !w.response && !h.gotRequest:
			l.addHeaders(h, w)
		case w.response && !h.gotResponse:
			l.addHeaders(h, w)
		default: // the next hop's
			kept = append(kept, w)
		}
	}
	clear(l.waiting[len(kept):])
	l.waiting = kept
}

// addHeaders merges ExtraInfo headers into the hop's entry. mu is held.
func (l *networkLog) addHeaders(h *netHop, w waitingEvent) {
	e := h.request
	if w.response {
		h.gotResponse = true
		if e = h.response; e == nil {
			h.early = w.headers // responseReceived takes them
			return
		}
	} else {
		h.gotRequest = true
	}
	if e != nil {
		e.Headers = mergeHeaders(e.Headers, w.headers)
		l.changed(e)
	}
}

// mergeHeaders is headers with those of extra it does not have, whatever
// their case. Neither map is changed.
func mergeHeaders(headers, extra map[string]string) map[string]string {
	if len(extra) == 0 {
		return headers
	}
	out := make(map[string]string, len(headers)+len(extra))
	have := make(map[string]bool, len(headers))
	for k, v := range headers {
		out[k] = v
		have[strings.ToLower(k)] = true
	}
	for k, v := range extra {
		if !have[strings.ToLower(k)] {
			out[k] = v
		}
	}
	return out
}

// ---- frames ----

// frameLocked is id's record, made under parent on first use. mu is held.
func (l *networkLog) frameLocked(id, parent string, s *netSession) *netFrame {
	f := l.frames[id]
	if f == nil {
		f = &netFrame{id: id}
		l.frames[id] = f
	}
	f.session = s
	if f.parent == nil && parent != "" && parent != id {
		p := l.frames[parent]
		if p == nil {
			p = &netFrame{id: parent, session: s}
			l.frames[parent] = p
		}
		// A page's own events never make a loop; a malformed one must not
		// either.
		for a := p; a != nil; a = a.parent {
			if a == f {
				return f
			}
		}
		f.parent = p
		if p.children == nil {
			p.children = map[string]*netFrame{}
		}
		p.children[id] = f
	}
	return f
}

// dropFrame removes f and every frame under it, adding their ids to ids. mu
// is held.
func (l *networkLog) dropFrame(f *netFrame, ids map[string]bool) {
	if f.parent != nil {
		delete(f.parent.children, f.id)
	}
	stack := []*netFrame{f}
	for len(stack) > 0 {
		f := stack[len(stack)-1]
		stack = stack[:len(stack)-1]
		delete(l.frames, f.id)
		ids[f.id] = true
		for _, c := range f.children {
			stack = append(stack, c)
		}
	}
}

func (l *networkLog) frameAttached(s *netSession, id, parent string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if !l.closed {
		l.frameLocked(id, parent, s)
	}
}

// frameDetached: the frame was removed. Its requests, and those of the frames
// under it, are over: Chrome fails the ones a script made, and says nothing
// more of a document that was still coming in.
func (l *networkLog) frameDetached(id string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	gone := map[string]bool{id: true}
	if f := l.frames[id]; f != nil {
		l.dropFrame(f, gone)
	}
	var next *list.Element
	for el := l.live.Front(); el != nil; el = next {
		next = el.Next()
		if rec := el.Value.(*netRecord); gone[rec.frame] {
			l.finish(rec)
		}
	}
}

// targetDestroyed ends the request for a worker's script, whose id is the
// worker's target id: Chrome does not, when the page terminates the worker
// before the script is in.
func (l *networkLog) targetDestroyed(target string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if rec := l.records[target]; rec != nil {
		l.finish(rec)
	}
}

// frameNavigated: the frame committed the document loader. The old
// document's requests, and those of the frames that were under it, are over
// (Chrome ends none a script made); what is left of them in the browser may
// still get a response, which is recorded.
func (l *networkLog) frameNavigated(s *netSession, id, parent, loader string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.closed {
		return
	}
	if t := l.tabs[id]; t != nil { // the main frame, whose id is its tab's
		t.crashed = false
	}
	f := l.frameLocked(id, parent, s)
	old := f.loader
	f.loader = loader
	under := map[string]bool{}
	for _, c := range f.children {
		l.dropFrame(c, under)
	}
	var next *list.Element
	for el := l.live.Front(); el != nil; el = next {
		next = el.Next()
		rec := el.Value.(*netRecord)
		switch {
		case under[rec.frame]:
		case rec.frame != id || rec.loader == loader:
			continue
		case rec.navigates(old):
			continue
		}
		l.finish(rec)
	}
}

// ---- sessions ----

// sessionStarted gives s its place: its tab, and its frame's record.
func (l *networkLog) sessionStarted(s *netSession) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.closed {
		return
	}
	switch {
	case s.kind == sourcePage:
		s.tab = l.tabLocked(s.target)
		l.frameLocked(s.target, "", s)
	case s.parent != nil:
		s.tab = s.parent.tab
		if s.kind == sourceIframe {
			l.frameLocked(s.target, s.parent.target, s)
		}
	}
}

// tabEnded ends the watches on the tab whose own session s is; any other
// session leaves them.
func (l *networkLog) tabEnded(s *netSession) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if s.kind == sourcePage && s.tab != nil {
		s.tab.closed = true
		delete(l.tabs, s.target)
		l.endWatches(s.tab, errTabClosed)
	}
}

// sessionEnded takes out the session's requests and the frames it was the
// last to report. tabEnded comes before it.
func (l *networkLog) sessionEnded(s *netSession) {
	l.mu.Lock()
	defer l.mu.Unlock()
	delete(l.broken, s)
	var next *list.Element
	for el := l.live.Front(); el != nil; el = next {
		next = el.Next()
		if rec := el.Value.(*netRecord); rec.session == s {
			l.finish(rec)
		}
	}
	for id, f := range l.frames {
		if f.session != s {
			continue
		}
		delete(l.frames, id)
		if f.parent != nil {
			delete(f.parent.children, id)
		}
		for cid, c := range f.children {
			c.parent = f.parent
			if f.parent != nil {
				f.parent.children[cid] = c
			}
		}
	}
}

// ---- cuts ----

// cutText is s cut to at most limit bytes, on a whole character, or a whole
// group of 4 when s is base64. A cut value is a copy, so s is freed.
func cutText(s string, limit int, base64 bool) (string, bool) {
	if len(s) <= limit {
		return s, false
	}
	if base64 {
		return strings.Clone(s[:limit-limit%4]), true
	}
	for limit > 0 && !utf8.RuneStart(s[limit]) {
		limit--
	}
	return strings.Clone(s[:limit]), true
}

// ---- reading ----

// networkFilter chooses a read's entries: those from since on whose URL
// matches url (matchURLPattern) and whose type is in types. A zero field
// chooses all.
type networkFilter struct {
	since int64
	url   string
	types []string
}

func (f networkFilter) match(e *netEntry) bool {
	if f.url != "" && !matchURLPattern(e.URL, f.url) {
		return false
	}
	if len(f.types) == 0 {
		return true
	}
	for _, t := range f.types {
		if t == e.Type {
			return true
		}
	}
	return false
}

// position is the seq the next entry gets.
func (l *networkLog) position() int64 {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.next
}

// read answers the entries f chooses, up to limit bytes of JSON. One entry
// is always answered when atLeastOne is set, whatever its size.
func (l *networkLog) read(f networkFilter, limit int, atLeastOne bool) (*core.NetworkLogResult, error) {
	found, next, dropped, more := l.snapshot(f, limit)
	out := &core.NetworkLogResult{Entries: []json.RawMessage{}, NextSeq: next, Dropped: dropped, More: more}
	size := 0
	for i := range found {
		data, err := json.Marshal(&found[i])
		if err != nil {
			return nil, fmt.Errorf("network log entry %d: %w", found[i].Seq, err)
		}
		size += len(data)
		if size > limit && (i > 0 || !atLeastOne) {
			out.More, out.NextSeq = true, found[i].Seq
			break
		}
		out.Entries = append(out.Entries, data)
	}
	return out, nil
}

// snapshot copies the entries f chooses. It stops after the one whose text
// passes limit: read stops there or earlier. next is the seq to go on from.
func (l *networkLog) snapshot(f networkFilter, limit int) (found []netEntry, next, dropped int64, more bool) {
	l.mu.Lock()
	defer l.mu.Unlock()
	next = l.next
	first := next
	if len(l.ring) > 0 {
		first = l.ring[0].Seq
	}
	dropped = max(0, first-max(f.since, l.cleared))
	size := 0
	for i := min(max(0, f.since-first), int64(len(l.ring))); i < int64(len(l.ring)); i++ {
		e := l.ring[i]
		if !f.match(e) {
			continue
		}
		found = append(found, e.copy())
		if size += e.textSize(); size > limit && i+1 < int64(len(l.ring)) {
			return found, e.Seq + 1, dropped, true
		}
	}
	return found, next, dropped, false
}

// copy is the entry as it is now, with its tab's label. mu is held.
func (e *netEntry) copy() netEntry {
	c := *e
	if e.rec != nil && e.rec.tab != nil {
		c.TabLabel = e.rec.tab.label
	}
	return c
}

// ---- the idle watch ----

// idleWatch counts a tab's requests in flight, leaving out those ignore
// matches. Each request is matched once, as it enters the set.
type idleWatch struct {
	log         *networkLog
	tab         *netTab
	ignore      []string
	maxInflight int
	idle        time.Duration // how long the quiet must last

	counted map[*netRecord]bool
	quiet   time.Time // since when at most maxInflight were in flight
	done    bool      // the quiet had lasted when the watch ended
	watchSignal
	matches int // how many requests were matched against ignore
}

// watchIdle starts a watch on target's tab, whose quiet time counts from
// now. It ends with unwatch.
func (l *networkLog) watchIdle(target string, ignore []string, maxInflight int, idle time.Duration) *idleWatch {
	l.mu.Lock()
	defer l.mu.Unlock()
	tab, over := l.watchedTab(target)
	w := &idleWatch{log: l, tab: tab, ignore: ignore, maxInflight: maxInflight, idle: idle,
		counted: map[*netRecord]bool{}, quiet: l.now(), watchSignal: newWatchSignal()}
	w.stopped = over
	for el := l.live.Front(); el != nil; el = el.Next() {
		if rec := el.Value.(*netRecord); rec.inflight {
			w.flight(rec, true)
		}
	}
	l.watch(w, over)
	return w
}

// watch tells w of what comes, unless it was over before it began. mu is held.
func (l *networkLog) watch(w networkWatch, over error) {
	if over == nil {
		l.watches[w] = struct{}{}
	}
}

func (l *networkLog) unwatch(w networkWatch) {
	l.mu.Lock()
	defer l.mu.Unlock()
	delete(l.watches, w)
}

func (w *idleWatch) recorded(*netRecord, *netEntry) {}
func (w *idleWatch) over(*netRecord, bool)          {}

func (w *idleWatch) flight(rec *netRecord, in bool) {
	if rec.tab != w.tab {
		return
	}
	if !in {
		if !w.counted[rec] {
			return
		}
		delete(w.counted, rec)
		if len(w.counted) == w.maxInflight {
			w.quiet = w.log.now()
			w.signal()
		}
		return
	}
	w.matches++
	for _, p := range w.ignore {
		if matchURLPattern(rec.url, p) {
			return
		}
	}
	w.counted[rec] = true
	if len(w.counted) == w.maxInflight+1 {
		w.signal()
	}
}

func (w *idleWatch) ended(tab *netTab, why error) bool {
	if !w.endedFor(tab, w.tab, why) {
		return false
	}
	left, partial := w.left()
	w.done = left == 0 && partial == nil
	return true
}

// left is how much longer the quiet must last, negative while there is none,
// and why requests may be missing: then a quiet log says nothing. mu is held.
func (w *idleWatch) left() (left time.Duration, partial error) {
	partial = w.log.partialLocked(w.tab.id)
	if len(w.counted) > w.maxInflight {
		return -1, partial
	}
	return max(0, w.idle-w.log.now().Sub(w.quiet)), partial
}

// state is the number in flight, whether the quiet has lasted, and why the
// watch is over, if its tab or the log ended: then done is as it was at that
// moment. again, when not zero, is when to ask again if nothing changes.
func (w *idleWatch) state() (inflight int, done bool, again time.Duration, partial, over error) {
	w.log.mu.Lock()
	defer w.log.mu.Unlock()
	inflight = len(w.counted)
	if w.stopped != nil {
		return inflight, w.done, 0, nil, w.stopped
	}
	left, partial := w.left()
	switch {
	case partial != nil:
		return inflight, false, partialPoll, partial, nil
	case left < 0:
		return inflight, false, 0, nil, nil
	}
	return inflight, left == 0, left, nil, nil
}
