package hubd

// What the hub knows of each phone it has seen work, kept in restarts.json
// beside prepared.json: the phone's name, model and OS version, which a phone
// that no longer answers cannot give. It outlives the phone's preparation
// record, which goes when the phone is listed not ready, and the engine.
//
// The file is read once, as the engine starts. It is written when a fact
// changes, never for a listing that says the same again.

import (
	"bytes"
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
}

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
	f := &restartFacts{path: path, write: writePrepared, phones: map[string]phoneFacts{}}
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
	return f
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
	if !s.restarts.note(phones, complete, cfg, s.leases.now()) {
		return
	}
	s.prep.runs.add()
	go func() {
		defer s.prep.runs.done()
		s.restarts.save()
	}()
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

// fill gives d, a phone that is listed with a fault, the name, model and OS
// version it last had, where the listing has none. It is safe on a nil f.
func (f *restartFacts) fill(d *daemon.DeviceInfo) {
	if f == nil || d.Fault == "" {
		return
	}
	f.mu.Lock()
	facts := f.phones[d.ID]
	f.mu.Unlock()
	if d.Name == "" {
		d.Name = facts.Name
	}
	if d.Model == "" {
		d.Model = facts.Model
	}
	if d.OSVersion == "" {
		d.OSVersion = facts.OSVersion
	}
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
