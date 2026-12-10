//go:build !windows

package browsers

import (
	"os"
	"syscall"
)

// ownerOf is the uid that owns fi's file, or -1 when it is not known.
func ownerOf(fi os.FileInfo) int {
	if st, ok := fi.Sys().(*syscall.Stat_t); ok {
		return int(st.Uid)
	}
	return -1
}
