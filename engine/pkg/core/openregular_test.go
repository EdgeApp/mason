package core

import (
	"io"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"
)

// 2.harness-review.1: a named pipe with no writer is refused, never waited
// for, also one that takes the file's place after the first check.
func TestOpenRegular(t *testing.T) {
	dir := t.TempDir()
	pipe, file, link := filepath.Join(dir, "pipe.js"), filepath.Join(dir, "file.js"), filepath.Join(dir, "link.js")
	if err := syscall.Mkfifo(pipe, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(file, []byte("text"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(file, link); err != nil {
		t.Fatal(err)
	}
	refused := func(name, want string, open func() error) {
		t.Helper()
		got := make(chan error, 1)
		go func() { got <- open() }()
		select {
		case err := <-got:
			if err == nil || !strings.Contains(err.Error(), want) {
				t.Errorf("%s: %v, want %q", name, err, want)
			}
		case <-time.After(10 * time.Second):
			t.Fatalf("%s: the open waits", name)
		}
	}
	for name, open := range map[string]func(string) (*os.File, os.FileInfo, error){"OpenRegular": OpenRegular, "swapped in": openChecked} {
		for _, path := range []string{pipe, dir} {
			refused(name+" "+path, "is not a file", func() error { _, _, err := open(path); return err })
		}
		refused(name+" none", "no such file", func() error { _, _, err := open(filepath.Join(dir, "none")); return err })
	}
	refused("ReadInitScript", "read the init script: "+pipe+" is not a file", func() error { _, err := ReadInitScript(pipe); return err })
	for _, path := range []string{file, link} {
		f, info, err := OpenRegular(path)
		if err != nil {
			t.Fatal(err)
		}
		if data, err := io.ReadAll(f); err != nil || string(data) != "text" || info.Size() != 4 {
			t.Errorf("%s: %q, %d bytes, %v", path, data, info.Size(), err)
		}
		_ = f.Close()
	}
}
