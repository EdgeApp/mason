//go:build windows

package cdp

import "os/exec"

// killGroupOnCancel leaves cmd as exec.CommandContext made it on Windows,
// which has no POSIX process groups: the context's end kills the main
// process only.
func killGroupOnCancel(cmd *exec.Cmd) {}
