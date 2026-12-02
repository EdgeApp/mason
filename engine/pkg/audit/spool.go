package audit

// spool.go: the engine's records on disk until masond takes them. Records
// are appended to segment files seg-<first seq, 16 digits>.jsonl, one JSON
// record per line; a segment closes at SegmentBytes. spool.id, made once,
// prefixes every record id, so ids are unique in the cluster and stable
// across restarts, and seq continues after a restart from the last
// segment's last line (a torn last line is dropped). Writes are flushed and
// fsynced every FlushEvery and before every read. Past MaxBytes the oldest
// closed segment is dropped and the next record carries the count.

import (
	"bufio"
	"bytes"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/logger"
)

// The spool's defaults.
const (
	DefaultSegmentBytes = 4 << 20
	DefaultMaxBytes     = 256 << 20
	DefaultFlushEvery   = 200 * time.Millisecond
	// MaxReadLimit and MaxReadWait bound one GET /v1/audit.
	MaxReadLimit = 1000
	MaxReadWait  = 30 * time.Second
)

const idFile = "spool.id"

type segment struct {
	first uint64
	path  string
	size  int64
	count int64
}

// Spool is the engine's append-only record store. It is a Sink and a
// Source.
type Spool struct {
	dir string
	id  string
	// SegmentBytes, MaxBytes and FlushEvery are the defaults unless a test
	// sets them before the first Append.
	SegmentBytes int64
	MaxBytes     int64

	mu       sync.Mutex
	segs     []*segment // oldest first; the last is the open one
	file     *os.File   // the open segment, nil until the next append
	w        *bufio.Writer
	last     uint64
	dropped  int64
	dirty    bool
	notify   chan struct{}
	closed   bool
	stop     chan struct{}
	stopped  chan struct{}
	syncFile func(*os.File) error
}

// OpenSpool opens (or makes) the spool in dir, 0700, and starts its flush
// loop; Close stops it.
func OpenSpool(dir string) (*Spool, error) {
	return openSpool(dir, DefaultFlushEvery)
}

func openSpool(dir string, flushEvery time.Duration) (*Spool, error) {
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, err
	}
	if err := os.Chmod(dir, 0o700); err != nil {
		return nil, err
	}
	s := &Spool{dir: dir, SegmentBytes: DefaultSegmentBytes, MaxBytes: DefaultMaxBytes,
		notify: make(chan struct{}), stop: make(chan struct{}), stopped: make(chan struct{}),
		syncFile: func(f *os.File) error { return f.Sync() }}
	id, err := readOrMakeID(filepath.Join(dir, idFile))
	if err != nil {
		return nil, err
	}
	s.id = id
	if err := s.load(); err != nil {
		return nil, err
	}
	go s.flushLoop(flushEvery)
	return s, nil
}

// ID is the spool's id, the prefix of its record ids.
func (s *Spool) ID() string { return s.id }

// Dir is the spool's directory.
func (s *Spool) Dir() string { return s.dir }

func readOrMakeID(path string) (string, error) {
	data, err := os.ReadFile(path)
	if err == nil {
		id := strings.TrimSpace(string(data))
		if len(id) == 16 {
			if _, err := hex.DecodeString(id); err == nil {
				return id, nil
			}
		}
		return "", fmt.Errorf("audit spool: %s is not a spool id", path)
	}
	if !os.IsNotExist(err) {
		return "", err
	}
	var b [8]byte
	if _, err := rand.Read(b[:]); err != nil {
		return "", err
	}
	id := hex.EncodeToString(b[:])
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, []byte(id+"\n"), 0o600); err != nil {
		return "", err
	}
	if err := os.Rename(tmp, path); err != nil {
		return "", err
	}
	return id, nil
}

// load lists the segments and finds the last seq, dropping a torn last
// line of the newest segment.
func (s *Spool) load() error {
	entries, err := os.ReadDir(s.dir)
	if err != nil {
		return err
	}
	for _, e := range entries {
		first, ok := segmentFirst(e.Name())
		if !ok {
			continue
		}
		path := filepath.Join(s.dir, e.Name())
		st, err := os.Stat(path)
		if err != nil {
			return err
		}
		s.segs = append(s.segs, &segment{first: first, path: path, size: st.Size()})
	}
	sort.Slice(s.segs, func(i, j int) bool { return s.segs[i].first < s.segs[j].first })
	for len(s.segs) > 0 {
		seg := s.segs[len(s.segs)-1]
		last, count, size, err := scanSegment(seg.path)
		if err != nil {
			return err
		}
		if size != seg.size {
			if err := os.Truncate(seg.path, size); err != nil {
				return err
			}
			seg.size = size
		}
		if count == 0 {
			// Nothing whole in it: a segment torn on its first line.
			if err := os.Remove(seg.path); err != nil {
				return err
			}
			s.segs = s.segs[:len(s.segs)-1]
			continue
		}
		seg.count = count
		s.last = last
		break
	}
	for _, seg := range s.segs[:max(len(s.segs)-1, 0)] {
		if seg.count == 0 {
			seg.count = countLines(seg.path)
		}
	}
	return nil
}

func segmentFirst(name string) (uint64, bool) {
	if !strings.HasPrefix(name, "seg-") || !strings.HasSuffix(name, ".jsonl") {
		return 0, false
	}
	n, err := strconv.ParseUint(strings.TrimSuffix(strings.TrimPrefix(name, "seg-"), ".jsonl"), 10, 64)
	return n, err == nil
}

func segmentName(first uint64) string { return fmt.Sprintf("seg-%016d.jsonl", first) }

// scanSegment reads a segment's whole lines: the last line's seq, the
// count, and the byte length of the whole lines (a torn tail excluded).
func scanSegment(path string) (last uint64, count int64, size int64, err error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return 0, 0, 0, err
	}
	for len(data) > 0 {
		i := bytes.IndexByte(data, '\n')
		if i < 0 {
			break
		}
		line := data[:i]
		seq, ok := lineSeq(line)
		if !ok {
			break
		}
		last, count, size = seq, count+1, size+int64(i)+1
		data = data[i+1:]
	}
	return last, count, size, nil
}

func countLines(path string) int64 {
	data, err := os.ReadFile(path)
	if err != nil {
		return 0
	}
	return int64(bytes.Count(data, []byte{'\n'}))
}

func lineSeq(line []byte) (uint64, bool) {
	var head struct {
		Seq uint64 `json:"seq"`
	}
	if err := json.Unmarshal(line, &head); err != nil || head.Seq == 0 {
		return 0, false
	}
	return head.Seq, true
}

// Append writes rec with the next seq and its id, and the count of records
// the bound dropped before it.
func (s *Spool) Append(rec *Record) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return fmt.Errorf("audit spool is closed")
	}
	seq := s.last + 1
	rec.Seq = seq
	rec.ID = s.id + ":" + strconv.FormatUint(seq, 10)
	if s.dropped > 0 {
		rec.SpoolDropped = s.dropped
	}
	line, err := json.Marshal(rec)
	if err != nil {
		return err
	}
	line = append(line, '\n')
	if s.file == nil || s.segs[len(s.segs)-1].size >= s.SegmentBytes {
		if err := s.openSegmentLocked(seq); err != nil {
			return err
		}
	}
	if _, err := s.w.Write(line); err != nil {
		return err
	}
	seg := s.segs[len(s.segs)-1]
	seg.size += int64(len(line))
	seg.count++
	s.last = seq
	s.dropped = 0
	s.dirty = true
	s.enforceBoundLocked()
	close(s.notify)
	s.notify = make(chan struct{})
	return nil
}

// openSegmentLocked closes the open segment and starts one at first. A
// segment reopened after a restart is appended to until it is full.
func (s *Spool) openSegmentLocked(first uint64) error {
	if s.file == nil && len(s.segs) > 0 && s.segs[len(s.segs)-1].size < s.SegmentBytes {
		seg := s.segs[len(s.segs)-1]
		f, err := os.OpenFile(seg.path, os.O_WRONLY|os.O_APPEND, 0o600)
		if err != nil {
			return err
		}
		s.file, s.w = f, bufio.NewWriter(f)
		return nil
	}
	if err := s.closeFileLocked(); err != nil {
		return err
	}
	path := filepath.Join(s.dir, segmentName(first))
	f, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_APPEND, 0o600)
	if err != nil {
		return err
	}
	s.file, s.w = f, bufio.NewWriter(f)
	s.segs = append(s.segs, &segment{first: first, path: path})
	return nil
}

func (s *Spool) closeFileLocked() error {
	if s.file == nil {
		return nil
	}
	err := s.flushLocked()
	if cerr := s.file.Close(); err == nil {
		err = cerr
	}
	s.file, s.w = nil, nil
	return err
}

// enforceBoundLocked drops the oldest closed segments while the spool is
// over MaxBytes.
func (s *Spool) enforceBoundLocked() {
	var total int64
	for _, seg := range s.segs {
		total += seg.size
	}
	var dropped int64
	for total > s.MaxBytes && len(s.segs) > 1 {
		seg := s.segs[0]
		if err := os.Remove(seg.path); err != nil && !os.IsNotExist(err) {
			logger.Warn("audit spool: drop %s: %v", seg.path, err)
			break
		}
		total -= seg.size
		dropped += seg.count
		s.segs = s.segs[1:]
	}
	if dropped > 0 {
		s.dropped += dropped
		logger.Warn("audit spool full: dropped %d records", dropped)
	}
}

func (s *Spool) flushLocked() error {
	if s.file == nil || !s.dirty {
		return nil
	}
	if err := s.w.Flush(); err != nil {
		return err
	}
	s.dirty = false
	return s.syncFile(s.file)
}

func (s *Spool) flushLoop(every time.Duration) {
	defer close(s.stopped)
	t := time.NewTicker(every)
	defer t.Stop()
	for {
		select {
		case <-s.stop:
			return
		case <-t.C:
			s.mu.Lock()
			if err := s.flushLocked(); err != nil {
				logger.Warn("audit spool: flush: %v", err)
			}
			s.mu.Unlock()
		}
	}
}

// Read returns the records after seq after, at most limit (1 to
// MaxReadLimit), as their spooled lines, waiting up to wait (at most
// MaxReadWait) for one when there is none, and the last seq the spool
// holds. It flushes and fsyncs what was appended first.
func (s *Spool) Read(after uint64, limit int, wait time.Duration, stop <-chan struct{}) ([][]byte, uint64, error) {
	if limit <= 0 || limit > MaxReadLimit {
		limit = MaxReadLimit
	}
	wait = min(wait, MaxReadWait)
	s.mu.Lock()
	if s.last <= after && wait > 0 && !s.closed {
		ch := s.notify
		s.mu.Unlock()
		t := time.NewTimer(wait)
		select {
		case <-ch:
		case <-t.C:
		case <-stop:
		case <-s.stop:
		}
		t.Stop()
		s.mu.Lock()
	}
	if err := s.flushLocked(); err != nil {
		s.mu.Unlock()
		return nil, 0, err
	}
	last := s.last
	segs := make([]segment, len(s.segs))
	for i, seg := range s.segs {
		segs[i] = *seg
	}
	s.mu.Unlock()

	out := [][]byte{}
	for i, seg := range segs {
		if i+1 < len(segs) && segs[i+1].first <= after+1 {
			continue
		}
		lines, err := readLines(seg.path, seg.size, after, last, limit-len(out))
		if err != nil {
			if os.IsNotExist(err) {
				continue // acknowledged meanwhile
			}
			return nil, 0, err
		}
		out = append(out, lines...)
		if len(out) >= limit {
			break
		}
	}
	return out, last, nil
}

// readLines reads up to size bytes of a segment and returns its whole
// lines with after < seq <= last, at most limit.
func readLines(path string, size int64, after, last uint64, limit int) ([][]byte, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	data, err := io.ReadAll(io.LimitReader(f, size))
	if err != nil {
		return nil, err
	}
	var out [][]byte
	for len(data) > 0 && len(out) < limit {
		i := bytes.IndexByte(data, '\n')
		if i < 0 {
			break
		}
		line := data[:i]
		data = data[i+1:]
		seq, ok := lineSeq(line)
		if !ok || seq <= after {
			continue
		}
		if seq > last {
			break
		}
		out = append(out, append([]byte(nil), line...))
	}
	return out, nil
}

// Ack deletes every closed segment whose records are all at or below seq.
// The open segment stays, so seq continues after a restart.
func (s *Spool) Ack(seq uint64) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	keep := s.segs[:0]
	var firstErr error
	for i, seg := range s.segs {
		closedAndAcked := i+1 < len(s.segs) && s.segs[i+1].first-1 <= seq
		if !closedAndAcked {
			keep = append(keep, seg)
			continue
		}
		if err := os.Remove(seg.path); err != nil && !os.IsNotExist(err) {
			if firstErr == nil {
				firstErr = err
			}
			keep = append(keep, seg)
		}
	}
	s.segs = keep
	return firstErr
}

// Last is the last seq the spool holds.
func (s *Spool) Last() uint64 {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.last
}

// Close flushes and closes the spool.
func (s *Spool) Close() error {
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return nil
	}
	s.closed = true
	close(s.stop)
	err := s.closeFileLocked()
	s.mu.Unlock()
	<-s.stopped
	return err
}
