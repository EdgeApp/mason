package hubd

import (
	"context"
	"sort"
	"strings"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
	"github.com/devicelab-dev/maestro-runner/pkg/logger"
)

// An AVD's boot duty belongs to its name even when adb reuses its old port.
type bootDuty struct {
	Device string `json:"device"`
	AVD    string `json:"avd,omitempty"`
}

// A duty that discovery cannot discharge is retried bootDutyRetryFirst
// after its first miss, at doubling delays up to bootDutyRetryCap after
// later ones, and dropped once nothing it could discharge has been listed
// for bootDutyAbsentFor.
const (
	bootDutyRetryFirst = time.Second
	bootDutyRetryCap   = time.Minute
	bootDutyAbsentFor  = 15 * time.Minute
	// bootDutyMaxAttempts is where the miss count stops: retryDelay is the
	// cap from there on, so the shift never overflows.
	bootDutyMaxAttempts = 7
)

// retryDelay is the wait after the nth miss in a row: 1, 2, 4, 8, 16, 32 s,
// then one minute.
func retryDelay(n int) time.Duration {
	if n >= bootDutyMaxAttempts {
		return bootDutyRetryCap
	}
	return bootDutyRetryFirst << max(n-1, 0)
}

// dutyState is one boot duty and the pacing of its retries. The pacing
// lives in memory only: after a restart every duty is due at once.
type dutyState struct {
	duty        bootDuty
	attempts    int       // misses in a row
	next        time.Time // no attempt before this
	absentSince time.Time // first miss of an unbroken run with nothing listed
}

// dutyVerdict is the outcome of one attempt at a duty.
type dutyVerdict uint8

const (
	// dutyMissed leaves the duty for a later attempt: its device is not
	// listed (yet), is listed but unresolved, or would not shut down.
	dutyMissed dutyVerdict = iota
	// dutyDischarged: the device was shut down or is confirmed down.
	dutyDischarged
	// dutyHandedOff: a successor lease on the device took the duty over.
	dutyHandedOff
	// The final outcomes, each dropped with one log line:
	// dutyGone: nothing the duty could discharge was listed for
	// bootDutyAbsentFor.
	dutyGone
	// dutyOwnedElsewhere: another daemon has the device attached, and the
	// hub never shuts down a device another daemon holds.
	dutyOwnedElsewhere
	// dutyImpossible: no device can ever match (an emulator serial with no
	// AVD name).
	dutyImpossible
)

// dutyBook holds a hub's boot duties by key. It is guarded by the lease
// table's lock and changed only through its methods.
type dutyBook struct {
	states map[string]*dutyState
}

// add records d, due at once, with no attempts and no absence. It replaces
// an existing state for the same key: a duty is added when a lease that
// booted its device ends, and that lease's device is a fresh chance, so it
// must not inherit an older duty's misses, backoff or absence. (A restart
// loads every duty into an empty book, so nothing is replaced there.)
func (b *dutyBook) add(d bootDuty) {
	if b.states == nil {
		b.states = map[string]*dutyState{}
	}
	b.states[d.key()] = &dutyState{duty: d}
}

func (b *dutyBook) drop(key string) { delete(b.states, key) }

func (b *dutyBook) state(key string) (dutyState, bool) {
	st := b.states[key]
	if st == nil {
		return dutyState{}, false
	}
	return *st, true
}

// due returns, in key order, the states whose next attempt is not after now.
func (b *dutyBook) due(now time.Time) []dutyState {
	var out []dutyState
	for _, st := range b.states {
		if !now.Before(st.next) {
			out = append(out, *st)
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].duty.key() < out[j].duty.key() })
	return out
}

// all returns every duty in key order.
func (b *dutyBook) all() []bootDuty {
	out := make([]bootDuty, 0, len(b.states))
	for _, st := range b.states {
		out = append(out, st.duty)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].key() < out[j].key() })
	return out
}

// record applies one attempt's verdict to the duty under key; listed says
// whether discovery listed a device the duty could discharge. A miss
// defers the next attempt by retryDelay; every other verdict drops the
// duty, a final one with a log line. It reports whether the duty was
// dropped, which the caller persists. A key no longer in the book (handed
// off or dropped meanwhile) is left alone.
func (b *dutyBook) record(key string, verdict dutyVerdict, listed bool, now time.Time) bool {
	st := b.states[key]
	if st == nil {
		return false
	}
	var why string
	switch verdict {
	case dutyMissed:
		st.attempts = min(st.attempts+1, bootDutyMaxAttempts)
		st.next = now.Add(retryDelay(st.attempts))
		if listed {
			st.absentSince = time.Time{}
		} else if st.absentSince.IsZero() {
			st.absentSince = now
		}
		return false
	case dutyGone:
		why = "not listed for " + now.Sub(st.absentSince).Round(time.Second).String()
	case dutyOwnedElsewhere:
		why = "owned by another daemon"
	case dutyImpossible:
		why = "no device can ever match an emulator serial with no AVD name"
	}
	if why != "" {
		logger.Warn("lease: dropped the shutdown of %s (AVD %q): %s", st.duty.Device, st.duty.AVD, why)
	}
	delete(b.states, key)
	return true
}

// impossible reports that no device can ever match d: adb reuses emulator
// serials, so a serial with no AVD name identifies nothing.
func (d bootDuty) impossible() bool { return d.AVD == "" && daemon.IsEmulatorSerial(d.Device) }

// classifyDuty decides one attempt at st's duty from a discovery list.
// owned reports whether another daemon has a device attached; stop shuts
// one down. A device that is resolved and free is stopped (or confirmed
// shut down). listed reports whether discovery listed a device the duty
// could discharge.
func classifyDuty(st dutyState, live []daemon.DeviceInfo, owned func(id string) bool, stop func(daemon.DeviceInfo) error, now time.Time) (verdict dutyVerdict, listed bool) {
	d := st.duty
	if d.impossible() {
		return dutyImpossible, false
	}
	listed = !d.absent(live)
	info, found := d.resolve(live)
	switch {
	case found && owned(info.ID):
		return dutyOwnedElsewhere, true
	case !found && !listed && !st.absentSince.IsZero() && now.Sub(st.absentSince) >= bootDutyAbsentFor:
		return dutyGone, false
	case !found:
		return dutyMissed, listed
	}
	if !strings.EqualFold(info.State, "Shutdown") && !strings.HasPrefix(info.ID, daemon.AVDPrefix) {
		if err := stop(info); err != nil {
			logger.Warn("lease: shut down %s: %v", info.ID, err)
			return dutyMissed, true
		}
	}
	return dutyDischarged, true
}

func (d bootDuty) key() string {
	if d.AVD != "" {
		return d.AVD
	}
	return d.Device
}

func (e *leaseEntry) duty() bootDuty { return bootDuty{Device: e.device, AVD: e.avd} }
func (e *leaseEntry) restoredAVD() bool {
	return e.restored && (e.avd != "" || daemon.IsEmulatorSerial(e.device))
}
func (e *leaseEntry) tableKey() string {
	if e.restoredAVD() {
		if e.avd == "" {
			return "unresolved:" + e.id
		}
		return e.avd
	}
	return e.device
}

// resolve uses discovery alone: a registry record may refer to a process
// that has since lost its emulator serial. Ambiguous live names fail closed.
func (d bootDuty) resolve(devices []daemon.DeviceInfo) (daemon.DeviceInfo, bool) {
	if d.impossible() {
		return daemon.DeviceInfo{}, false
	}
	var match daemon.DeviceInfo
	for _, info := range devices {
		if d.AVD != "" {
			if avdKey(info) != d.AVD {
				continue
			}
		} else if info.ID != d.Device {
			continue
		}
		if match.ID != "" {
			return daemon.DeviceInfo{}, false
		}
		match = info
	}
	// An installed AVD is present even if adb cannot identify an emulator.
	// Only confirmed shutdown discharges a duty without stopping a serial.
	if strings.HasPrefix(match.ID, daemon.AVDPrefix) && !strings.EqualFold(match.State, "Shutdown") {
		return daemon.DeviceInfo{}, false
	}
	return match, match.ID != ""
}

// absent reports that discovery lists nothing the duty could ever discharge.
// A listed but unresolved device (an AVD that adb cannot identify, two
// matches) is present: its duty stays.
func (d bootDuty) absent(devices []daemon.DeviceInfo) bool {
	if d.impossible() {
		return true
	}
	for _, info := range devices {
		if (d.AVD != "" && avdKey(info) == d.AVD) || (d.AVD == "" && info.ID == d.Device) {
			return false
		}
	}
	return true
}

func (s *Server) resolvedDevice(e *leaseEntry) string {
	if !e.restoredAVD() {
		return e.device
	}
	return e.duty().runningSerial(s.Registry().Live("android"))
}

// restoredKey is the lease table key to look device id up under for a
// request that sends credential: id itself, except under an emulator lease
// restored after a restart (restored is true), which is held under its AVD,
// since the emulator may be back on another serial. id must then be the
// serial that AVD runs on now, else DEVICE_NOT_FOUND.
func (s *Server) restoredKey(id, credential string) (key string, restored bool, _ *daemon.Error) {
	e := s.leases.lookup(credential)
	if e == nil || !e.restoredAVD() {
		return id, false, nil
	}
	if id != s.resolvedDevice(e) {
		return "", true, daemon.Errorf(daemon.CodeDeviceNotFound, "device %s is not the verified binding of lease %s", id, e.id)
	}
	return e.tableKey(), true, nil
}

func (d bootDuty) runningSerial(devices []daemon.DeviceInfo) string {
	info, ok := d.resolve(devices)
	if !ok || !info.Ready || !daemon.IsEmulatorSerial(info.ID) {
		return ""
	}
	return info.ID
}

// A restored grant follows its AVD, even if its recorded serial is reused.
func (d bootDuty) matchesConfigTarget(id string, target daemon.DeviceInfo, live []daemon.DeviceInfo) (bool, *daemon.Error) {
	if strings.HasPrefix(id, daemon.AVDPrefix) && d.AVD != "" {
		return d.AVD == bootKey(daemon.DeviceInfo{ID: id}), nil
	}
	if !daemon.IsEmulatorSerial(target.ID) {
		return false, nil
	}
	key := avdKey(target)
	if d.AVD != "" && key != "" && key != d.AVD {
		return false, nil
	}
	if current := d.runningSerial(live); current != "" {
		return current == target.ID, nil
	}
	if target.ID == d.Device || (key != "" && key == d.AVD) {
		return false, daemon.Errorf(daemon.CodeUsage, "cannot verify whether %s belongs to the grant recorded on %s; retry after emulator discovery", id, d.Device)
	}
	return false, nil
}

func (s *Server) VerifyBinding(ctx context.Context, id string) *daemon.Error {
	if e := leaseFrom(ctx); e != nil && e.restoredAVD() && s.resolvedDevice(e) != id {
		return daemon.Errorf(daemon.CodeDeviceNotFound, "device %s is no longer bound to lease %s", id, e.id)
	}
	return nil
}

func (t *leaseTable) deviceKey(info daemon.DeviceInfo) string {
	if key := avdKey(info); key != "" {
		t.mu.Lock()
		held := t.byDevice[key] != nil
		t.mu.Unlock()
		if held {
			return key
		}
	}
	return info.ID
}

// transferDuty applies the live handoff rule to both live and restored
// grants. The recipient and removal of the duty share one disk snapshot.
func (t *leaseTable) transferDuty(d bootDuty) bool {
	t.mu.Lock()
	defer t.mu.Unlock()
	if d.impossible() {
		return false
	}
	next := t.successorLocked(d.key())
	if next == nil && d.AVD != "" {
		for _, e := range t.byID {
			if e.avd == d.AVD && (next == nil || e.starts.Before(next.starts)) {
				next = e
			}
		}
	}
	if next == nil || !t.now().Before(next.expires) || next.starts.After(t.now().Add(handBootGrace)) {
		return false
	}
	next.booted = true
	t.duties.record(d.key(), dutyHandedOff, true, t.now())
	return true
}

// A scheduled successor can enter the handoff window during platform discovery.
func (s *Server) handOffBootDuty(d bootDuty, reason string) bool {
	if reason == endHubStopped {
		return false
	}
	s.leaseMu.Lock()
	transferred := s.leases.transferDuty(d)
	s.leaseMu.Unlock()
	if transferred {
		s.queueLeases(true)
	}
	return transferred
}

// recordDuty applies one attempt's verdict to the duty under key and
// reports whether it dropped the duty.
func (t *leaseTable) recordDuty(key string, verdict dutyVerdict, listed bool) bool {
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.duties.record(key, verdict, listed, t.now())
}

// The caller reserves this device throughout discovery and shutdown. Other
// devices can continue to receive grants and renewals while discovery runs.
func (s *Server) dischargeBoot(d bootDuty, reason string) {
	if s.handOffBootDuty(d, reason) {
		return
	}
	var live []daemon.DeviceInfo
	if !d.impossible() {
		live = s.Registry().Live("")
	}
	s.attemptDuty(d, live, reason)
}

// attemptDuty makes one attempt at d from a discovery list: the successor
// check, which discovery may have outlasted, then the classification. A
// drop is persisted. stopped reports whether the attempt shut a device
// down (or tried to), which makes live stale.
func (s *Server) attemptDuty(d bootDuty, live []daemon.DeviceInfo, reason string) (stopped bool) {
	if s.handOffBootDuty(d, reason) {
		return false
	}
	t := s.leases
	t.mu.Lock()
	st, ok := t.duties.state(d.key())
	now := t.now()
	t.mu.Unlock()
	if !ok {
		st = dutyState{duty: d}
	}
	owned := func(id string) bool { return s.cfg.FindDeviceOwner(id) != nil }
	stop := func(info daemon.DeviceInfo) error {
		stopped = true
		if err := s.Registry().StopLeaseBoot(info); err != nil {
			return err
		}
		s.Events().Publish(daemon.Event{Type: "device.stopped", Device: info.ID, Message: "lease " + reason})
		return nil
	}
	verdict, listed := classifyDuty(st, live, owned, stop, now)
	if t.recordDuty(d.key(), verdict, listed) {
		s.queueLeases(true)
	}
	return stopped
}

// retryBootDuties runs on every sweep. It takes the duties whose next
// attempt is due, drops the impossible ones at once, and gives each of the
// rest one attempt from a shared discovery list. A stop can take up to a
// minute, and adb hands a freed port to the next emulator that boots, so
// an attempt that stops a device makes the next duty rediscover.
func (s *Server) retryBootDuties() {
	t := s.leases
	s.leaseMu.Lock()
	if s.ShuttingDown() {
		s.leaseMu.Unlock()
		return
	}
	t.mu.Lock()
	var duties []bootDuty
	dropped := false
	now := t.now()
	for _, st := range t.duties.due(now) {
		key := st.duty.key()
		if t.ending[key] {
			continue
		}
		if st.duty.impossible() {
			dropped = t.duties.record(key, dutyImpossible, false, now) || dropped
			continue
		}
		t.beginEndingLocked(key)
		s.teardowns.add()
		duties = append(duties, st.duty)
	}
	t.mu.Unlock()
	s.leaseMu.Unlock()
	if dropped {
		s.queueLeases(true)
	}
	// Each duty's device stays reserved until its own attempt is done.
	release := func(d bootDuty) {
		t.mu.Lock()
		t.doneEndingLocked(d.key())
		t.mu.Unlock()
		s.teardowns.done()
	}
	var pending []bootDuty
	for _, d := range duties {
		if s.handOffBootDuty(d, endExpired) {
			release(d)
			continue
		}
		pending = append(pending, d)
	}
	if len(pending) == 0 {
		return
	}
	var live []daemon.DeviceInfo
	rediscover := true
	for _, d := range pending {
		if rediscover {
			live = s.Registry().Live("")
		}
		rediscover = s.attemptDuty(d, live, endExpired)
		release(d)
	}
}
