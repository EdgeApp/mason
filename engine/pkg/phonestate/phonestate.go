// Package phonestate reads what a phone's own answers say about its passcode,
// its first unlock, its boot and why it does not answer. It does no I/O: the
// caller asks the phone and passes the answer.
//
// What is proven, by read-only looks at real phones on 2027-01-01 (a Galaxy
// S23 and a Pixel 6 Pro on Android 17, an iPhone 15 Plus on iOS 26.6 and an
// iPad on iPadOS 26.5, none with a passcode):
//
//   - Android's CredentialType NONE is what a phone without a screen lock
//     answers, with the screen on and, on the Pixel, off behind the lock
//     screen. The names of the other types are AOSP's; no phone with one was
//     read.
//   - Android's RUNNING_UNLOCKED and ce_available true are what a phone in
//     use answers. RUNNING_LOCKED and RUNNING_UNLOCKING are AOSP's names for
//     the time before the first unlock is done; neither was read.
//   - An iPhone without a passcode (its Settings page offered "Turn Passcode
//     On") answers PasswordProtected false in a paired session, and
//     passcodeRequired false to devicectl, unlocked and locked. Outside a
//     session lockdown answers GetProhibited.
//
// What is not proven: whether an iPhone that has a passcode also answers false
// while it is unlocked. No shared one had a passcode, and neither devicectl's
// help nor any published source found says. So no answer of an iPhone gives
// PasscodeNone: false is PasscodeUnknown, from either source. True is
// PasscodeSet, since a phone that asks for a passcode has one.
package phonestate

import (
	"encoding/json"
	"regexp"
	"strings"
)

// Passcode is whether a phone has a passcode, PIN, pattern or password.
type Passcode string

const (
	PasscodeUnknown Passcode = "unknown"
	PasscodeNone    Passcode = "none"
	PasscodeSet     Passcode = "set"
)

// AndroidPasscode reads `dumpsys lock_settings`: the CredentialType of User 0
// in the "User State:" section. Later sections and the log at the end of the
// dump name User 0 too and are not read.
func AndroidPasscode(dump string) Passcode {
	inState, inUser := false, false
	for _, line := range strings.Split(dump, "\n") {
		text := strings.TrimSpace(line)
		switch {
		case text == "":
		case !strings.HasPrefix(line, " "):
			if inState {
				return PasscodeUnknown
			}
			inState = text == "User State:"
		case !inState:
		case strings.HasPrefix(text, "User "):
			inUser = text == "User 0"
		case inUser && strings.HasPrefix(text, "CredentialType:"):
			return credential(strings.TrimPrefix(text, "CredentialType:"))
		}
	}
	return PasscodeUnknown
}

func credential(name string) Passcode {
	switch strings.ToUpper(strings.TrimSpace(name)) {
	case "NONE":
		return PasscodeNone
	case "PIN", "PATTERN", "PASSWORD":
		return PasscodeSet
	}
	return PasscodeUnknown
}

// LockdownPasscode reads the value lockdown gives for PasswordProtected, nil
// when it gave an error instead. It is never PasscodeNone: see the package
// comment.
func LockdownPasscode(value any) Passcode {
	if protected, ok := value.(bool); ok && protected {
		return PasscodeSet
	}
	return PasscodeUnknown
}

// DevicectlPasscode reads the JSON output of `devicectl device info
// lockState`. It is never PasscodeNone: see the package comment.
func DevicectlPasscode(output []byte) Passcode {
	var answer struct {
		Result struct {
			PasscodeRequired bool `json:"passcodeRequired"`
		} `json:"result"`
	}
	if json.Unmarshal(output, &answer) == nil && answer.Result.PasscodeRequired {
		return PasscodeSet
	}
	return PasscodeUnknown
}

// Unlock is whether an Android phone has been unlocked since it booted.
type Unlock string

const (
	// UnlockUnknown is a phone that gave neither answer.
	UnlockUnknown Unlock = "unknown"
	// UnlockWaiting is a phone whose storage is still locked. One without a
	// passcode passes through it while it boots.
	UnlockWaiting Unlock = "waiting"
	UnlockDone    Unlock = "unlocked"
)

// AndroidUnlock reads `am get-started-user-state 0` and, when that names no
// state it knows, `getprop sys.user.0.ce_available`.
func AndroidUnlock(userState, ceAvailable string) Unlock {
	switch strings.TrimSpace(userState) {
	case "RUNNING_UNLOCKED":
		return UnlockDone
	case "RUNNING_LOCKED", "RUNNING_UNLOCKING":
		return UnlockWaiting
	}
	switch strings.TrimSpace(ceAvailable) {
	case "true":
		return UnlockDone
	case "false":
		return UnlockWaiting
	}
	return UnlockUnknown
}

var bootID = regexp.MustCompile(`^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$`)

// BootID reads an Android phone's /proc/sys/kernel/random/boot_id, which is
// new after each boot. It is "" for any other output.
func BootID(output string) string {
	id := strings.TrimSpace(output)
	if !bootID.MatchString(id) {
		return ""
	}
	return id
}

// Fault is why a phone that is listed cannot be used.
type Fault string

const (
	// FaultUntrusted is a phone that somebody has to unlock and trust.
	FaultUntrusted Fault = "untrusted"
	// FaultUnreachable is a phone that is attached and does not answer.
	FaultUnreachable Fault = "unreachable"
	// FaultOther is any other reason. Nothing is known to fix it.
	FaultOther Fault = "other"
)

var (
	// usbmuxd's result 3: the phone is attached and refused the connection
	// to lockdown. Result 2 is a phone that has just left.
	lockdownRefused = regexp.MustCompile(`Failed connecting to Lockdown with error code:3\b`)
	// usbmuxd holds no pair record for the phone, or an empty one, whose
	// certificate go-ios then cannot load.
	noPairRecord = regexp.MustCompile(`ReadPair failed with errorcode|failed to find any PEM data in certificate input`)
)

// LockdownFault sorts the error of a lockdown read by go-ios.
func LockdownFault(err error) Fault {
	switch text := err.Error(); {
	case lockdownRefused.MatchString(text):
		return FaultUnreachable
	case noPairRecord.MatchString(text):
		return FaultUntrusted
	}
	return FaultOther
}

var (
	adbOffline      = regexp.MustCompile(`^offline$|(^|: )(error|adb): device offline\b`)
	adbUnauthorized = regexp.MustCompile(`^unauthorized$|(^|: )(error|adb): device unauthorized\b`)
)

// AdbFault sorts the state in which adb lists a phone that is not "device", or
// the error adb prints for it, alone or behind the command that failed.
func AdbFault(text string) Fault {
	switch text = strings.TrimSpace(text); {
	case adbOffline.MatchString(text):
		return FaultUnreachable
	case adbUnauthorized.MatchString(text):
		return FaultUntrusted
	}
	return FaultOther
}
