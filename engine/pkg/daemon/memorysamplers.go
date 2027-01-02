package daemon

// A device's memory sampler (startMemorySampler) belongs to the device and
// the lease it was started under, not to the attachment: a detach leaves it
// running, and the next attach under the lease reads on.

import (
	"maps"
	"slices"
	"sync"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/procmem"
)

// memorySlot is a device's sampler under one lease.
type memorySlot struct {
	procmem.Slot
	lease <-chan struct{} // nil on a plain daemon
	// avd is the emulator's AVD as avd:<name>, "" for another device or
	// when it could not be read: another AVD may start on the same serial.
	avd     string
	dropped chan struct{} // closed once the slot is no longer the device's
	closed  chan struct{} // closed once the sampler has ended after that
}

// memoryView is a session's view of its device's sampler (executor.MemorySamplers).
type memoryView struct {
	s     *Server
	id    string
	lease <-chan struct{}
	avd   string
}

// owns reports whether slot is of the view's device and lease.
func (v memoryView) owns(slot *memorySlot) bool {
	return slot.lease == v.lease && (slot.avd == v.avd || slot.avd == "" || v.avd == "")
}

// endOthers ends a sampler of an earlier lease, or of another emulator
// that had the same id.
func (v memoryView) endOthers() {
	v.s.memoryMu.Lock()
	slot := v.s.memorySlots[v.id]
	v.s.memoryMu.Unlock()
	if slot != nil && !v.owns(slot) {
		v.s.endMemorySampler(v.id, slot)
	}
}

func (v memoryView) Start(open func() (procmem.Source, error), targets []procmem.LabeledTarget, interval time.Duration) (*procmem.Sampler, error) {
	return v.slot().Start(open, targets, interval)
}

func (v memoryView) Sampler() *procmem.Sampler {
	v.s.memoryMu.Lock()
	slot := v.s.memorySlots[v.id]
	v.s.memoryMu.Unlock()
	if slot == nil || !v.owns(slot) {
		return nil
	}
	return slot.Sampler()
}

// slot is the place for the view's sampler. One of another lease or device
// that is there ends first.
func (v memoryView) slot() *memorySlot {
	s, id, lease := v.s, v.id, v.lease
	s.memoryMu.Lock()
	old := s.memorySlots[id]
	if old != nil && v.owns(old) {
		s.memoryMu.Unlock()
		return old
	}
	slot := &memorySlot{lease: lease, avd: v.avd, dropped: make(chan struct{}), closed: make(chan struct{})}
	slot.Hold = func() func() {
		s.idle.Hold()
		return s.idle.Release
	}
	s.setMemorySlotLocked(id, slot)
	s.memoryMu.Unlock()
	if old != nil {
		s.closeMemorySlot(old)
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

// setMemorySlotLocked puts slot in place of id's (nil: none), which the
// caller closes with closeMemorySlot. Callers hold memoryMu.
func (s *Server) setMemorySlotLocked(id string, slot *memorySlot) {
	if old := s.memorySlots[id]; old != nil {
		close(old.dropped)
		if s.memoryClosing == nil {
			s.memoryClosing = map[*memorySlot]bool{}
		}
		s.memoryClosing[old] = true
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
	s.closeMemorySlot(slot)
}

func (s *Server) closeMemorySlot(slot *memorySlot) {
	slot.Close()
	s.memoryMu.Lock()
	delete(s.memoryClosing, slot)
	s.memoryMu.Unlock()
	close(slot.closed)
}

// endMemorySamplers ends every device's at once, as the daemon stops: each
// may wait for its device's connection to close. It waits for those too
// that a lease's end is closing already.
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
	// Read now: a lease's end may have taken one since the ids were read.
	s.memoryMu.Lock()
	closing := slices.Collect(maps.Keys(s.memoryClosing))
	s.memoryMu.Unlock()
	for _, slot := range closing {
		<-slot.closed
	}
}
