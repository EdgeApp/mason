package logger

import (
	"fmt"
	"io"
	"os"
	"strconv"
	"time"
)

// Rotation. With a limit (SetMaxBytes n > 0), a write that would take the
// log file past n first renames it to <file>.1, replacing the previous one,
// and opens a new file whose first line is
//
//	-- log rotation <run> <count> --
//
// <run> is this process's start (Unix nanoseconds, the same for every Init
// within it) and <count> counts its rotations from 1, across Inits. A reader
// that follows the file across rotations (masond's LogFollower) reads the
// markers to see how many files it missed. The limit lives only in memory:
// 0, the default, keeps one unlimited file and writes no marker, which is
// what maestro-d's own daemon, hub and test command get.

var (
	// run names this process in its rotation markers.
	run = strconv.FormatInt(time.Now().UnixNano(), 10)
	// rotations counts this process's rotations; Init does not reset it.
	rotations int64
	maxBytes  int64
	// size is the open file's size, as written through this package.
	size int64
	// fresh is set while the open file holds only its rotation marker:
	// rotating it again would only repeat the marker.
	fresh bool
	// midLine is set while the last write did not end a line: a rotation
	// waits for the line's end, so no line is split across two files.
	midLine bool
	// openFile opens the log file; tests replace it.
	openFile = os.OpenFile
	// rename moves the log file to .1; tests count it.
	rename = os.Rename
)

// SetMaxBytes sets the size past which the log file rotates; n <= 0 turns
// rotation off.
func SetMaxBytes(n int64) {
	mu.Lock()
	defer mu.Unlock()
	if n < 0 {
		n = 0
	}
	maxBytes = n
}

// MaxBytes is the size past which the log file rotates; 0 when it does not.
func MaxBytes() int64 {
	mu.Lock()
	defer mu.Unlock()
	return maxBytes
}

// SizeLimit is the logger's limit as a value: mason-engine serve hands it
// to its daemon, which sets it over the admin socket.
type SizeLimit struct{}

// MaxBytes is MaxBytes.
func (SizeLimit) MaxBytes() int64 { return MaxBytes() }

// SetMaxBytes is SetMaxBytes.
func (SizeLimit) SetMaxBytes(n int64) { SetMaxBytes(n) }

// fileWriter is what the logger writes through; the caller holds mu.
type fileWriter struct{}

func (fileWriter) Write(p []byte) (int, error) { return write(p) }

// lockedWriter is GetWriter's writer: the same file and rotation, under mu.
type lockedWriter struct{}

func (lockedWriter) Write(p []byte) (int, error) {
	mu.Lock()
	defer mu.Unlock()
	return write(p)
}

// write writes p to the log file, rotating it first when p would take it
// past the limit. The caller holds mu.
func write(p []byte) (int, error) {
	if logFile == nil {
		return len(p), nil
	}
	if maxBytes > 0 && !fresh && !midLine && size > 0 && size+int64(len(p)) > maxBytes {
		rotate()
		if logFile == nil {
			return len(p), nil
		}
	}
	n, err := logFile.Write(p)
	size += int64(n)
	if n > 0 {
		fresh = false
		midLine = p[n-1] != '\n'
	}
	return n, err
}

// rotate moves the log file to <file>.1 and starts a new one with its
// marker. The file is closed before it moves, as Windows needs. A file that
// cannot be moved is reopened and written on, and the next try waits for
// another limit's worth of writes (one warning per limit, not per line);
// one that cannot be reopened leaves the logger without a file. The caller
// holds mu.
func rotate() {
	_ = logFile.Close()
	logFile = nil
	moved := rename(logPath, logPath+".1")
	if moved != nil {
		fmt.Fprintf(os.Stderr, "warning: cannot rotate %s: %v\n", logPath, moved)
	}
	f, err := openFile(logPath, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o644)
	if err != nil {
		fmt.Fprintf(os.Stderr, "warning: cannot reopen %s after rotating it: %v\n", logPath, err)
		size = 0
		return
	}
	logFile = f
	if moved != nil {
		size = 0
		return
	}
	rotations++
	n, _ := io.WriteString(f, Marker(run, rotations))
	size = int64(n)
	fresh, midLine = true, false
}

// Marker is the first line of a file the logger rotated in.
func Marker(run string, count int64) string {
	return "-- log rotation " + run + " " + strconv.FormatInt(count, 10) + " --\n"
}
