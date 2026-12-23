package quicktime

// gate.go: the USB gate, which keeps USB still while a phone is learned
// (learn.go), and has captures start one at a time. Opening and stopping a
// capture session can drop other phones off USB, and a learning run reads
// which phone left, so a run holds the gate alone, and so does the hub's
// re-enumeration of a phone it recovers (Alone). When two sessions open at
// the same moment, one of them never gets a frame, so an open shares the gate
// with stops but not with another open. The Host's mutex guards it. It is one
// process's: the run or the open that holds it then takes the lock that every
// engine process of the user on this Mac shares (usblock_darwin.go).

// gateUse is what a ticket holds the gate for.
type gateUse int

const (
	gateStop  gateUse = iota // the stop of a session: shared
	gateOpen                 // the open of a known capture device: shared with stops
	gateLearn                // a learning run, and the open that ends it, or the hub's re-enumeration: alone
)

// gateTicket is one place in the gate: queued until granted.
type gateTicket struct {
	use     gateUse
	onGrant func() // called when the gate is granted, nil for one that waits
	granted bool
	passed  bool   // a run that was ahead of it, queued or not, has been granted since it queued
	unlock  func() // gives the Mac's USB lock up, nil when it does not have it
}

// usbGate is a queue in order of arrival, but that opens and stops never wait
// for more than the learning run in progress and one queued ahead of them.
type usbGate struct {
	run   *gateTicket // the run that holds it, nil when none does
	open  *gateTicket // the open that holds it, nil when none does
	stops int         // the stops that hold it
	queue []*gateTicket
}

// enter queues a ticket, which may be granted at once.
func (g *usbGate) enter(use gateUse, onGrant func()) *gateTicket {
	t := &gateTicket{use: use, onGrant: onGrant}
	g.queue = append(g.queue, t)
	g.grant()
	return t
}

// leave gives t's hold, or its place in the queue, up.
func (g *usbGate) leave(t *gateTicket) {
	if t.unlock != nil {
		t.unlock()
		t.unlock = nil
	}
	switch {
	case g.run == t:
		g.run = nil
	case g.open == t:
		g.open = nil
	case t.granted:
		g.stops--
	default:
		for i, q := range g.queue {
			if q == t {
				g.queue = append(g.queue[:i], g.queue[i+1:]...)
				break
			}
		}
	}
	g.grant()
}

// free reports whether nothing holds the gate or waits for it.
func (g *usbGate) free() bool {
	return g.run == nil && g.open == nil && g.stops == 0 && len(g.queue) == 0
}

// next is the place in the queue of the ticket to let in now, -1 for none.
func (g *usbGate) next() int {
	if g.run != nil {
		return -1
	}
	may := func(t *gateTicket) bool { return t.use == gateStop || t.use == gateOpen && g.open == nil }
	for i, t := range g.queue {
		if t.passed && may(t) {
			return i
		}
	}
	for i, t := range g.queue {
		if t.use == gateLearn { // nothing behind it passes it
			if g.open == nil && g.stops == 0 {
				return i
			}
			return -1
		}
		if may(t) {
			return i
		}
	}
	return -1
}

// grant lets in whoever may go now.
func (g *usbGate) grant() {
	for i := g.next(); i >= 0; i = g.next() {
		t := g.queue[i]
		g.queue = append(g.queue[:i], g.queue[i+1:]...)
		t.granted = true
		switch t.use {
		case gateLearn:
			g.run = t
			for _, q := range g.queue {
				q.passed = true
			}
		case gateOpen:
			g.open = t
		default:
			g.stops++
		}
		if t.onGrant != nil {
			t.onGrant()
		}
	}
}
