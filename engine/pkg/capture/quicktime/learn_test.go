package quicktime

import (
	"errors"
	"maps"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// U5: what a run proves, and what it does not.
func TestLearningVerdict(t *testing.T) {
	const idNew = "99999999-aaaa-4bbb-8ccc-dddddddddddd"
	bench, desk := captureDevice{idA, "Bench"}, captureDevice{idB, "Desk"}
	before := []captureDevice{bench, desk}
	usb := map[string]int{udidA: 1, udidB: 2}
	good := map[string]int{udidA: 7, udidB: 2}
	for _, tc := range []struct {
		name       string
		ctl        string            // devicectl's name, default Bench
		lists      [][]captureDevice // after the re-enumeration; default: A leaves and returns
		usb        map[string]int    // usbmux at the end; default good
		remembered string            // the UDID that has idA in the memory
		why        string            // empty: idA is proven
	}{
		{name: "the good case"},
		{name: "remembered for this phone", remembered: udidA},
		{name: "none left", lists: [][]captureDevice{before}, why: "0 capture devices left"},
		{name: "two left", lists: [][]captureDevice{{}, before}, why: "2 capture devices left"},
		{name: "did not return", lists: [][]captureDevice{{desk}}, why: idA + " left with it and did not return"},
		{name: "another ID returned", lists: [][]captureDevice{{desk}, {desk, {idNew, "Bench"}}}, why: "did not return"},
		{name: "another phone's DeviceID changed", usb: map[string]int{udidA: 7, udidB: 8}, why: "another USB iOS device left USB too: " + udidB},
		{name: "another phone is gone", usb: map[string]int{udidA: 7}, why: "left USB too: " + udidB},
		{name: "this phone is not listed at the end", usb: map[string]int{udidB: 2}, why: "usbmux does not list it"},
		{name: "this phone's did not change", usb: usb, why: "DeviceID is still 1"},
		{name: "remembered for another", remembered: udidB, why: "was remembered as that of " + udidB},
		{name: "the name is another's", ctl: "Desk", why: idB + " is the one with its name"},
		{name: "no name from devicectl", ctl: "-"},
		{name: "a name two have", ctl: "Desk", lists: [][]captureDevice{{desk}, {bench, desk, {idNew, "Desk"}}}},
		{name: "another phone is plugged in", lists: [][]captureDevice{{desk}, {desk, {idNew, "Other"}}, {bench, desk, {idNew, "Other"}}},
			usb: map[string]int{udidA: 7, udidB: 2, udidC: 9}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			name := tc.ctl
			switch name {
			case "":
				name = "Bench"
			case "-":
				name = ""
			}
			l := newLearning(udidA, name, usb, before)
			lists, after := tc.lists, tc.usb
			if lists == nil {
				lists = [][]captureDevice{{desk}, before}
			}
			if after == nil {
				after = good
			}
			for _, list := range lists {
				l.list(list)
			}
			l.listing(after, nil)
			memory := map[string]memoryEntry{udidC: {Capture: idNew}}
			if tc.remembered != "" {
				memory[tc.remembered] = memoryEntry{Capture: strings.ToUpper(idA)}
			}
			id, owner, why := l.verdict(memory)
			if tc.why == "" && (id != idA || why != "") || tc.why != "" && (id != "" || !strings.Contains(why, tc.why)) {
				t.Errorf("got %q, %q", id, why)
			}
			if want := map[bool]string{true: udidB}[tc.remembered == udidB]; owner != want {
				t.Errorf("owner %q, want %q", owner, want)
			}
		})
	}
}

// The phone is back once its DeviceID changed, or once it is listed after an
// answered listing without it. A failed listing says nothing.
func TestLearningBack(t *testing.T) {
	usb := map[string]int{udidA: 1}
	l := newLearning(udidA, "", usb, nil)
	l.listing(nil, errors.New("no answer"))
	if l.listing(usb, nil); l.back() {
		t.Error("its old entry is still listed")
	}
	if l.listing(map[string]int{}, nil); l.back() {
		t.Error("it is gone")
	}
	if l.listing(usb, nil); !l.back() {
		t.Error("listed again")
	}
	l = newLearning(udidA, "", usb, nil)
	if l.listing(map[string]int{udidA: 2}, nil); !l.back() {
		t.Error("another DeviceID")
	}
	if got := l.others(); got != "none" {
		t.Errorf("others %q", got)
	}
}

// Only the one capture device that left with the phone is waited for: once a
// second one has left, the run has failed and holds USB no longer.
func TestLearningAwaited(t *testing.T) {
	a, b := captureDevice{idA, "iPhone"}, captureDevice{idB, "iPhone"}
	l := newLearning(udidA, "", map[string]int{udidA: 1}, []captureDevice{a, b})
	for _, tc := range []struct {
		list []captureDevice
		want bool
	}{
		{[]captureDevice{a, b}, false},
		{[]captureDevice{b}, true},
		{[]captureDevice{a, b}, false},
		{[]captureDevice{b}, true},
		{nil, false},
		{[]captureDevice{b}, false},
	} {
		if l.list(tc.list); l.awaited() != tc.want {
			t.Errorf("after the list %v: awaited %v", tc.list, !tc.want)
		}
	}
}

// U7: the memory file.
func TestMemoryFile(t *testing.T) {
	path := filepath.Join(t.TempDir(), "cache", memoryFile)
	if got := readMemory(path); got == nil || len(got) != 0 {
		t.Errorf("no file: %v", got)
	}
	at := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	want := map[string]memoryEntry{udidA: {idA, at}, udidB: {idB, at}}
	for udid, e := range want {
		if err := changeMemory(path, func(m map[string]memoryEntry) { m[udid] = e }); err != nil {
			t.Fatal(err)
		}
	}
	if got := readMemory(path); !maps.Equal(got, want) {
		t.Errorf("got %v", got)
	}
	if fi, err := os.Stat(path); err != nil || fi.Mode().Perm() != 0o600 {
		t.Errorf("mode %v %v", fi.Mode(), err)
	}
	if left, _ := filepath.Glob(filepath.Join(filepath.Dir(path), ".*")); len(left) != 0 {
		t.Errorf("left behind %v", left)
	}
	for _, bad := range []string{"{", `{"version":2,"devices":{"x":{"capture":"y"}}}`, "null"} {
		if err := os.WriteFile(path, []byte(bad), 0o600); err != nil {
			t.Fatal(err)
		}
		if got := readMemory(path); len(got) != 0 {
			t.Errorf("%s: %v", bad, got)
		}
	}
	if err := changeMemory(path, func(m map[string]memoryEntry) { m[udidA] = memoryEntry{idA, at} }); err != nil {
		t.Fatal(err)
	}
	b, _ := os.ReadFile(path)
	if got, want := strings.TrimSpace(string(b)), `{"version":1,"devices":{"`+udidA+`":{"capture":"`+idA+`","learnedAt":"2026-01-01T00:00:00Z"}}}`; got != want {
		t.Errorf("file %s", got)
	}
	// Nothing can be written under a file, nor over a directory.
	if err := changeMemory(filepath.Join(path, "x"), func(map[string]memoryEntry) {}); err == nil {
		t.Error("wrote under a file")
	}
	if err := changeMemory(filepath.Dir(path), func(map[string]memoryEntry) {}); err == nil {
		t.Error("wrote over a directory")
	}
	if left, _ := filepath.Glob(filepath.Join(filepath.Dir(filepath.Dir(path)), ".*")); len(left) != 0 {
		t.Errorf("left behind %v", left)
	}
}

// The USB gate: runs are alone, and a shared ticket waits for at most the run
// in progress and one queued ahead of it.
func TestUSBGate(t *testing.T) {
	var g usbGate
	var told []string
	enter := func(use gateUse, name string) *gateTicket {
		return g.enter(use, func() { told = append(told, name) })
	}
	run1, run2, run3 := g.enter(gateLearn, nil), g.enter(gateLearn, nil), g.enter(gateLearn, nil)
	o1, o2, s1 := enter(gateOpen, "o1"), enter(gateOpen, "o2"), enter(gateStop, "s1")
	gone := enter(gateStop, "gone")
	if !run1.granted || run2.granted || o1.granted || s1.granted {
		t.Fatal("run 1 is not alone")
	}
	g.leave(gone) // it gives its place up
	g.leave(run1)
	if !run2.granted || o1.granted || s1.granted {
		t.Fatal("run 2 was ahead of the others")
	}
	g.leave(run2)
	if run3.granted || strings.Join(told, " ") != "o1 s1" {
		t.Fatalf("one open and the stop go before run 3: %v", told)
	}
	s2 := enter(gateStop, "s2")
	g.leave(o1)
	if run3.granted || s2.granted || !o2.granted {
		t.Fatal("the second open goes once the first is done; run 3 is ahead of s2")
	}
	g.leave(s1)
	g.leave(o2)
	if !run3.granted || s2.granted {
		t.Fatal("run 3 has its turn, alone")
	}
	g.leave(run3)
	if !s2.granted {
		t.Fatal("s2 has its turn")
	}
	o3, o4 := enter(gateOpen, "o3"), enter(gateOpen, "o4")
	s3 := enter(gateStop, "s3")
	if !o3.granted || o4.granted || !s3.granted {
		t.Fatal("a stop does not wait for an open, and an open does")
	}
	for _, held := range []*gateTicket{o3, o4, s2, s3} {
		if g.free() {
			t.Fatal("free while held")
		}
		g.leave(held)
	}
	if !g.free() {
		t.Fatalf("not free: %+v", g)
	}
}
