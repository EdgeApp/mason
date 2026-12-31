package fsage

import (
	"os"
	"time"
)

const (
	replaceWaitFirst = 5 * time.Millisecond
	replaceWaitMost  = 100 * time.Millisecond
	replaceWaitTotal = 2 * time.Second
)

// ReplaceFile renames from onto to. Windows refuses that while another
// program holds to open without sharing its deletion, as Go's own os.Open
// and virus scanners do, so there it waits up to two seconds in all for the
// file to be let go, and then returns the refusal. Any other error returns
// at once, as every error does on other systems.
func ReplaceFile(from, to string) error {
	return replaceFile(func() error { return os.Rename(from, to) }, isHeld, time.Sleep)
}

func replaceFile(rename func() error, held func(error) bool, sleep func(time.Duration)) error {
	wait, left := replaceWaitFirst, replaceWaitTotal
	for {
		err := rename()
		if err == nil || left <= 0 || !held(err) {
			return err
		}
		wait = min(wait, left)
		sleep(wait)
		left -= wait
		wait = min(2*wait, replaceWaitMost)
	}
}
