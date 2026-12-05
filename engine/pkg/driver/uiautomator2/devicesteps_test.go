package uiautomator2

import (
	"errors"
	"reflect"
	"strings"
	"testing"

	"github.com/devicelab-dev/maestro-runner/pkg/core"
	"github.com/devicelab-dev/maestro-runner/pkg/flow"
)

// recShell answers dumpsys with out and records every command.
type recShell struct {
	cmds []string
	out  string
}

func (r *recShell) Shell(cmd string) (string, error) {
	r.cmds = append(r.cmds, cmd)
	return r.out, nil
}

func TestEscapeKeyCode(t *testing.T) {
	for _, k := range []string{"escape", "esc", "ESCAPE"} {
		if got := mapKeyCode(k); got != 111 {
			t.Fatalf("%s = %d", k, got)
		}
	}
}

func TestSetStatusBarThroughDemoMode(t *testing.T) {
	sh := &recShell{}
	d := New(&MockUIA2Client{}, nil, sh)
	r := d.Execute(&flow.SetStatusBarStep{Mode: "demo"})
	if !r.Success || len(sh.cmds) != 6 || sh.cmds[2] != "am broadcast -a com.android.systemui.demo -e command clock -e hhmm 0941" ||
		!strings.Contains(sh.cmds[3], "battery -e level 100 ") {
		t.Fatalf("%+v %q", r, sh.cmds)
	}
	if r := (New(&MockUIA2Client{}, nil, nil)).Execute(&flow.SetStatusBarStep{Mode: "live"}); r.Success {
		t.Fatalf("no shell: %+v", r)
	}
}

// U4: keyboardVisible reads both dumps in one shell call and answers the
// keyboard's state, frame and bottom inset; hidden leaves the frame out.
func TestKeyboardVisible(t *testing.T) {
	shown := "mInputShown=true\n" + core.AndroidIMESplit + "\n" +
		"    mViewVisibility=0x0\n    touchable region=SkRegion((0,1496,1080,2400))\n" +
		"    Frames: parent=[0,132][1080,2400] display=[0,132][1080,2400] frame=[0,132][1080,2400]\n" +
		"    isOnScreen=true\n    isVisible=true\n"
	sh := &recShell{out: shown}
	d := New(&MockUIA2Client{}, nil, sh)
	r := d.Execute(&flow.KeyboardVisibleStep{})
	want := map[string]any{"visible": true, "state": "shown", "bottomInset": 904,
		"frame": core.Bounds{X: 0, Y: 1496, Width: 1080, Height: 904}}
	if !r.Success || !reflect.DeepEqual(r.Data, want) || len(sh.cmds) != 1 || sh.cmds[0] != core.AndroidIMECommand {
		t.Fatalf("%+v %q", r, sh.cmds)
	}
	sh.out = "mInputShown=false\n" + core.AndroidIMESplit + "\n    mViewVisibility=0x8\n" +
		"    touchable region=SkRegion((0,2274,1080,2400))\n    isOnScreen=false\n"
	r = d.Execute(&flow.KeyboardVisibleStep{})
	if !r.Success || !reflect.DeepEqual(r.Data, map[string]any{"visible": false, "state": "hidden", "bottomInset": 0}) {
		t.Fatalf("%+v", r)
	}
	if r := (New(&MockUIA2Client{}, nil, nil)).Execute(&flow.KeyboardVisibleStep{}); r.Success || r.Error == nil || !strings.Contains(r.Message, "adb shell") {
		t.Fatalf("no shell: %+v", r)
	}
	bad := &failShell{err: errors.New("device offline")}
	d = New(&MockUIA2Client{}, nil, bad)
	if r := d.Execute(&flow.KeyboardVisibleStep{}); r.Success || !strings.Contains(r.Message, "device offline") {
		t.Fatalf("dumpsys error: %+v", r)
	}
}

// failShell fails every command.
type failShell struct{ err error }

func (f *failShell) Shell(string) (string, error) { return "", f.err }

func TestSampleProbeUsesTheShell(t *testing.T) {
	sh := &recShell{out: "TOTAL PSS: 10"}
	d := New(&MockUIA2Client{}, nil, sh)
	probe, err := d.SampleProbe(core.SampleMemory, "com.x")
	if err != nil {
		t.Fatal(err)
	}
	if v, err := probe(); err != nil || v != 10240 || sh.cmds[0] != "dumpsys meminfo 'com.x'" {
		t.Fatalf("%v %v %q", v, err, sh.cmds)
	}
	if _, err := (New(&MockUIA2Client{}, nil, nil)).SampleProbe(core.SampleCPU, "com.x"); err == nil {
		t.Fatal("no shell")
	}
}
