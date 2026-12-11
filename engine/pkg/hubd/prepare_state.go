package hubd

// prepare_state.go: each prepared phone's last preparation result, kept
// beside the lease journal (prepared.json), so that a phone whose lease
// the hub restores after a restart (a graceful stop or a crash) still has
// the address it was prepared with. Such a phone is in use as it appears,
// and nothing reads it during the lease.

import (
	"encoding/json"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
	"github.com/devicelab-dev/maestro-runner/pkg/logger"
)

// savedPrep is one phone's last preparation result.
type savedPrep struct {
	State   string                `json:"state"`
	Reason  string                `json:"reason,omitempty"`
	Address *daemon.DeviceAddress `json:"address,omitempty"`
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

// persist writes id's record as it is now to prepared.json. It holds
// saveMu while it takes the record and writes, so the last write holds the
// latest result.
func (p *preparer) persist(id string) {
	p.saveMu.Lock()
	defer p.saveMu.Unlock()
	p.mu.Lock()
	rec := p.recs[id]
	if rec == nil || rec.state == daemon.PrepPreparing {
		p.mu.Unlock()
		return
	}
	entry := savedPrep{State: rec.state, Reason: rec.reason}
	if rec.address != nil {
		a := *rec.address
		entry.Address = &a
	}
	p.mu.Unlock()
	f := p.readPrepared()
	f.Devices[id] = entry
	if err := writePrepared(p.preparedPath(), f); err != nil {
		logger.Warn("prepare %s: could not record its preparation in %s: %v", id, p.preparedPath(), err)
	}
}

// savedFor is what prepared.json kept for id; false when nothing. It reads
// the file, so it runs before any lease lock is taken.
func (p *preparer) savedFor(id string) (savedPrep, bool) {
	saved, ok := p.readPrepared().Devices[id]
	return saved, ok
}

// restoreLocked gives rec, a phone in use as it appeared, the address
// prepared.json kept for it (saved, read by savedFor before the locks): the
// one a lease restored across the restart was prepared with. A phone with
// no address saved keeps none. The caller holds p.mu.
func (p *preparer) restoreLocked(rec *prepState, saved savedPrep, ok bool) bool {
	if !ok || saved.State != daemon.PrepReady || saved.Address == nil || saved.Address.IPv4 == "" {
		return false
	}
	readAt, err := time.Parse(time.RFC3339, saved.Address.ReadAt)
	if err != nil {
		return false
	}
	a := *saved.Address
	rec.address, rec.readAt, rec.retryAt = &a, readAt, time.Time{}
	return true
}

// writePrepared writes f to path atomically, 0600.
func writePrepared(path string, f preparedFile) error {
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	data, err := json.MarshalIndent(f, "", "  ")
	if err != nil {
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
