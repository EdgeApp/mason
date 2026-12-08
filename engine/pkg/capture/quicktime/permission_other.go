//go:build !darwin

package quicktime

import "context"

// CheckPermission answers unsupported: there is no capture helper off
// macOS.
func CheckPermission(context.Context) (PermissionState, error) { return PermissionUnsupported, nil }

// RequestPermission answers unsupported, and asks nothing.
func RequestPermission(context.Context, func()) (PermissionState, error) {
	return PermissionUnsupported, nil
}
