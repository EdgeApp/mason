package hubd

// prepare_state.go: each device's last answer (preparer.last), kept beside
// the lease journal (prepared.json). An answer is what a session that ran on
// the device said last: a preparation, an address read, a wake or an attach
// that worked, or one that failed on its destination or for a state of the
// device. It outlives the preparation record, which goes whenever the phone
// is listed not ready or the engine restarts, so a record made again for a
// phone in use starts from it (inUseLocked): with the address the phone was
// last prepared with, and failed when the answer was a failure.
//
// Two rules follow, whatever happened before and whether or not the phone
// has a record at that moment:
//   - an attach that works leaves the phone ready, with no want of a
//     CoreDevice reset (attachWorkedLocked);
//   - a phone whose last answer is a failure is not given back to the pool
//     at a lease's end, or as its record is made again, before a preparation,
//     a read under a hold or an attach of it has worked. Its record is
//     failed, or, still ready (a wake), is read under a hold first. A wake
//     that fails never takes an idle phone out of the pool by itself; one
//     whose session has still not ended lateMax after its limit does.
//
// Every place that could break them, and what the last answer becomes there
// ("kept": it does not change). A new one belongs on this list, and in the
// events of TestPreparedAnswers_EverySequence.
//
// An answer comes:
//   - a preparation or a read ends (apply): what it said. A read cut at its
//     limit says nothing: a failure before it stands, and the record is
//     failed; so it is, and the answer too, when the answer was unknown. A preparation cut there is a failure, not of the destination.
//   - a wake ends (wake): ready or failed as its session said, and failed, a
//     ready record is due at once (wakeFailedLocked); cut, kept, and its
//     record is left alone.
//   - an iPhone's session that was cut ends after all, or has not ended
//     lateMax after its limit (late): ready or failed as an attach's, or a
//     wake's, would be. Kept when it was cancelled, when its driver was
//     discarded, when its record has gone, and during a USB recovery or a
//     CoreDevice reset.
//   - an attach ends (noteAttach): ready (attachWorkedLocked), or failed
//     (startFailedLocked), also while a run is on the phone, and a ready record
//     that nothing runs on is failed too. Kept for a driver that did not
//     start, for a reason that names no state of the phone, on a phone that is
//     failed already (but for the reason of a run that was cut) or on a hub
//     with no team; for any other failure, such as
//     an app that does not install; and for a device that is not shared.
//
//   - a restart of a phone ends (endRestart) with the phone not back, and a
//     phone that waits for its first unlock is asked (unlockAnswered): failed,
//     at the restart's step. That iPhone's next record in use is failed as well;
//     an Android phone's only while it is locked. A restart whose preparation ran is that
//     preparation's answer, and one that gave it up keeps the last.
//
// A phone that stops answering (silentLocked) says nothing: kept, and its
// record is failed until it answers, when it is prepared.
//
// A lease or a hold ends:
//   - a lease, released, expired, its own attach failed, or its device
//     stopped (endLeaseLocked, teardownHold): kept, and acted on: a ready
//     record whose last answer failed or is unknown is read under a hold,
//     and a failed one whose retry has come is preparing, from that moment,
//     unless a due CoreDevice reset that only this lease kept waiting
//     prepares it (a reservation that starts soon keeps it waiting too).
//     Not for a device removed or a hub that stops, nor for a reservation
//     that ends before its start, which held no phone.
//   - a USB recovery's hold (restart, endWithoutAttempt) and a CoreDevice
//     reset (runReset): kept. An idle phone is prepared; for one in use, a
//     record made meanwhile starts from it, and a failed one is ready when
//     an attach worked during the hold (workedInRecoveryLocked).
//   - a probe hold, by a run's end, drop or shutdown: kept, but for what the
//     run said.
//
// A failure is forgotten:
//   - listed not ready for longer than a re-enumeration takes
//     (followDestNotReadyLocked, followNotReadyLocked), and by a reset that
//     nothing follows on the device (pruneUntestedLocked, clearMarksLocked):
//     still failed, no longer on its destination (forgetDestinationLocked),
//     so that a record made from it wants no reset.
//   - no longer shared (unshareLocked), its mark retried by a person
//     (retryMark), or not an Apple device after all (pruneNotAppleLocked):
//     unknown (forgetAnswerLocked), so that a record made from it is ready,
//     and read once the phone is idle: as its lease ends, or at the next
//     idle tick when the record is made after that, while the ended lease
//     is still being torn down. Until that tick the phone can be leased.
//   - for a state no restart fixes (restartCannotFixLocked): that state.
//
// A record is dropped or made:
//   - dropped (drop, restart of an unlisted phone): kept.
//   - made for a phone in use (appear, restart, endWithoutAttempt, runReset;
//     inUseLocked): kept, and the record starts from it.
//   - made for an idle phone (appear, restart, prepareAgain): kept until its
//     preparation answers. readNow makes one on Android only, where a read
//     that fails leaves the phone ready.
//   - loaded by a new engine (newPreparer): as prepared.json has it.

import (
	"bytes"
	"encoding/json"
	"errors"
	"io/fs"
	"maps"
	"os"
	"path/filepath"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
	"github.com/devicelab-dev/maestro-runner/pkg/logger"
)

// savedPrep is one device's last answer.
type savedPrep struct {
	// State is ready, failed, or "" for an answer that is not known: a
	// failure that was forgotten (forgetAnswerLocked).
	State  string `json:"state"`
	Reason string `json:"reason,omitempty"`
	// Destination is that it failed on its destination, FailedAt when it
	// failed (prepState).
	Destination bool                  `json:"destination,omitempty"`
	FailedAt    time.Time             `json:"failedAt,omitzero"`
	Address     *daemon.DeviceAddress `json:"address,omitempty"`
	// Guard is prepState.guard.
	Guard []string `json:"guard,omitempty"`
}

// preparedFile is prepared.json.
type preparedFile struct {
	Version int                  `json:"version"`
	Devices map[string]savedPrep `json:"devices"`
}

// preparedPath is prepared.json, in the lease journal's directory.
func (p *preparer) preparedPath() string {
	return filepath.Join(filepath.Dir(LeasesPath(p.s.cfg.Name)), "prepared.json")
}

// readPrepared reads prepared.json; a missing or unreadable file is empty.
func (p *preparer) readPrepared() preparedFile {
	f := preparedFile{Version: 1, Devices: map[string]savedPrep{}}
	data, err := os.ReadFile(p.preparedPath())
	if errors.Is(err, fs.ErrNotExist) {
		return f
	}
	if err == nil {
		err = json.Unmarshal(data, &f)
	}
	if err != nil {
		logger.Warn("prepare: %s is not readable; no preparation is restored from it: %v", p.preparedPath(), err)
		return preparedFile{Version: 1, Devices: map[string]savedPrep{}}
	}
	if f.Devices == nil {
		f.Devices = map[string]savedPrep{}
	}
	return f
}

// answerLocked makes id's record, as an answer has just left it, its last
// answer. The caller holds p.mu and has it written (persist, persistLater).
func (p *preparer) answerLocked(id string, rec *prepState) {
	last := savedPrep{State: rec.state, Reason: rec.reason, Destination: rec.destination, FailedAt: rec.failedAt, Guard: rec.guard}
	if rec.address != nil {
		a := *rec.address
		last.Address = &a
	}
	p.last[id] = last
}

// answerFailedLocked makes a failure at now, for reason and on its
// destination or not, the last answer of device id, whose record, if it has
// one, does not say so: an attach of a device with no record, or one while a
// run is under way, or a wake, which leaves the record ready. The addresses stay.
// The caller holds p.mu.
func (p *preparer) answerFailedLocked(id, reason string, destination bool, now time.Time) {
	p.last[id] = savedPrep{State: daemon.PrepFailed, Reason: reason, Destination: destination, FailedAt: now, Address: p.last[id].Address, Guard: p.last[id].Guard}
	p.persistLater()
}

// forgetDestinationLocked makes id's last answer, a destination failure that
// no longer counts, a failure of no kind: a record made from it is failed until
// the phone works, and wants neither a USB recovery nor a CoreDevice reset. The
// caller holds p.mu.
func (p *preparer) forgetDestinationLocked(id string) {
	if last := p.last[id]; last.Destination {
		last.Destination = false
		p.last[id] = last
		p.persistLater()
	}
}

// forgetAnswerLocked makes id's last answer, a failure, unknown, keeping the
// addresses: a record made from it is ready, and read under a hold as the phone's
// lease ends, or at the next idle tick when no lease ends after it is made.
// The caller holds p.mu.
func (p *preparer) forgetAnswerLocked(id string) {
	if last := p.last[id]; last.State == daemon.PrepFailed {
		p.last[id] = savedPrep{Address: last.Address, Guard: last.Guard}
		p.persistLater()
	}
}

// persist writes the last answers to prepared.json. It holds saveMu while
// it takes them and writes, so the last write holds the latest ones, and
// writes nothing when the file already says the same.
func (p *preparer) persist() {
	p.saveMu.Lock()
	defer p.saveMu.Unlock()
	p.mu.Lock()
	f := preparedFile{Version: 1, Devices: maps.Clone(p.last)}
	p.mu.Unlock()
	data, err := json.MarshalIndent(f, "", "  ")
	if err == nil && bytes.Equal(data, p.written) {
		return
	}
	if err == nil {
		err = writePrepared(p.preparedPath(), data)
	}
	if err != nil {
		logger.Warn("prepare: could not record the preparations in %s: %v", p.preparedPath(), err)
		return
	}
	p.written = data
}

// persistLater is persist off the caller's locks, counted in p.runs.
func (p *preparer) persistLater() {
	p.runs.add()
	go func() {
		defer p.runs.done()
		p.persist()
	}()
}

// inUseLocked gives rec, the new record of phone id in use, its last answer:
// failed as it was, to be prepared again once the phone is idle, or ready. It
// keeps the address it was last prepared with, which its lease may be
// forwarding to, and those the guard refuses; with none, or with an answer that is not known, the address
// is read once it is idle. An attach mark, which stood for the record, goes.
// why says when, for the log. The caller holds p.mu.
func (p *preparer) inUseLocked(id string, rec *prepState, why string) {
	now := p.now()
	last := p.last[id]
	rec.address, rec.guard = nil, last.Guard
	if a := last.Address; a != nil && a.IPv4 != "" {
		if readAt, err := time.Parse(time.RFC3339, a.ReadAt); err == nil {
			restored := *a
			rec.address, rec.readAt = &restored, readAt
		}
	}
	delete(p.cd.marks, id)
	switch {
	case p.s.restarts.of(id).ReadLocked:
		p.failUnlockLocked(id, rec, now)
		p.s.saveFacts()
	case rec.platform == "ios" && last.State == daemon.PrepFailed:
		at := last.FailedAt
		if at.IsZero() {
			at = now
		}
		p.failRecordLocked(id, rec, last.Reason, last.Destination, at, now)
	default:
		rec.state, rec.step, rec.reason, rec.retryAt = daemon.PrepReady, "", "", time.Time{}
		if rec.address == nil || last.State != daemon.PrepReady {
			rec.retryAt = now
		}
		if rec.address != nil {
			logger.Info("prepare %s: in use as %s; it keeps the address %s%s it was last prepared with (prepared.json), read at %s", id, why, rec.address.IPv4, macNote(rec.address.MAC), rec.address.ReadAt)
		} else {
			logger.Info("prepare %s: in use as %s; its address is read once it is idle", id, why)
		}
	}
	p.cdRefreshLocked(now)
}

// writePrepared writes data, a preparedFile, to path atomically, 0600.
func writePrepared(path string, data []byte) error {
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(dir, ".prepared-*")
	if err != nil {
		return err
	}
	defer os.Remove(tmp.Name())
	if _, err = tmp.Write(append(data, '\n')); err == nil {
		err = tmp.Sync()
	}
	if closeErr := tmp.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		return err
	}
	return os.Rename(tmp.Name(), path)
}
