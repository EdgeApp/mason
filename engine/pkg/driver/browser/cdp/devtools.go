package cdp

// maestro-d addition. This file is not part of upstream maestro-runner.
// The DevTools endpoint: page-level Chrome DevTools over the CDP connection
// the driver uses, for a browser with no DevTools port of its own (pipe.go).
// It serves the addresses Chrome's own port does, for pages only.
//
// A frontend's session and the driver's share the page. Chrome keeps some
// overrides per page or per renderer process, and the end of any session
// clears what it had set for all. So what Mason holds on a page is kept in
// force here: the frontend's media, insets, touch and focus calls go out with
// Mason's values filled in, and once a frontend's session has ended, or it
// cleared the network conditions, the driver sends its own again (tabFreed,
// reapplyNetworkConditions), and then those of the frontends still there
// (overridesAgain).

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net"
	"net/http"
	"net/netip"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/coder/websocket"
	"github.com/devicelab-dev/maestro-runner/pkg/flow"
	"github.com/go-rod/rod"
	"github.com/go-rod/rod/lib/proto"
)

const (
	// maxFrontendMessage is the largest message a frontend may send.
	maxFrontendMessage = 64 << 20
	// devtoolsCallWait bounds a request's calls to the browser.
	devtoolsCallWait = 10 * time.Second
	// resendViewWait bounds how long a resend has followMu, which a step on any
	// tab waits for no longer than viewportReadWait.
	resendViewWait = 500 * time.Millisecond
	// lastWriteWait is how long a write under way when a socket ends may go on.
	// Cut off, for a frontend that does not read or reads slowly, it takes the
	// connection down before the reason is sent.
	lastWriteWait = time.Second

	pagePath = "/devtools/page/"

	methodMedia        = "Emulation.setEmulatedMedia"
	methodInsets       = "Emulation.setSafeAreaInsetsOverride"
	methodTouch        = "Emulation.setTouchEmulationEnabled"
	methodFocus        = "Emulation.setFocusEmulationEnabled"
	methodMetrics      = "Emulation.setDeviceMetricsOverride"
	methodClearMetrics = "Emulation.clearDeviceMetricsOverride"

	noDownloadBehavior = "the download behaviour is Mason's and cannot be set through this connection; use waitForDownload"
)

// devtoolsEndpoint serves one driver's browser. A nil one has no sockets.
type devtoolsEndpoint struct {
	d   *Driver
	tap *devtoolsTap

	mu sync.Mutex
	// resends are the tabs whose frontend's session has ended, and whether
	// it had changed the viewport, until their resend begins; resending are
	// those that have a goroutine for it (tabFreed).
	resends, resending map[proto.TargetTargetID]bool
}

func newDevtoolsEndpoint(d *Driver, tap *devtoolsTap) *devtoolsEndpoint {
	e := &devtoolsEndpoint{d: d, tap: tap, resends: map[proto.TargetTargetID]bool{}, resending: map[proto.TargetTargetID]bool{}}
	tap.conditionsCleared = func() { d.recorder.reapplyConditions() }
	tap.rootEnded = func(target string, viewport bool) {
		e.tabFreed(proto.TargetTargetID(target), viewport)
		d.recorder.reapplyConditions()
	}
	return e
}

// DevToolsHandler serves DevTools on the browser's pages.
func (d *Driver) DevToolsHandler() http.Handler { return d.devtools }

var _ interface{ DevToolsHandler() http.Handler } = (*Driver)(nil)

func (e *devtoolsEndpoint) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	// A name could be a web page's own, made to resolve to this address.
	if !addressedByIP(r.Host) {
		http.Error(w, "DevTools is served to an IP address or localhost only", http.StatusForbidden)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), devtoolsCallWait)
	defer cancel()
	target, onPage := strings.CutPrefix(r.URL.Path, pagePath)
	switch {
	case r.Method == http.MethodGet && r.URL.Path == "/json/version":
		e.serveVersion(ctx, w)
	case r.Method == http.MethodGet && (r.URL.Path == "/json/list" || r.URL.Path == "/json"):
		e.serveList(ctx, w, r.Host)
	case r.Method == http.MethodGet && onPage:
		e.servePage(ctx, w, r, target)
	default:
		http.Error(w, "browser-level DevTools is not served through Mason; connect to a page from /json/list", http.StatusNotFound)
	}
}

// addressedByIP reports whether a request's Host is an IP address or
// localhost.
func addressedByIP(host string) bool {
	if name, _, err := net.SplitHostPort(host); err == nil {
		host = name
	}
	host = strings.TrimSuffix(strings.TrimPrefix(host, "["), "]")
	_, err := netip.ParseAddr(host)
	return err == nil || strings.EqualFold(host, "localhost")
}

// fromWebPage reports whether a WebSocket was opened by a page. Every
// browser names the page's origin, "null" for a sandboxed one; DevTools
// names its own, and a script outside a browser none.
func fromWebPage(r *http.Request) bool {
	origin := r.Header.Get("Origin")
	return origin != "" && !strings.HasPrefix(origin, "devtools://")
}

func (e *devtoolsEndpoint) serveVersion(ctx context.Context, w http.ResponseWriter) {
	v, err := proto.BrowserGetVersion{}.Call(e.d.browser.Context(ctx))
	if err != nil {
		badGateway(w, err)
		return
	}
	writeJSON(w, map[string]string{"Browser": v.Product, "Protocol-Version": v.ProtocolVersion})
}

type listedPage struct {
	ID          string `json:"id"`
	Type        string `json:"type"`
	Title       string `json:"title"`
	URL         string `json:"url"`
	WebSocket   string `json:"webSocketDebuggerUrl"`
	FrontendURL string `json:"devtoolsFrontendUrl"`
}

func (e *devtoolsEndpoint) serveList(ctx context.Context, w http.ResponseWriter, host string) {
	pages, err := e.pages(ctx)
	if err != nil {
		badGateway(w, err)
		return
	}
	list := make([]listedPage, 0, len(pages))
	for _, p := range pages {
		at := host + pagePath + string(p.TargetID)
		list = append(list, listedPage{ID: string(p.TargetID), Type: string(p.Type), Title: p.Title, URL: p.URL,
			WebSocket: "ws://" + at, FrontendURL: "devtools://devtools/bundled/inspector.html?ws=" + at})
	}
	writeJSON(w, list)
}

// pages are the browser's open pages.
func (e *devtoolsEndpoint) pages(ctx context.Context) ([]*proto.TargetTargetInfo, error) {
	res, err := proto.TargetGetTargets{}.Call(e.d.browser.Context(ctx))
	if err != nil {
		return nil, err
	}
	var pages []*proto.TargetTargetInfo
	for _, t := range res.TargetInfos {
		if t.Type == proto.TargetTargetInfoTypePage {
			pages = append(pages, t)
		}
	}
	return pages, nil
}

func writeJSON(w http.ResponseWriter, v any) {
	w.Header().Set("Content-Type", "application/json; charset=UTF-8")
	enc := json.NewEncoder(w)
	enc.SetEscapeHTML(false)
	enc.SetIndent("", "  ")
	_ = enc.Encode(v) // the caller has gone
}

func badGateway(w http.ResponseWriter, err error) {
	http.Error(w, "the browser did not answer: "+err.Error(), http.StatusBadGateway)
}

// servePage connects a frontend to a session of its own on target. ctx
// bounds only what comes before the connection.
func (e *devtoolsEndpoint) servePage(ctx context.Context, w http.ResponseWriter, r *http.Request, target string) {
	if fromWebPage(r) {
		http.Error(w, "DevTools does not take connections from web pages", http.StatusForbidden)
		return
	}
	if !strings.EqualFold(r.Header.Get("Upgrade"), "websocket") {
		w.Header().Set("Upgrade", "websocket")
		http.Error(w, "a page is served over WebSocket", http.StatusUpgradeRequired)
		return
	}
	pages, err := e.pages(ctx)
	if err != nil {
		badGateway(w, err)
		return
	}
	known := false
	for _, p := range pages {
		known = known || string(p.TargetID) == target
	}
	if !known {
		http.Error(w, "no such page; /json/list has the open ones", http.StatusNotFound)
		return
	}
	s, err := e.tap.open(target)
	if err != nil {
		http.Error(w, err.Error(), http.StatusServiceUnavailable)
		return
	}
	defer e.tap.detach(s)
	defer e.tap.end(s, "")
	if err := e.tap.attach(ctx, s); err != nil {
		badGateway(w, err)
		return
	}
	// The checks above stand in for the library's, which knows no devtools:
	// origin.
	conn, err := websocket.Accept(w, r, &websocket.AcceptOptions{InsecureSkipVerify: true, CompressionMode: websocket.CompressionDisabled})
	if err != nil {
		return // Accept has answered
	}
	conn.SetReadLimit(maxFrontendMessage)
	e.holdOverrides(s)
	go e.readFrontend(r.Context(), conn, s)
	e.writeFrontend(r.Context(), conn, s)
}

// writeFrontend sends the frontend its messages until the socket ends, and
// then closes the connection.
func (e *devtoolsEndpoint) writeFrontend(ctx context.Context, conn *websocket.Conn, s *pageSocket) {
	writing, stop := context.WithCancel(ctx)
	defer stop()
	detached := make(chan struct{})
	go func() {
		defer close(detached)
		<-s.done
		time.AfterFunc(lastWriteWait, stop)
		// The page's session waits neither for the last write nor for the
		// frontend's goodbye.
		e.tap.detach(s)
	}()
	for {
		m, ok := e.tap.next(s)
		if !ok {
			select {
			case <-s.wake:
				continue
			case <-s.done:
			}
			_ = conn.Close(websocket.StatusGoingAway, s.reason)
			<-detached
			return
		}
		if err := conn.Write(writing, websocket.MessageText, m.forFrontend(s.root.id)); err != nil {
			e.tap.end(s, "")
		}
		e.tap.written(s, m)
	}
}

func (e *devtoolsEndpoint) readFrontend(ctx context.Context, conn *websocket.Conn, s *pageSocket) {
	for {
		_, data, err := conn.Read(ctx)
		if err == nil {
			err = e.fromFrontend(s, data)
		}
		if err != nil {
			e.tap.end(s, "")
			return
		}
	}
}

// frontendCall is a message from a frontend.
type frontendCall struct {
	ID        *int64          `json:"id"`
	Method    string          `json:"method"`
	Params    json.RawMessage `json:"params"`
	SessionID string          `json:"sessionId"`
}

// fromFrontend sends Chrome a frontend's call. An error ends the socket.
func (e *devtoolsEndpoint) fromFrontend(s *pageSocket, data []byte) error {
	var m frontendCall
	if err := json.Unmarshal(data, &m); err != nil || m.ID == nil || m.Method == "" {
		e.refuse(s, m, -32600, "a message needs an integer id and a method")
		return nil
	}
	if setsDownloads(m.Method, m.Params) {
		e.refuse(s, m, -32000, noDownloadBehavior)
		return nil
	}
	c := &tapCall{socket: s, id: m.ID, clears: clearsConditions(m.Method, m.Params)}
	session := m.SessionID
	if session == "" {
		session = s.root.id
	}
	var err error
	if session == s.root.id {
		err = e.sendRoot(s, c, m.Method, m.Params)
	} else {
		err = e.tap.send(c, session, m.Method, rawParams(m.Params))
	}
	if errors.Is(err, errNoSession) {
		e.refuse(s, m, -32001, "Session with given id not found.")
		return nil
	}
	return err
}

// rawParams is params for a call, left out when there are none.
func rawParams(params json.RawMessage) any {
	if len(params) == 0 {
		return nil
	}
	return params
}

// refuse answers a call that is not sent.
func (e *devtoolsEndpoint) refuse(s *pageSocket, m frontendCall, code int, why string) {
	answer := map[string]any{"error": map[string]any{"code": code, "message": why}}
	if m.ID != nil {
		answer["id"] = *m.ID
	}
	if m.SessionID != "" {
		answer["sessionId"] = m.SessionID
	}
	data, err := json.Marshal(answer)
	if err != nil {
		return // no such answer: they are strings and numbers
	}
	e.tap.queue(s, data)
}

// setsDownloads reports whether a call sets what the browser does with
// downloads, on any session. Chrome has one such behaviour for the browser and
// drops it with the session that set it last, so a frontend's would end Mason's
// deny, or a running waitForDownload's own (downloads.go). Chrome's DevTools
// window never sets it.
func setsDownloads(method string, params json.RawMessage) bool {
	switch method {
	case "Browser.setDownloadBehavior", "Page.setDownloadBehavior":
		return true
	case "Target.sendMessageToTarget": // a call on a session without an id of its own
		var p struct {
			Message string `json:"message"`
		}
		var inner frontendCall
		return json.Unmarshal(params, &p) == nil && json.Unmarshal([]byte(p.Message), &inner) == nil &&
			setsDownloads(inner.Method, inner.Params)
	}
	return false
}

// clearsConditions reports whether a call may leave the page without the
// network conditions Mason has in force: one that ends Network, or one that
// sets conditions with nothing offline, no latency and no limit.
func clearsConditions(method string, params json.RawMessage) bool {
	switch method {
	case "Network.disable":
		return true
	case "Network.overrideNetworkState", "Network.emulateNetworkConditions", "Network.emulateNetworkConditionsByRule":
	default:
		return false
	}
	type conditions struct {
		Offline  bool    `json:"offline"`
		Latency  float64 `json:"latency"`
		Download float64 `json:"downloadThroughput"`
		Upload   float64 `json:"uploadThroughput"`
	}
	var p struct {
		conditions
		Rules []conditions `json:"matchedNetworkConditions"`
	}
	if len(params) > 0 && json.Unmarshal(params, &p) != nil {
		return false // Chrome refuses it
	}
	for _, c := range append(p.Rules, p.conditions) {
		if c.Offline || c.Latency > 0 || c.Download > 0 || c.Upload > 0 {
			return false
		}
	}
	return true
}

// ---- what Mason holds, while a frontend is attached ----

// mediaParams are Emulation.setEmulatedMedia's.
type mediaParams struct {
	Media    string         `json:"media"`
	Features []mediaFeature `json:"features"`
}

type mediaFeature struct {
	Name  string `json:"name"`
	Value string `json:"value"`
}

// frontendOverrides are a frontend's last calls for settings Mason may hold
// too. mu is held while a call is worked out and sent, so the last one sent
// has the latest values of both.
type frontendOverrides struct {
	mu     sync.Mutex
	media  mediaParams
	insets json.RawMessage // nil when it set none
	// touch is the frontend's own touch screen, nil when it has none on,
	// and usesTouch is set once it has made a call for one.
	touch     json.RawMessage
	usesTouch bool
}

// touchParams are the frontend's touch screen, or Mason's when it has none.
func (o *frontendOverrides) touchParams(held tabSettings) any {
	if o.touch != nil {
		return o.touch
	}
	return touchCall(held.Touch)
}

// sets reports whether the frontend has a value of its own in p.
func (p mediaParams) sets() bool {
	return p.Media != "" || slices.ContainsFunc(p.Features, func(f mediaFeature) bool { return f.Value != "" })
}

// withMason is the frontend's media with Mason's for whatever it leaves
// empty.
func (p mediaParams) withMason(held tabSettings) mediaParams {
	out := mediaParams{Media: p.Media, Features: []mediaFeature{}}
	if out.Media == "" {
		out.Media = held.Media
	}
	named := map[string]bool{}
	for _, f := range p.Features {
		named[f.Name] = true
		if f.Value == "" {
			f.Value = held.MediaFeatures[f.Name]
		}
		out.Features = append(out.Features, f)
	}
	for _, name := range flow.MediaFeatureNames {
		if v := held.MediaFeatures[name]; v != "" && !named[name] {
			out.Features = append(out.Features, mediaFeature{Name: name, Value: v})
		}
	}
	return out
}

// insetsParams are the frontend's insets, or Mason's when it set none.
func (o *frontendOverrides) insetsParams(held tabSettings) any {
	if o.insets != nil {
		return map[string]any{"insets": o.insets}
	}
	return map[string]any{"insets": insetsOf(held.SafeAreaInsets)}
}

// insetsOf is a value for setSafeAreaInsetsOverride, empty for none.
func insetsOf(insets *flow.SafeAreaInsets) map[string]any {
	if insets == nil {
		return map[string]any{}
	}
	return map[string]any{"top": insets.Top, "bottom": insets.Bottom, "left": insets.Left, "right": insets.Right}
}

// ownInsets are the insets in a setSafeAreaInsetsOverride call, nil when it
// names none.
func ownInsets(params json.RawMessage) json.RawMessage {
	var p struct {
		Insets json.RawMessage `json:"insets"`
	}
	var sides map[string]*float64
	if json.Unmarshal(params, &p) != nil || json.Unmarshal(p.Insets, &sides) != nil {
		return nil
	}
	for _, v := range sides {
		if v != nil {
			return p.Insets
		}
	}
	return nil
}

func holdsMedia(s tabSettings) bool { return s.Media != "" || len(s.MediaFeatures) > 0 }

// sendRoot sends a frontend's call on its page, with what Mason holds there
// in place of what the call leaves empty.
func (e *devtoolsEndpoint) sendRoot(s *pageSocket, c *tapCall, method string, raw json.RawMessage) error {
	params := rawParams(raw)
	o := &s.overrides
	switch method {
	case methodMedia:
		o.mu.Lock()
		defer o.mu.Unlock()
		var p mediaParams
		if len(raw) > 0 && json.Unmarshal(raw, &p) != nil {
			break // Chrome refuses it
		}
		o.media = p
		if held, _ := e.d.heldOn(s.target); holdsMedia(held) {
			params = p.withMason(held)
		}
	case methodInsets:
		o.mu.Lock()
		defer o.mu.Unlock()
		o.insets = ownInsets(raw)
		if held, _ := e.d.heldOn(s.target); o.insets == nil && held.SafeAreaInsets != nil {
			params = o.insetsParams(held)
		}
	case methodTouch:
		o.mu.Lock()
		defer o.mu.Unlock()
		var p struct {
			Enabled bool `json:"enabled"`
		}
		if json.Unmarshal(raw, &p) != nil {
			break // Chrome refuses it
		}
		o.touch, o.usesTouch = nil, true
		if p.Enabled {
			o.touch = raw
		} else if held, _ := e.d.heldOn(s.target); held.Touch != nil && held.Touch.Enabled {
			params = o.touchParams(held)
		}
	case methodFocus:
		o.mu.Lock()
		defer o.mu.Unlock()
		var p struct {
			Enabled bool `json:"enabled"`
		}
		if json.Unmarshal(raw, &p) != nil || p.Enabled {
			break
		}
		if _, focus := e.d.heldOn(s.target); focus {
			params = map[string]any{"enabled": true}
		}
	case methodMetrics:
		c.metrics = raw
	case methodClearMetrics:
		c.unsetsMetrics = true
	}
	return e.tap.send(c, s.root.id, method, params)
}

// holdOverrides gives a new socket's session what Mason holds on its page.
func (e *devtoolsEndpoint) holdOverrides(s *pageSocket) {
	o := &s.overrides
	o.mu.Lock()
	defer o.mu.Unlock()
	held, focus := e.d.heldOn(s.target)
	if holdsMedia(held) {
		e.sendOwn(s, methodMedia, o.media.withMason(held))
	}
	if held.SafeAreaInsets != nil {
		e.sendOwn(s, methodInsets, o.insetsParams(held))
	}
	if focus {
		e.sendOwn(s, methodFocus, map[string]any{"enabled": true})
	}
}

// sendOwn makes a call on a socket's page whose answer nobody waits for.
func (e *devtoolsEndpoint) sendOwn(s *pageSocket, method string, params any) {
	if err := e.tap.send(&tapCall{}, s.root.id, method, params); err != nil && !errors.Is(err, errTapClosed) {
		log.Printf("[browser] devtools: %s: %v", method, err)
	}
}

// emulationChanged gives the sessions on target what Mason has just changed
// there.
func (e *devtoolsEndpoint) emulationChanged(target proto.TargetTargetID, media, insets, touch bool) {
	if e == nil || !media && !insets && !touch {
		return
	}
	for _, s := range e.tap.on(string(target)) {
		o := &s.overrides
		o.mu.Lock()
		held, _ := e.d.heldOn(s.target)
		if media {
			e.sendOwn(s, methodMedia, o.media.withMason(held))
		}
		if insets {
			e.sendOwn(s, methodInsets, o.insetsParams(held))
		}
		if touch && o.usesTouch {
			e.sendOwn(s, methodTouch, o.touchParams(held))
		}
		o.mu.Unlock()
	}
}

// overridesAgain sends the values the frontends still open on target set
// there, which Chrome may have dropped with the session that ended.
func (e *devtoolsEndpoint) overridesAgain(target proto.TargetTargetID) {
	for _, s := range e.tap.on(string(target)) {
		o := &s.overrides
		o.mu.Lock()
		held, _ := e.d.heldOn(s.target)
		if o.media.sets() {
			e.sendOwn(s, methodMedia, o.media.withMason(held))
		}
		if o.insets != nil {
			e.sendOwn(s, methodInsets, o.insetsParams(held))
		}
		if o.touch != nil {
			e.sendOwn(s, methodTouch, o.touchParams(held))
		}
		o.mu.Unlock()
	}
}

// focusHeld gives the sessions on target the focus emulation Mason has just
// turned on there.
func (e *devtoolsEndpoint) focusHeld(target proto.TargetTargetID) {
	if e == nil {
		return
	}
	for _, s := range e.tap.on(string(target)) {
		s.overrides.mu.Lock()
		e.sendOwn(s, methodFocus, map[string]any{"enabled": true})
		s.overrides.mu.Unlock()
	}
}

// metrics is the viewport a frontend has in force on target, empty when none.
func (e *devtoolsEndpoint) metrics(target proto.TargetTargetID) string {
	if e == nil {
		return ""
	}
	return string(e.tap.metrics(string(target)))
}

// replacesMetrics is called once Mason has set target's viewport. The func it
// returns notes that no frontend's set until now is in force there any more.
func (e *devtoolsEndpoint) replacesMetrics(target proto.TargetTargetID) (replaced func()) {
	if e == nil {
		return func() {}
	}
	upTo := e.tap.metricsChange()
	return func() { e.tap.metricsReplaced(string(target), upTo) }
}

// ---- what Mason holds, once a frontend has gone ----

// tabFreed has a tab sent again what it holds, its frontend's session having
// ended, and with viewport the metrics too. It never waits. Each tab has its
// own goroutine, one at a time, which waits for neither the network conditions
// nor another tab: a dialog open on one holds up only that one.
func (e *devtoolsEndpoint) tabFreed(target proto.TargetTargetID, viewport bool) {
	e.mu.Lock()
	defer e.mu.Unlock()
	e.resends[target] = e.resends[target] || viewport
	if !e.resending[target] {
		e.resending[target] = e.d.recorder.run(func() { e.resend(target) })
	}
}

// resend resends target until no further session has ended there meanwhile.
func (e *devtoolsEndpoint) resend(target proto.TargetTargetID) {
	stop := e.d.recorder.ctx
	for {
		e.mu.Lock()
		viewport, asked := e.resends[target]
		delete(e.resends, target)
		if !asked {
			delete(e.resending, target)
		}
		e.mu.Unlock()
		if !asked {
			return
		}
		if err := e.d.resendTab(stop, target, viewport); err != nil && stop.Err() == nil {
			log.Printf("[browser] a tab did not get its settings back after DevTools closed: %v", err)
		}
	}
}

// resendTab sends a tab again what it holds, within recordCallWait, and with
// viewport the metrics it has from Mason. The settings go side by side: on a
// page with a dialog open Chrome answers none, and does them all once the
// dialog is gone.
//
// followMu is every tab's, so it is held for resendViewWait at most, and not
// at all for a page with a dialog open. A viewport that did not get to the page
// so is owed (tabNotes), and the next follow of the tab sends it.
func (d *Driver) resendTab(stop context.Context, target proto.TargetTargetID, viewport bool) error {
	e := &d.emulation
	e.mu.Lock()
	n := e.notes[target]
	if n != nil && viewport {
		n.owed = true
	}
	e.mu.Unlock()
	if n == nil { // Mason has set nothing there
		d.devtools.overridesAgain(target)
		return nil
	}
	if n.page.GetContext().Err() != nil {
		return nil // closed
	}
	ctx, cancel := context.WithTimeout(n.page.GetContext(), recordCallWait)
	defer cancel()
	defer context.AfterFunc(stop, cancel)()
	page := n.page.Context(ctx)

	// The viewport goes beside the settings, unless a capture or a step has it
	// (followMu): they do not wait for that.
	viewport = viewport && d.openDialog(page) == nil
	beside, err := d.resendHeld(ctx, page, n, viewport)
	d.devtools.overridesAgain(target) // after Mason's, which they win over
	errs := []error{err}
	if viewport && !beside {
		if err := d.lockFollow(ctx); err != nil {
			errs = append(errs, fmt.Errorf("the viewport: %w", err))
		} else {
			view, done := context.WithTimeout(ctx, resendViewWait)
			err := n.lock(view)
			if err == nil {
				err = d.resendViewport(view, page, n)
				n.unlock()
			}
			errs = append(errs, err)
			done()
			d.unlockFollow()
		}
	}
	if n.page.GetContext().Err() != nil {
		return nil // closed meanwhile
	}
	return errors.Join(errs...)
}

// resendHeld sends page's tab its settings, and with viewport that too when
// followMu is free. beside reports that it was. followMu comes before the
// tab's send lock, so with that held it is not waited for.
func (d *Driver) resendHeld(ctx context.Context, page *rod.Page, n *tabNotes, viewport bool) (beside bool, err error) {
	if err := n.lock(ctx); err != nil {
		return false, err
	}
	defer n.unlock()
	var sends []func() error
	e := &d.emulation
	e.mu.Lock()
	if e.ended {
		e.mu.Unlock()
		return true, nil
	}
	// One that did not answer a clear gets everything when it is made
	// current (emulateTab).
	if tab := e.tabs[page.TargetID]; tab != nil && !tab.unanswered {
		for _, w := range emulationWrites(tabSettings{}, tab.holds.clone()) {
			sends = append(sends, func() error { return w.send(d, page, tab) })
		}
	}
	if n.focus {
		sends = append(sends, func() error { return proto.EmulationSetFocusEmulationEnabled{Enabled: true}.Call(page) })
	}
	e.mu.Unlock()
	if viewport && d.tryLockFollow() {
		beside = true
		sends = append(sends, func() error {
			defer d.unlockFollow() // whatever the settings wait for
			view, done := context.WithTimeout(ctx, resendViewWait)
			defer done()
			return d.resendViewport(view, page, n)
		})
	}
	errs := make([]error, len(sends))
	var wg sync.WaitGroup
	for i, send := range sends {
		wg.Add(1)
		go func() {
			defer wg.Done()
			errs[i] = send()
		}()
	}
	wg.Wait()
	return beside, errors.Join(errs...)
}

// payViewport sends page the viewport a resend left owed. followMu is held.
func (d *Driver) payViewport(ctx context.Context, page *rod.Page, tab *tabView) error {
	d.emulation.mu.Lock()
	owed := tab.notes.owed
	d.emulation.mu.Unlock()
	if !owed {
		return nil
	}
	if err := tab.lock(ctx); err != nil {
		return err
	}
	defer tab.notes.unlock()
	return d.resendViewport(ctx, page, tab.notes)
}

// resendViewport gives page the viewport it is to have once a frontend has
// gone: another frontend's that is in force, which Chrome may have dropped
// with the first's, else the session's own. A window the page opened has none
// of the session's, and only loses a frontend's that was adopted. It does
// nothing when a follow has done it already, and leaves it owed when it fails.
// followMu and the tab's send lock are held. The next follow notes the page's
// new size.
func (d *Driver) resendViewport(ctx context.Context, page *rod.Page, n *tabNotes) (err error) {
	// Taken first: a frontend that ends meanwhile leaves it owed again.
	e := &d.emulation
	e.mu.Lock()
	owed := n.owed
	n.owed = false
	e.mu.Unlock()
	if !owed {
		return nil
	}
	defer func() {
		if err != nil {
			e.mu.Lock()
			n.owed = true
			e.mu.Unlock()
		}
	}()
	tab := d.tabs[page.TargetID]
	if tab == nil {
		return nil
	}
	other := d.devtools.metrics(page.TargetID)
	if other == "" && !tab.sized && !tab.ofFrontend() {
		return nil
	}
	// Chrome answers metrics equal to a session's last before the page has
	// them, so the driver's own are cleared first. That is not waited for: a
	// page with a dialog open answers neither.
	tab.sent, tab.adopted, tab.unsure = nil, false, true
	if err := d.devtools.tap.send(&tapCall{}, string(page.SessionID), methodClearMetrics, nil); err != nil {
		return err
	}
	if other != "" {
		if err := tab.sendLocked(ctx, page, frontendMetrics(other), true); err != nil {
			return fmt.Errorf("another frontend's viewport: %w", err)
		}
		return nil
	}
	if !tab.sized {
		tab.unsure, tab.restore, tab.refused = false, false, nil
		return nil
	}
	if err := tab.sendLocked(ctx, page, sentMetrics{viewport: d.own}, false); err != nil {
		return fmt.Errorf("the viewport: %w", err)
	}
	d.devtools.replacesMetrics(page.TargetID)()
	return nil
}
