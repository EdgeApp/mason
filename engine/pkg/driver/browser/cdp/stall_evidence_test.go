package cdp

import (
	"context"
	"fmt"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/core"
	"github.com/go-rod/rod"
	"github.com/go-rod/rod/lib/proto"
)

// countCaptures replaces the capture's seams with ones that count the
// screen captures.
func countCaptures(t *testing.T) *atomic.Int32 {
	t.Helper()
	var shots atomic.Int32
	oldList, oldScreens, oldTree := listHostWindows, captureScreens, processTree
	listHostWindows = func(context.Context) (*hostWindows, error) { return nil, nil }
	captureScreens = func(context.Context, int) ([][]byte, error) {
		shots.Add(1)
		return [][]byte{[]byte("png")}, nil
	}
	processTree = func(context.Context, int) map[int]bool { return nil }
	t.Cleanup(func() { listHostWindows, captureScreens, processTree = oldList, oldScreens, oldTree })
	return &shots
}

// With the capture off (the executor's ArtifactNever), a headed run-out
// wait gets no evidence and a stall an empty Stalled one, and neither
// takes a screenshot; turned back on, both capture.
func TestStall_EvidenceOff(t *testing.T) {
	shots := countCaptures(t)
	d := &Driver{config: Config{StallTimeout: 50 * time.Millisecond}}
	runOut := func() *core.CommandResult {
		return errorResult(fmt.Errorf("wait: %w", context.DeadlineExceeded), "Element is not visible")
	}
	if !d.SetStallEvidence(false) || d.SetStallEvidence(false) {
		t.Fatal("SetStallEvidence's previous setting")
	}
	if r := d.watch(tapText("x", 10), runOut); r.Evidence != nil {
		t.Fatalf("a run-out wait with the capture off: %+v", r.Evidence)
	}
	release := make(chan struct{})
	r := d.watch(tapText("x", 10), func() *core.CommandResult { <-release; return &core.CommandResult{Success: true} })
	se := stallOf(r)
	if se == nil || r.Evidence == nil || !r.Evidence.Stalled || len(r.Evidence.Screens) != 0 || r.Evidence.Window.State != "" ||
		strings.Contains(r.Message, "captured") {
		t.Fatalf("a stall with the capture off: %+v %+v", r, r.Evidence)
	}
	close(release)
	if shots.Load() != 0 {
		t.Fatalf("%d screenshots with the capture off", shots.Load())
	}

	if d.SetStallEvidence(true) {
		t.Fatal("SetStallEvidence's previous setting")
	}
	if r := d.watch(tapText("x", 10), runOut); r.Evidence == nil || len(r.Evidence.Screens) != 1 {
		t.Fatalf("a run-out wait with the capture on: %+v", r.Evidence)
	}
	release = make(chan struct{})
	r = d.watch(tapText("x", 10), func() *core.CommandResult { <-release; return &core.CommandResult{Success: true} })
	close(release)
	if stallOf(r) == nil || r.Evidence == nil || len(r.Evidence.Screens) != 1 || !strings.Contains(r.Message, "captured") {
		t.Fatalf("a stall with the capture on: %+v", r)
	}
	if shots.Load() != 2 {
		t.Fatalf("%d screenshots with the capture on", shots.Load())
	}
}

// A stall's capture never reads d.page while the stuck step may assign it
// (run with -race): the stall, the step behind it and CaptureStall all use
// the page the stuck step started on, though it has since switched tabs.
func TestStall_CaptureUsesTheStuckStepsPage(t *testing.T) {
	countCaptures(t)
	d := &Driver{config: Config{StallTimeout: 50 * time.Millisecond}}
	d.page = &rod.Page{TargetID: "first"}
	release, finish := make(chan struct{}), make(chan struct{})
	r := d.watch(tapText("x", 10), func() *core.CommandResult {
		<-release
		d.page = &rod.Page{TargetID: "second"} // openTab, switchTab, closeTab
		<-finish
		return &core.CommandResult{Success: true}
	})
	if stallOf(r) == nil || r.Evidence == nil || !r.Evidence.Stalled {
		t.Fatalf("no stall: %+v", r)
	}
	d.stall.mu.Lock()
	stuck := d.stall.stuck
	d.stall.mu.Unlock()
	if stuck == nil || stuck.target != proto.TargetTargetID("first") {
		t.Fatalf("stuck %+v", stuck)
	}
	close(release) // the stuck step now switches tabs, unordered with the reads below
	next := d.watch(tapText("y", 10), func() *core.CommandResult { return &core.CommandResult{Success: true} })
	if se := stallOf(next); se == nil || se.Behind != "tapOn" || next.Evidence == nil || !next.Evidence.Stalled {
		t.Fatalf("the step behind: %+v", next)
	}
	if ev, err := d.CaptureStall(context.Background()); err != nil || len(ev.Screens) != 1 {
		t.Fatalf("CaptureStall while stuck: %+v %v", ev, err)
	}
	close(finish)
	if _, ok := d.waitStuck(5 * time.Second); !ok {
		t.Fatal("the stuck step never returned")
	}
	if d.pageTarget() != "second" {
		t.Fatalf("after the stuck step returned: %q", d.pageTarget())
	}
}
