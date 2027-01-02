package hubd

import (
	"context"
	"slices"
	"sync"
	"time"
)

// lane is a platform's preparation lane: one phone is prepared, read or
// woken at a time. Runs take it in the order they ask, except that a
// restart's preparation (lockAhead) goes before every ordinary one that
// waits. Nothing that has the lane is interrupted.
type lane struct {
	mu    sync.Mutex
	taken bool
	// ahead are the restarts that wait, and behind the ordinary runs, each
	// in order. A waiter's channel is closed when the lane is its own.
	ahead, behind []chan struct{}
}

// Lock takes the lane, waiting as long as it takes.
func (l *lane) Lock() {
	if turn := l.enter(&l.behind); turn != nil {
		<-turn
	}
}

// Unlock gives the lane to the next in line.
func (l *lane) Unlock() {
	l.mu.Lock()
	defer l.mu.Unlock()
	line := &l.ahead
	if len(*line) == 0 {
		line = &l.behind
	}
	if len(*line) == 0 {
		l.taken = false
		return
	}
	close((*line)[0])
	*line = (*line)[1:]
}

// lockAhead is Lock before every ordinary run, for at most max or until ctx
// ends; false then, without the lane.
func (l *lane) lockAhead(ctx context.Context, max time.Duration) bool {
	turn := l.enter(&l.ahead)
	if turn == nil {
		return true
	}
	t := time.NewTimer(max)
	defer t.Stop()
	select {
	case <-turn:
		return true
	case <-t.C:
	case <-ctx.Done():
	}
	l.mu.Lock()
	i := slices.Index(l.ahead, turn)
	if i >= 0 {
		l.ahead = slices.Delete(l.ahead, i, i+1)
	}
	l.mu.Unlock()
	if i < 0 {
		l.Unlock() // its turn came at the same moment
	}
	return false
}

// enter takes the lane when it is free (nil), else a place in line.
func (l *lane) enter(line *[]chan struct{}) chan struct{} {
	l.mu.Lock()
	defer l.mu.Unlock()
	if !l.taken {
		l.taken = true
		return nil
	}
	turn := make(chan struct{})
	*line = append(*line, turn)
	return turn
}
