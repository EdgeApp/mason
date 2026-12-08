package quicktime

// permission.go: the capture helper's Camera permission, as the helper's
// permission mode reports it (permission_darwin.go), on every platform.

import (
	"errors"
	"sync"
)

// PermissionState is macOS's decision on the helper's Camera permission.
type PermissionState string

const (
	PermissionAuthorized    PermissionState = "authorized"
	PermissionNotDetermined PermissionState = "not-determined"
	PermissionDenied        PermissionState = "denied"
	PermissionRestricted    PermissionState = "restricted"
	// PermissionUnsupported: not macOS, so there is no helper.
	PermissionUnsupported PermissionState = "unsupported"
)

// PromptName is the app name macOS's Camera prompt shows for the helper
// (its executable's name): "“MaestroDCapture” would like to access the
// Camera."
const PromptName = "MaestroDCapture"

// ErrNoAnswer is CheckPermission's and RequestPermission's error when the
// helper gave no answer: it did not connect, closed its connection first,
// or the call's context ended. It wraps the cause.
var ErrNoAnswer = errors.New("the capture helper gave no Camera permission answer")

var deniedHook struct {
	sync.Mutex
	f func()
}

// OnPermissionDenied sets the function called whenever a capture's helper
// reports that macOS refused it Camera access (a revocation seen by a
// capture); nil removes it.
func OnPermissionDenied(f func()) {
	deniedHook.Lock()
	defer deniedHook.Unlock()
	deniedHook.f = f
}
