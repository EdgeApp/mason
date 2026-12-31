package fsage

import (
	"errors"
	"os"
	"path/filepath"
	"slices"
	"testing"
	"time"
)

func TestReplaceFileWaitsForAHeldTarget(t *testing.T) {
	held := errors.New("held")
	other := errors.New("other")
	isHeld := func(err error) bool { return errors.Is(err, held) }
	run := func(rename func(try int) error) (waits []time.Duration, tries int, err error) {
		err = replaceFile(func() error { tries++; return rename(tries) }, isHeld,
			func(d time.Duration) { waits = append(waits, d) })
		return waits, tries, err
	}

	waits, _, err := run(func(try int) error {
		if try <= 3 {
			return held
		}
		return nil
	})
	want := []time.Duration{5 * time.Millisecond, 10 * time.Millisecond, 20 * time.Millisecond}
	if err != nil || !slices.Equal(waits, want) {
		t.Fatalf("held three times: %v, waits %v", err, waits)
	}

	var last error
	waits, tries, err := run(func(int) error {
		last = &os.LinkError{Op: "rename", Err: held}
		return last
	})
	var total time.Duration
	for _, d := range waits {
		total += d
	}
	if err != last || total != 2*time.Second || slices.Max(waits) > 100*time.Millisecond || tries != len(waits)+1 {
		t.Fatalf("held for ever: %v after %d tries, waits %v (%s)", err, tries, waits, total)
	}

	if waits, tries, err := run(func(int) error { return other }); err != other || tries != 1 || waits != nil {
		t.Fatalf("another error: %v after %d tries, waits %v", err, tries, waits)
	}
}

func TestReplaceFile(t *testing.T) {
	dir := t.TempDir()
	from, to := filepath.Join(dir, "from"), filepath.Join(dir, "to")
	write := func(path, text string) {
		t.Helper()
		if err := os.WriteFile(path, []byte(text), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	replaced := func(want string) {
		t.Helper()
		if got, err := os.ReadFile(to); err != nil || string(got) != want {
			t.Fatalf("target: %q, %v", got, err)
		}
		if _, err := os.Stat(from); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("source after the rename: %v", err)
		}
	}
	write(to, "old")
	write(from, "new")
	if err := ReplaceFile(from, to); err != nil {
		t.Fatal(err)
	}
	replaced("new")
	if err := ReplaceFile(from, to); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("a missing source: %v", err)
	}

	write(from, "newer")
	holder, err := os.Open(to)
	if err != nil {
		t.Fatal(err)
	}
	released := make(chan error, 1)
	time.AfterFunc(100*time.Millisecond, func() { released <- holder.Close() })
	if err := ReplaceFile(from, to); err != nil {
		t.Errorf("a target held for a moment: %v", err)
	}
	if err := <-released; err != nil {
		t.Fatal(err)
	}
	replaced("newer")
}
