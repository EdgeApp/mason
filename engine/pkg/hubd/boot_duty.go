package hubd

import (
	"context"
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

// A duty that discovery cannot discharge is retried at most once per
// bootDutyRetryEvery, and dropped once nothing it could discharge has been
// listed for bootDutyAbsentFor.
const (
	bootDutyRetryEvery = time.Minute
	bootDutyAbsentFor  = 15 * time.Minute
)

type dutyRetry struct {
	next   time.Time // no retry before this
	absent time.Time // first miss of an unbroken run with nothing listed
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
	if d.AVD == "" && daemon.IsEmulatorSerial(d.Device) {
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
	if d.AVD == "" && daemon.IsEmulatorSerial(d.Device) {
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
	if d.AVD == "" && daemon.IsEmulatorSerial(d.Device) {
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
	t.dropDutyLocked(d.key())
	return true
}

// The caller holds t.mu.
func (t *leaseTable) dropDutyLocked(key string) {
	delete(t.bootDuties, key)
	delete(t.dutyRetries, key)
}

// missedDuty defers the next retry of a duty a discharge left in place, and
// drops it once it has been absent from discovery for bootDutyAbsentFor. It
// reports whether it dropped the duty.
func (t *leaseTable) missedDuty(d bootDuty, absent bool) bool {
	t.mu.Lock()
	defer t.mu.Unlock()
	key := d.key()
	if _, ok := t.bootDuties[key]; !ok {
		return false
	}
	now := t.now()
	r := t.dutyRetries[key]
	r.next = now.Add(bootDutyRetryEvery)
	switch {
	case !absent:
		r.absent = time.Time{}
	case r.absent.IsZero():
		r.absent = now
	case now.Sub(r.absent) >= bootDutyAbsentFor:
		logger.Warn("lease: dropped the shutdown of %s (AVD %q): not listed for %s", d.Device, d.AVD, now.Sub(r.absent).Round(time.Second))
		t.dropDutyLocked(key)
		return true
	}
	if t.dutyRetries == nil {
		t.dutyRetries = map[string]dutyRetry{}
	}
	t.dutyRetries[key] = r
	return false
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

// The caller reserves this device throughout discovery and shutdown. Other
// devices can continue to receive grants and renewals while discovery runs.
func (s *Server) dischargeBoot(d bootDuty, reason string) {
	if s.handOffBootDuty(d, reason) {
		return
	}
	live := s.Registry().Live("")
	info, found := d.resolve(live)
	if s.handOffBootDuty(d, reason) {
		return
	}
	if !found || s.cfg.FindDeviceOwner(info.ID) != nil {
		s.missedBoot(d, !found && d.absent(live))
		return
	}
	if !strings.EqualFold(info.State, "Shutdown") && !strings.HasPrefix(info.ID, daemon.AVDPrefix) {
		if err := s.Registry().StopLeaseBoot(info); err != nil {
			logger.Warn("lease: shut down %s: %v", info.ID, err)
			s.missedBoot(d, false)
			return
		}
		s.Events().Publish(daemon.Event{Type: "device.stopped", Device: info.ID, Message: "lease " + reason})
	}
	s.leases.mu.Lock()
	s.leases.dropDutyLocked(d.key())
	s.leases.mu.Unlock()
	s.queueLeases(true)
}

func (s *Server) missedBoot(d bootDuty, absent bool) {
	if s.leases.missedDuty(d, absent) {
		s.queueLeases(true)
	}
}

// retryBootDuties runs on every sweep: each undischarged duty whose
// retry is due gets one more discharge.
func (s *Server) retryBootDuties() {
	t := s.leases
	s.leaseMu.Lock()
	if s.ShuttingDown() {
		s.leaseMu.Unlock()
		return
	}
	t.mu.Lock()
	var duties []bootDuty
	now := t.now()
	for _, d := range t.bootDuties {
		if !t.ending[d.key()] && !now.Before(t.dutyRetries[d.key()].next) {
			t.beginEndingLocked(d.key())
			s.teardowns.add()
			duties = append(duties, d)
		}
	}
	t.mu.Unlock()
	s.leaseMu.Unlock()
	for _, d := range duties {
		s.dischargeBoot(d, endExpired)
		t.mu.Lock()
		t.doneEndingLocked(d.key())
		t.mu.Unlock()
		s.teardowns.done()
	}
}
