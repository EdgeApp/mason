package hubd

// ended_holders.go: POST /v1/holders/ended, by which masond names holder
// sessions its master has ended. The hub grants no lease under one from
// then on, whichever node or retry the request comes from: the master ends
// a session's leases once, so nothing would end a later one.

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"sync"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
	"github.com/devicelab-dev/maestro-runner/pkg/logger"
)

const (
	// endedHoldersKeep is how long a hub refuses an ended session, across
	// restarts: the longest window masond lets a lease have (7 days), and an
	// hour. The master asks a node it could not reach for as long.
	endedHoldersKeep = 7*24*time.Hour + time.Hour
	// endedHoldersLimit bounds them all the same; past it the first named
	// goes.
	endedHoldersLimit = 50_000
	// endedHoldersSlack is how many sessions its file may name beyond twice
	// those remembered before it is written anew.
	endedHoldersSlack = 1000
)

// endedHoldersAdminOnly answers /v1/holders/ended anywhere but the unix
// socket.
const endedHoldersAdminOnly = "holder sessions are ended only over the admin socket"

// endedHolder is a holder session that has ended, and the principal it was.
type endedHolder struct{ holder, id string }

// endedHolders are the sessions remembered, under leaseTable.mu.
type endedHolders struct {
	at map[endedHolder]endedAt
	// order is every one, the first named first.
	order []endedHolder
}

// endedAt is when a session was named, and whether that is on disk.
type endedAt struct {
	time  time.Time
	saved bool
}

// add remembers sessions as ended since at, but those it knows.
func (h *endedHolders) add(holder string, ids []string, at time.Time, saved bool) {
	if h.at == nil {
		h.at = map[endedHolder]endedAt{}
	}
	for _, id := range ids {
		e := endedHolder{holder, id}
		if _, known := h.at[e]; !known {
			h.at[e] = endedAt{at, saved}
			h.order = append(h.order, e)
		}
	}
}

// prune forgets the sessions named too long ago, and the first past the
// limit.
func (h *endedHolders) prune(now time.Time) {
	n := 0
	for n < len(h.order) && (len(h.order)-n > endedHoldersLimit || now.Sub(h.at[h.order[n]].time) > endedHoldersKeep) {
		delete(h.at, h.order[n])
		n++
	}
	h.order = slices.Delete(h.order, 0, n)
}

// endedLog is the file they are kept in, apart from the lease journal so
// that no grant, renewal or release writes them again: a line for each call
// that named some.
type endedLog struct {
	// mu is held for one write at a time, never under leaseTable.mu.
	mu sync.Mutex
	// named counts the sessions the file names, the forgotten ones too.
	named int
	// torn is whether the last write failed, and may have left half a line.
	torn bool
	// append adds a line to the file, on disk before it answers.
	append func(path string, line []byte) error
}

// endedLine is one line of the file.
type endedLine struct {
	// At is Unix seconds.
	At        int64    `json:"at"`
	Holder    string   `json:"holder"`
	HolderIDs []string `json:"holderIds"`
}

func endedHoldersPath(name string) string {
	return filepath.Join(filepath.Dir(LeasesPath(name)), "ended-holders.jsonl")
}

// appendSynced is endedLog.append.
func appendSynced(path string, line []byte) error {
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	f, err := os.OpenFile(path, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	if _, err = f.Write(line); err == nil {
		err = f.Sync()
	}
	if closeErr := f.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		return err
	}
	return syncDir(dir)
}

// loadEndedHolders reads the file, and writes it anew when a line is no
// good (a hub that died while it wrote) or names sessions since forgotten.
func (s *Server) loadEndedHolders() error {
	path := endedHoldersPath(s.cfg.Name)
	data, err := readLeaseBytes(path)
	if err != nil || data == nil {
		return err
	}
	l, t := &s.endedLog, s.leases
	l.mu.Lock()
	defer l.mu.Unlock()
	t.mu.Lock()
	for line := range bytes.Lines(data) {
		var e endedLine
		if json.Unmarshal(line, &e) != nil {
			logger.Warn("leases: %s: skipped a line that does not parse", path)
			l.torn = true
			continue
		}
		l.named += len(e.HolderIDs)
		t.ended.add(e.Holder, e.HolderIDs, time.Unix(e.At, 0), true)
	}
	t.ended.prune(t.now())
	kept := len(t.ended.order)
	t.mu.Unlock()
	if l.torn || l.named != kept {
		return s.rewriteEndedLocked()
	}
	return nil
}

// rewriteEndedLocked writes the file anew with the sessions remembered,
// those of one caller and second on one line. The caller holds endedLog.mu.
func (s *Server) rewriteEndedLocked() error {
	t := s.leases
	t.mu.Lock()
	order := slices.Clone(t.ended.order)
	var lines []endedLine
	for _, e := range order {
		at := t.ended.at[e].time.Unix()
		if n := len(lines); n == 0 || lines[n-1].At != at || lines[n-1].Holder != e.holder {
			lines = append(lines, endedLine{At: at, Holder: e.holder})
		}
		last := &lines[len(lines)-1]
		last.HolderIDs = append(last.HolderIDs, e.id)
	}
	t.mu.Unlock()
	err := writeWhole(endedHoldersPath(s.cfg.Name), func(w io.Writer) error {
		enc := json.NewEncoder(w)
		for _, line := range lines {
			if err := enc.Encode(line); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		return err
	}
	s.endedLog.named, s.endedLog.torn = len(order), false
	s.markEndedSaved(order)
	return nil
}

func (s *Server) markEndedSaved(of []endedHolder) {
	t := s.leases
	t.mu.Lock()
	defer t.mu.Unlock()
	for _, e := range of {
		if at, ok := t.ended.at[e]; ok {
			at.saved = true
			t.ended.at[e] = at
		}
	}
}

// endHolders refuses every later lease under these sessions, from now and
// across restarts: it answers once they are on disk.
func (s *Server) endHolders(holder string, ids []string) error {
	l, t := &s.endedLog, s.leases
	t.mu.Lock()
	now := t.now()
	t.ended.add(holder, ids, now, false)
	t.ended.prune(now)
	t.mu.Unlock()

	l.mu.Lock()
	defer l.mu.Unlock()
	line := endedLine{At: now.Unix(), Holder: holder}
	var fresh []endedHolder
	t.mu.Lock()
	for _, id := range ids {
		e := endedHolder{holder, id}
		if at, ok := t.ended.at[e]; ok && !at.saved && !slices.Contains(line.HolderIDs, id) {
			line.HolderIDs, fresh = append(line.HolderIDs, id), append(fresh, e)
		}
	}
	kept := len(t.ended.order)
	t.mu.Unlock()
	if len(fresh) == 0 {
		return nil
	}
	if l.torn || l.named+len(fresh) > 2*kept+endedHoldersSlack {
		return s.rewriteEndedLocked()
	}
	data, err := json.Marshal(line)
	if err != nil {
		return err
	}
	if err := l.append(endedHoldersPath(s.cfg.Name), append(data, '\n')); err != nil {
		l.torn = true
		return err
	}
	l.named += len(fresh)
	s.markEndedSaved(fresh)
	return nil
}

// endedRefusalLocked refuses a lease to a holder session that has ended.
// The caller holds t.mu.
func (t *leaseTable) endedRefusalLocked(by leaseOwner) *daemon.Error {
	if by.holderID == "" {
		return nil
	}
	if at, ended := t.ended.at[endedHolder{by.holder, by.holderID}]; !ended || t.now().Sub(at.time) > endedHoldersKeep {
		return nil
	}
	return daemon.Errorf(daemon.CodeHolderEnded, "holder session %s has ended, so nothing can be leased or made under it: start a new one (mason session start, or connect again when the session is a JavaScript client's own)", by.holderID).
		WithDetails("holderId", by.holderID)
}

// endedRefusal is endedRefusalLocked for a caller without t.mu.
func (t *leaseTable) endedRefusal(by leaseOwner) *daemon.Error {
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.endedRefusalLocked(by)
}

// handleHoldersEnded is POST /v1/holders/ended {holder, holderIds}. Once it
// has answered, the lease listing has every lease the sessions will ever
// have on this hub.
func (s *Server) handleHoldersEnded(w http.ResponseWriter, r *http.Request) {
	if daemon.CallerFrom(r.Context()).Remote {
		daemon.WriteError(w, daemon.Forbidden("%s", endedHoldersAdminOnly))
		return
	}
	var req struct {
		Holder    string   `json:"holder"`
		HolderIDs []string `json:"holderIds"`
	}
	if e := daemon.DecodeBody(r, &req); e != nil {
		daemon.WriteError(w, e)
		return
	}
	if req.Holder == "" || slices.ContainsFunc(req.HolderIDs, func(id string) bool { return !daemon.ValidHolderID(id) }) {
		daemon.WriteError(w, daemon.Errorf(daemon.CodeUsage, "holders/ended: want holder, and holderIds that are holder session ids"))
		return
	}
	if err := s.endHolders(req.Holder, req.HolderIDs); err != nil {
		daemon.WriteError(w, daemon.WrapErr(daemon.CodeInternal, err))
		return
	}
	daemon.WriteJSON(w, http.StatusOK, daemon.Envelope{OK: true})
}
