package audit

// spool.go: the engine's records on disk until masond takes them. Records
// are appended to segment files seg-<first seq, 16 digits>.jsonl, one JSON
// record per line; a segment closes at SegmentBytes. spool.id, made once,
// prefixes every record id, so ids are unique in the cluster and stable
// across restarts, and seq continues after a restart from the last
// segment's last line (a torn last line is dropped); an empty or malformed
// spool.id is replaced by a new one. Writes are flushed and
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
	"runtime"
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
	// hint is where the last Read stopped: the byte offset after the line
	// of seq hint.seq in hint.path. A Read after that seq starts there.
	hint readHint
	// readBytes counts the segment bytes Read has read, for tests.
	readBytes int64
}

type readHint struct {
	path string
	seq  uint64
	off  int64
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

// readOrMakeID is the spool's id from path, made when there is none. An
// empty or malformed spool.id (one a power loss left half-written, say) is
// replaced by a new id, and the replacement logged, rather than keeping
// the engine from starting: the records already spooled keep the ids they
// were written with, and the pump reads a new spool from its start. The
// new id is fsynced, then renamed into place and the directory fsynced,
// so a crash leaves either no spool.id or a whole one.
func readOrMakeID(path string) (string, error) {
	data, err := os.ReadFile(path)
	if err == nil {
		id := strings.TrimSpace(string(data))
		if len(id) == 16 {
			if _, err := hex.DecodeString(id); err == nil {
				return id, nil
			}
		}
	} else if !os.IsNotExist(err) {
		return "", err
	}
	var b [8]byte
	if _, err := rand.Read(b[:]); err != nil {
		return "", err
	}
	id := hex.EncodeToString(b[:])
	if err := writeSynced(path, []byte(id+"\n")); err != nil {
		return "", err
	}
	if data != nil {
		logger.Warn("audit spool: %s was not a spool id (%d bytes); the spool's id is now %s", path, len(data), id)
	}
	return id, nil
}

// writeSynced writes data to path through path.tmp: the file is fsynced
// before the rename and its directory after it (syncDirOf).
func writeSynced(path string, data []byte) error {
	tmp := path + ".tmp"
	f, err := os.OpenFile(tmp, os.O_WRONLY|os.O_CREATE|os.O_TRUNC, 0o600)
	if err != nil {
		return err
	}
	_, err = f.Write(data)
	if serr := f.Sync(); err == nil {
		err = serr
	}
	if cerr := f.Close(); err == nil {
		err = cerr
	}
	if err != nil {
		_ = os.Remove(tmp)
		return err
	}
	if err := os.Rename(tmp, path); err != nil {
		return err
	}
	syncDirOf(filepath.Dir(path))
	return nil
}

// load lists the segments and finds the last seq, dropping a torn last
// line of the newest segment. A segment with no whole line is removed, but
// its name still counts: seq first-1 was given out before it, so seq never
// goes back for the spool's id even when every earlier segment was
// acknowledged and removed.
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
	var floor uint64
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
			if seg.first > 0 {
				floor = max(floor, seg.first-1)
			}
			s.segs = s.segs[:len(s.segs)-1]
			continue
		}
		seg.count = count
		s.last = last
		break
	}
	s.last = max(s.last, floor)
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

var seqPrefix = []byte(`{"seq":`)

// lineSeqFast is a spooled line's seq read from its leading {"seq":N, as
// Append writes it, without parsing the rest; any other line is parsed.
func lineSeqFast(line []byte) (uint64, bool) {
	if rest, ok := bytes.CutPrefix(line, seqPrefix); ok {
		n := 0
		for n < len(rest) && rest[n] >= '0' && rest[n] <= '9' {
			n++
		}
		if n > 0 && n < len(rest) && (rest[n] == ',' || rest[n] == '}') {
			if seq, err := strconv.ParseUint(string(rest[:n]), 10, 64); err == nil && seq > 0 {
				return seq, true
			}
		}
	}
	return lineSeq(line)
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
	// The new name is made durable before Ack can remove the segments
	// before it, so a restart always finds a segment naming the last seq.
	s.syncDir()
	s.file, s.w = f, bufio.NewWriter(f)
	s.segs = append(s.segs, &segment{first: first, path: path})
	return nil
}

// syncDir fsyncs the spool's directory (syncDirOf).
func (s *Spool) syncDir() { syncDirOf(s.dir) }

// syncDirOf fsyncs dir (not on Windows, where a directory cannot be
// synced); a failure is logged, not fatal.
func syncDirOf(dir string) {
	if runtime.GOOS == "windows" {
		return
	}
	d, err := os.Open(dir)
	if err == nil {
		err = d.Sync()
		_ = d.Close()
	}
	if err != nil {
		logger.Warn("audit spool: sync %s: %v", dir, err)
	}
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
	hint := s.hint
	s.mu.Unlock()

	out := [][]byte{}
	var next readHint
	var read int64
	for i, seg := range segs {
		if i+1 < len(segs) && segs[i+1].first <= after+1 {
			continue
		}
		// Every line before the hint is at or below after: start there.
		var start int64
		if hint.path == seg.path && hint.seq <= after && hint.off <= seg.size {
			start = hint.off
		}
		r, err := readLines(seg.path, start, seg.size, after, last, limit-len(out))
		read += r.read
		if err != nil {
			if os.IsNotExist(err) {
				continue // acknowledged meanwhile
			}
			return nil, 0, err
		}
		out = append(out, r.lines...)
		if r.seq > 0 {
			next = readHint{path: seg.path, seq: r.seq, off: r.off}
		}
		if len(out) >= limit {
			break
		}
	}
	s.mu.Lock()
	if next.path != "" {
		s.hint = next
	}
	s.readBytes += read
	s.mu.Unlock()
	return out, last, nil
}

type segmentRead struct {
	lines [][]byte
	// off is the byte offset after the last line taken or skipped, seq
	// that line's seq (0 when none); read is the bytes read.
	off  int64
	seq  uint64
	read int64
}

// readLines reads a segment from byte start up to size and returns its
// whole lines with after < seq <= last, at most limit. Only a line it
// returns is parsed whole; the others are skipped by their leading seq.
func readLines(path string, start, size int64, after, last uint64, limit int) (res segmentRead, err error) {
	res.off = start
	f, err := os.Open(path)
	if err != nil {
		return res, err
	}
	defer f.Close()
	cr := &countingReader{r: io.NewSectionReader(f, start, size-start)}
	br := bufio.NewReaderSize(cr, 64<<10)
	defer func() { res.read = cr.n }()
	for len(res.lines) < limit {
		line, err := br.ReadSlice('\n')
		if err == bufio.ErrBufferFull {
			// A line longer than the buffer: gather it whole, copying the
			// part read before the buffer is reused.
			head := append([]byte(nil), line...)
			rest, rerr := br.ReadBytes('\n')
			line, err = append(head, rest...), rerr
		}
		if err != nil {
			if err == io.EOF {
				break // a torn tail is not read
			}
			return res, err
		}
		body := line[:len(line)-1]
		seq, ok := lineSeqFast(body)
		if ok && seq > last {
			break
		}
		res.off += int64(len(line))
		if !ok {
			continue
		}
		res.seq = seq
		if seq <= after || !json.Valid(body) {
			continue
		}
		res.lines = append(res.lines, append([]byte(nil), body...))
	}
	return res, nil
}

type countingReader struct {
	r io.Reader
	n int64
}

func (c *countingReader) Read(p []byte) (int, error) {
	n, err := c.r.Read(p)
	c.n += int64(n)
	return n, err
}

// Ack deletes every closed segment whose records are all at or below seq.
// The open segment stays, so seq continues after a restart; what was
// appended to it is flushed first, so it holds a whole line before the
// segments before it go.
func (s *Spool) Ack(seq uint64) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.flushLocked(); err != nil {
		return err
	}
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
