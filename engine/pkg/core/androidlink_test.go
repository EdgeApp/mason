package core

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"testing"
)

// linkShell records each command and answers from a queue of replies, the
// last repeating.
type linkShell struct {
	cmds    []string
	replies []linkReply
}

type linkReply struct {
	out string
	err error
}

func (s *linkShell) Shell(cmd string) (string, error) {
	s.cmds = append(s.cmds, cmd)
	r := linkReply{}
	if len(s.replies) > 0 {
		r = s.replies[0]
		if len(s.replies) > 1 {
			s.replies = s.replies[1:]
		}
	}
	return r.out, r.err
}

const (
	plainEdge   = "am start -a android.intent.action.VIEW -d 'edge://x'"
	packageEdge = "am start -a android.intent.action.VIEW -p 'co.a' -d 'edge://x' 2>&1"
	unresolved  = "Starting: Intent { act=android.intent.action.VIEW dat=edge://x/... pkg=co.a }\nError: Activity not started, unable to resolve Intent { act=android.intent.action.VIEW dat=edge://x/... flg=0x10000000 pkg=co.a }"
)

func TestAndroidOpenLinkNoPackage(t *testing.T) {
	sh := &linkShell{replies: []linkReply{{out: "Error: Activity not started, unable to resolve Intent"}}}
	if err := AndroidOpenLink(sh, "edge://x", "", false, false); err != nil {
		t.Fatalf("err = %v, want nil (no package ignores the output, as before)", err)
	}
	if len(sh.cmds) != 1 || sh.cmds[0] != plainEdge {
		t.Errorf("commands = %q, want [%q]", sh.cmds, plainEdge)
	}
}

func TestAndroidOpenLinkBrowser(t *testing.T) {
	sh := &linkShell{}
	if err := AndroidOpenLink(sh, "https://x", "", false, true); err != nil {
		t.Fatal(err)
	}
	want := "am start -a android.intent.action.VIEW -c android.intent.category.BROWSABLE -d 'https://x'"
	if len(sh.cmds) != 1 || sh.cmds[0] != want {
		t.Errorf("commands = %q, want [%q]", sh.cmds, want)
	}
	sh = &linkShell{}
	if err := AndroidOpenLink(sh, "edge://x", "co.a", true, true); err != nil {
		t.Fatal(err)
	}
	want = "am start -a android.intent.action.VIEW -c android.intent.category.BROWSABLE -p 'co.a' -d 'edge://x' 2>&1"
	if len(sh.cmds) != 1 || sh.cmds[0] != want {
		t.Errorf("commands = %q, want [%q]", sh.cmds, want)
	}
}

func TestAndroidOpenLinkNoPackageShellError(t *testing.T) {
	sh := &linkShell{replies: []linkReply{{err: errors.New("exit status 1")}}}
	err := AndroidOpenLink(sh, "edge://x", "", false, false)
	if err == nil || err.Error() != "Failed to open link: exit status 1" {
		t.Errorf("err = %v, want today's \"Failed to open link: exit status 1\"", err)
	}
}

func TestAndroidOpenLinkPackageStarts(t *testing.T) {
	for _, out := range []string{
		"Starting: Intent { act=android.intent.action.VIEW dat=edge://x/... pkg=co.a }",
		"Starting: Intent { … }\nWarning: Activity not started, its current task has been brought to the front",
	} {
		for _, explicit := range []bool{true, false} {
			sh := &linkShell{replies: []linkReply{{out: out}}}
			if err := AndroidOpenLink(sh, "edge://x", "co.a", explicit, false); err != nil {
				t.Errorf("explicit=%v out=%q: err = %v", explicit, out, err)
			}
			if len(sh.cmds) != 1 || sh.cmds[0] != packageEdge {
				t.Errorf("explicit=%v: commands = %q, want [%q]", explicit, sh.cmds, packageEdge)
			}
		}
	}
}

func TestAndroidOpenLinkExplicitUnresolved(t *testing.T) {
	sh := &linkShell{replies: []linkReply{{out: unresolved}}}
	err := AndroidOpenLink(sh, "edge://x", "co.a", true, false)
	if err == nil {
		t.Fatal("err = nil, want a failure naming the package and link")
	}
	for _, want := range []string{"co.a", "edge://x", "Error: Activity not started, unable to resolve Intent"} {
		if !strings.Contains(err.Error(), want) {
			t.Errorf("err %q does not contain %q", err, want)
		}
	}
	if len(sh.cmds) != 1 {
		t.Errorf("commands = %q, want the -p start only", sh.cmds)
	}
}

func TestAndroidOpenLinkDefaultUnresolvedFallsBack(t *testing.T) {
	sh := &linkShell{replies: []linkReply{{out: unresolved}, {out: "Starting: Intent"}}}
	if err := AndroidOpenLink(sh, "edge://x", "co.a", false, false); err != nil {
		t.Fatalf("err = %v, want the plain start's success", err)
	}
	if len(sh.cmds) != 2 || sh.cmds[0] != packageEdge || sh.cmds[1] != plainEdge {
		t.Errorf("commands = %q, want [%q %q]", sh.cmds, packageEdge, plainEdge)
	}
}

func TestAndroidOpenLinkExplicitShellError(t *testing.T) {
	sh := &linkShell{replies: []linkReply{{err: errors.New("error: device offline")}}}
	err := AndroidOpenLink(sh, "edge://x", "co.a", true, false)
	want := "openLink: am start -p co.a edge://x failed: error: device offline"
	if err == nil || err.Error() != want {
		t.Errorf("err = %v, want %q (a transport failure is not a missing activity)", err, want)
	}
	if len(sh.cmds) != 1 {
		t.Errorf("commands = %q, want one", sh.cmds)
	}
	// A non-zero am exit reaches Shell the way runADB returns it: no
	// output, and am's merged output in the error's text, on the error's
	// first line when am printed nothing before it.
	for _, text := range []string{unresolved, "Error: Activity not started, unable to resolve Intent"} {
		sh = &linkShell{replies: []linkReply{{err: adbError(packageEdge, text)}}}
		err = AndroidOpenLink(sh, "edge://x", "co.a", true, false)
		if err == nil || !strings.HasPrefix(err.Error(), "openLink: no activity in co.a opens edge://x: Error: Activity not started") {
			t.Errorf("output %q: err = %v, want the no-activity wording with am's line", text, err)
		}
		if len(sh.cmds) != 1 {
			t.Errorf("commands = %q, want one", sh.cmds)
		}
	}
}

// adbError is the error AndroidDevice.Shell returns when the device
// command exits non-zero: runADB's "adb shell <cmd>: exit status 1:
// <output>", with no output beside it.
func adbError(cmd, output string) error {
	return fmt.Errorf("adb shell %s: %w: %s", cmd, errors.New("exit status 1"), output)
}

func TestAndroidOpenLinkDefaultUnresolvedShellErrorFallsBack(t *testing.T) {
	sh := &linkShell{replies: []linkReply{{err: adbError(packageEdge, unresolved)}, {}}}
	if err := AndroidOpenLink(sh, "edge://x", "co.a", false, false); err != nil {
		t.Fatalf("err = %v, want the plain start's success", err)
	}
	if len(sh.cmds) != 2 || sh.cmds[1] != plainEdge {
		t.Errorf("commands = %q, want the plain start second", sh.cmds)
	}
}

func TestAndroidOpenLinkDefaultShellErrorFails(t *testing.T) {
	for _, shellErr := range []error{
		errors.New("adb shell am start: exit status 1: error: device offline"),
		errors.New("adb shell am start: signal: killed: "),
		context.DeadlineExceeded,
	} {
		sh := &linkShell{replies: []linkReply{{err: shellErr}, {}}}
		err := AndroidOpenLink(sh, "edge://x", "co.a", false, false)
		if err == nil || !errors.Is(err, shellErr) || !strings.HasPrefix(err.Error(), "openLink: am start -p co.a edge://x failed: ") {
			t.Errorf("err = %v, want the -p start's failure wrapping %v", err, shellErr)
		}
		if len(sh.cmds) != 1 {
			t.Errorf("commands = %q, want only the -p start (the intent may already be delivered)", sh.cmds)
		}
	}
}
