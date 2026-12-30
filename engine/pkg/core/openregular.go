package core

// maestro-d addition. This file is not part of upstream maestro-runner.

import (
	"fmt"
	"os"
	"syscall"
)

// OpenRegular opens the regular file at path to read it, and refuses anything
// else: opening a named pipe would wait for a writer, for ever if none comes.
// The path is checked before it is opened, and the open file again, which
// O_NONBLOCK keeps from waiting for a pipe put there in between.
func OpenRegular(path string) (*os.File, os.FileInfo, error) {
	info, err := os.Stat(path)
	if err != nil {
		return nil, nil, err
	}
	if !info.Mode().IsRegular() {
		return nil, nil, notRegular(path)
	}
	return openChecked(path)
}

func openChecked(path string) (*os.File, os.FileInfo, error) {
	f, err := os.OpenFile(path, os.O_RDONLY|syscall.O_NONBLOCK, 0) //#nosec G304 -- a file the caller names
	if err != nil {
		return nil, nil, err
	}
	info, err := f.Stat()
	if err == nil && !info.Mode().IsRegular() {
		err = notRegular(path)
	}
	if err != nil {
		_ = f.Close()
		return nil, nil, err
	}
	return f, info, nil
}

func notRegular(path string) error { return fmt.Errorf("%s is not a file", path) }
