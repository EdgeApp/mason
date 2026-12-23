package quicktime

// identity.go: which capture device is a phone's. The helper reports the
// capture devices it sees and decides nothing; the rules here decide, from
// that list, usbmux's USB listings and the devices' names. They are pure Go
// and build everywhere, so they are tested on every platform.
//
// macOS gives a phone's capture device an ID that says nothing of the phone's
// UDID. The ID lasts, so a phone whose capture device was once proven
// (learn.go) is matched by it (memory.go). Where nothing can be learned only
// the name can tell. A name can belong to another phone, one whose own
// capture device is missing included, so a result that is not clear is
// refused: the engine never guesses.

import (
	"context"
	"fmt"
	"regexp"
	"slices"
	"strings"

	"github.com/devicelab-dev/maestro-runner/pkg/capture"
)

// Phone is the iPhone or iPad a capture is opened for.
type Phone struct {
	UDID string
	// LockdownName is the name lockdown gives, which can be an old one after
	// a rename. It is used where Names has no answer.
	LockdownName string
	// Names returns the current name of every device devicectl lists, by
	// UDID. nil, or a failure, leaves LockdownName.
	Names func(context.Context) (map[string]string, error)
}

// captureDevice is one capture device, as the helper reports it.
type captureDevice struct {
	ID   string `json:"id"` // AVCaptureDevice.uniqueID
	Name string `json:"name"`
}

// usbView is what one open has read of usbmux's USB devices.
type usbView struct {
	first    map[string]bool // the first listing that answered, nil before
	seen     map[string]bool // every device in any listing
	now      map[string]int  // the latest listing, UDID to DeviceID
	answered bool            // the latest listing answered
	err      error           // why it did not
}

// add records a listing.
func (u *usbView) add(devices map[string]int, err error) {
	u.now, u.err, u.answered = devices, err, err == nil
	if err != nil {
		return
	}
	if u.seen == nil {
		u.first, u.seen = map[string]bool{}, map[string]bool{}
		for udid := range devices {
			u.first[udid] = true
		}
	}
	for udid := range devices {
		u.seen[udid] = true
	}
}

// lists reports whether the latest listing has udid.
func (u *usbView) lists(udid string) bool {
	_, ok := u.now[udid]
	return u.answered && ok
}

// allBack reports whether every phone the open knows of is present: usbmux
// lists udid and every device of the first listing, and there are at least as
// many capture devices as USB ones. A phone switching to its capture
// configuration leaves USB and returns, so before this a missing device may
// still come.
func (u *usbView) allBack(udid string, captureDevices int) bool {
	if !u.lists(udid) {
		return false
	}
	for d := range u.first {
		if !u.lists(d) {
			return false
		}
	}
	return captureDevices >= len(u.now)
}

// evidence is everything one open knows when it matches its phone.
type evidence struct {
	udid     string
	lockdown string
	known    string          // the ID remembered for the phone's capture device, or ""
	learnErr error           // why its capture device cannot be learned, nil when it can
	devices  []captureDevice // listed now
	seen     []captureDevice // listed at any time since the open began
	usb      usbView
	names    map[string]string // devicectl's, nil without an answer
	namesErr error
}

// name is the phone's current name: devicectl's, else lockdown's.
func (e *evidence) name() string {
	if n := e.names[e.udid]; n != "" {
		return n
	}
	return e.lockdown
}

// normalizedID is an ID without its dashes and case.
func normalizedID(id string) string {
	return strings.ToLower(strings.ReplaceAll(id, "-", ""))
}

// bySerial is the capture device whose unique ID is id, whatever its dashes
// and case.
func bySerial(id string, devices []captureDevice) (captureDevice, bool) {
	want := normalizedID(id)
	for _, d := range devices {
		if normalizedID(d.ID) == want {
			return d, true
		}
	}
	return captureDevice{}, false
}

var defaultNameRe = regexp.MustCompile(`(?i)^(iPhone|iPad)( \(\d+\))?$`)

// isDefaultName reports whether name is one iOS gives a device nobody named
// ("iPhone", "iPad (2)"), so any other phone may have it too.
func isDefaultName(name string) bool {
	return defaultNameRe.MatchString(strings.TrimSpace(name))
}

// named are the listed capture devices with the phone's current name.
func (e *evidence) named() []captureDevice {
	var named []captureDevice
	for _, d := range e.devices {
		if name := e.name(); name != "" && d.Name == name {
			named = append(named, d)
		}
	}
	return named
}

// alone matches a phone that is the only USB iOS device the open has seen, to
// the only capture device listed, when that has the phone's name.
func (e *evidence) alone() (captureDevice, bool) {
	named := e.named()
	if !e.usb.lists(e.udid) || len(e.usb.seen) != 1 || len(e.devices) != 1 || len(named) != 1 {
		return captureDevice{}, false
	}
	return named[0], true
}

// absent is the failure of a phone that cannot be matched now, by any rule,
// and is not re-enumerated either: no capture device is listed, or usbmux
// does not list the phone. nil when it is present.
func (e *evidence) absent() error {
	if len(e.devices) == 0 {
		return e.missing("none is listed")
	}
	if !e.usb.lists(e.udid) {
		return e.missing("")
	}
	return nil
}

// byName matches the phone by its current name, once the list is settled or
// the search is over:
//
//   - alone: the phone is the only USB iOS device the open has seen, and the
//     only capture device listed has its name (a default name too);
//   - unique: devicectl names every USB iOS device the open has seen, the
//     phone's name is not a default one and no other of them has it, and
//     exactly one capture device has it.
//
// Anything else is an *capture.Unavailable that says what was searched and
// seen.
func (e *evidence) byName() (captureDevice, error) {
	if err := e.absent(); err != nil {
		return captureDevice{}, err
	}
	if d, ok := e.alone(); ok {
		return d, nil
	}
	name, named := e.name(), e.named()
	var sharing, unnamed []string
	for _, udid := range sortedKeys(e.usb.seen) {
		n, ok := e.names[udid]
		switch {
		case !ok:
			unnamed = append(unnamed, udid)
		case udid != e.udid && n == name:
			sharing = append(sharing, udid)
		}
	}
	switch {
	case isDefaultName(name):
		if len(e.usb.seen) > 1 || len(e.devices) > 1 {
			return captureDevice{}, e.ambiguous("that is a default name, and it is not the only iOS device")
		}
	case len(sharing) > 0:
		return captureDevice{}, e.ambiguous("another USB iOS device has that name: " + strings.Join(sharing, ", "))
	case len(named) > 1:
		return captureDevice{}, e.ambiguous(fmt.Sprintf("%d capture devices have that name", len(named)))
	case len(named) == 1 && len(unnamed) == 0:
		return named[0], nil
	}
	switch {
	case len(named) == 0:
		return captureDevice{}, e.missing("none has that name")
	case e.namesErr != nil:
		return captureDevice{}, e.missing("devicectl did not confirm the name: " + e.namesErr.Error())
	}
	return captureDevice{}, e.missing("devicectl does not name USB device " + strings.Join(unnamed, ", "))
}

// missing is the no-capture-device failure; why, when not empty, says why
// the rest settled nothing.
func (e *evidence) missing(why string) error {
	if why != "" {
		why = " (" + why + ")"
	}
	looked := "its serial number"
	if e.known != "" {
		looked = e.known + " (learned)"
	}
	return &capture.Unavailable{Reason: capture.ReasonNoCaptureDevice, Message: fmt.Sprintf(
		"no capture device for %s (%q): looked for %s, then by name%s; %s; is it connected over USB, unlocked and trusted?",
		e.udid, e.name(), looked, why, e.found())}
}

// ambiguous is the ambiguous-device-name failure.
func (e *evidence) ambiguous(why string) error {
	return &capture.Unavailable{Reason: capture.ReasonAmbiguousDeviceName, Message: fmt.Sprintf(
		"cannot tell which capture device is %s (%q): %s; %s; rename the phone (Settings > General > About > Name)",
		e.udid, e.name(), why, e.found())}
}

// found describes the devices the open saw, for a failure's message. A
// device that is no longer listed is marked gone.
func (e *evidence) found() string {
	listed := "no"
	switch {
	case e.usb.err != nil:
		listed = "no answer (" + e.usb.err.Error() + ")"
	case !e.usb.answered:
		listed = "no answer"
	case e.usb.lists(e.udid):
		listed = "yes"
	}
	var usb []string
	for _, udid := range sortedKeys(e.usb.seen) {
		if udid == e.udid {
			continue
		}
		d := udid
		if n := e.names[udid]; n != "" {
			d = fmt.Sprintf("%q %s", n, udid)
		}
		if e.usb.answered && !e.usb.lists(udid) {
			d += " (gone)"
		}
		usb = append(usb, d)
	}
	var seen []string
	for _, d := range e.seen {
		s := fmt.Sprintf("%q %s", d.Name, d.ID)
		if !slices.Contains(e.devices, d) {
			s += " (gone)"
		}
		seen = append(seen, s)
	}
	msg := fmt.Sprintf("usbmux lists it: %s; other USB iOS devices seen: %s; capture devices seen: %s",
		listed, orNone(usb), orNone(seen))
	if e.learnErr != nil {
		msg = "its capture device cannot be learned: " + e.learnErr.Error() + "; " + msg
	}
	return msg
}

// see adds the listed devices to the ones seen since the open began. A
// device that was renamed meanwhile keeps one entry, under its new name.
func (e *evidence) see(devices []captureDevice) {
	e.devices = devices
	for _, d := range devices {
		if i := slices.IndexFunc(e.seen, func(s captureDevice) bool { return s.ID == d.ID }); i >= 0 {
			e.seen[i] = d
		} else {
			e.seen = append(e.seen, d)
		}
	}
}

func orNone(list []string) string {
	if len(list) == 0 {
		return "none"
	}
	return strings.Join(list, ", ")
}

func sortedKeys(set map[string]bool) []string {
	keys := make([]string, 0, len(set))
	for k := range set {
		keys = append(keys, k)
	}
	slices.Sort(keys)
	return keys
}
