package hub

// bulk.go: bulk links. A request body over 1 MiB (a blob upload), an
// artifact, a screenshot, a screen stream, an event stream and a port
// forward's stream each get their own short-lived peer link, GET
// /v1/hub/link?bulk=1, so a 300 MB APK never delays the control link's
// pings or another device's tapOn. At most bulkPerPeer transfers run at
// once per peer; an event stream, a screen stream and a forward's stream
// (POST …/forwards/{fid}/connect), which live as long as their client,
// are not among them. When the peer cannot be dialed (it joined by
// dialing out, from behind NAT) the exchange runs on the control link
// instead, except a screen stream or a forward's stream: their continuous
// traffic would delay the control link's pings and every other device's
// steps, so they are refused with PEER_UNAVAILABLE (details.reason
// peer-not-dialable).
//
// A peer's address is dialable once this hub has dialed it: the address
// of a link this hub dialed is, and that of a link the peer dialed in on
// (its --advertise, or its remote host and listener port) is only after a
// background probe opens a bulk link to it. Until then, and for BulkRetry
// after a bulk dial fails, exchanges use the control link at once rather
// than wait DialTimeout on an address that may never answer.
//
// A bulk link lives no longer than its peer's control link: both sides
// close it when the control link closes.

import (
	"context"
	"io"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/coder/websocket"

	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
)

const bulkPerPeer = 4

// needsBulk reports whether r goes on a bulk link.
func needsBulk(r *http.Request) bool {
	p := r.URL.Path
	switch {
	case r.ContentLength > maxInlineBody:
		return true
	case r.Method == http.MethodPut && strings.Contains(p, "/blobs/"):
		return true
	case r.Method == http.MethodGet && (strings.Contains(p, "/artifacts/") || strings.HasSuffix(p, "/screenshot") || p == "/v1/events"):
		return true
	case r.Method == http.MethodGet && isScreenStreamPath(p):
		return true
	case r.Method == http.MethodPost && daemon.IsForwardConnectPath(p):
		return true
	}
	return false
}

// isEventStream reports whether req subscribes to an event stream.
func isEventStream(req Request) bool {
	return req.Method == http.MethodGet && req.Path == "/v1/events"
}

// isScreenStreamPath reports whether p is a device's screen stream,
// /v1/devices/{id}/stream.
func isScreenStreamPath(p string) bool {
	seg := strings.Split(strings.TrimPrefix(p, "/"), "/")
	return len(seg) == 4 && seg[0] == "v1" && seg[1] == "devices" && seg[2] != "" && seg[3] == "stream"
}

// isScreenStream reports whether req asks for a device's screen stream.
func isScreenStream(req Request) bool {
	return req.Method == http.MethodGet && isScreenStreamPath(req.Path)
}

// isForwardConnect reports whether req is a port forward's stream,
// POST /v1/devices/{id}/forwards/{fid}/connect.
func isForwardConnect(req Request) bool {
	return req.Method == http.MethodPost && daemon.IsForwardConnectPath(req.Path)
}

// onBulkOnly reports whether req never runs on the control link: a screen
// stream or a forward's stream.
func onBulkOnly(req Request) bool { return isScreenStream(req) || isForwardConnect(req) }

func (m *Mesh) bulkSem(peer string) chan struct{} {
	m.bulkMu.Lock()
	defer m.bulkMu.Unlock()
	if m.bulkSems[peer] == nil {
		m.bulkSems[peer] = make(chan struct{}, bulkPerPeer)
	}
	return m.bulkSems[peer]
}

// ReasonPeerNotDialable is details.reason of the PEER_UNAVAILABLE that
// refuses a screen stream or a forward's stream to a peer this hub cannot
// open a bulk link to.
const ReasonPeerNotDialable = "peer-not-dialable"

// notDialableForStreams refuses req, a screen stream or a forward's
// stream, to the peer of l, which has no bulk link: why says why.
func notDialableForStreams(l *Link, req Request, why string) *daemon.Error {
	if isForwardConnect(req) {
		return notDialableForForwards(l, why)
	}
	return daemon.Errorf(daemon.CodePeerUnavailable,
		"hub %s is not dialable from this hub for screen streams (%s); a screen stream needs a bulk link and never runs on the control link. Stream from hub %s itself, or give it an address this hub can reach (--advertise)",
		l.peer, why, l.peer).WithDetails("hub", l.peer, "reason", ReasonPeerNotDialable)
}

// notDialableForForwards refuses a forward's stream to the peer of l, or a
// lease there that requires portForward, which would need one.
func notDialableForForwards(l *Link, why string) *daemon.Error {
	return daemon.Errorf(daemon.CodePeerUnavailable,
		"hub %s is not dialable from this hub for port forwards (%s); a forward's stream needs a bulk link and never runs on the control link. Give hub %s an address this hub can reach (--advertise)",
		l.peer, why, l.peer).WithDetails("hub", l.peer, "reason", ReasonPeerNotDialable)
}

// undialable is why this hub opens no bulk link to l's peer now, "" when
// it does.
func (l *Link) undialable() string {
	switch {
	case l.address() == "":
		return "it has no address this hub can dial"
	case !l.dialable.Load():
		return "its address has not answered a bulk dial"
	}
	return ""
}

// exchange runs req with the peer of control link l, on a bulk link of
// its own when bulk is set and the peer can be dialed. A screen stream or
// a forward's stream to a peer without a bulk link is refused
// (notDialableForStreams).
func (m *Mesh) exchange(ctx context.Context, l *Link, req Request, bulk bool) (*Response, error) {
	why := l.undialable()
	if bulk && onBulkOnly(req) && why != "" {
		return nil, notDialableForStreams(l, req, why)
	}
	if !bulk || why != "" {
		return l.RoundTrip(ctx, req)
	}
	// An event stream, a screen stream or a forward's stream would hold its
	// slot for as long as anyone watches or the forward lasts, so four open
	// streams would block every transfer: each takes a bulk link without
	// one.
	release := func() {}
	if !isEventStream(req) && !onBulkOnly(req) {
		sem := m.bulkSem(l.peer)
		select {
		case sem <- struct{}{}:
		case <-ctx.Done():
			return nil, ctx.Err()
		}
		release = sync.OnceFunc(func() { <-sem })
	}
	bl, err := m.dial(l.address(), l.peer, true)
	if err != nil {
		release()
		if l.dialable.CompareAndSwap(true, false) {
			go m.probeBulk(l)
		}
		if onBulkOnly(req) {
			what := "the screen stream"
			if isForwardConnect(req) {
				what = "the forward's stream"
			}
			m.logf("bulk link to %s: %v; refusing %s", l.peer, err, what)
			return nil, notDialableForStreams(l, req, "its bulk link failed: "+err.Error())
		}
		m.logf("bulk link to %s: %v; using the control link", l.peer, err)
		return l.RoundTrip(ctx, req)
	}
	m.logf("bulk link to %s for %s %s", l.peer, req.Method, req.Path)
	// A control link that closed meanwhile closes bl unread: its round
	// trip then fails like any on a closed link.
	startBulk(bl, l.closed)
	if req.Method != http.MethodGet {
		// Its body is the transfer. The owner's work for it (a browser's
		// start, say) moves nothing, so that holds no slot.
		req.sent = release
	}
	res, err := bl.RoundTrip(ctx, req)
	if err != nil {
		bl.close(websocket.StatusNormalClosure, "done")
		release()
		return nil, err
	}
	res.Body = &bulkBody{ReadCloser: res.Body, done: func() {
		bl.close(websocket.StatusNormalClosure, "done")
		release()
	}}
	return res, nil
}

// startBulk ties bulk link bl to its peer's control link (ctl, that
// link's closed channel) and only then starts bl's read loop. A bulk link
// serves the peer's requests as a control link does but is never
// registered, so closing its control link (a revoked serial, a peer that
// left the list, an expired certificate) is the only thing that closes it:
// no frame of it is read before it is tied. A control link already closed
// closes bl at once, unread, and startBulk returns false. A nil ctl ties
// bl to nothing; only the token mesh, which revokes no peer, passes one.
func startBulk(bl *Link, ctl <-chan struct{}) bool {
	select {
	case <-ctl:
		bl.close(websocket.StatusNormalClosure, "control link to "+bl.peer+" closed")
		return false
	default:
	}
	go tieToControl(bl, ctl)
	go bl.readLoop()
	return true
}

// tieToControl closes bulk link bl when its peer's control link closes
// (ctl). Bulk links are not pinged: a peer that vanished without a FIN is
// noticed by the control link's missed pongs, and an event stream on a
// bulk link would otherwise stay open and silent for good. A nil ctl (no
// control link) leaves bl alone.
func tieToControl(bl *Link, ctl <-chan struct{}) {
	select {
	case <-ctl:
		bl.close(websocket.StatusNormalClosure, "control link to "+bl.peer+" closed")
	case <-bl.closed:
	}
}

type bulkBody struct {
	io.ReadCloser
	once sync.Once
	done func()
}

func (b *bulkBody) Close() error {
	err := b.ReadCloser.Close()
	b.once.Do(b.done)
	return err
}

// probeBulk tests the address of control link l with a bulk link until
// one opens (then bulk links to that peer are used, and its address is
// passed on to the other peers) or the link closes; it retries every
// BulkRetry. One probe runs per link.
func (m *Mesh) probeBulk(l *Link) {
	if !l.probing.CompareAndSwap(false, true) {
		return
	}
	defer l.probing.Store(false)
	for l.alive() && m.ctx.Err() == nil {
		bl, err := m.dial(l.address(), l.peer, true)
		if err == nil {
			bl.close(websocket.StatusNormalClosure, "probe")
			l.dialable.Store(true)
			m.logf("bulk links to %s at %s work", l.peer, l.address())
			go m.broadcastPeers()
			return
		}
		m.logf("bulk links to %s at %s fail (%v); using the control link, testing again in %v", l.peer, l.address(), err, m.cfg.BulkRetry)
		t := time.NewTimer(m.cfg.BulkRetry)
		select {
		case <-t.C:
		case <-l.closed:
		case <-m.ctx.Done():
		}
		t.Stop()
	}
}
