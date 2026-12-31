package executor

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/devicelab-dev/maestro-runner/pkg/core"
	"github.com/devicelab-dev/maestro-runner/pkg/flow"
)

// switchFrameDriver has frames: its hierarchy is the frame's, and its page's
// another.
type switchFrameDriver struct {
	mockDriver
	switched []*flow.SwitchFrameStep
	page     func() ([]byte, error)
}

func (d *switchFrameDriver) SwitchFrame(s *flow.SwitchFrameStep) *core.CommandResult {
	d.switched = append(d.switched, s)
	return &core.CommandResult{Success: true}
}

func (d *switchFrameDriver) PageHierarchy() ([]byte, error) { return d.page() }

func TestSwitchFrame_ReachesTheDriver(t *testing.T) {
	d := &switchFrameDriver{mockDriver: mockDriver{platformFunc: platform("web", false)}}
	s := deviceSession(t, wrappedDriver{d}, SessionConfig{Env: map[string]string{"HOST": "embed.test", "NAME": "card", "EMPTY": ""}})
	for _, y := range []string{
		"switchFrame: https://${HOST}/*",
		"switchFrame:\n  selector:\n    name: ${NAME}",
		"switchFrame:\n  selector:\n    testId: ${NAME}",
		"switchFrame:\n  selector:\n    title: ${NAME}",
		"runFlow:\n  commands:\n    - switchFrame:\n        url: https://${HOST}/x\n    - switchFrame:\n        top: true",
	} {
		if out := s.Execute(context.Background(), mustStep(t, y)); !out.Success {
			t.Fatalf("%s: %+v %+v", y, out, out.Error)
		}
	}
	if len(d.switched) != 6 || d.switched[0].URL != "https://embed.test/*" || d.switched[1].Selector.Name != "card" ||
		d.switched[2].Selector.TestID != "card" || d.switched[3].Selector.Title != "card" || d.switched[4].URL != "https://embed.test/x" || !d.switched[5].Top {
		t.Fatalf("the driver got %+v", d.switched)
	}
	for _, y := range []string{"switchFrame: ${EMPTY}", "switchFrame: ${EMPTY}*", "switchFrame: https://${EMPTY}/*", "switchFrame:\n  url: x\n  top: true", "switchFrame:\n  selector:\n    role: button"} {
		if out := s.Execute(context.Background(), mustStep(t, y)); out.Success || out.Code != codeUsage || !strings.Contains(out.Error.Message, "switchFrame") {
			t.Errorf("%s: %+v %+v", y, out, out.Error)
		}
	}
	if len(d.switched) != 6 {
		t.Error("a refused step reached the driver")
	}
}

// A loop's next pass expands the step again.
func TestSwitchFrame_ExpandsAgainInALoop(t *testing.T) {
	d := &switchFrameDriver{mockDriver: mockDriver{platformFunc: platform("web", false)}}
	s := deviceSession(t, wrappedDriver{d}, SessionConfig{})
	mustRun(t, s, `repeat:
  times: 2
  commands:
    - evalScript: ${output.i = (output.i || 0) + 1}
    - switchFrame: https://x.test/card/${output.i}
    - switchFrame: {selector: {name: "card${output.i}"}}`)
	if len(d.switched) != 4 {
		t.Fatalf("%d switches", len(d.switched))
	}
	for i, n := range []string{"1", "2"} {
		if url, name := d.switched[2*i].URL, d.switched[2*i+1].Selector.Name; url != "https://x.test/card/"+n || name != "card"+n {
			t.Errorf("pass %s switched to %q and %q", n, url, name)
		}
	}
}

func TestSwitchFrameUnsupported(t *testing.T) {
	for _, p := range []string{"android", "ios", "tvos", "macos"} {
		d, ran := recorder(p)
		s := deviceSession(t, d, SessionConfig{})
		for _, y := range []string{"switchFrame: https://embed.test/*", "switchFrame:\n  top: true"} {
			out := s.Execute(context.Background(), mustStep(t, y))
			if out.Success || out.Code != codeUnsupported || !strings.Contains(out.Error.Message, "has no frames; only the browser does") || len(*ran) != 0 {
				t.Fatalf("%s %s: %+v %+v", p, y, out, out.Error)
			}
			t.Logf("%s, %s: %s %s", p, strings.Join(strings.Fields(y), " "), out.Code, out.Error.Message)
		}
	}
}

// A tap in a frame is judged by the whole page: one that removes the frame,
// or changes only the page around it, is not repeated.
func TestSwitchFrame_TapIsJudgedByThePage(t *testing.T) {
	gone := fmt.Errorf("the frame: %w", core.ErrFrameGone)
	for _, c := range []struct {
		name       string
		page       string // after the tap; "page" before
		frame      error  // of the driver's hierarchy after the tap
		opts       tapOptions
		wantTapped int
	}{
		{"removes the frame", "page without it", gone, tapOptions{RetryTapIfNoChange: boolPtr(true)}, 1},
		{"changes the page only", "page changed", nil, tapOptions{RetryTapIfNoChange: boolPtr(true)}, 1},
		{"changes nothing", "page", nil, tapOptions{RetryTapIfNoChange: boolPtr(true)}, 2},
		{"removes the frame, settling", "page without it", gone, tapOptions{RetryTapIfNoChange: boolPtr(true), WaitToSettleTimeoutMs: 500}, 1},
		{"changes nothing, settling", "page", nil, tapOptions{RetryTapIfNoChange: boolPtr(true), WaitToSettleTimeoutMs: 500}, 2},
	} {
		t.Run(c.name, func(t *testing.T) {
			tapped := 0
			d := &switchFrameDriver{}
			d.executeFunc = func(flow.Step) *core.CommandResult { tapped++; return &core.CommandResult{Success: true} }
			d.hierarchyFunc = func() ([]byte, error) {
				if tapped > 0 && c.frame != nil {
					return nil, c.frame
				}
				return []byte("frame"), nil
			}
			d.page = func() ([]byte, error) {
				if tapped > 0 {
					return []byte(c.page), nil
				}
				return []byte("page"), nil
			}
			fr := &FlowRunner{ctx: context.Background(), driver: d}
			if r := fr.executeTapWithOptions(&flow.TapOnStep{}, c.opts); !r.Success || tapped != c.wantTapped {
				t.Errorf("tapped %d times, want %d (%+v)", tapped, c.wantTapped, r)
			}
		})
	}
}

// A failure in a frame that is gone keeps the page's hierarchy, and any
// other the frame's.
func TestSwitchFrame_FailureHierarchy(t *testing.T) {
	for want, frame := range map[string]error{"<the frame/>": nil, "<the page/>": fmt.Errorf("x: %w", core.ErrFrameGone)} {
		d := &switchFrameDriver{page: func() ([]byte, error) { return []byte("<the page/>"), nil }}
		d.platformFunc = platform("web", false)
		d.executeFunc = func(flow.Step) *core.CommandResult {
			return &core.CommandResult{Message: "gone", Error: core.ErrFrameGone}
		}
		d.hierarchyFunc = func() ([]byte, error) {
			if frame != nil {
				return nil, frame
			}
			return []byte("<the frame/>"), nil
		}
		dir := reportDir(t)
		s, err := NewSession(context.Background(), d, RunnerConfig{OutputDir: dir, Artifacts: ArtifactOnFailure}, SessionConfig{})
		if err != nil {
			t.Fatal(err)
		}
		if out := s.Execute(context.Background(), mustStep(t, "assertVisible: x")); out.Success {
			t.Fatal("the step succeeded")
		}
		s.Close()
		found := false
		_ = filepath.Walk(dir, func(p string, info os.FileInfo, err error) error {
			if err == nil && !info.IsDir() {
				data, _ := os.ReadFile(p)
				found = found || string(data) == want
			}
			return nil
		})
		if !found {
			t.Errorf("no file of the report holds %s", want)
		}
	}
}
