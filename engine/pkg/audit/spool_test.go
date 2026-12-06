package audit

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/logger"
)

// openTest opens a spool in a fresh directory and closes it at the end of
// the test.
func openTest(t *testing.T) (*Spool, string) {
	t.Helper()
	dir := filepath.Join(t.TempDir(), "audit")
	s, err := OpenSpool(dir)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = s.Close() })
	return s, dir
}

// appendN appends n records named name-1 … name-n.
func appendN(t *testing.T, s *Spool, name string, n int) []Record {
	t.Helper()
	out := make([]Record, 0, n)
	for i := 1; i <= n; i++ {
		rec := Record{Kind: KindStep, Name: name + "-" + string(rune('0'+i%10)), Result: ResultOK, ArgsRedacted: map[string]any{}}
		if err := s.Append(&rec); err != nil {
			t.Fatal(err)
		}
		out = append(out, rec)
	}
	return out
}

// readAll reads every record after after.
func readAll(t *testing.T, s *Spool, after uint64) ([]Record, uint64) {
	t.Helper()
	lines, last, err := s.Read(after, 0, 0, nil)
	if err != nil {
		t.Fatal(err)
	}
	return decode(t, lines), last
}

func decode(t *testing.T, lines [][]byte) []Record {
	t.Helper()
	out := make([]Record, 0, len(lines))
	for _, l := range lines {
		var rec Record
		if err := json.Unmarshal(l, &rec); err != nil {
			t.Fatalf("line %q: %v", l, err)
		}
		out = append(out, rec)
	}
	return out
}

func seqs(recs []Record) []uint64 {
	out := make([]uint64, len(recs))
	for i, r := range recs {
		out[i] = r.Seq
	}
	return out
}

func equalSeqs(a []uint64, b ...uint64) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i] != b[i] {
			return false
		}
	}
	return true
}

// segFiles lists the spool's segment files, oldest first, without the
// files whose names only look like one.
func segFiles(t *testing.T, dir string) []string {
	t.Helper()
	m, err := filepath.Glob(filepath.Join(dir, "seg-*.jsonl"))
	if err != nil {
		t.Fatal(err)
	}
	out := []string{}
	for _, path := range m {
		if _, ok := segmentFirst(filepath.Base(path)); ok {
			out = append(out, filepath.Base(path))
		}
	}
	return out
}

// lineLen is the length of rec's spooled line.
func lineLen(t *testing.T, s *Spool, seq uint64) int64 {
	t.Helper()
	lines, _, err := s.Read(seq-1, 1, 0, nil)
	if err != nil || len(lines) != 1 {
		t.Fatalf("read %d: %v %d", seq, err, len(lines))
	}
	return int64(len(lines[0]) + 1)
}

func TestSpoolAppendAndReadInOrder(t *testing.T) {
	s, _ := openTest(t)
	appended := appendN(t, s, "tap", 5)
	idPattern := regexp.MustCompile(`^[0-9a-f]{16}:[0-9]+$`)
	for i, rec := range appended {
		if rec.Seq != uint64(i+1) {
			t.Errorf("record %d seq %d", i, rec.Seq)
		}
		if !idPattern.MatchString(rec.ID) || rec.ID != s.ID()+":"+string(rune('1'+i)) {
			t.Errorf("record %d id %q", i, rec.ID)
		}
	}
	recs, last := readAll(t, s, 0)
	if last != 5 || !equalSeqs(seqs(recs), 1, 2, 3, 4, 5) {
		t.Fatalf("read %v last %d", seqs(recs), last)
	}
	if recs[2].Name != "tap-3" || recs[2].ID != appended[2].ID {
		t.Errorf("record 3 = %+v", recs[2])
	}
	if s.Last() != 5 {
		t.Errorf("Last = %d", s.Last())
	}
	if s.Dir() == "" {
		t.Error("Dir is empty")
	}
}

func TestSpoolReadAfterAndLimit(t *testing.T) {
	s, _ := openTest(t)
	s.SegmentBytes = 1 // one record per segment, so reads cross segments
	appendN(t, s, "step", 6)
	lines, last, err := s.Read(2, 2, 0, nil)
	if err != nil {
		t.Fatal(err)
	}
	if got := seqs(decode(t, lines)); last != 6 || !equalSeqs(got, 3, 4) {
		t.Fatalf("Read(2, 2) = %v last %d", got, last)
	}
	recs, _ := readAll(t, s, 4)
	if !equalSeqs(seqs(recs), 5, 6) {
		t.Errorf("Read(4) = %v", seqs(recs))
	}
	recs, _ = readAll(t, s, 6)
	if len(recs) != 0 {
		t.Errorf("Read(6) = %v", seqs(recs))
	}
	lines, _, err = s.Read(0, MaxReadLimit+5, 0, nil)
	if err != nil || len(lines) != 6 {
		t.Errorf("Read over the limit = %d lines, %v", len(lines), err)
	}
}

// TestSpoolReadStartsWhereTheLastStopped: a Read after the seq the last
// Read ended at reads only what was appended since (1.harness-review.8).
func TestSpoolReadStartsWhereTheLastStopped(t *testing.T) {
	s, dir := openTest(t)
	seg := filepath.Join(dir, segmentName(1))
	appendN(t, s, "a", 3)
	if recs, _ := readAll(t, s, 0); !equalSeqs(seqs(recs), 1, 2, 3) {
		t.Fatalf("first read %v", seqs(recs))
	}
	st, err := os.Stat(seg)
	if err != nil {
		t.Fatal(err)
	}
	before, base := st.Size(), s.readBytes
	appendN(t, s, "b", 2)
	if recs, _ := readAll(t, s, 3); !equalSeqs(seqs(recs), 4, 5) {
		t.Fatalf("read after 3: %v", seqs(recs))
	}
	if st, err = os.Stat(seg); err != nil {
		t.Fatal(err)
	}
	if got, want := s.readBytes-base, st.Size()-before; got != want {
		t.Errorf("read %d bytes after the hint, want the %d appended", got, want)
	}
	// An earlier mark reads from the segment's start.
	if recs, _ := readAll(t, s, 0); !equalSeqs(seqs(recs), 1, 2, 3, 4, 5) {
		t.Errorf("read after 0: %v", seqs(recs))
	}
	// A limit stops mid-segment, and the next read goes on from there.
	lines, _, err := s.Read(1, 2, 0, nil)
	if err != nil || !equalSeqs(seqs(decode(t, lines)), 2, 3) {
		t.Fatalf("Read(1, 2) = %v %v", seqs(decode(t, lines)), err)
	}
	if recs, _ := readAll(t, s, 3); !equalSeqs(seqs(recs), 4, 5) {
		t.Errorf("read after 3 again: %v", seqs(recs))
	}
	// A line longer than the read buffer comes back whole.
	big := Record{Kind: KindStep, Name: "big", Result: ResultOK, ArgsRedacted: map[string]any{"text": strings.Repeat("x", 100<<10)}}
	if err := s.Append(&big); err != nil {
		t.Fatal(err)
	}
	recs, _ := readAll(t, s, 5)
	if len(recs) != 1 || recs[0].Seq != 6 || recs[0].ArgsRedacted["text"] != strings.Repeat("x", 100<<10) {
		t.Errorf("big record read back wrong: %d records", len(recs))
	}
}

func TestSpoolReadSkipsLinesThatAreNotRecords(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "audit")
	s, err := OpenSpool(dir)
	if err != nil {
		t.Fatal(err)
	}
	s.SegmentBytes = 1
	appendN(t, s, "a", 3)
	if err := s.Close(); err != nil {
		t.Fatal(err)
	}
	// A line without the leading seq is parsed whole; one with it that is
	// not JSON is skipped.
	if err := os.WriteFile(filepath.Join(dir, segmentName(1)), []byte(`{"id":"a","seq":1}`+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, segmentName(2)), []byte(`{"seq":2,"bad"}`+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	s2, err := OpenSpool(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer s2.Close()
	if recs, _ := readAll(t, s2, 0); !equalSeqs(seqs(recs), 1, 3) {
		t.Errorf("read %v", seqs(recs))
	}
}

func TestSpoolReadWait(t *testing.T) {
	t.Run("returns early on a new record", func(t *testing.T) {
		s, _ := openTest(t)
		appendN(t, s, "a", 1)
		done := make(chan []Record)
		start := time.Now()
		go func() {
			lines, _, err := s.Read(1, 10, 10*time.Second, nil)
			if err != nil {
				t.Error(err)
			}
			done <- decode(t, lines)
		}()
		time.Sleep(50 * time.Millisecond)
		appendN(t, s, "b", 1)
		select {
		case recs := <-done:
			if !equalSeqs(seqs(recs), 2) {
				t.Errorf("read %v", seqs(recs))
			}
			if time.Since(start) > 5*time.Second {
				t.Errorf("waited %v", time.Since(start))
			}
		case <-time.After(5 * time.Second):
			t.Fatal("Read did not return on a new record")
		}
	})
	t.Run("times out with none", func(t *testing.T) {
		s, _ := openTest(t)
		start := time.Now()
		lines, last, err := s.Read(0, 10, 60*time.Millisecond, nil)
		if err != nil || len(lines) != 0 || last != 0 {
			t.Fatalf("Read = %d lines last %d, %v", len(lines), last, err)
		}
		if waited := time.Since(start); waited < 50*time.Millisecond {
			t.Errorf("returned after %v", waited)
		}
	})
	t.Run("stop channel ends it", func(t *testing.T) {
		s, _ := openTest(t)
		stop := make(chan struct{})
		time.AfterFunc(30*time.Millisecond, func() { close(stop) })
		start := time.Now()
		lines, _, err := s.Read(0, 10, 20*time.Second, stop)
		if err != nil || len(lines) != 0 {
			t.Fatalf("Read = %d lines, %v", len(lines), err)
		}
		if waited := time.Since(start); waited > 5*time.Second {
			t.Errorf("waited %v", waited)
		}
	})
	t.Run("closing the spool ends it", func(t *testing.T) {
		s, _ := openTest(t)
		time.AfterFunc(30*time.Millisecond, func() { _ = s.Close() })
		start := time.Now()
		lines, _, err := s.Read(0, 10, 20*time.Second, nil)
		if err != nil || len(lines) != 0 {
			t.Fatalf("Read = %d lines, %v", len(lines), err)
		}
		if waited := time.Since(start); waited > 5*time.Second {
			t.Errorf("waited %v", waited)
		}
	})
	t.Run("a wait over the bound is cut to it", func(t *testing.T) {
		s, _ := openTest(t)
		appendN(t, s, "a", 1)
		// A record newer than after is there, so no wait happens at all.
		lines, _, err := s.Read(0, 10, time.Hour, nil)
		if err != nil || len(lines) != 1 {
			t.Fatalf("Read = %d lines, %v", len(lines), err)
		}
	})
}

func TestSpoolAck(t *testing.T) {
	t.Run("deletes only whole closed segments at or below seq", func(t *testing.T) {
		s, dir := openTest(t)
		appendN(t, s, "a", 1)
		l := lineLen(t, s, 1)
		s.SegmentBytes = l + l/2 // two records per segment
		appendN(t, s, "b", 4)
		if got := segFiles(t, dir); len(got) != 3 {
			t.Fatalf("segments %v", got)
		}
		if err := s.Ack(3); err != nil {
			t.Fatal(err)
		}
		if got := segFiles(t, dir); len(got) != 2 || got[0] != segmentName(3) || got[1] != segmentName(5) {
			t.Fatalf("after Ack(3): %v", got)
		}
		recs, _ := readAll(t, s, 0)
		if !equalSeqs(seqs(recs), 3, 4, 5) {
			t.Errorf("after Ack(3) read %v", seqs(recs))
		}
		if err := s.Ack(100); err != nil {
			t.Fatal(err)
		}
		if got := segFiles(t, dir); len(got) != 1 || got[0] != segmentName(5) {
			t.Fatalf("after Ack(100) the open segment must stay: %v", got)
		}
		recs, last := readAll(t, s, 0)
		if last != 5 || !equalSeqs(seqs(recs), 5) {
			t.Errorf("after Ack(100) read %v last %d", seqs(recs), last)
		}
		appendN(t, s, "c", 1)
		if s.Last() != 6 {
			t.Errorf("Last after ack and append = %d", s.Last())
		}
	})
	t.Run("keeps the open segment", func(t *testing.T) {
		s, dir := openTest(t)
		appendN(t, s, "a", 3)
		if err := s.Ack(3); err != nil {
			t.Fatal(err)
		}
		if got := segFiles(t, dir); len(got) != 1 {
			t.Fatalf("segments %v", got)
		}
	})
	t.Run("a segment that cannot be removed is kept and reported", func(t *testing.T) {
		s, dir := openTest(t)
		s.SegmentBytes = 1
		appendN(t, s, "a", 2)
		// A non-empty directory in place of the closed segment cannot be removed.
		first := filepath.Join(dir, segmentName(1))
		if err := os.Remove(first); err != nil {
			t.Fatal(err)
		}
		if err := os.MkdirAll(filepath.Join(first, "keep"), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := s.Ack(2); err == nil {
			t.Fatal("Ack hid the error")
		}
		if got := segFiles(t, dir); len(got) != 2 {
			t.Errorf("segments %v", got)
		}
		if err := os.RemoveAll(first); err != nil {
			t.Fatal(err)
		}
		// A segment already gone is no error.
		if err := s.Ack(2); err != nil {
			t.Errorf("Ack of a missing segment: %v", err)
		}
	})
}

// TestSpoolSeqNeverGoesBack: an acknowledged spool restarted with its
// open segment empty (the engine killed before the flush) continues after
// that segment's first seq, under the same id (1.harness-review.1).
func TestSpoolSeqNeverGoesBack(t *testing.T) {
	t.Run("Ack flushes the open segment before removing the ones before it", func(t *testing.T) {
		dir := filepath.Join(t.TempDir(), "audit")
		s, err := openSpool(dir, time.Hour)
		if err != nil {
			t.Fatal(err)
		}
		defer s.Close()
		s.SegmentBytes = 1
		appendN(t, s, "a", 1)
		readAll(t, s, 0)
		appendN(t, s, "b", 1) // opens seg-2, the record still buffered
		if err := s.Ack(1); err != nil {
			t.Fatal(err)
		}
		if got := segFiles(t, dir); len(got) != 1 || got[0] != segmentName(2) {
			t.Fatalf("segments %v", got)
		}
		last, count, _, err := scanSegment(filepath.Join(dir, segmentName(2)))
		if err != nil || last != 2 || count != 1 {
			t.Errorf("seg-2 on disk after Ack: last %d count %d err %v", last, count, err)
		}
	})
	for name, content := range map[string]string{"empty": "", "torn": `{"seq":5,"na`} {
		t.Run("an only segment that is "+name+" keeps its seq", func(t *testing.T) {
			dir := filepath.Join(t.TempDir(), "audit")
			s, err := OpenSpool(dir)
			if err != nil {
				t.Fatal(err)
			}
			id := s.ID()
			if err := s.Close(); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(dir, segmentName(5)), []byte(content), 0o600); err != nil {
				t.Fatal(err)
			}
			s2, err := OpenSpool(dir)
			if err != nil {
				t.Fatal(err)
			}
			defer s2.Close()
			if s2.Last() != 4 {
				t.Errorf("Last = %d, want 4", s2.Last())
			}
			if recs := appendN(t, s2, "b", 1); recs[0].Seq != 5 || recs[0].ID != id+":5" {
				t.Errorf("record after restart = %d %q", recs[0].Seq, recs[0].ID)
			}
		})
	}
}

func TestSpoolReopen(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "audit")
	s, err := OpenSpool(dir)
	if err != nil {
		t.Fatal(err)
	}
	id := s.ID()
	appendN(t, s, "a", 3)
	if err := s.Close(); err != nil {
		t.Fatal(err)
	}
	if err := s.Close(); err != nil {
		t.Errorf("second Close: %v", err)
	}
	rec := Record{Name: "after"}
	if err := s.Append(&rec); err == nil {
		t.Error("Append after Close did not fail")
	}
	// A closed spool still reads what it holds.
	if recs, _ := readAll(t, s, 0); len(recs) != 3 {
		t.Errorf("read after Close: %v", seqs(recs))
	}

	s2, err := OpenSpool(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer s2.Close()
	if s2.ID() != id {
		t.Errorf("id %q after reopen, want %q", s2.ID(), id)
	}
	if s2.Last() != 3 {
		t.Errorf("Last after reopen = %d", s2.Last())
	}
	recs := appendN(t, s2, "b", 1)
	if recs[0].Seq != 4 || recs[0].ID != id+":4" {
		t.Errorf("record after reopen = %d %q", recs[0].Seq, recs[0].ID)
	}
	all, _ := readAll(t, s2, 0)
	if !equalSeqs(seqs(all), 1, 2, 3, 4) {
		t.Errorf("read after reopen %v", seqs(all))
	}
	if got := segFiles(t, dir); len(got) != 1 {
		t.Errorf("reopen must append to the open segment: %v", got)
	}
}

func TestSpoolReopenWithClosedSegments(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "audit")
	s, err := OpenSpool(dir)
	if err != nil {
		t.Fatal(err)
	}
	s.SegmentBytes = 1
	appendN(t, s, "a", 3)
	if err := s.Close(); err != nil {
		t.Fatal(err)
	}
	// Files that are not segments are left alone.
	for _, name := range []string{"notes.txt", "seg-abc.jsonl"} {
		if err := os.WriteFile(filepath.Join(dir, name), []byte("x"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	s2, err := OpenSpool(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer s2.Close()
	s2.SegmentBytes = 1
	if s2.Last() != 3 {
		t.Fatalf("Last = %d", s2.Last())
	}
	recs := appendN(t, s2, "b", 1)
	if recs[0].Seq != 4 {
		t.Errorf("seq %d", recs[0].Seq)
	}
	if got := segFiles(t, dir); len(got) != 4 {
		t.Errorf("segments %v", got)
	}
	if err := s2.Ack(2); err != nil {
		t.Fatal(err)
	}
	all, _ := readAll(t, s2, 0)
	if !equalSeqs(seqs(all), 3, 4) {
		t.Errorf("read %v", seqs(all))
	}
}

func TestSpoolTornLines(t *testing.T) {
	t.Run("a torn last line is dropped on reopen", func(t *testing.T) {
		dir := filepath.Join(t.TempDir(), "audit")
		s, err := OpenSpool(dir)
		if err != nil {
			t.Fatal(err)
		}
		appendN(t, s, "a", 3)
		if err := s.Close(); err != nil {
			t.Fatal(err)
		}
		seg := filepath.Join(dir, segmentName(1))
		before, err := os.ReadFile(seg)
		if err != nil {
			t.Fatal(err)
		}
		f, err := os.OpenFile(seg, os.O_WRONLY|os.O_APPEND, 0o600)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := f.WriteString(`{"seq":4,"id":"to`); err != nil {
			t.Fatal(err)
		}
		f.Close()

		s2, err := OpenSpool(dir)
		if err != nil {
			t.Fatal(err)
		}
		defer s2.Close()
		if s2.Last() != 3 {
			t.Fatalf("Last = %d", s2.Last())
		}
		after, _ := os.ReadFile(seg)
		if string(after) != string(before) {
			t.Errorf("the torn line was not cut off")
		}
		recs := appendN(t, s2, "b", 1)
		if recs[0].Seq != 4 {
			t.Errorf("seq %d", recs[0].Seq)
		}
		all, _ := readAll(t, s2, 0)
		if !equalSeqs(seqs(all), 1, 2, 3, 4) {
			t.Errorf("read %v", seqs(all))
		}
	})
	t.Run("a segment torn on its first line is removed", func(t *testing.T) {
		dir := filepath.Join(t.TempDir(), "audit")
		s, err := OpenSpool(dir)
		if err != nil {
			t.Fatal(err)
		}
		appendN(t, s, "a", 3)
		if err := s.Close(); err != nil {
			t.Fatal(err)
		}
		torn := filepath.Join(dir, segmentName(4))
		if err := os.WriteFile(torn, []byte(`{"seq":4,"na`), 0o600); err != nil {
			t.Fatal(err)
		}
		s2, err := OpenSpool(dir)
		if err != nil {
			t.Fatal(err)
		}
		defer s2.Close()
		if s2.Last() != 3 {
			t.Fatalf("Last = %d", s2.Last())
		}
		if _, err := os.Stat(torn); !os.IsNotExist(err) {
			t.Errorf("torn segment still there: %v", err)
		}
		recs := appendN(t, s2, "b", 1)
		if recs[0].Seq != 4 {
			t.Errorf("seq %d", recs[0].Seq)
		}
	})
	t.Run("a spool of only a torn segment starts at one", func(t *testing.T) {
		dir := filepath.Join(t.TempDir(), "audit")
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, segmentName(1)), []byte("garbage\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		s, err := OpenSpool(dir)
		if err != nil {
			t.Fatal(err)
		}
		defer s.Close()
		if s.Last() != 0 {
			t.Errorf("Last = %d", s.Last())
		}
		if recs := appendN(t, s, "a", 1); recs[0].Seq != 1 {
			t.Errorf("seq %d", recs[0].Seq)
		}
	})
}

func TestSpoolID(t *testing.T) {
	t.Run("stable across reopen", func(t *testing.T) {
		dir := filepath.Join(t.TempDir(), "audit")
		s, err := OpenSpool(dir)
		if err != nil {
			t.Fatal(err)
		}
		id := s.ID()
		s.Close()
		if !regexp.MustCompile(`^[0-9a-f]{16}$`).MatchString(id) {
			t.Fatalf("id %q", id)
		}
		data, err := os.ReadFile(filepath.Join(dir, idFile))
		if err != nil || strings.TrimSpace(string(data)) != id {
			t.Fatalf("spool.id = %q, %v", data, err)
		}
		s2, err := OpenSpool(dir)
		if err != nil {
			t.Fatal(err)
		}
		defer s2.Close()
		if s2.ID() != id {
			t.Errorf("id %q after reopen, want %q", s2.ID(), id)
		}
	})
	for _, bad := range []string{"not-a-spool-id\n", "zzzzzzzzzzzzzzzz\n", ""} {
		t.Run("a bad spool.id is replaced: "+strings.TrimSpace(bad), func(t *testing.T) {
			dir := t.TempDir()
			s, err := OpenSpool(dir)
			if err != nil {
				t.Fatal(err)
			}
			old := s.ID()
			for i := 0; i < 3; i++ {
				if err := s.Append(&Record{Kind: KindStep, Name: "tapOn"}); err != nil {
					t.Fatal(err)
				}
			}
			s.Close()
			if err := os.WriteFile(filepath.Join(dir, idFile), []byte(bad), 0o600); err != nil {
				t.Fatal(err)
			}
			s2, err := OpenSpool(dir)
			if err != nil {
				t.Fatalf("OpenSpool refused a bad spool.id: %v", err)
			}
			defer s2.Close()
			if !regexp.MustCompile(`^[0-9a-f]{16}$`).MatchString(s2.ID()) || s2.ID() == old {
				t.Fatalf("id %q (was %q)", s2.ID(), old)
			}
			if data, err := os.ReadFile(filepath.Join(dir, idFile)); err != nil || strings.TrimSpace(string(data)) != s2.ID() {
				t.Fatalf("spool.id = %q, %v", data, err)
			}
			if _, err := os.Stat(filepath.Join(dir, idFile+".tmp")); !os.IsNotExist(err) {
				t.Fatalf("spool.id.tmp left: %v", err)
			}
			// The records spooled before keep their ids, and seq goes on.
			if err := s2.Append(&Record{Kind: KindStep, Name: "back"}); err != nil {
				t.Fatal(err)
			}
			recs, last := readAll(t, s2, 0)
			if len(recs) != 4 || last != 4 || recs[0].ID != old+":1" || recs[3].ID != s2.ID()+":4" {
				t.Fatalf("records %+v, last %d", recs, last)
			}
		})
	}
	t.Run("an unreadable spool.id is an error", func(t *testing.T) {
		dir := t.TempDir()
		if err := os.MkdirAll(filepath.Join(dir, idFile), 0o700); err != nil {
			t.Fatal(err)
		}
		if s, err := OpenSpool(dir); err == nil {
			s.Close()
			t.Fatal("OpenSpool accepted a directory as spool.id")
		}
	})
	t.Run("a directory that is a file is an error", func(t *testing.T) {
		path := filepath.Join(t.TempDir(), "file")
		if err := os.WriteFile(path, nil, 0o600); err != nil {
			t.Fatal(err)
		}
		if s, err := OpenSpool(path); err == nil {
			s.Close()
			t.Fatal("OpenSpool accepted a file as its directory")
		}
	})
}

func TestSpoolBound(t *testing.T) {
	logPath := filepath.Join(t.TempDir(), "engine.log")
	if err := logger.Init(logPath); err != nil {
		t.Fatal(err)
	}
	defer logger.Close()

	s, dir := openTest(t)
	// Long records keep the few bytes spoolDropped adds small beside them.
	pad := strings.Repeat("p", 900)
	add := func() Record {
		rec := Record{Kind: KindStep, Name: "big", ArgsRedacted: map[string]any{"pad": pad}}
		if err := s.Append(&rec); err != nil {
			t.Fatal(err)
		}
		return rec
	}
	add()
	l := lineLen(t, s, 1)
	s.SegmentBytes = l + 3*l/4 // two records per segment
	s.MaxBytes = 3*l + l/2

	add() // segment 1: records 1 and 2
	add() // segment 3: record 3, total 3 lines
	if got := segFiles(t, dir); len(got) != 2 {
		t.Fatalf("segments %v", got)
	}
	r4 := add() // segment 3 holds 3 and 4; 4 lines are past the bound
	if r4.SpoolDropped != 0 {
		t.Errorf("record 4 spoolDropped %d", r4.SpoolDropped)
	}
	if got := segFiles(t, dir); len(got) != 1 || got[0] != segmentName(3) {
		t.Fatalf("after the bound: %v", got)
	}
	r5 := add()
	if r5.SpoolDropped != 2 {
		t.Errorf("record 5 spoolDropped %d, want 2", r5.SpoolDropped)
	}
	r6 := add()
	if r6.SpoolDropped != 0 {
		t.Errorf("record 6 spoolDropped %d, want 0", r6.SpoolDropped)
	}
	recs, _ := readAll(t, s, 0)
	if !equalSeqs(seqs(recs), 5, 6) || recs[0].SpoolDropped != 2 || recs[1].SpoolDropped != 0 {
		t.Errorf("read %v", seqs(recs))
	}
	data, err := os.ReadFile(logPath)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(data), "audit spool full: dropped 2 records") {
		t.Errorf("log %q", data)
	}
}

func TestSpoolPermissions(t *testing.T) {
	check := func(t *testing.T, dir string) {
		t.Helper()
		s, err := OpenSpool(dir)
		if err != nil {
			t.Fatal(err)
		}
		defer s.Close()
		appendN(t, s, "a", 1)
		if _, _, err := s.Read(0, 1, 0, nil); err != nil {
			t.Fatal(err)
		}
		st, err := os.Stat(dir)
		if err != nil {
			t.Fatal(err)
		}
		if st.Mode().Perm() != 0o700 {
			t.Errorf("dir mode %o", st.Mode().Perm())
		}
		for _, name := range append(segFiles(t, dir), idFile) {
			st, err := os.Stat(filepath.Join(dir, name))
			if err != nil {
				t.Fatal(err)
			}
			if st.Mode().Perm() != 0o600 {
				t.Errorf("%s mode %o", name, st.Mode().Perm())
			}
		}
	}
	t.Run("a new directory is 0700 and its files 0600", func(t *testing.T) {
		check(t, filepath.Join(t.TempDir(), "new", "audit"))
	})
	t.Run("a directory made 0755 becomes 0700", func(t *testing.T) {
		dir := filepath.Join(t.TempDir(), "audit")
		if err := os.Mkdir(dir, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.Chmod(dir, 0o755); err != nil {
			t.Fatal(err)
		}
		check(t, dir)
	})
}

func TestSpoolFlushLoop(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "audit")
	s, err := openSpool(dir, 10*time.Millisecond)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	appendN(t, s, "a", 1)
	seg := filepath.Join(dir, segmentName(1))
	deadline := time.Now().Add(5 * time.Second)
	for {
		st, err := os.Stat(seg)
		if err == nil && st.Size() > 0 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("the flush loop did not write the record without a Read")
		}
		time.Sleep(5 * time.Millisecond)
	}
	data, err := os.ReadFile(seg)
	if err != nil || !strings.HasSuffix(string(data), "\n") {
		t.Errorf("segment %q, %v", data, err)
	}
}

func TestSpoolSyncErrors(t *testing.T) {
	failSync := func(s *Spool) {
		s.mu.Lock()
		s.syncFile = func(*os.File) error { return errors.New("disk gone") }
		s.mu.Unlock()
	}
	t.Run("Read and Close report a sync error", func(t *testing.T) {
		s, err := openSpool(filepath.Join(t.TempDir(), "audit"), time.Hour)
		if err != nil {
			t.Fatal(err)
		}
		failSync(s)
		appendN(t, s, "a", 1)
		if _, _, err := s.Read(0, 1, 0, nil); err == nil {
			t.Error("Read hid a sync error")
		}
		appendN(t, s, "b", 1)
		if err := s.Close(); err == nil {
			t.Error("Close hid a sync error")
		}
	})
	t.Run("the flush loop logs a sync error", func(t *testing.T) {
		logPath := filepath.Join(t.TempDir(), "engine.log")
		if err := logger.Init(logPath); err != nil {
			t.Fatal(err)
		}
		defer logger.Close()
		s, err := openSpool(filepath.Join(t.TempDir(), "audit"), 5*time.Millisecond)
		if err != nil {
			t.Fatal(err)
		}
		defer s.Close()
		failSync(s)
		appendN(t, s, "a", 1)
		deadline := time.Now().Add(5 * time.Second)
		for {
			data, _ := os.ReadFile(logPath)
			if strings.Contains(string(data), "audit spool: flush: disk gone") {
				break
			}
			if time.Now().After(deadline) {
				t.Fatal("the flush loop did not log the sync error")
			}
			time.Sleep(5 * time.Millisecond)
		}
	})
}

// skipAsRoot skips a test that relies on file modes refusing access.
func skipAsRoot(t *testing.T) {
	t.Helper()
	if os.Geteuid() == 0 {
		t.Skip("root ignores file modes")
	}
}

func TestSpoolLoadErrors(t *testing.T) {
	t.Run("a last segment that cannot be read is an error", func(t *testing.T) {
		dir := filepath.Join(t.TempDir(), "audit")
		if err := os.MkdirAll(filepath.Join(dir, segmentName(9)), 0o700); err != nil {
			t.Fatal(err)
		}
		if s, err := OpenSpool(dir); err == nil {
			s.Close()
			t.Fatal("OpenSpool accepted an unreadable segment")
		}
	})
	t.Run("a closed segment that cannot be read counts no records", func(t *testing.T) {
		dir := filepath.Join(t.TempDir(), "audit")
		s, err := OpenSpool(dir)
		if err != nil {
			t.Fatal(err)
		}
		s.SegmentBytes = 1
		appendN(t, s, "a", 2)
		s.Close()
		first := filepath.Join(dir, segmentName(1))
		if err := os.Remove(first); err != nil {
			t.Fatal(err)
		}
		if err := os.MkdirAll(filepath.Join(first, "x"), 0o700); err != nil {
			t.Fatal(err)
		}
		s2, err := OpenSpool(dir)
		if err != nil {
			t.Fatal(err)
		}
		defer s2.Close()
		if s2.Last() != 2 {
			t.Errorf("Last = %d", s2.Last())
		}
	})
	t.Run("a torn segment that cannot be truncated is an error", func(t *testing.T) {
		skipAsRoot(t)
		dir := filepath.Join(t.TempDir(), "audit")
		s, err := OpenSpool(dir)
		if err != nil {
			t.Fatal(err)
		}
		appendN(t, s, "a", 1)
		s.Close()
		seg := filepath.Join(dir, segmentName(1))
		f, err := os.OpenFile(seg, os.O_WRONLY|os.O_APPEND, 0o600)
		if err != nil {
			t.Fatal(err)
		}
		f.WriteString(`{"seq":2`)
		f.Close()
		if err := os.Chmod(seg, 0o400); err != nil {
			t.Fatal(err)
		}
		if s, err := OpenSpool(dir); err == nil {
			s.Close()
			t.Fatal("OpenSpool hid a truncate error")
		}
	})
	t.Run("a spool.id that cannot be written is an error", func(t *testing.T) {
		dir := t.TempDir()
		if err := os.MkdirAll(filepath.Join(dir, idFile+".tmp", "x"), 0o700); err != nil {
			t.Fatal(err)
		}
		if s, err := OpenSpool(dir); err == nil {
			s.Close()
			t.Fatal("OpenSpool hid a write error")
		}
	})
}

func TestSpoolAppendErrors(t *testing.T) {
	t.Run("a record that cannot be encoded is an error and takes no seq", func(t *testing.T) {
		s, _ := openTest(t)
		rec := Record{ArgsRedacted: map[string]any{"c": make(chan int)}}
		if err := s.Append(&rec); err == nil {
			t.Fatal("Append encoded a channel")
		}
		if s.Last() != 0 {
			t.Errorf("Last = %d", s.Last())
		}
		if recs := appendN(t, s, "a", 1); recs[0].Seq != 1 {
			t.Errorf("seq %d", recs[0].Seq)
		}
	})
	t.Run("a segment that cannot be made is an error", func(t *testing.T) {
		skipAsRoot(t)
		s, dir := openTest(t)
		if err := os.Chmod(dir, 0o500); err != nil {
			t.Fatal(err)
		}
		defer os.Chmod(dir, 0o700)
		rec := Record{Name: "a"}
		if err := s.Append(&rec); err == nil {
			t.Fatal("Append hid an open error")
		}
	})
	t.Run("a segment that cannot be reopened is an error", func(t *testing.T) {
		skipAsRoot(t)
		dir := filepath.Join(t.TempDir(), "audit")
		s, err := OpenSpool(dir)
		if err != nil {
			t.Fatal(err)
		}
		appendN(t, s, "a", 1)
		s.Close()
		if err := os.Chmod(filepath.Join(dir, segmentName(1)), 0o400); err != nil {
			t.Fatal(err)
		}
		s2, err := OpenSpool(dir)
		if err != nil {
			t.Fatal(err)
		}
		defer s2.Close()
		rec := Record{Name: "b"}
		if err := s2.Append(&rec); err == nil {
			t.Fatal("Append hid a reopen error")
		}
	})
	t.Run("a sync error when a segment closes is an error", func(t *testing.T) {
		s, err := openSpool(filepath.Join(t.TempDir(), "audit"), time.Hour)
		if err != nil {
			t.Fatal(err)
		}
		defer s.Close()
		s.SegmentBytes = 1
		appendN(t, s, "a", 1)
		s.mu.Lock()
		s.syncFile = func(*os.File) error { return errors.New("disk gone") }
		s.mu.Unlock()
		rec := Record{Name: "b"}
		if err := s.Append(&rec); err == nil {
			t.Fatal("Append hid a sync error")
		}
	})
	t.Run("an oldest segment that cannot be dropped is kept and logged", func(t *testing.T) {
		logPath := filepath.Join(t.TempDir(), "engine.log")
		if err := logger.Init(logPath); err != nil {
			t.Fatal(err)
		}
		defer logger.Close()
		s, dir := openTest(t)
		s.SegmentBytes = 1
		appendN(t, s, "a", 1)
		first := filepath.Join(dir, segmentName(1))
		if err := os.Remove(first); err != nil {
			t.Fatal(err)
		}
		if err := os.MkdirAll(filepath.Join(first, "x"), 0o700); err != nil {
			t.Fatal(err)
		}
		s.MaxBytes = 1
		recs := appendN(t, s, "b", 2)
		if recs[1].SpoolDropped != 0 {
			t.Errorf("spoolDropped %d for a segment that stayed", recs[1].SpoolDropped)
		}
		data, _ := os.ReadFile(logPath)
		if !strings.Contains(string(data), "audit spool: drop") {
			t.Errorf("log %q", data)
		}
		if err := os.RemoveAll(first); err != nil {
			t.Fatal(err)
		}
	})
}

func TestSpoolReadMissingSegments(t *testing.T) {
	t.Run("a segment removed under the spool is skipped", func(t *testing.T) {
		s, dir := openTest(t)
		s.SegmentBytes = 1
		appendN(t, s, "a", 3)
		if err := os.Remove(filepath.Join(dir, segmentName(2))); err != nil {
			t.Fatal(err)
		}
		recs, last := readAll(t, s, 0)
		if last != 3 || !equalSeqs(seqs(recs), 1, 3) {
			t.Errorf("read %v last %d", seqs(recs), last)
		}
	})
	t.Run("a segment that cannot be read is an error", func(t *testing.T) {
		s, dir := openTest(t)
		s.SegmentBytes = 1
		appendN(t, s, "a", 2)
		first := filepath.Join(dir, segmentName(1))
		if err := os.Remove(first); err != nil {
			t.Fatal(err)
		}
		if err := os.MkdirAll(filepath.Join(first, "x"), 0o700); err != nil {
			t.Fatal(err)
		}
		if _, _, err := s.Read(0, 10, 0, nil); err == nil {
			t.Error("Read hid a read error")
		}
		if err := os.RemoveAll(first); err != nil {
			t.Fatal(err)
		}
	})
}
