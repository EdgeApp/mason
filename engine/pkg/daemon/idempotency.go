package daemon

// idempotency.go: the owner's outcome cache for X-Maestro-Request-Id.
//
// Over a slow or lossy link a client cannot tell a request that never
// arrived from one whose answer was lost, so it retries with the same
// request id. The daemon keeps each device's last 256 outcomes by id for 10
// minutes: a repeated id whose request is still running waits for that same
// outcome, and one that has finished is answered from the cache, so a
// retried inputText never types twice.
//
// A request with an id that came over TCP is also not cancelled the moment
// its connection drops: it keeps running for idemGrace so a retry can
// collect its outcome, and is cancelled only when no retry arrives in that
// time. (A unix-socket disconnect is the client ending, and cancels at
// once.)
//
// maestro-d: the outcomes of all devices together keep at most 64 MB of
// bodies (a network log read may answer 8 MB). Past that the oldest large
// ones go first. A request whose body went is still not run again: its
// retry answers INTERRUPTED. Only a getNetworkLog or a waitForHeldRequest,
// which change nothing, is forgotten whole, so its retry reads again.

import (
	"bytes"
	"context"
	"net/http"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/logger"
)

// HeaderRequestID carries the client's id for one logical request.
const HeaderRequestID = "X-Maestro-Request-Id"

// HeaderReplayed marks a response answered from the outcome cache.
const HeaderReplayed = "X-Maestro-Replayed"

const (
	idemPerDevice = 256
	idemTTL       = 10 * time.Minute
	idemMaxBytes  = 64 << 20 // maestro-d: of all devices' bodies
	idemLargeBody = 64 << 10 // maestro-d: bodies over this go first
)

// idemGrace is how long a request whose client disconnected keeps running
// for a retry to join (Server.idemGrace; tests shorten it).
const idemGrace = 10 * time.Second

type idemEntry struct {
	done   chan struct{}
	status int
	header http.Header
	body   []byte
	// at is when the request finished (zero while it runs).
	at     time.Time
	joined atomic.Bool

	// maestro-d: whose it is, whether a retry may run it again, whether
	// its body was let go, and how many retries wait for it. Those still
	// get a body let go while they wait.
	cache      *idemCache
	device, id string
	rerun      bool
	dropped    bool
	waiting    int
}

func (e *idemEntry) finished() bool {
	select {
	case <-e.done:
		return true
	default:
		return false
	}
}

func (e *idemEntry) replay(w http.ResponseWriter) {
	e.cache.mu.Lock()
	lost, status, header, body := e.dropped && e.body == nil, e.status, e.header, e.body
	e.cache.mu.Unlock()
	if lost {
		w.Header().Set(HeaderReplayed, "true")
		WriteError(w, Errorf(CodeInterrupted, "the request ran, but its answer was not kept; it was not run again").WithDetails("requestId", e.id))
		return
	}
	for k, vs := range header {
		for _, v := range vs {
			w.Header().Add(k, v)
		}
	}
	w.Header().Set(HeaderReplayed, "true")
	w.WriteHeader(status)
	_, _ = w.Write(body)
}

// left is called once for each retry begin gave e to, when it has its answer
// or its client has gone.
func (e *idemEntry) left() {
	e.cache.mu.Lock()
	defer e.cache.mu.Unlock()
	if e.waiting--; e.waiting == 0 && e.dropped {
		e.body, e.header = nil, nil
	}
}

type idemDevice struct {
	entries map[string]*idemEntry
	order   []string // oldest first
}

// idemCache holds outcomes per device.
type idemCache struct {
	mu      sync.Mutex
	now     func() time.Time
	devices map[string]*idemDevice
	bytes   int         // maestro-d: of the bodies held
	sweeper *time.Timer // maestro-d: set while a finished outcome is held
}

func newIdemCache() *idemCache {
	return &idemCache{now: time.Now, devices: map[string]*idemDevice{}}
}

// begin returns the entry for (device, id) and whether the caller must run
// the request (true) or wait for and replay the entry (false), then call its
// left.
func (c *idemCache) begin(device, id string) (*idemEntry, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	d := c.devices[device]
	if d == nil {
		d = &idemDevice{entries: map[string]*idemEntry{}}
		c.devices[device] = d
	}
	c.pruneLocked(d)
	if e := d.entries[id]; e != nil {
		e.waiting++
		return e, false
	}
	// A running operation still owns its key, including while its grant
	// is attaching or waiting for disk. Refuse excess work when every
	// slot is running so a retry can always join the original operation.
	if len(d.order) >= idemPerDevice {
		index := slices.IndexFunc(d.order, func(key string) bool { return d.entries[key].finished() })
		if index < 0 {
			return nil, false
		}
		c.removeLocked(d, d.order[index])
		d.order = slices.Delete(d.order, index, index+1)
	}
	e := &idemEntry{done: make(chan struct{}), cache: c, device: device, id: id}
	d.entries[id] = e
	d.order = append(d.order, id)
	return e, true
}

// pruneLocked drops finished entries older than the TTL.
func (c *idemCache) pruneLocked(d *idemDevice) {
	cutoff := c.now().Add(-idemTTL)
	keep := d.order[:0]
	for _, id := range d.order {
		e := d.entries[id]
		if e != nil && e.finished() && e.at.Before(cutoff) {
			c.removeLocked(d, id)
			continue
		}
		keep = append(keep, id)
	}
	d.order = keep
}

// finish records the outcome and wakes every waiter.
func (c *idemCache) finish(e *idemEntry, status int, header http.Header, body []byte) {
	c.mu.Lock()
	e.status, e.header, e.body, e.at = status, header, body, c.now()
	c.bytes += cap(body)
	close(e.done)
	c.shrinkLocked()
	if c.sweeper == nil {
		c.sweeper = time.AfterFunc(idemTTL, c.sweep)
	}
	c.mu.Unlock()
}

// removeLocked forgets a finished outcome of d.
func (c *idemCache) removeLocked(d *idemDevice, id string) {
	if e := d.entries[id]; !e.dropped { // else its body is off the count already
		c.bytes -= cap(e.body)
	}
	delete(d.entries, id)
}

// shrinkLocked lets bodies go until idemMaxBytes holds the rest: the oldest
// over idemLargeBody, and once there is none, the oldest.
func (c *idemCache) shrinkLocked() {
	if c.bytes <= idemMaxBytes {
		return
	}
	var held []*idemEntry
	for _, d := range c.devices {
		for _, e := range d.entries {
			if e.finished() && !e.dropped && cap(e.body) > 0 {
				held = append(held, e)
			}
		}
	}
	slices.SortFunc(held, func(a, b *idemEntry) int {
		if la, lb := cap(a.body) > idemLargeBody, cap(b.body) > idemLargeBody; la != lb {
			if la {
				return -1
			}
			return 1
		}
		return a.at.Compare(b.at)
	})
	for _, e := range held {
		if c.bytes <= idemMaxBytes {
			return
		}
		if e.rerun {
			d := c.devices[e.device]
			c.removeLocked(d, e.id)
			d.order = slices.DeleteFunc(d.order, func(id string) bool { return id == e.id })
			continue // whoever waits on e still has its body
		}
		c.bytes -= cap(e.body)
		e.dropped = true
		if e.waiting == 0 {
			e.body, e.header = nil, nil
		}
	}
}

// sweep drops every device's expired outcomes, so one nobody calls again
// does not keep them, and comes back while any are held.
func (c *idemCache) sweep() {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.sweeper = nil
	var oldest time.Time
	for id, d := range c.devices {
		c.pruneLocked(d)
		if len(d.entries) == 0 {
			delete(c.devices, id)
		}
		for _, e := range d.entries {
			if e.finished() && (oldest.IsZero() || e.at.Before(oldest)) {
				oldest = e.at
			}
		}
	}
	if !oldest.IsZero() {
		c.sweeper = time.AfterFunc(max(time.Second, oldest.Add(idemTTL).Sub(c.now())), c.sweep)
	}
}

// len reports the number of entries held for a device (tests).
func (c *idemCache) len(device string) int {
	c.mu.Lock()
	defer c.mu.Unlock()
	if d := c.devices[device]; d != nil {
		return len(d.entries)
	}
	return 0
}

// teeWriter passes a response through while keeping a copy for the cache.
// After the client has gone, writes fail silently and the copy is still
// complete.
type teeWriter struct {
	w      http.ResponseWriter
	status int
	buf    bytes.Buffer
}

func (t *teeWriter) Header() http.Header { return t.w.Header() }

func (t *teeWriter) WriteHeader(status int) {
	t.status = status
	t.w.WriteHeader(status)
}

func (t *teeWriter) Write(p []byte) (int, error) {
	t.buf.Write(p)
	_, _ = t.w.Write(p)
	return len(p), nil
}

// Idempotent wraps a step-running handler with the outcome cache, outside
// the device's busy lock, so a retry never queues behind the lock its own
// first attempt holds. On a hub it sits inside the lease guard (dev), not
// outside it: every attempt, a retry answered from the cache included, is
// checked for the device's share and lease first, so the cache never
// replays an outcome to a caller the guard would refuse. The guard's
// context ends with the lease (underLease); this wrapper detaches the
// request from its client, so it watches the lease itself (leaseFrom) to
// keep the lease's end cancelling the request at once.
func (s *Server) Idempotent(h http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		id := r.Header.Get(HeaderRequestID)
		if id == "" {
			h(w, r)
			return
		}
		device := r.PathValue("id")
		e, run := s.idem.begin(device, id)
		if e == nil {
			WriteError(w, Errorf(CodeBusy, "too many requests are still running"))
			return
		}
		if !run {
			defer e.left() // maestro-d
			e.joined.Store(true)
			if !e.finished() {
				logger.Info("request %s %s %s: a retry; waiting for the running attempt", id, r.Method, r.URL.Path)
			}
			select {
			case <-e.done:
			case <-r.Context().Done():
				// The lease ending also ends this context. A client that
				// is still here gets the running attempt's outcome, which
				// the lease's end cancels too; only a client that has
				// gone gets no answer.
				client := clientContext(r.Context())
				if client.Err() != nil {
					return
				}
				select {
				case <-e.done:
				case <-client.Done():
					return
				}
			}
			logger.Info("request %s %s %s: answered from the outcome cache (status %d)", id, r.Method, r.URL.Path, e.status)
			e.replay(w)
			return
		}
		// maestro-d: these only read
		e.rerun = strings.HasSuffix(r.URL.Path, "/commands/getNetworkLog") || strings.HasSuffix(r.URL.Path, "/commands/waitForHeldRequest")
		caller := CallerFrom(r.Context())
		logger.Info("request %s %s %s: executing (caller %s)", id, r.Method, r.URL.Path, DescribeCaller(caller))
		tw := &teeWriter{w: w, status: http.StatusOK}
		if caller.Addr == "" {
			// The unix socket: a disconnect is the client ending (Ctrl-C),
			// never the network, so it cancels at once.
			h(tw, r)
			s.idem.finish(e, tw.status, w.Header().Clone(), tw.buf.Bytes())
			return
		}
		ctx, cancel := context.WithCancel(context.WithoutCancel(r.Context()))
		defer cancel()
		if ended := leaseEnded(r.Context()); ended != nil {
			// Detached from the client, but never from its lease: the end
			// of the lease cancels the request at once, not after the grace.
			var stopLease context.CancelFunc
			ctx, stopLease = ContextUntilLeaseEnds(ctx, ended)
			defer stopLease()
		}
		grace := s.idemGrace
		stop := context.AfterFunc(r.Context(), func() {
			t := time.NewTimer(grace)
			defer t.Stop()
			select {
			case <-t.C:
				if !e.joined.Load() {
					logger.Info("request %s: client gone and no retry within %v; cancelling", id, grace)
					cancel()
				}
			case <-ctx.Done():
			}
		})
		defer stop()
		h(tw, r.WithContext(ctx))
		s.idem.finish(e, tw.status, w.Header().Clone(), tw.buf.Bytes())
		logger.Info("request %s %s %s: done (status %d)", id, r.Method, r.URL.Path, tw.status)
	}
}

func DescribeCaller(c Caller) string {
	switch {
	case c.Principal != nil:
		return "principal " + c.Principal.Sub
	case c.Addr == "":
		return "unix socket"
	case c.Remote:
		return "remote " + c.Addr
	}
	return "local " + c.Addr
}
