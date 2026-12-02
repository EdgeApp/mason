package logger

import (
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"testing"
)

var markerLine = regexp.MustCompile(`^-- log rotation (\d+) (\d+) --$`)

// limited starts a logger on a fresh file with a limit, reset when the
// test ends.
func limited(t *testing.T, limit int64) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "daemon.log")
	if err := Init(path); err != nil {
		t.Fatal(err)
	}
	SetMaxBytes(limit)
	t.Cleanup(func() {
		SetMaxBytes(0)
		Close()
	})
	return path
}

func readLines(t *testing.T, path string) []string {
	t.Helper()
	body, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if len(body) > 0 && body[len(body)-1] != '\n' {
		t.Fatalf("%s ends mid-line: %q", path, body[len(body)-20:])
	}
	return strings.Split(strings.TrimSuffix(string(body), "\n"), "\n")
}

func fileSize(t *testing.T, path string) int64 {
	t.Helper()
	st, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	return st.Size()
}

// marker reads a file's first line as a rotation marker.
func marker(t *testing.T, path string) (string, int64) {
	t.Helper()
	m := markerLine.FindStringSubmatch(readLines(t, path)[0])
	if m == nil {
		t.Fatalf("%s starts with %q, not a marker", path, readLines(t, path)[0])
	}
	count, _ := strconv.ParseInt(m[2], 10, 64)
	return m[1], count
}

// With a limit the file never passes it, .1 holds the previous part, no
// line is split across the files under concurrent writers, and the lines
// GetWriter's writer writes rotate too.
func TestRotate_Limit(t *testing.T) {
	const limit = 4096
	path := limited(t, limit)
	if MaxBytes() != limit {
		t.Fatalf("MaxBytes = %d", MaxBytes())
	}
	line := regexp.MustCompile(`^\d\d:\d\d:\d\d\.\d{6} \[INFO\] w(\d) n(\d+) x+$|^drv w(\d) n(\d+)$`)
	var wg sync.WaitGroup
	seen := map[string]bool{}
	for w := 0; w < 8; w++ {
		wg.Add(1)
		go func(w int) {
			defer wg.Done()
			out := GetWriter()
			for n := 0; n < 300; n++ {
				Info("w%d n%d %s", w, n, strings.Repeat("x", 40))
				_, _ = fmt.Fprintf(out, "drv w%d n%d\n", w, n)
				if size := func() int64 { mu.Lock(); defer mu.Unlock(); return size }(); size > limit {
					t.Errorf("the file reached %d bytes", size)
				}
			}
		}(w)
	}
	wg.Wait()
	if s := fileSize(t, path); s > limit {
		t.Fatalf("daemon.log is %d bytes", s)
	}
	if s := fileSize(t, path+".1"); s > limit || s < limit/2 {
		t.Fatalf("daemon.log.1 is %d bytes", s)
	}
	for _, p := range []string{path + ".1", path} {
		lines := readLines(t, p)
		if !markerLine.MatchString(lines[0]) {
			t.Fatalf("%s starts with %q", p, lines[0])
		}
		for _, l := range lines[1:] {
			if !line.MatchString(l) {
				t.Fatalf("%s holds a split or unknown line %q", p, l)
			}
			seen[l[strings.Index(l, "w"):]] = true
		}
	}
	if len(seen) < 20 {
		t.Fatalf("only %d lines kept", len(seen))
	}
}

// Each new file starts with the marker: the process's run, counting 1, 2,
// 3; a second Init keeps both, so its next rotation writes 4.
func TestRotate_Markers(t *testing.T) {
	path := limited(t, 200)
	start := rotations
	runs := map[string]bool{}
	for i := 1; i <= 3; i++ {
		for fileSize(t, path) < 150 {
			Info("%s", strings.Repeat("m", 30))
		}
		Info("%s", strings.Repeat("m", 30))
		r, count := marker(t, path)
		if count != start+int64(i) {
			t.Fatalf("rotation %d wrote count %d", i, count)
		}
		runs[r] = true
	}
	if len(runs) != 1 || !runs[run] {
		t.Fatalf("runs %v, want %s", runs, run)
	}
	// A second Init in the same process, on another file.
	other := filepath.Join(filepath.Dir(path), "other.log")
	if err := Init(other); err != nil {
		t.Fatal(err)
	}
	for fileSize(t, other) < 150 {
		Info("%s", strings.Repeat("o", 30))
	}
	Info("%s", strings.Repeat("o", 30))
	if r, count := marker(t, other); r != run || count != start+4 {
		t.Fatalf("after a second Init: run %s count %d", r, count)
	}
}

// Limit 0 never rotates and writes no marker; a limit set lower than the
// file rotates on the next write; a negative limit is 0.
func TestRotate_Unlimited(t *testing.T) {
	path := limited(t, 0)
	for i := 0; i < 200; i++ {
		Info("%s", strings.Repeat("u", 60))
	}
	if _, err := os.Stat(path + ".1"); !os.IsNotExist(err) {
		t.Fatalf("limit 0 rotated: %v", err)
	}
	for _, l := range readLines(t, path) {
		if strings.HasPrefix(l, "-- log rotation") {
			t.Fatal("limit 0 wrote a marker")
		}
	}
	before := fileSize(t, path)
	SetMaxBytes(1024)
	Info("after the limit")
	if fileSize(t, path+".1") != before {
		t.Fatal("the next write did not rotate the larger file")
	}
	if lines := readLines(t, path); len(lines) != 2 || !strings.HasSuffix(lines[1], "after the limit") {
		t.Fatalf("new file: %q", lines)
	}
	SetMaxBytes(-5)
	if MaxBytes() != 0 {
		t.Fatalf("negative limit: %d", MaxBytes())
	}
	if (SizeLimit{}).SetMaxBytes(77); (SizeLimit{}).MaxBytes() != 77 {
		t.Fatal("SizeLimit")
	}
}

// Init on an existing file counts its size; a line longer than the limit
// is written whole into a fresh file, which is not rotated again for it.
func TestRotate_ExistingAndLongLine(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "daemon.log")
	if err := os.WriteFile(path, []byte(strings.Repeat("e", 900)+"\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := Init(path); err != nil {
		t.Fatal(err)
	}
	SetMaxBytes(1000)
	t.Cleanup(func() { SetMaxBytes(0); Close() })
	Info("%s", strings.Repeat("a", 200))
	if fileSize(t, path+".1") != 901 {
		t.Fatal("the existing file's size was not counted")
	}
	Info("%s", strings.Repeat("b", 2000))
	Info("%s", strings.Repeat("c", 10))
	lines := readLines(t, path)
	if len(lines) != 2 || !markerLine.MatchString(lines[0]) || !strings.HasSuffix(lines[1], "cccccccccc") {
		t.Fatalf("after a long line: %d lines", len(lines))
	}
	if l := readLines(t, path+".1"); !strings.HasSuffix(l[len(l)-1], strings.Repeat("b", 2000)) {
		t.Fatal("the long line is not whole in .1")
	}
}

// A partial write holds the rotation until its line ends.
func TestRotate_PartialLine(t *testing.T) {
	path := limited(t, 100)
	w := GetWriter()
	_, _ = io.WriteString(w, strings.Repeat("p", 90))
	_, _ = io.WriteString(w, strings.Repeat("q", 30))
	_, _ = io.WriteString(w, "\n")
	if _, err := os.Stat(path + ".1"); !os.IsNotExist(err) {
		t.Fatal("rotated mid-line")
	}
	_, _ = io.WriteString(w, "next\n")
	if l := readLines(t, path+".1"); len(l) != 1 || l[0] != strings.Repeat("p", 90)+strings.Repeat("q", 30) {
		t.Fatalf(".1: %q", l)
	}
	if l := readLines(t, path); len(l) != 2 || l[1] != "next" {
		t.Fatalf("new file: %q", l)
	}
}

// A file that cannot be moved is kept and written on; one that cannot be
// reopened leaves the logger without a file, and writes are dropped.
func TestRotate_Failures(t *testing.T) {
	path := limited(t, 100)
	if err := os.MkdirAll(filepath.Join(path+".1", "full"), 0o755); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 5; i++ {
		Info("%s", strings.Repeat("k", 40))
	}
	if s := fileSize(t, path); s < 200 {
		t.Fatalf("a file that cannot move was not kept: %d", s)
	}
	if err := os.RemoveAll(path + ".1"); err != nil {
		t.Fatal(err)
	}
	openFile = func(string, int, os.FileMode) (*os.File, error) { return nil, errors.New("no room") }
	t.Cleanup(func() { openFile = os.OpenFile })
	Info("moves the file, then cannot reopen")
	if GetWriter() != io.Discard {
		t.Fatal("the logger kept a file")
	}
	Info("dropped")
	if n, err := (lockedWriter{}).Write([]byte("dropped too\n")); n != 12 || err != nil {
		t.Fatalf("write without a file: %d %v", n, err)
	}
	if _, err := os.Stat(path); !os.IsNotExist(err) {
		t.Fatalf("a file was made: %v", err)
	}
}

// A file that cannot be moved is tried again after another limit's worth
// of writes, not on every line: one warning per limit.
func TestRotate_FailedMoveWaitsALimit(t *testing.T) {
	path := limited(t, 100)
	renames := 0
	rename = func(string, string) error {
		renames++
		return errors.New("busy")
	}
	t.Cleanup(func() { rename = os.Rename })
	// 34 bytes a line: a try every third line, not on each of the 19 after the limit.
	for i := 0; i < 21; i++ {
		Info("%s", strings.Repeat("k", 10))
	}
	if renames == 0 || renames > 10 {
		t.Fatalf("%d tries to move the file for 21 lines", renames)
	}
	if s := fileSize(t, path); s < 21*30 {
		t.Fatalf("the file that cannot move was not written on: %d", s)
	}
}
