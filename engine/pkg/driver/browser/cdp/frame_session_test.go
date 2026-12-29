//go:build !windows

package cdp

import (
	"context"
	"testing"
	"time"

	"github.com/go-rod/rod/lib/proto"
)

// The steps of a selected frame beside the rest of the session: a page of
// another size, the network log, and a crash.

// A step whose time ends while it attaches to a frame leaves no session open.
func TestFrame_LeavesNoSessionWhenItsTimeEnds(t *testing.T) {
	b := newFrameBrowser(t, true)
	b.serve("/still", "still")
	b.open(`<iframe src="{embed}/still"></iframe>`)
	var id proto.TargetTargetID
	b.eventually("the frame has a target", func() bool {
		targets, err := proto.TargetGetTargets{}.Call(b.browser)
		if err != nil {
			t.Fatal(err)
		}
		for _, target := range targets.TargetInfos {
			if target.Type == "iframe" && target.URL == b.url("{embed}/still") {
				id = target.TargetID
			}
		}
		return id != ""
	})
	cut := 0
	for i := range 60 {
		ctx, cancel := context.WithCancel(b.page.GetContext())
		b.calls.set(func() {
			b.calls.fail = func(call cdpCall) error {
				if call.method == "Target.attachToTarget" {
					time.AfterFunc(time.Duration(i)*20*time.Microsecond, cancel)
				}
				return nil
			}
		})
		if _, err := b.openTarget(ctx, id); err != nil {
			cut++
		}
		cancel()
		b.calls.set(func() { b.calls.fail = nil })
		b.dropFrameSessions()
	}
	if cut == 0 {
		t.Error("no attach was cut short")
	}
	b.holdsSessions(0)
}
