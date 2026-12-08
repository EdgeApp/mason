package cdp

import (
	"encoding/json"
	"testing"

	"github.com/devicelab-dev/maestro-runner/pkg/core"
	"github.com/go-rod/rod/lib/proto"
)

// MaestroDWindows answers, as recorded on a Mac, with fake owners and
// pids: the browser (pid 4100, its GPU helper 4101) at 100,100 1000x800.
const (
	windowsVisible = `{"screenRecording":"granted","displays":1,"screenLocked":false,"windows":[
		{"pid":90,"owner":"Window Server","layer":2147483630,"x":0,"y":0,"w":1728,"h":1117,"onScreen":true,"alpha":1},
		{"pid":91,"owner":"Control Center","layer":25,"x":1500,"y":0,"w":40,"h":24,"onScreen":true,"alpha":1},
		{"pid":92,"owner":"Window Server","layer":24,"x":0,"y":0,"w":1728,"h":24,"onScreen":true,"alpha":1},
		{"pid":94,"owner":"Notification Center","layer":21,"x":0,"y":0,"w":1728,"h":1117,"onScreen":true,"alpha":1},
		{"pid":93,"owner":"Dock","layer":20,"x":0,"y":0,"w":1728,"h":1117,"onScreen":true,"alpha":1},
		{"pid":93,"owner":"Dock","layer":20,"x":0,"y":1040,"w":1728,"h":77,"onScreen":true,"alpha":1},
		{"pid":4100,"owner":"Google Chrome","layer":0,"x":100,"y":100,"w":1000,"h":800,"onScreen":true,"alpha":1},
		{"pid":500,"owner":"Finder","layer":0,"x":50,"y":50,"w":600,"h":400,"onScreen":true,"alpha":1}]}`
	// TextEdit over the left 40% of the window.
	windowsCovered = `{"screenRecording":"granted","displays":2,"windows":[
		{"pid":92,"owner":"Window Server","layer":24,"x":0,"y":0,"w":1728,"h":24,"onScreen":true,"alpha":1},
		{"pid":700,"owner":"TextEdit","layer":0,"x":0,"y":100,"w":500,"h":800,"onScreen":true,"alpha":1},
		{"pid":700,"owner":"TextEdit","layer":0,"x":100,"y":100,"w":300,"h":400,"onScreen":true,"alpha":1},
		{"pid":701,"owner":"Overlay","layer":3,"x":0,"y":0,"w":1728,"h":1117,"onScreen":true,"alpha":0},
		{"pid":94,"owner":"Notification Center","layer":21,"x":0,"y":0,"w":1728,"h":1117,"onScreen":true,"alpha":1},
		{"pid":4100,"owner":"Google Chrome","layer":0,"x":100,"y":100,"w":1000,"h":800,"onScreen":true,"alpha":1}]}`
	// A popup of the browser's own process tree in front of it.
	windowsOwnPopup = `{"screenRecording":"denied","displays":1,"windows":[
		{"pid":4101,"owner":"Google Chrome Helper","layer":0,"x":200,"y":200,"w":300,"h":300,"onScreen":true,"alpha":1},
		{"pid":4100,"owner":"Google Chrome","layer":0,"x":100,"y":100,"w":1000,"h":800,"onScreen":true,"alpha":1}]}`
	// The browser's window is not on screen (another Space).
	windowsOffScreen = `{"screenRecording":"granted","displays":1,"windows":[
		{"pid":500,"owner":"Finder","layer":0,"x":50,"y":50,"w":600,"h":400,"onScreen":true,"alpha":1}]}`
	windowsLocked = `{"screenRecording":"granted","displays":0,"screenLocked":true,"windows":[
		{"pid":95,"owner":"loginwindow","layer":2000,"x":0,"y":0,"w":1728,"h":1117,"onScreen":true,"alpha":1},
		{"pid":4100,"owner":"Google Chrome","layer":0,"x":100,"y":100,"w":1000,"h":800,"onScreen":true,"alpha":1}]}`
)

func hostFixture(t *testing.T, s string) *hostWindows {
	t.Helper()
	var h hostWindows
	if err := json.Unmarshal([]byte(s), &h); err != nil {
		t.Fatal(err)
	}
	return &h
}

func cdpWindow(state proto.BrowserWindowState) *proto.BrowserGetWindowForTargetResult {
	left, top, w, h := 100, 100, 1000, 800
	return &proto.BrowserGetWindowForTargetResult{WindowID: 7,
		Bounds: &proto.BrowserBounds{Left: &left, Top: &top, Width: &w, Height: &h, WindowState: state}}
}

func TestClassifyWindow(t *testing.T) {
	chrome := map[int]bool{4100: true, 4101: true}
	normal := cdpWindow(proto.BrowserWindowStateNormal)

	st := classifyWindow(false, normal, hostFixture(t, windowsVisible), chrome)
	if st.State != core.WindowVisible || st.CoveredBy != nil || st.ScreenRecording != "granted" || st.WindowID != 7 ||
		st.Bounds == nil || *st.Bounds != (core.WindowBounds{X: 100, Y: 100, Width: 1000, Height: 800}) || st.CDPState != "normal" {
		t.Errorf("visible (menu bar, Dock, Notification Center and Window Server do not cover; Finder is behind): %+v", st)
	}

	st = classifyWindow(false, normal, hostFixture(t, windowsCovered), chrome)
	if st.State != core.WindowCovered || len(st.CoveredBy) != 1 || st.CoveredBy[0] != "TextEdit" || st.CoveredFraction != 0.4 || st.Displays != 2 {
		t.Errorf("covered: %+v", st)
	}

	// A floating window (layer 3) of another app still covers it.
	floating := `{"screenRecording":"granted","displays":1,"windows":[
		{"pid":800,"owner":"Stickies","layer":3,"x":100,"y":100,"w":500,"h":800,"onScreen":true,"alpha":1},
		{"pid":4100,"owner":"Google Chrome","layer":0,"x":100,"y":100,"w":1000,"h":800,"onScreen":true,"alpha":1}]}`
	st = classifyWindow(false, normal, hostFixture(t, floating), chrome)
	if st.State != core.WindowCovered || len(st.CoveredBy) != 1 || st.CoveredBy[0] != "Stickies" || st.CoveredFraction != 0.5 {
		t.Errorf("floating window covers: %+v", st)
	}

	st = classifyWindow(false, normal, hostFixture(t, windowsOwnPopup), chrome)
	if st.State != core.WindowVisible || st.ScreenRecording != "denied" {
		t.Errorf("its own popup does not cover; denied is kept: %+v", st)
	}

	st = classifyWindow(false, cdpWindow(proto.BrowserWindowStateMinimized), hostFixture(t, windowsOffScreen), chrome)
	if st.State != core.WindowMinimized || st.CDPState != "minimized" {
		t.Errorf("minimized: %+v", st)
	}

	st = classifyWindow(false, normal, hostFixture(t, windowsOffScreen), chrome)
	if st.State != core.WindowHidden || st.Note == "" || st.Note == "the screen is locked" {
		t.Errorf("hidden: %+v", st)
	}

	st = classifyWindow(false, normal, hostFixture(t, windowsLocked), chrome)
	if st.State != core.WindowHidden || !st.ScreenLocked || st.Note != "the screen is locked" || st.CoveredBy != nil {
		t.Errorf("locked (the lock screen is not an app covering it): %+v", st)
	}
	if st := classifyWindow(false, cdpWindow(proto.BrowserWindowStateMinimized), hostFixture(t, windowsLocked), chrome); st.State != core.WindowMinimized {
		t.Errorf("minimized while locked: %+v", st)
	}

	if st := classifyWindow(true, nil, nil, nil); st.State != core.WindowHeadless || st.Note != "" {
		t.Errorf("headless: %+v", st)
	}
	if st := classifyWindow(false, nil, hostFixture(t, windowsVisible), chrome); st.State != core.WindowHeadless || st.Note == "" || st.ScreenRecording != "granted" {
		t.Errorf("no window: %+v", st)
	}
	if st := classifyWindow(false, normal, nil, nil); st.State != core.WindowVisible || st.Note == "" {
		t.Errorf("CDP alone: %+v", st)
	}
	if st := classifyWindow(false, &proto.BrowserGetWindowForTargetResult{WindowID: 3}, hostFixture(t, windowsVisible), chrome); st.State != core.WindowVisible || st.Bounds != nil {
		t.Errorf("no bounds: the frontmost window of the tree: %+v", st)
	}
}

func TestBrowserWindowPrefersMatchingBounds(t *testing.T) {
	ws := []hostWindow{
		{PID: 1, Layer: 0, X: 0, Y: 0, W: 10, H: 10},
		{PID: 1, Layer: 0, X: 100, Y: 102, W: 1000, H: 798},
		{PID: 1, Layer: 3, X: 100, Y: 100, W: 1000, H: 800},
	}
	b := &core.WindowBounds{X: 100, Y: 100, Width: 1000, Height: 800}
	if got := browserWindow(ws, map[int]bool{1: true}, b); got != 1 {
		t.Errorf("got %d", got)
	}
	if got := browserWindow(ws, map[int]bool{2: true}, b); got != -1 {
		t.Errorf("another tree: %d", got)
	}
}

func TestUnionArea(t *testing.T) {
	rs := []rect{{0, 0, 10, 10}, {5, 5, 15, 15}}
	if got := unionArea(rs); got != 175 {
		t.Errorf("union %v", got)
	}
	if _, ok := intersect(rect{0, 0, 1, 1}, rect{2, 2, 3, 3}); ok {
		t.Error("disjoint rectangles intersect")
	}
}
