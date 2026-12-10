//go:build windows

package cdp

import "os/exec"

// pipeSupported: exec.Cmd.ExtraFiles does not pass fds 3 and 4 on
// Windows, so a web-only browser does not launch there.
const pipeSupported = false

func setProcessGroup(*exec.Cmd) {}

func killProcessGroup(int) {}
