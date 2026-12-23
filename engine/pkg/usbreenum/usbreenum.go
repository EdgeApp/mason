// Package usbreenum re-enumerates one USB iPhone, and reads the numbers
// usbmux gave the USB phones' attaches.
//
// mason-usb-reenumerate (engine/native/usbReenumerate) is a macOS program
// beside the running engine: engine/ for `make build`'s engine/mason-engine,
// dist/engine/bin for the engine masond runs from a checkout, and a
// release's bin/. Given a USB serial (the UDID without hyphens) it opens the
// device, seizing it when a plain open fails, and re-enumerates it: the
// phone leaves USB and attaches again. usbmuxd numbers each attach anew, so
// a DeviceID that changed means the phone left and came back.
package usbreenum

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	goios "github.com/danielpaulus/go-ios/ios"
)

// helperName is the re-enumeration program's file name.
const helperName = "mason-usb-reenumerate"

// ErrUnsupported is the answer on a host that cannot re-enumerate: not
// macOS, or no mason-usb-reenumerate beside the engine.
// It matches ErrNotStarted.
var ErrUnsupported error = &notStarted{errors.New("USB re-enumeration needs " + helperName + " beside the engine, on macOS")}

// ErrNotStarted matches, through errors.Is, a Reenumerate that failed
// before the phone could leave USB: an unsupported host, a program that
// could not start, and its exits 2 and 4 to 6. A timeout, a cancelled run,
// exit 7 and an unknown exit do not match: the phone may have been
// re-enumerated. Exit 7 is a USBDeviceReEnumerate that failed on a phone the
// program had opened, maybe seized, and nothing says that such a call leaves
// the phone where it was.
var ErrNotStarted = errors.New("the USB re-enumeration did not start")

// notStarted is an error that matches ErrNotStarted and reads as err.
type notStarted struct{ err error }

func (e *notStarted) Error() string        { return e.err.Error() }
func (e *notStarted) Unwrap() error        { return e.err }
func (e *notStarted) Is(target error) bool { return target == ErrNotStarted }

// helperExits names each failing exit of mason-usb-reenumerate. Exit 0
// (re-enumerated after a plain open) and 3 (after a seize) succeed.
var helperExits = map[int]string{
	2:               "usage: not exactly one argument",
	4:               "no USB device with that serial",
	5:               "the plugin or the device interface could not be created",
	6:               "both the plain open and the seize failed",
	exitReEnumerate: "USBDeviceReEnumerate failed",
}

// exitReEnumerate is the exit after the re-enumeration itself failed.
const exitReEnumerate = 7

// Seams the tests of this package's callers replace too.
var (
	// GOOS is the host's OS.
	GOOS = runtime.GOOS
	// Executable is the running engine's path.
	Executable = os.Executable
	// ListUSB lists usbmux's devices.
	ListUSB = goios.ListDevices
)

// Seams, replaced in tests.
var (
	// runHelper runs the helper on serial and returns its exit code and
	// stderr; err is set only when it did not run to an exit of its own.
	runHelper = runProgram
	// helperTimeout bounds one run of the helper.
	helperTimeout = 10 * time.Second
	// listTimeout bounds one usbmux listing: go-ios sets no read
	// deadline on the socket.
	listTimeout = 5 * time.Second
)

// Result is a re-enumeration that worked.
type Result struct {
	// Seized says the plain open failed and the helper seized the device.
	Seized bool
}

// helperPath is mason-usb-reenumerate beside the running engine, with
// symlinks to the engine resolved.
func helperPath() (string, error) {
	exe, err := Executable()
	if err != nil {
		return "", err
	}
	if resolved, err := filepath.EvalSymlinks(exe); err == nil {
		exe = resolved
	}
	return filepath.Join(filepath.Dir(exe), helperName), nil
}

// Supported is nil on a host that can re-enumerate (darwin, with
// mason-usb-reenumerate beside the engine), and ErrUnsupported, with
// why, elsewhere; helper is the program's path then.
func Supported() (helper string, err error) {
	if GOOS != "darwin" {
		return "", ErrUnsupported
	}
	helper, err = helperPath()
	if err == nil {
		_, err = os.Stat(helper)
	}
	if err != nil {
		return "", fmt.Errorf("%w: %v", ErrUnsupported, err)
	}
	return helper, nil
}

// Reenumerate re-enumerates the USB device whose serial is udid without
// hyphens, within helperTimeout. Every exit but 0 and 3 is an error
// naming its meaning, with the helper's stderr. A host that is not darwin,
// or has no helper, gets ErrUnsupported. A run that hub, the hub's
// context, cuts short says the hub stopped, not that the helper did not
// answer. ErrNotStarted matches the errors of a run that never reached the
// phone.
func Reenumerate(hub context.Context, udid string) (Result, error) {
	helper, err := Supported()
	if err != nil {
		return Result{}, err
	}
	serial := strings.ReplaceAll(udid, "-", "")
	ctx, cancel := context.WithTimeout(hub, helperTimeout)
	defer cancel()
	code, stderr, err := runHelper(ctx, helper, serial)
	if err != nil {
		if hub.Err() != nil {
			return Result{}, fmt.Errorf("%s %s: the hub stopped before it answered", helperName, serial)
		}
		if errors.Is(ctx.Err(), context.DeadlineExceeded) {
			return Result{}, fmt.Errorf("%s %s: no answer within %v", helperName, serial, helperTimeout)
		}
		return Result{}, fmt.Errorf("%s %s: %w", helperName, serial, err)
	}
	switch code {
	case 0:
		return Result{}, nil
	case 3:
		return Result{Seized: true}, nil
	}
	meaning, known := helperExits[code]
	if !known {
		meaning = "unknown exit"
	}
	err = fmt.Errorf("%s %s: %s (exit %d): %s", helperName, serial, meaning, code, strings.TrimSpace(stderr))
	if known && code != exitReEnumerate {
		err = &notStarted{err}
	}
	return Result{}, err
}

// runProgram runs helper with serial as its one argument. A helper that
// could not start is a notStarted error.
func runProgram(ctx context.Context, helper, serial string) (int, string, error) {
	var stderr strings.Builder
	cmd := exec.CommandContext(ctx, helper, serial)
	cmd.Stderr = &stderr
	// A child holding stderr open cannot outlast the kill.
	cmd.WaitDelay = time.Second
	if err := cmd.Start(); err != nil {
		return -1, "", &notStarted{err}
	}
	err := cmd.Wait()
	var exit *exec.ExitError
	if errors.As(err, &exit) && ctx.Err() == nil {
		return exit.ExitCode(), stderr.String(), nil
	}
	if err != nil {
		return -1, stderr.String(), err
	}
	return 0, stderr.String(), nil
}

// DeviceID is the usbmux DeviceID of udid's USB entry, and whether it has
// one. A listing that has the phone only on the network, or not at all, is
// not on USB with err nil; one that fails or does not answer (Devices) is
// not on USB with err saying so, since it shows nothing of where the phone
// is.
func DeviceID(udid string) (id int, onUSB bool, err error) {
	devices, err := Devices()
	if err != nil {
		return 0, false, err
	}
	id, onUSB = devices[udid]
	return id, onUSB, nil
}

// Devices lists the devices usbmux has over USB: each one's UDID and its
// DeviceID. A network entry is left out. A listing that fails, or does not
// answer within listTimeout, is an error. The listing runs on its own
// goroutine, which a listing that never answers leaves behind.
func Devices() (map[string]int, error) {
	type listing struct {
		devices map[string]int
		err     error
	}
	list := ListUSB
	done := make(chan listing, 1)
	go func() {
		devices, err := usbDevices(list)
		done <- listing{devices, err}
	}()
	timer := time.NewTimer(listTimeout)
	defer timer.Stop()
	select {
	case l := <-done:
		return l.devices, l.err
	case <-timer.C:
		return nil, fmt.Errorf("usbmux did not answer within %v", listTimeout)
	}
}

// usbDevices is one listing's USB entries.
func usbDevices(list func() (goios.DeviceList, error)) (map[string]int, error) {
	l, err := list()
	if err != nil {
		return nil, fmt.Errorf("usbmux listing failed: %w", err)
	}
	devices := map[string]int{}
	for _, d := range l.DeviceList {
		udid := d.Properties.SerialNumber
		if _, seen := devices[udid]; !seen && d.Properties.ConnectionType == "USB" {
			devices[udid] = d.DeviceID
		}
	}
	return devices, nil
}
