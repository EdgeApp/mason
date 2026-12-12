//go:build windows

package browsers

import "os"

// ownerOf is -1 on Windows, whose os.Getuid is -1 too: the profile root
// is in the user's own temporary directory there, which no other account
// writes.
func ownerOf(os.FileInfo) int { return -1 }
