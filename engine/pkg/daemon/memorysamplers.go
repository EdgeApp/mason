package daemon

// A device's memory sampler (startMemorySampler) belongs to the device and
// the lease it was started under, not to the attachment: a detach leaves it
// running, and the next attach under the lease reads on.

import (
	"sync"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/procmem"
)

// memorySlot is a device's sampler under one lease.
type memorySlot struct {
	procmem.Slot
	lease   <-chan struct{} // nil on a plain daemon
	dropped chan struct{}   // closed once the slot is no longer the device's
}

// memoryView is a session's view of its device's sampler (executor.MemorySamplers).
type memoryView struct {
	s     *Server
	id    string
	lease <-chan struct{}
}

func (v memoryView) Start(open func() (procmem.Source, error), targets []procmem.LabeledTarget, interval time.Duration) (*procmem.Sampler, error) {
	return v.s.memorySlotFor(v.id, v.lease).Start(open, targets, interval)
}

func (v memoryView) Sampler() *procmem.Sampler {
	v.s.memoryMu.Lock()
	slot := v.s.memorySlots[v.id]
	v.s.memoryMu.Unlock()
	if slot == nil || slot.lease != v.lease {
		return nil
	}
	return slot.Sampler()
}

// memorySlotFor is the place for id's sampler under lease. What an earlier
// lease left there ends first.
func (s *Server) memorySlotFor(id string, lease <-chan struct{}) *memorySlot {
	s.memoryMu.Lock()
	old := s.memorySlots[id]
	if old != nil && old.lease == lease {
		s.memoryMu.Unlock()
		return old
	}
	slot := &memorySlot{lease: lease, dropped: make(chan struct{})}
	slot.Hold = func() func() {
		s.idle.Hold()
		return s.idle.Release
	}
	s.setMemorySlotLocked(id, slot)
	s.memoryMu.Unlock()
	if old != nil {
		old.Close()
	}
	if lease != nil {
		// Here and not in DetachLease, which a lease with nothing attached
		// may not need.
		go func() {
			select {
			case <-lease:
				s.endMemorySampler(id, slot)
			case <-slot.dropped:
			}
		}()
	}
	return slot
}

// setMemorySlotLocked puts slot in place of id's (nil: none). Callers hold memoryMu.
func (s *Server) setMemorySlotLocked(id string, slot *memorySlot) {
	if old := s.memorySlots[id]; old != nil {
		close(old.dropped)
	}
	if slot == nil {
		delete(s.memorySlots, id)
		return
	}
	if s.memorySlots == nil {
		s.memorySlots = map[string]*memorySlot{}
	}
	s.memorySlots[id] = slot
}

// endMemorySampler ends id's sampler and drops its readings; with only, it
// does so when that is still the device's.
func (s *Server) endMemorySampler(id string, only *memorySlot) {
	s.memoryMu.Lock()
	slot := s.memorySlots[id]
	if slot == nil || (only != nil && slot != only) {
		s.memoryMu.Unlock()
		return
	}
	s.setMemorySlotLocked(id, nil)
	s.memoryMu.Unlock()
	slot.Close()
}

// endMemorySamplers ends every device's at once, as the daemon stops: each
// may wait for its device's connection to close.
func (s *Server) endMemorySamplers() {
	s.memoryMu.Lock()
	ids := make([]string, 0, len(s.memorySlots))
	for id := range s.memorySlots {
		ids = append(ids, id)
	}
	s.memoryMu.Unlock()
	var wg sync.WaitGroup
	for _, id := range ids {
		wg.Add(1)
		go func() {
			defer wg.Done()
			s.endMemorySampler(id, nil)
		}()
	}
	wg.Wait()
}
