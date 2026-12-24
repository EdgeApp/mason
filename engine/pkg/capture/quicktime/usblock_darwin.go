//go:build darwin

package quicktime

// usblock_darwin.go: the USB lock, which extends the USB gate (gate.go) to
// every engine process of the user on this Mac. A learning run and the open of
// a capture device each hold it from their turn at the gate until they leave
// that. It is an advisory lock on a file, so it ends with its process.

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"syscall"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/fsage"
	"github.com/devicelab-dev/maestro-runner/pkg/logger"
)

const (
	usbLockFile = "usb.lock"
	// lockPoll is the pace of tries while another process has the lock.
	lockPoll = 100 * time.Millisecond
	// lockTurn is how long a process that gave the lock up leaves it to the
	// others before it takes it again. It is longer than lockPoll, so a process
	// that waits gets its turn however many captures this one has queued.
	lockTurn = 150 * time.Millisecond
)

// tryLockFile is a seam: a test deletes the file at the moment it is locked.
var tryLockFile = fsage.TryLockFile

// usbLockPath is the lock's file, /tmp/maestro-d-cap-<uid>/usb.lock. It
// follows neither $TMPDIR nor $HOME nor the daemon's home, which differ
// between the processes that must share it.
func usbLockPath(uid int) string {
	return filepath.Join("/tmp", fmt.Sprintf("maestro-d-cap-%d", uid), usbLockFile)
}

// lockUSB takes the lock at path, or answers fsage.ErrLocked at once. Its
// directory must be this user's own, since anyone can make one in /tmp. macOS
// deletes files in /tmp that were not used for three days, and two processes
// would each lock a file of their own then: taking the lock renews the file's
// times, and a lock on a file that is no longer the one at path is no lock.
// Giving it up renews them too, so left is when a process last did, or took it
// and died. It is zero for a new file.
func lockUSB(path string) (unlock func(), left time.Time, err error) {
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, left, err
	}
	fi, err := os.Lstat(dir)
	if err != nil {
		return nil, left, err
	}
	if st, ok := fi.Sys().(*syscall.Stat_t); !ok || !fi.IsDir() || int(st.Uid) != os.Getuid() {
		return nil, left, fmt.Errorf("%s is not a directory of this user", dir)
	}
	_, statErr := os.Stat(path) // fails for a file that is made now
	f, err := tryLockFile(path)
	if err != nil {
		return nil, left, err
	}
	renew := func() {
		tv := syscall.NsecToTimeval(time.Now().UnixNano())
		_ = syscall.Futimes(int(f.Fd()), []syscall.Timeval{tv, tv})
	}
	locked, err := f.Stat()
	renew() // before the look at path, so that it is not deleted after that
	if at, pathErr := os.Stat(path); err != nil || pathErr != nil || !os.SameFile(locked, at) {
		fsage.UnlockFile(f)
		return nil, left, fsage.ErrLocked
	}
	if statErr == nil {
		left = locked.ModTime()
	}
	return func() {
		renew()
		fsage.UnlockFile(f)
	}, left, nil
}

// lockUSBLocked takes the USB lock for t, s's hold of the gate, and waits for
// it until then. Where the lock cannot be had at all, s goes on without it:
// only this process's captures then keep out of each other's way.
func (s *source) lockUSBLocked(ctx context.Context, t *gateTicket, until time.Time) error {
	h := s.h
	waited := false
	for {
		if s.gate != t {
			return errClosed // it gave the gate up meanwhile
		}
		if turn := h.unlocked.Add(lockTurn); h.cfg.now().Before(turn) {
			if err := s.pauseLocked(ctx, turn); err != nil {
				return err
			}
			continue
		}
		unlock, left, err := h.cfg.lockUSB()
		now := h.cfg.now()
		switch {
		case err == nil:
			t.unlock = func() {
				unlock()
				h.unlocked = h.cfg.now()
			}
			// The other process may have opened or stopped a session, or
			// exited, which can drop phones off USB a moment later. left is
			// the wall clock's, so only how long ago it was counts, and one
			// in the future is now.
			ago := max(0, now.Sub(left))
			if waited {
				ago = 0
			}
			if ago < quietWait {
				h.movedAt = later(h.movedAt, now.Add(-ago))
			}
			return nil
		case !errors.Is(err, fsage.ErrLocked):
			logger.Warn("capture %s: captures of other processes on this Mac may disturb it, since the USB lock cannot be used: %v", s.udid, err)
			return nil
		case !now.Before(until):
			return s.queuedTooLong()
		case !waited:
			logger.Info("capture %s: another process on this Mac is starting a capture; waiting for it", s.udid)
		}
		waited = true
		if err := s.pauseLocked(ctx, earlier(until, now.Add(lockPoll))); err != nil {
			return err
		}
	}
}
