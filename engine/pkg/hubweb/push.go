package hubweb

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"net/http"
	"strings"
	"time"

	"github.com/coder/websocket"
	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
)

type feed struct {
	source      source
	add, remove chan chan []byte
	slots       chan struct{}
	done        chan struct{}
	ping        time.Duration
	// gap is the least time between the starts of two scans.
	gap time.Duration
	// after arms the gap timer; tests replace it with a channel they fire.
	after func(time.Duration) <-chan time.Time
}

func newFeed(source source) *feed {
	return &feed{source: source, done: make(chan struct{}), add: make(chan chan []byte), remove: make(chan chan []byte), slots: make(chan struct{}, 64), ping: 25 * time.Second, gap: 2 * time.Second, after: time.After}
}

// pushPhase is where the feed's discovery is: idle, running a scan, or
// waiting out the gap after the last scan started.
type pushPhase uint8

const (
	pushIdle pushPhase = iota
	pushScanning
	pushGap
)

// pushMaxInFlight bounds the scans running at once: the current one plus
// those abandoned when the last browser left.
const pushMaxInFlight = 2

// pushState is the feed's coalescing state. Its transitions are its only
// writers, and each returns what the loop does next.
type pushState struct {
	gap     time.Duration
	phase   pushPhase
	wanted  bool      // a request arrived while scanning, in the gap, or held back by the bound
	started time.Time // start of the last scan
	epoch   uint64    // bumped by lastClientLeft; a scan's result carries the epoch it started in
	stale   int       // scans abandoned by lastClientLeft whose results have not arrived
}

// pushAction is what a transition asks of the loop: start a scan tagged
// with the state's epoch, or arm the gap timer for wait.
type pushAction struct {
	scan bool
	wait time.Duration
}

// request asks for a fresh scan. With no browser connected it does nothing.
// A request during a scan or the gap is answered by one scan afterwards; a
// first browser (no snapshot) is scanned for at once; otherwise a scan
// starts at most once per gap.
func (s *pushState) request(now time.Time, haveSnapshot bool, clients int) pushAction {
	if clients == 0 {
		return pushAction{}
	}
	if s.phase != pushIdle || s.stale+1 > pushMaxInFlight {
		s.wanted = true
		return pushAction{}
	}
	s.wanted = false
	if wait := s.gap - now.Sub(s.started); haveSnapshot && wait > 0 {
		s.phase = pushGap
		return pushAction{wait: wait}
	}
	s.phase, s.started = pushScanning, now
	return pushAction{scan: true}
}

// scanDone takes a scan's result. It reports whether the result is current;
// one from an epoch before the last browser left is dropped.
func (s *pushState) scanDone(epoch uint64) bool {
	if epoch != s.epoch {
		s.stale--
		return false
	}
	s.phase = pushIdle
	return true
}

// gapElapsed ends the gap; a request follows.
func (s *pushState) gapElapsed() {
	if s.phase == pushGap {
		s.phase = pushIdle
	}
}

// lastClientLeft forgets the pending work: the scan in flight is abandoned
// and its result dropped whenever it arrives, the gap is dropped, and the
// next browser is scanned for at once.
func (s *pushState) lastClientLeft() {
	if s.phase == pushScanning {
		s.stale++
	}
	s.epoch++
	s.phase, s.wanted = pushIdle, false
}

type scanResult struct {
	epoch     uint64
	inventory inventory
}

// scanInto runs one scan and hands its result to the loop, unless the hub
// stops first.
func scanInto(ctx context.Context, src source, epoch uint64, results chan<- scanResult) {
	r := scanResult{epoch: epoch, inventory: src.scan(ctx)}
	select {
	case results <- r:
	case <-ctx.Done():
	}
}

// One scan serves every browser. Local events reapply the sharing policy and
// leases immediately, even when discovery or a peer request is in flight.
// Discovery is coalesced through pushState: polls and device events start
// at most one scan per gap, and the ones that arrive while a scan runs or
// within its gap are answered by a single scan afterwards.
func (f *feed) run(ctx context.Context, events <-chan daemon.Event, polls <-chan time.Time, now func() time.Time) {
	defer close(f.done)
	var latest *inventory
	var digest [sha256.Size]byte
	var later <-chan time.Time
	state := pushState{gap: f.gap}
	clients := map[chan []byte]bool{} // true once this socket has its first frame
	results := make(chan scanResult, pushMaxInFlight)
	request := func() {
		act := state.request(now(), latest != nil, len(clients))
		if act.scan {
			go scanInto(ctx, f.source, state.epoch, results)
		} else if act.wait > 0 {
			later = f.after(act.wait)
		}
	}
	emit := func() {
		if latest == nil || len(clients) == 0 {
			return
		}
		s := f.source.project(*latest)
		body, _ := json.Marshal(s)
		hash := sha256.Sum256(body)
		changed := hash != digest
		digest = hash
		var message []byte
		for client, sent := range clients {
			if sent && !changed {
				continue
			}
			if message == nil {
				s.GeneratedAt = now().UTC().Format(time.RFC3339Nano)
				message, _ = json.Marshal(s)
			}
			// A slow browser only needs the newest complete snapshot.
			select {
			case <-client:
			default:
			}
			client <- message
			clients[client] = true
		}
	}
	for {
		select {
		case <-ctx.Done():
			return
		case ch := <-f.add:
			clients[ch] = false
			if latest == nil {
				request()
			} else {
				emit()
			}
		case ch := <-f.remove:
			delete(clients, ch)
			if len(clients) == 0 {
				latest, later = nil, nil
				state.lastClientLeft()
			}
		case <-polls:
			request()
		case <-later:
			later = nil
			state.gapElapsed()
			request()
		case next := <-results:
			if state.scanDone(next.epoch) {
				latest = &next.inventory
				emit()
			}
			if state.wanted {
				request()
			}
		case ev := <-events:
			if strings.HasPrefix(ev.Type, "device.") || strings.HasPrefix(ev.Type, "lease.") {
				emit()
				if strings.HasPrefix(ev.Type, "device.") {
					request()
				}
			}
		}
	}
}

func (f *feed) socket(w http.ResponseWriter, r *http.Request) {
	select {
	case f.slots <- struct{}{}:
		defer func() { <-f.slots }()
	default:
		http.Error(w, "all dashboard sockets are in use", http.StatusServiceUnavailable)
		return
	}
	conn, err := websocket.Accept(w, r, nil)
	if err != nil {
		return
	}
	// The connection is done with; a failed close has nothing left to tell.
	defer func() { _ = conn.CloseNow() }()
	ctx, cancel := context.WithCancel(r.Context())
	defer cancel()
	conn.SetReadLimit(4096)
	go func() {
		defer cancel()
		for {
			if _, _, err := conn.Read(ctx); err != nil {
				return
			}
		}
	}()
	updates := make(chan []byte, 1)
	select {
	case <-ctx.Done():
		return
	case f.add <- updates:
	}
	defer func() {
		select {
		case f.remove <- updates:
		case <-f.done:
		}
	}()
	ping := time.NewTicker(f.ping)
	defer ping.Stop()
	for {
		var payload []byte
		select {
		case <-ctx.Done():
			return
		case payload = <-updates:
		case <-ping.C:
		}
		send, stop := context.WithTimeout(ctx, 5*time.Second)
		if payload == nil {
			err = conn.Ping(send)
		} else {
			err = conn.Write(send, websocket.MessageText, payload)
		}
		stop()
		if err != nil {
			return
		}
	}
}
