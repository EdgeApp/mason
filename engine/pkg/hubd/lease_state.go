package hubd

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"maps"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"sort"
	"strconv"
	"sync"
	"syscall"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/audit"
	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
	"github.com/devicelab-dev/maestro-runner/pkg/logger"
)

type leaseRecord struct {
	daemon.Lease
	AVD    string `json:"avd,omitempty"`
	Shared bool   `json:"shared,omitempty"`
	// Require is what the lease was granted with (require portForward), so
	// a durable lease restored after a restart keeps it.
	Require []string `json:"require,omitempty"`
}

type leaseFile struct {
	Version            int                        `json:"version"`
	Leases             []leaseRecord              `json:"leases"`
	Removed            removedWindows             `json:"removedLeases,omitempty"`
	BootDuties         []bootDuty                 `json:"bootDuties,omitempty"`
	AcquisitionReplays []daemon.AcquisitionReplay `json:"acquisitionReplays,omitempty"`
	SelectorAttempts   []daemon.SelectorAttempt   `json:"selectorAttempts,omitempty"`
}

// LeasesPath locates the lease journal for the named hub.
func LeasesPath(name string) string {
	if name == "" || name == "hub" {
		return daemon.HubLeasesPath()
	}
	return filepath.Join(daemon.Home(), "hub", "daemons", name, "leases.json")
}

func (t *leaseTable) snapshot() leaseFile {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.pruneJournal(time.Now())
	t.removed.prune(t.now())
	f := leaseFile{Version: 2, Leases: []leaseRecord{}, Removed: maps.Clone(t.removed)}
	f.BootDuties = t.duties.all()
	for _, e := range t.byID {
		if e.durable {
			f.Leases = append(f.Leases, leaseRecord{Lease: e.view(), AVD: e.avd, Shared: e.sharedAtGrant.Load(), Require: slices.Clone(e.require)})
		}
	}
	sort.Slice(f.Leases, func(i, j int) bool {
		a, b := f.Leases[i], f.Leases[j]
		if a.Device != b.Device {
			return a.Device < b.Device
		}
		return a.StartsAt < b.StartsAt
	})
	for _, r := range t.replays {
		f.AcquisitionReplays = append(f.AcquisitionReplays, r)
	}
	for _, a := range t.attempts {
		f.SelectorAttempts = append(f.SelectorAttempts, a)
	}
	sort.Slice(f.AcquisitionReplays, func(i, j int) bool { return f.AcquisitionReplays[i].RequestID < f.AcquisitionReplays[j].RequestID })
	sort.Slice(f.SelectorAttempts, func(i, j int) bool { return f.SelectorAttempts[i].RequestID < f.SelectorAttempts[j].RequestID })
	return f
}

func writeLeases(path string, state leaseFile) error {
	return writeWhole(path, func(w io.Writer) error {
		enc := json.NewEncoder(w)
		enc.SetIndent("", "  ")
		return enc.Encode(state)
	})
}

// writeWhole replaces path with what fill writes, on disk before it
// answers, or leaves it as it was.
func writeWhole(path string, fill func(io.Writer) error) error {
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0700); err != nil {
		return err
	}
	f, err := os.CreateTemp(dir, ".leases-*")
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	if err = fill(f); err == nil {
		err = f.Sync()
	}
	if closeErr := f.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		return err
	}
	if err = os.Rename(f.Name(), path); err != nil {
		return err
	}
	return syncDir(dir)
}

// syncDir puts dir's own entries on disk.
func syncDir(dir string) error {
	if runtime.GOOS == "windows" {
		return nil
	} // Windows cannot flush directory handles.
	d, err := os.Open(dir)
	if err != nil {
		return err
	}
	defer d.Close()
	if err = d.Sync(); errors.Is(err, syscall.EINVAL) || errors.Is(err, syscall.ENOTSUP) {
		return nil
	}
	return err
}

// leaseFileCorrupt is a lease journal whose bytes were read but do not
// parse, or that names a version this hub does not know. Only such a file
// is moved aside; one the hub cannot read stays where it is.
type leaseFileCorrupt struct {
	path string
	err  error
}

func (e *leaseFileCorrupt) Error() string {
	return fmt.Sprintf("parse lease state %s: %v", e.path, e.err)
}
func (e *leaseFileCorrupt) Unwrap() error { return e.err }

// readLeaseBytes reads a journal. A missing file is (nil, nil); any other
// failure names the path.
func readLeaseBytes(path string) ([]byte, error) {
	data, err := os.ReadFile(path)
	if errors.Is(err, fs.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		var pe *fs.PathError
		if errors.As(err, &pe) {
			err = pe.Err
		}
		return nil, fmt.Errorf("read lease state %s: %w", path, err)
	}
	return data, nil
}

// parseLeases reads a journal without writing anything. A v2 file always
// wins, including when a crash left both names in the directory; otherwise
// the old schedule is upgraded in memory and legacy names its file, which
// the caller archives once the v2 file it writes is on disk.
func parseLeases(path string) (f leaseFile, legacy string, err error) {
	data, err := readLeaseBytes(path)
	if err != nil {
		return f, "", err
	}
	if data != nil {
		if err := json.Unmarshal(data, &f); err != nil {
			return f, "", &leaseFileCorrupt{path: path, err: err}
		}
		if f.Version != 2 {
			return f, "", &leaseFileCorrupt{path: path, err: fmt.Errorf("unsupported leases version %d", f.Version)}
		}
		return f, "", nil
	}
	legacy = filepath.Join(filepath.Dir(path), "scheduled-leases.json")
	data, err = readLeaseBytes(legacy)
	if err != nil {
		return f, "", err
	}
	if data == nil {
		return leaseFile{Version: 2}, "", nil
	}
	var old struct {
		Reservations []leaseRecord `json:"reservations"`
	}
	if err := json.Unmarshal(data, &old); err != nil {
		return f, "", &leaseFileCorrupt{path: legacy, err: err}
	}
	f = leaseFile{Version: 2, Leases: old.Reservations}
	for i := range f.Leases {
		f.Leases[i].State = daemon.LeaseScheduled
		f.Leases[i].Booted = false
	}
	return f, legacy, nil
}

// archiveLegacyLeases renames a migrated scheduled-leases.json out of the
// way. Only call it once the v2 journal holding its reservations is on disk.
func archiveLegacyLeases(legacy string) error {
	if legacy == "" {
		return nil
	}
	return os.Rename(legacy, legacy+".migrated")
}

// readLeases is the hub's read: parseLeases, then the migration's write and
// the legacy file's archive.
func readLeases(path string) (leaseFile, error) {
	f, legacy, err := parseLeases(path)
	if err != nil || legacy == "" {
		return f, err
	}
	if err = writeLeases(path, f); err != nil {
		return f, fmt.Errorf("migrate lease state: %w", err)
	}
	return f, archiveLegacyLeases(legacy)
}

// quarantineLeases moves an unparseable journal to the first free name
// among path.bad, path.bad.1, path.bad.2, …, so no earlier copy is ever
// overwritten. The hub's singleton lock keeps other writers out.
func quarantineLeases(path string) (string, error) {
	for i := 0; ; i++ {
		name := path + ".bad"
		if i > 0 {
			name += "." + strconv.Itoa(i)
		}
		_, err := os.Lstat(name)
		if err == nil {
			continue
		}
		if !errors.Is(err, fs.ErrNotExist) {
			return name, err
		}
		return name, os.Rename(path, name)
	}
}

func (t *leaseTable) restore(r leaseRecord) (*leaseEntry, bool) {
	starts, err1 := time.Parse(time.RFC3339, r.StartsAt)
	expires, err2 := time.Parse(time.RFC3339, r.ExpiresAt)
	if (r.State != daemon.LeaseActive && r.State != daemon.LeaseScheduled) || err1 != nil || err2 != nil || r.ID == "" || r.Device == "" || !starts.Before(expires) {
		return nil, false
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	now := t.now()
	e := &leaseEntry{id: r.ID, device: r.Device, avd: r.AVD, holder: r.Holder, holderID: r.HolderID, label: daemon.LeaseLabel(r.Label), description: daemon.LeaseDescription(r.Description), durable: true, booted: r.Booted, ttl: time.Duration(r.TTLSec) * time.Second,
		max: time.Duration(r.MaxSec) * time.Second, starts: starts, expires: expires, ended: make(chan struct{})}
	e.restored = r.State == daemon.LeaseActive && !starts.After(now)
	if !now.Before(expires) || t.byID[r.ID] != nil || t.overlapLocked(e.tableKey(), starts, expires, nil) != nil {
		return nil, false
	}
	e.awaitingAttach.Store(e.restored)
	e.sharedAtGrant.Store(r.Shared)
	e.require = slices.Clone(r.Require)
	// Its acquire or reserve was recorded before the restart: its end is
	// recorded as any other's.
	e.recorded = true
	t.byID[e.id] = e
	if starts.After(now) {
		t.scheduleLocked(e)
	} else {
		e.started.Store(true)
		t.byDevice[e.tableKey()] = e
	}
	return e, true
}

// A batch includes all revisions assigned before its snapshot. Only one
// worker writes at a time. The table lock is never held during file I/O.
// The first batch is written as soon as it is queued, so a caller waiting on
// one change (a keyed selector's attempt) waits only for its I/O. Mutations
// made while it is written are a burst: the next batch waits 60 ms to gather
// the rest of it (leaseWriter.gather).
type leaseBatch struct {
	revision uint64
	done     chan struct{}
	err      error
}
type leaseWriter struct {
	mu                  sync.Mutex
	revision, committed uint64
	pending, writing    *leaseBatch
	write               func(string, leaseFile) error
	// gather waits for the rest of a burst before its batch is written;
	// nil waits leaseGatherFor.
	gather func()
}

// leaseGatherFor is how long a burst's batch waits for the rest of it.
const leaseGatherFor = 60 * time.Millisecond

func (s *Server) queueLeases(changed bool) *leaseBatch {
	w := &s.writer
	w.mu.Lock()
	defer w.mu.Unlock()
	if changed {
		w.revision++
	}
	if w.committed == w.revision {
		return nil
	}
	if w.pending != nil {
		w.pending.revision = w.revision
		return w.pending
	}
	if w.writing != nil && w.writing.revision == w.revision {
		return w.writing
	}
	w.pending = &leaseBatch{revision: w.revision, done: make(chan struct{})}
	if w.writing == nil {
		go s.writeBatches()
	}
	return w.pending
}

func (s *Server) writeBatches() {
	w := &s.writer
	for burst := false; ; burst = true {
		if burst {
			if w.gather != nil {
				w.gather()
			} else {
				time.Sleep(leaseGatherFor)
			}
		}
		w.mu.Lock()
		b := w.pending
		w.pending, w.writing = nil, b
		w.mu.Unlock()
		b.err = w.write(LeasesPath(s.cfg.Name), s.leases.snapshot())
		w.mu.Lock()
		if b.err == nil {
			w.committed = b.revision
		}
		w.writing = nil
		more := w.pending != nil
		close(b.done)
		w.mu.Unlock()
		if !more {
			return
		}
	}
}
func (b *leaseBatch) wait() error {
	if b == nil {
		return nil
	}
	<-b.done
	return b.err
}

func (s *Server) saveLeases() error { return s.queueLeases(true).wait() }

func (s *Server) loadLeases() error {
	if err := s.loadEndedHolders(); err != nil {
		return err
	}
	path := LeasesPath(s.cfg.Name)
	f, err := readLeases(path)
	// Only content that does not parse is moved aside. A file the hub cannot
	// read (permissions, I/O) and a failed migration write stay in place, and
	// the error fails the hub's start.
	var corrupt *leaseFileCorrupt
	if errors.As(err, &corrupt) {
		name, moveErr := quarantineLeases(corrupt.path)
		if moveErr != nil {
			return fmt.Errorf("move unparseable %s to %s: %w (%v)", corrupt.path, name, moveErr, err)
		}
		logger.Warn("leases: moved unparseable %s to %s: %v", corrupt.path, name, corrupt.err)
		// An empty v2 journal takes its place: a v2 file always wins, so a
		// legacy scheduled-leases.json left beside it is never read again.
		if err := s.writer.write(path, leaseFile{Version: 2, Leases: []leaseRecord{}}); err != nil {
			return fmt.Errorf("write an empty lease journal %s after moving %s aside: %w", path, corrupt.path, err)
		}
		return nil
	}
	if err != nil {
		return err
	}
	t := s.leases
	prunedRemoved := f.Removed.prune(t.now())
	if err := removedWindowLimit(len(f.Removed)); err != nil {
		return err
	}
	t.mu.Lock()
	if f.Removed != nil {
		t.removed = f.Removed
	}
	for _, r := range f.AcquisitionReplays {
		t.replays[r.RequestID] = r
	}
	for _, a := range f.SelectorAttempts {
		t.attempts[a.RequestID] = a
	}
	for _, d := range f.BootDuties {
		t.duties.add(d)
	}
	changed := t.pruneJournal(time.Now()) || prunedRemoved
	t.mu.Unlock()
	var restored, kept, started, over int
	// The records of the restart, made once the journal write that drops
	// or starts their entries has been queued: a later restart, which no
	// longer finds them as they were, repeats none.
	var startedEntries []*leaseEntry
	var expiredRecords []leaseRecord
	for _, r := range f.Leases {
		e, ok := t.restore(r)
		if !ok {
			if ranOut(r, t.now()) && !slices.ContainsFunc(expiredRecords, func(x leaseRecord) bool { return x.ID == r.ID }) {
				expiredRecords = append(expiredRecords, r)
			}
			over++
			if ends, err := time.Parse(time.RFC3339, r.ExpiresAt); err == nil && !t.now().Before(ends) && r.Booted && r.Device != "" {
				t.mu.Lock()
				t.duties.add(bootDuty{Device: r.Device, AVD: r.AVD})
				t.mu.Unlock()
			}
			changed = true
			continue
		}
		changed = changed || r.Description != e.description || r.Label != e.label
		if e.pending() {
			kept++
		} else if e.restored {
			restored++
		} else {
			started++
			changed = true
			startedEntries = append(startedEntries, e)
			s.Events().Publish(daemon.Event{Type: "lease.granted", Device: e.device, Message: daemon.HolderName(e.holder)})
		}
	}
	logger.Info("leases: %d active restored, %d scheduled kept, %d started, %d over", restored, kept, started, over)
	t.mu.Lock()
	duties := t.duties.all()
	t.mu.Unlock()
	for _, d := range duties {
		if t.transferDuty(d) {
			changed = true
		}
	}
	if changed {
		if err := s.saveLeases(); err != nil {
			return err
		}
	}
	for _, e := range startedEntries {
		s.recordLease(audit.Origin{}, e, e.device, audit.LeaseStart, nil, audit.ResultOK, "")
	}
	for _, r := range expiredRecords {
		s.recordJournalExpiry(r)
	}
	// The recorded boots are shut down by the lease sweeper, in a goroutine on
	// its first tick, once the hub is serving: a start never waits on them, and
	// a start that fails after this leaves them for the next one.
	return s.queueLeases(false).wait()
}

// ranOut reports whether journal record r is a lease or reservation that
// restore drops because its window ran out while the engine was down: one
// it would otherwise restore, with a valid id, device and window.
func ranOut(r leaseRecord, now time.Time) bool {
	starts, err1 := time.Parse(time.RFC3339, r.StartsAt)
	expires, err2 := time.Parse(time.RFC3339, r.ExpiresAt)
	return (r.State == daemon.LeaseActive || r.State == daemon.LeaseScheduled) && err1 == nil && err2 == nil &&
		r.ID != "" && r.Device != "" && starts.Before(expires) && !now.Before(expires)
}

// recordJournalExpiry records the lease.expire of journal record r, whose
// window ran out while the engine was down: it never reaches
// publishLeaseEnd. Its principal is its holder, its label the lease's.
func (s *Server) recordJournalExpiry(r leaseRecord) {
	rec := s.Audit()
	if !rec.Enabled() {
		return
	}
	rec.Record(audit.Entry{Origin: audit.Origin{Principal: r.Holder, Label: daemon.LeaseLabel(r.Label), LeaseID: r.ID}, Device: r.Device,
		Kind: audit.KindLease, Name: audit.LeaseExpire, Args: map[string]any{"reason": endExpired}, Result: audit.ResultOK})
}

// Replay records share the acquisition routes' existing empty-device scope.
// Pending dispatches retain their slot until they resolve or age out.
func (t *leaseTable) pruneJournal(now time.Time) bool {
	before := len(t.replays) + len(t.attempts)
	cutoff := now.Add(-daemon.ReplayTTL)
	for key, r := range t.replays {
		if r.CompletedAt.Before(cutoff) {
			delete(t.replays, key)
		}
	}
	for key, a := range t.attempts {
		if a.StartedAt.Before(cutoff) {
			delete(t.attempts, key)
		}
	}
	return before != len(t.replays)+len(t.attempts)
}
func (t *leaseTable) makeJournalRoom(id string) error {
	t.pruneJournal(time.Now())
	if _, ok := t.replays[id]; ok {
		return nil
	}
	if _, ok := t.attempts[id]; ok {
		return nil
	}
	if len(t.replays)+len(t.attempts) < daemon.ReplayLimit {
		return nil
	}
	var oldest daemon.AcquisitionReplay
	for _, r := range t.replays {
		if oldest.RequestID == "" || r.CompletedAt.Before(oldest.CompletedAt) {
			oldest = r
		}
	}
	if oldest.RequestID == "" {
		return daemon.Errorf(daemon.CodeBusy, "hub has %d unresolved acquisition requests", len(t.attempts))
	}
	delete(t.replays, oldest.RequestID)
	return nil
}

func (s *Server) SelectorOutcome(id string) (*daemon.AcquisitionReplay, *daemon.SelectorAttempt, error) {
	t := s.leases
	t.mu.Lock()
	changed := t.pruneJournal(time.Now())
	r, ok := t.replays[id]
	a, pending := t.attempts[id]
	batch := s.queueLeases(changed)
	t.mu.Unlock()
	if err := batch.wait(); err != nil {
		return nil, nil, err
	}
	if ok {
		return &r, nil, nil
	}
	if pending {
		return nil, &a, nil
	}
	return nil, nil, nil
}

func (s *Server) StoreSelectorAttempt(a daemon.SelectorAttempt) error {
	t := s.leases
	t.mu.Lock()
	if err := t.makeJournalRoom(a.RequestID); err != nil {
		t.mu.Unlock()
		return err
	}
	t.attempts[a.RequestID] = a
	b := s.queueLeases(true)
	t.mu.Unlock()
	return b.wait()
}
func (s *Server) FinishSelectorAttempt(id string, r *daemon.AcquisitionReplay) error {
	t := s.leases
	t.mu.Lock()
	if r != nil {
		if err := t.makeJournalRoom(id); err != nil {
			t.mu.Unlock()
			return err
		}
		t.replays[id] = *r
	}
	delete(t.attempts, id)
	b := s.queueLeases(true)
	t.mu.Unlock()
	return b.wait()
}

func (s *Server) acquisition(h http.HandlerFunc) http.HandlerFunc {
	run := s.Idempotent(h)
	return func(w http.ResponseWriter, r *http.Request) {
		if key := r.Header.Get(daemon.HeaderRequestID); key != "" {
			replay, _, err := s.SelectorOutcome(key)
			if err != nil {
				daemon.WriteError(w, daemon.WrapErr(daemon.CodeInternal, err))
				return
			}
			if replay != nil {
				w.Header().Set(daemon.HeaderReplayed, "true")
				daemon.WriteJSON(w, replay.Status, replay.Response)
				return
			}
		}
		run(w, r)
	}
}

// Until the optional attach succeeds, no snapshot may include this grant.
// The replay and the lease become visible to the writer under the same lock.
// A failed commit answers the request with its error and returns it.
func (s *Server) commitAcquisition(w http.ResponseWriter, r *http.Request, e *leaseEntry, result daemon.LeaseResult) *daemon.Error {
	if e.cloud {
		return nil
	}
	key := r.Header.Get(daemon.HeaderRequestID)
	t := s.leases
	t.mu.Lock()
	if t.byID[e.id] != e || s.ShuttingDown() {
		t.mu.Unlock()
		return writeErr(w, leaseExpiredErr(e))
	}
	if key != "" {
		if err := t.makeJournalRoom(key); err != nil {
			t.mu.Unlock()
			// The request answers with its own error.
			_ = s.endLease(e, endReleased)
			return writeErr(w, daemon.WrapErr(daemon.CodeBusy, err))
		}
		response, err := json.Marshal(result)
		if err != nil {
			t.mu.Unlock()
			// The request answers with its own error.
			_ = s.endLease(e, endReleased)
			return writeErr(w, daemon.WrapErr(daemon.CodeInternal, err))
		}
		t.replays[key] = daemon.AcquisitionReplay{RequestID: key, LeaseID: e.id, Device: e.device, CompletedAt: time.Now().UTC(), Status: http.StatusOK, Response: response}
	}
	e.durable = true
	batch := s.queueLeases(true)
	t.mu.Unlock()
	if err := batch.wait(); err != nil {
		// The caller is told the lease failed, and no client resends INTERNAL,
		// so no grant or replay may outlive the answer.
		t.mu.Lock()
		if key != "" && t.replays[key].LeaseID == e.id {
			delete(t.replays, key)
		}
		t.mu.Unlock()
		// The request answers with its own error.
		_ = s.endLease(e, endReleased)
		return writeErr(w, daemon.WrapErr(daemon.CodeInternal, err))
	}
	return nil
}

// writeErr answers a request with e and returns it.
func writeErr(w http.ResponseWriter, e *daemon.Error) *daemon.Error {
	daemon.WriteError(w, e)
	return e
}
