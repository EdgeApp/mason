package launchjob

import (
	"errors"
	"sync/atomic"
	"syscall"
	"time"
)

// A normal 16 ms sleep takes 16 to 40 ms on a busy Mac, and about one in 5000
// stalls for longer. A coalesced one takes about 80 ms, or 140 once the Mac
// is idle or locked, but one in twenty or more ends early, with another
// timer, and those come several in a row. So two long sleeps say coalesced,
// and it takes many short ones to say normal: that mistake plays a browser's
// video slowly. The other one is kept for the process and has a cost too: its
// browsers run in jobs they do not need, where macOS asks for Local Network,
// Camera or Downloads in the browser's name, whatever the program that
// started the process was granted.
const (
	timerSleep    = 16 * time.Millisecond
	coalescedFrom = 45 * time.Millisecond // a sleep this long was coalesced
	timerLong     = 2                     // this many such sleeps are coalesced timers
	timerShort    = 7                     // this many shorter ones are normal timers
	timerCalls    = 20                    // calls in all, the interrupted ones included
)

// Coalesced reports whether macOS coalesces this process's timers. A yes
// takes 0.2 to 0.3 s and is kept for the process. A no takes about 0.14 s and
// is measured again by the next call, so a wrong one does not last.
func Coalesced() bool { return timers.coalesced() }

var timers = timerCheck{sample: selectSleep}

type timerCheck struct {
	sample func() (time.Duration, error)
	found  atomic.Bool // the timers are coalesced
}

func (c *timerCheck) coalesced() bool {
	if !c.found.Load() && timersCoalesced(c.sample) {
		c.found.Store(true)
	}
	return c.found.Load()
}

// timersCoalesced takes samples until timerLong are long or timerShort are
// short. An interrupted sample says nothing and is taken again; when too many
// are, the timers count as coalesced.
func timersCoalesced(sample func() (time.Duration, error)) bool {
	long, short := 0, 0
	for i := 0; i < timerCalls && long < timerLong && short < timerShort; i++ {
		took, err := sample()
		switch {
		case errors.Is(err, syscall.EINTR):
		case took >= coalescedFrom:
			long++
		default:
			short++
		}
	}
	return short < timerShort
}

// selectSleep times one sleep in select(2). Go's own time.Sleep does not
// show the coalescing.
func selectSleep() (time.Duration, error) {
	tv := syscall.NsecToTimeval(int64(timerSleep))
	start := time.Now()
	err := syscall.Select(0, nil, nil, nil, &tv)
	return time.Since(start), err
}
