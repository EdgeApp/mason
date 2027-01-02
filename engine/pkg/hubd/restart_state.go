package hubd

// What the hub knows of each phone, kept in restarts.json beside
// prepared.json: the name, model and OS version of one it has seen work, which
// a phone that no longer answers cannot give, whether it has a passcode, its
// last restart, and what a person must still do after it. It outlives the
// phone's preparation record, which goes when the phone is listed not ready,
// and the engine.
//
// The file is read once, as the engine starts. It is written when a fact
// changes, never for a listing that says the same again, and by no caller that
// holds a lock.

import (
	"bytes"
	"cmp"
	"encoding/json"
	"errors"
	"io/fs"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"sync"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
	"github.com/devicelab-dev/maestro-runner/pkg/logger"
	"github.com/devicelab-dev/maestro-runner/pkg/netshape"
	"github.com/devicelab-dev/maestro-runner/pkg/phonerestart"
	"github.com/devicelab-dev/maestro-runner/pkg/phonestate"
)

// restartsKeepFor is how long a phone that left the listings is remembered,
// unless config.json lists it.
const restartsKeepFor = 90 * 24 * time.Hour

// phoneFacts is what restarts.json holds of one phone.
type phoneFacts struct {
	Name      string `json:"name,omitempty"`
	Model     string `json:"model,omitempty"`
	OSVersion string `json:"osVersion,omitempty"`
	// GoneSince is when a complete listing first lacked the phone; zero
	// while it is listed.
	GoneSince time.Time `json:"goneSince,omitzero"`

	// Passcode is the last reading ("" for none yet), made at PasscodeAt.
	// UsedSince is that somebody had the phone after it, and may have set
	// or removed one.
	Passcode   phonestate.Passcode `json:"passcode,omitempty"`
	PasscodeAt time.Time           `json:"passcodeAt,omitzero"`
	UsedSince  bool                `json:"usedSince,omitempty"`

	Restart restartEpisode `json:"restart,omitzero"`
	// AwaitsUnlock marks an Android phone that was sent a restart and has
	// not been seen unlocked since; ReadLocked is that it was read as locked.
	AwaitsUnlock bool `json:"awaitsUnlock,omitempty"`
	ReadLocked   bool `json:"readLocked,omitempty"`
	// NeedsHand is what the last restart left for a person, until the phone
	// is ready.
	NeedsHand daemon.NeedsHand `json:"needsHand,omitzero"`
}

// restartEpisode is a phone's last restart, or the one that runs.
type restartEpisode struct {
	// Count is how many Mason made by itself; one by a person is not
	// counted.
	Count int `json:"count"`
	// TriedAt is when Mason began its last one.
	TriedAt time.Time `json:"triedAt,omitzero"`
	LastAt  time.Time `json:"lastAt,omitzero"`
	By      string    `json:"by,omitempty"`
	Why     string    `json:"why,omitempty"`
	Running bool      `json:"running,omitempty"`
	Outcome string    `json:"outcome,omitempty"`
	Reason  string    `json:"reason,omitempty"`
	// Seen is the last step seen: the earlier ones came before it.
	Seen string `json:"seen,omitempty"`
	// ReadySince is when the phone last became ready; zero while it is not.
	ReadySince time.Time `json:"readySince,omitzero"`
}

// restartSteps are what is seen of a restart, in order.
var restartSteps = []string{phonerestart.SeenSent, phonerestart.SeenLeft, phonerestart.SeenReturned, daemon.SeenPrepared}

// seen are the steps seen so far, never nil.
func (e restartEpisode) seen() []string {
	return append([]string{}, restartSteps[:slices.Index(restartSteps, e.Seen)+1]...)
}

// restartStopped is why a restart that an engine finds under way as it starts
// has no result.
const restartStopped = "the engine stopped during it"

// restartsFile is restarts.json.
type restartsFile struct {
	Version int                   `json:"version"`
	Phones  map[string]phoneFacts `json:"phones"`
}

// restartFacts is restarts.json in memory.
type restartFacts struct {
	path  string
	write func(path string, data []byte) error // writePrepared; tests count

	mu     sync.Mutex
	phones map[string]phoneFacts
	// unsaved is that phones may differ from the file. A write that failed
	// leaves it set, so the next listing tries again.
	unsaved bool
	// uses counts each known phone's uses since the engine started, so that a
	// passcode reading knows one that began during it.
	uses map[string]int

	// saveMu orders the writes; written and failing, under it, are the
	// file's bytes and whether the last write failed.
	saveMu  sync.Mutex
	written []byte
	failing bool
}

// restartsPath is restarts.json, in the lease journal's directory.
func restartsPath(hub string) string {
	return filepath.Join(filepath.Dir(LeasesPath(hub)), "restarts.json")
}

// newRestartFacts reads the file at path. One that cannot be read is set
// aside, and the hub starts knowing nothing.
func newRestartFacts(path string) *restartFacts {
	f := &restartFacts{path: path, write: writePrepared, phones: map[string]phoneFacts{}, uses: map[string]int{}}
	data, err := os.ReadFile(path)
	if errors.Is(err, fs.ErrNotExist) {
		return f
	}
	var file restartsFile
	if err == nil {
		err = json.Unmarshal(data, &file)
	}
	if err != nil {
		aside := path + ".unreadable"
		if moveErr := os.Rename(path, aside); moveErr != nil {
			logger.Warn("restarts: %s is not readable, and nothing is known of the phones until each works again: %v; it could not be set aside: %v", path, err, moveErr)
		} else {
			logger.Warn("restarts: %s is not readable, and nothing is known of the phones until each works again: %v; it is set aside as %s", path, err, aside)
		}
		return f
	}
	if file.Phones != nil {
		f.phones = file.Phones
	}
	f.written = bytes.TrimSuffix(data, []byte("\n"))
	for id, facts := range f.phones {
		if facts.Restart.Running {
			facts.Restart.Running, facts.Restart.Outcome, facts.Restart.Reason = false, daemon.RestartUnsure, restartStopped
			f.phones[id] = facts
			f.unsaved = true
			logger.Warn("restart %s: %s", id, restartStopped)
		}
	}
	return f
}

// of is what is known of phone id. It is safe on a nil f.
func (f *restartFacts) of(id string) phoneFacts {
	if f == nil {
		return phoneFacts{}
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.phones[id]
}

// edit changes what is known of phone id, and reports whether that is new, to
// be written (saveFacts).
func (f *restartFacts) edit(id string, change func(*phoneFacts)) bool {
	f.mu.Lock()
	defer f.mu.Unlock()
	facts := f.phones[id]
	before := facts
	change(&facts)
	if facts == before {
		return false
	}
	f.phones[id] = facts
	f.unsaved = true
	return true
}

// used notes that somebody begins to use phone id: its passcode may change.
func (f *restartFacts) used(id string) bool {
	f.mu.Lock()
	if _, known := f.phones[id]; known {
		f.uses[id]++
	}
	f.mu.Unlock()
	return f.edit(id, func(p *phoneFacts) { p.UsedSince = p.Passcode != "" })
}

// usesOf is how often phone id has been used since the engine started.
func (f *restartFacts) usesOf(id string) int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.uses[id]
}

// passcode is the last reading of phone id.
func (p phoneFacts) passcode() phonestate.Passcode {
	if p.Passcode == "" {
		return phonestate.PasscodeUnknown
	}
	return p.Passcode
}

// awaiting are the phones not seen unlocked since their restart, sorted.
func (f *restartFacts) awaiting() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	var ids []string
	for id, facts := range f.phones {
		if facts.AwaitsUnlock {
			ids = append(ids, id)
		}
	}
	slices.Sort(ids)
	return ids
}

// restart is the phone's last restart for its listing; nil without one.
func (p phoneFacts) restart() *daemon.PhoneRestart {
	e := p.Restart
	if e.LastAt.IsZero() {
		return nil
	}
	return &daemon.PhoneRestart{Count: e.Count, LastAt: rfc3339(e.LastAt), By: e.By, Why: e.Why, Outcome: e.Outcome, Seen: e.seen()}
}

// needsHand is what a person must do at the phone; nil for nothing.
func (p phoneFacts) needsHand() *daemon.NeedsHand {
	if p.NeedsHand == (daemon.NeedsHand{}) {
		return nil
	}
	hand := p.NeedsHand
	return &hand
}

// saveFacts has the phones' facts written off the caller's locks.
func (s *Server) saveFacts() {
	s.prep.runs.add()
	go func() {
		defer s.prep.runs.done()
		s.restarts.save()
	}()
}

// usedPhone notes that a lease or an attach of device id begins.
func (s *Server) usedPhone(id string) {
	if s.restarts != nil && s.restarts.used(id) {
		s.saveFacts()
	}
}

// noteRestartFacts takes what a listing says of the phones, and has the file
// written when that is new, off the caller's path: a slow disk holds up no
// listing.
func (s *Server) noteRestartFacts(devs []daemon.DeviceInfo, complete bool) {
	phones := make([]daemon.DeviceInfo, 0, len(devs))
	for _, d := range devs {
		if s.preparable(d) {
			phones = append(phones, d)
		}
	}
	var cfg *netshape.Config
	if complete {
		cfg = s.DeviceConfig()
	}
	s.prep.noteReady()
	if s.restarts.note(phones, complete, cfg, s.leases.now()) {
		s.saveFacts()
	}
}

// noteReady follows which restarted phones are ready, and since when. A phone
// that is ready needs no person.
func (p *preparer) noteReady() {
	p.mu.Lock()
	defer p.mu.Unlock()
	for id, rec := range p.recs {
		p.readyFactsLocked(id, rec)
	}
}

// readyFactsLocked is noteReady for phone id with record rec. It reports
// whether the facts are to be written. The caller holds p.mu.
func (p *preparer) readyFactsLocked(id string, rec *prepState) bool {
	ready := rec.state == daemon.PrepReady
	return p.s.restarts.edit(id, func(facts *phoneFacts) {
		if ready {
			facts.NeedsHand = daemon.NeedsHand{}
		}
		switch since := &facts.Restart.ReadySince; {
		case facts.Restart.LastAt.IsZero():
		case !ready:
			*since = time.Time{}
		case since.Before(rec.since.Truncate(time.Second)):
			*since = rec.since.UTC().Truncate(time.Second)
		case since.IsZero():
			*since = p.now().UTC().Truncate(time.Second)
		case facts.Restart.Count > 0 && p.now().Sub(*since) >= restartEpisodeEnd/p.scale:
			logger.Info("restart %s: it has been ready since %s; the next restart Mason makes is its first again", id, rfc3339(*since))
			facts.Restart.Count, facts.Restart.TriedAt = 0, time.Time{}
		}
	})
}

// note takes the name, model and OS version of each phone that answers.
// complete says phones are all there are: then one that is missing is noted as
// gone, and forgotten restartsKeepFor later unless cfg lists it. It reports
// whether the file is to be written.
func (f *restartFacts) note(phones []daemon.DeviceInfo, complete bool, cfg *netshape.Config, now time.Time) bool {
	f.mu.Lock()
	defer f.mu.Unlock()
	listed := make(map[string]bool, len(phones))
	for _, d := range phones {
		listed[d.ID] = true
		known, ok := f.phones[d.ID]
		facts := known
		facts.GoneSince = time.Time{}
		// An Android phone whose properties could not be read is ready
		// and has neither.
		if d.Ready && (d.Name != "" || d.Model != "") {
			facts.Name, facts.Model, facts.OSVersion = d.Name, d.Model, d.OSVersion
			ok = true
		}
		if ok && facts != known {
			f.phones[d.ID] = facts
			f.unsaved = true
		}
	}
	if complete {
		for id, facts := range f.phones {
			switch {
			case listed[id]:
			case facts.GoneSince.IsZero():
				facts.GoneSince = now.UTC().Truncate(time.Second)
				f.phones[id] = facts
				f.unsaved = true
			case now.Sub(facts.GoneSince) >= restartsKeepFor && !configuredPhone(cfg, id, facts.Name):
				delete(f.phones, id)
				f.unsaved = true
			}
		}
	}
	return f.unsaved
}

// configuredPhone reports whether config.json's hubDevices list phone id.
func configuredPhone(cfg *netshape.Config, id, name string) bool {
	return cfg != nil && slices.ContainsFunc(cfg.Shared, func(entry string) bool {
		return daemon.ConfigNames(entry, daemon.DeviceInfo{ID: id, Name: name})
	})
}

// fillFacts gives d, when it is a phone the hub prepares, its passcode's last
// reading and what its listing lacks of its identity.
func (s *Server) fillFacts(d *daemon.DeviceInfo) {
	if s.restarts == nil || !s.preparable(*d) {
		return
	}
	facts := s.restarts.of(d.ID)
	d.Passcode = facts.passcode()
	if d.Fault == "" && s.prep != nil && s.prep.unreachable(d.ID) {
		d.Fault = phonestate.FaultUnreachable // adb lists it as one that works
	}
	facts.fill(d)
}

// fill gives d, when it is listed with a fault, the name, model and OS version
// the phone last had, where the listing has none.
func (p phoneFacts) fill(d *daemon.DeviceInfo) {
	if d.Fault == "" {
		return
	}
	d.Name, d.Model = cmp.Or(d.Name, p.Name), cmp.Or(d.Model, p.Model)
	d.OSVersion = cmp.Or(d.OSVersion, p.OSVersion)
}

// save writes the facts, unless the file already says the same. It holds
// saveMu while it takes them and writes, so the last write holds the latest.
func (f *restartFacts) save() {
	f.saveMu.Lock()
	defer f.saveMu.Unlock()
	f.mu.Lock()
	file := restartsFile{Version: 1, Phones: maps.Clone(f.phones)}
	f.unsaved = false
	f.mu.Unlock()
	data, err := json.MarshalIndent(file, "", "  ")
	if err == nil && bytes.Equal(data, f.written) {
		return
	}
	if err == nil {
		err = f.write(f.path, data)
	}
	if err == nil {
		f.written, f.failing = data, false
		return
	}
	if !f.failing {
		logger.Warn("restarts: could not write %s, trying again at the next listing: %v", f.path, err)
	}
	f.failing = true
	f.mu.Lock()
	f.unsaved = true
	f.mu.Unlock()
}
