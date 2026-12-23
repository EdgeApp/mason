package quicktime

import (
	"errors"
	"strings"
	"testing"

	"github.com/devicelab-dev/maestro-runner/pkg/capture"
)

const (
	udidA = "00008120-000A11CE0000B0B1"
	udidB = "00008120-000B0B0000A11CE2"
	udidC = "00008120-000C0C0000A11CE3"
	idA   = "11111111-2222-4333-8444-555555555555"
	idB   = "66666666-7777-4888-8999-000000000000"
)

// view is a usbView after the given listings.
func view(listings ...[]string) usbView {
	var u usbView
	for _, l := range listings {
		m := map[string]int{}
		for i, udid := range l {
			m[udid] = i + 1
		}
		u.add(m, nil)
	}
	return u
}

func TestBySerial(t *testing.T) {
	devices := []captureDevice{{idB, "Bench"}, {strings.ToLower(strings.ReplaceAll(udidA, "-", "")), "iPhone"}}
	if d, ok := bySerial(udidA, devices); !ok || d != devices[1] {
		t.Fatalf("got %v %v", d, ok)
	}
	if d, ok := bySerial(udidB, devices); ok {
		t.Fatalf("matched %v", d)
	}
}

func TestIsDefaultName(t *testing.T) {
	for name, want := range map[string]bool{
		"iPhone": true, "ipad": true, "iPhone (2)": true, " iPad (13) ": true,
		"iPhone2": false, "My iPhone": false, "iPhone (a)": false, "iPod": false, "": false,
	} {
		if got := isDefaultName(name); got != want {
			t.Errorf("isDefaultName(%q) = %v", name, got)
		}
	}
}

// U3: the name rules accept a lone phone and a unique name, and refuse
// everything else.
func TestByName(t *testing.T) {
	bench := captureDevice{idA, "Bench"}
	other := captureDevice{idB, "Desk"}
	cases := []struct {
		name    string
		e       evidence
		want    string // the matched ID, or ""
		reason  string
		message string
	}{
		{name: "a lone phone with a default name", want: idA,
			e: evidence{lockdown: "iPhone", devices: []captureDevice{{idA, "iPhone"}}, usb: view([]string{udidA})}},
		{name: "a lone phone matched by devicectl's name", want: idA,
			e: evidence{lockdown: "iPhone", devices: []captureDevice{bench}, usb: view([]string{udidA}), names: map[string]string{udidA: "Bench"}}},
		{name: "a unique name", want: idA,
			e: evidence{devices: []captureDevice{bench, other}, usb: view([]string{udidA, udidB}), names: map[string]string{udidA: "Bench", udidB: "Desk"}}},
		{name: "a unique name with one USB device and two capture devices", want: idA,
			e: evidence{devices: []captureDevice{bench, other}, usb: view([]string{udidA}), names: map[string]string{udidA: "Bench"}}},

		{name: "a default name with two USB devices", reason: capture.ReasonAmbiguousDeviceName, message: "that is a default name",
			e: evidence{lockdown: "iPhone", devices: []captureDevice{{idA, "iPhone"}}, usb: view([]string{udidA, udidB})}},
		{name: "a numbered default name", reason: capture.ReasonAmbiguousDeviceName, message: "that is a default name",
			e: evidence{devices: []captureDevice{{idA, "iPhone (2)"}, other}, usb: view([]string{udidA, udidB}), names: map[string]string{udidA: "iPhone (2)", udidB: "Desk"}}},
		{name: "a default name in lower case", reason: capture.ReasonAmbiguousDeviceName, message: "that is a default name",
			e: evidence{devices: []captureDevice{{idA, "ipad"}, other}, usb: view([]string{udidA}), names: map[string]string{udidA: "ipad"}}},
		{name: "a default name with a USB device that left", reason: capture.ReasonAmbiguousDeviceName, message: "(gone)",
			e: evidence{lockdown: "iPhone", devices: []captureDevice{{idB, "iPhone"}}, usb: view([]string{udidA, udidB}, []string{udidA})}},
		{name: "two phones with one name, both listed", reason: capture.ReasonAmbiguousDeviceName, message: "another USB iOS device has that name: " + udidB,
			e: evidence{devices: []captureDevice{bench, {idB, "Bench"}}, usb: view([]string{udidA, udidB}), names: map[string]string{udidA: "Bench", udidB: "Bench"}}},
		{name: "two phones with one name, one listed", reason: capture.ReasonAmbiguousDeviceName, message: "another USB iOS device has that name",
			e: evidence{devices: []captureDevice{{idB, "Bench"}}, usb: view([]string{udidA, udidB}), names: map[string]string{udidA: "Bench", udidB: "Bench"}}},
		{name: "two phones with one name, the other gone from usbmux", reason: capture.ReasonAmbiguousDeviceName, message: `"Bench" ` + udidB + " (gone)",
			e: evidence{devices: []captureDevice{{idB, "Bench"}}, usb: view([]string{udidA, udidB}, []string{udidA}), names: map[string]string{udidA: "Bench", udidB: "Bench"}}},
		{name: "two capture devices with the name", reason: capture.ReasonAmbiguousDeviceName, message: "2 capture devices have that name",
			e: evidence{devices: []captureDevice{bench, {idB, "Bench"}}, usb: view([]string{udidA}), names: map[string]string{udidA: "Bench"}}},

		{name: "no capture device", reason: capture.ReasonNoCaptureDevice, message: "capture devices seen: none",
			e: evidence{lockdown: "Bench", usb: view([]string{udidA})}},
		{name: "the phone is not on USB", reason: capture.ReasonNoCaptureDevice, message: "usbmux lists it: no;",
			e: evidence{lockdown: "Bench", devices: []captureDevice{bench}, usb: view([]string{udidB})}},
		{name: "another device's name", reason: capture.ReasonNoCaptureDevice, message: "(none has that name)",
			e: evidence{lockdown: "Bench", devices: []captureDevice{other}, usb: view([]string{udidA})}},
		{name: "no name at all", reason: capture.ReasonNoCaptureDevice, message: "(none has that name)",
			e: evidence{devices: []captureDevice{{idA, ""}}, usb: view([]string{udidA})}},
		{name: "a USB device devicectl does not name", reason: capture.ReasonNoCaptureDevice, message: "(devicectl does not name USB device " + udidC + ")",
			e: evidence{devices: []captureDevice{bench, other}, usb: view([]string{udidA, udidC}), names: map[string]string{udidA: "Bench"}}},
		{name: "devicectl failed", reason: capture.ReasonNoCaptureDevice, message: "(devicectl did not confirm the name: broke)",
			e: evidence{lockdown: "Bench", devices: []captureDevice{bench, other}, usb: view([]string{udidA, udidB}), namesErr: errors.New("broke")}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			tc.e.udid = udidA
			tc.e.see(tc.e.devices)
			d, err := tc.e.byName()
			if d.ID != tc.want || (err == nil) != (tc.want != "") {
				t.Fatalf("matched %v, %v", d, err)
			}
			if err != nil && (capture.ReasonOf(err, "") != tc.reason || !strings.Contains(err.Error(), tc.message) || !strings.Contains(err.Error(), udidA)) {
				t.Fatalf("%v; want %s with %q", err, tc.reason, tc.message)
			}
		})
	}
}

// U3: the two failures' whole text.
func TestFailureMessages(t *testing.T) {
	e := evidence{udid: udidA, lockdown: "iPhone", usb: view([]string{udidA, udidB}, []string{udidA}), names: map[string]string{udidB: "Bench"}}
	e.see([]captureDevice{{idA, "Old name"}, {idB, "Bench"}})
	e.see([]captureDevice{{idA, "iPhone"}})
	message := func(err error) string {
		var u *capture.Unavailable
		if !errors.As(err, &u) {
			t.Fatalf("%v", err)
		}
		return u.Message
	}
	found := `usbmux lists it: yes; other USB iOS devices seen: "Bench" ` + udidB + ` (gone); capture devices seen: "iPhone" ` + idA + `, "Bench" ` + idB + ` (gone); `
	if got, want := message(e.ambiguous("why")), `cannot tell which capture device is `+udidA+` ("iPhone"): why; `+found+`rename the phone (Settings > General > About > Name)`; got != want {
		t.Errorf("ambiguous:\n got %s\nwant %s", got, want)
	}
	if got, want := message(e.missing("")), `no capture device for `+udidA+` ("iPhone"): looked for its serial number, then by name; `+found+`is it connected over USB, unlocked and trusted?`; got != want {
		t.Errorf("missing:\n got %s\nwant %s", got, want)
	}
	e = evidence{udid: udidA}
	if got := message(e.missing("")); !strings.Contains(got, "usbmux lists it: no answer; other USB iOS devices seen: none; capture devices seen: none;") {
		t.Errorf("nothing seen: %s", got)
	}
	e.usb.add(nil, errors.New("down"))
	if got := message(e.missing("")); !strings.Contains(got, "usbmux lists it: no answer (down)") {
		t.Errorf("usbmux down: %s", got)
	}
}

func TestUSBView_AllBack(t *testing.T) {
	for _, tc := range []struct {
		name    string
		usb     usbView
		devices int
		want    bool
	}{
		{"all present", view([]string{udidA, udidB}), 2, true},
		{"a capture device missing", view([]string{udidA, udidB}), 1, false},
		{"more capture devices than USB ones", view([]string{udidA}), 2, true},
		{"another phone still away", view([]string{udidA, udidB}, []string{udidA}), 2, false},
		{"this phone away", view([]string{udidA, udidB}, []string{udidB}), 2, false},
		{"it returned", view([]string{udidA, udidB}, []string{udidB}, []string{udidA, udidB}), 2, true},
		{"nothing read", usbView{}, 2, false},
	} {
		if got := tc.usb.allBack(udidA, tc.devices); got != tc.want {
			t.Errorf("%s: %v", tc.name, got)
		}
	}
	u := view([]string{udidA})
	u.add(nil, errors.New("down"))
	if u.allBack(udidA, 1) || !u.seen[udidA] {
		t.Error("a listing that failed says nothing")
	}
}
