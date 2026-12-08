//go:build !darwin

package cdp

// maestro-d addition. This file is not part of upstream maestro-runner.
// Away from macOS a stall's capture (stall.go) has CDP's window state
// only: there is no window list and no whole-screen capture.

import (
	"context"
	"errors"
)

// errNoScreenCapture is the screen capture's error where there is none.
var errNoScreenCapture = errors.New("no whole-screen capture on this platform")

var (
	listHostWindows = func(context.Context) (*hostWindows, error) { return nil, nil }
	captureScreens  = func(context.Context, int) ([][]byte, error) { return nil, errNoScreenCapture }
	processTree     = func(context.Context, int) map[int]bool { return nil }
)

func prepareStallCapture(bool) {}
