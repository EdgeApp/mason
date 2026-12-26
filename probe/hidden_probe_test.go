package cdp

import (
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/flow"
	"github.com/go-rod/rod/lib/proto"
)

// A hidden tab's screenshot, after another client resized the page and let go.
func TestHiddenProbe(t *testing.T) {
	d, err := New(Config{Headless: true, URL: "data:text/html,<p>hi", ViewportW: 390, ViewportH: 844})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = d.Close() })
	hung := map[string]int{}
	const runs = 8
	for _, mode := range []string{"plain", "resized", "resized+shot"} {
		for i := 0; i < runs; i++ {
			open := func() {
				if r := d.Execute(&flow.OpenTabStep{BaseStep: flow.BaseStep{StepType: flow.StepOpenTab}, URL: "data:text/html,<p>tab"}); r.Error != nil {
					t.Fatal(r.Error)
				}
			}
			open()
			page := d.page
			a, err := proto.TargetAttachToTarget{TargetID: page.TargetID, Flatten: true}.Call(d.browser)
			if err != nil {
				t.Fatal(err)
			}
			other := d.browser.PageFromSession(a.SessionID)
			if mode != "plain" {
				if err := (proto.EmulationSetDeviceMetricsOverride{Width: 1100, Height: 700, DeviceScaleFactor: 1}).Call(other); err != nil {
					t.Fatal(err)
				}
				time.Sleep(200 * time.Millisecond)
			}
			if mode == "resized+shot" {
				if _, err := d.Screenshot(); err != nil {
					t.Fatal(err)
				}
			}
			open()
			if mode != "plain" {
				_ = proto.EmulationClearDeviceMetricsOverride{}.Call(other)
			}
			if err := d.makeCurrent(page); err != nil {
				t.Fatal(err)
			}
			done := make(chan error, 1)
			start := time.Now()
			go func() { _, err := d.Screenshot(); done <- err }()
			select {
			case err := <-done:
				t.Logf("%s %d: %v in %v", mode, i, err, time.Since(start).Round(time.Millisecond))
			case <-time.After(15 * time.Second):
				hung[mode]++
				t.Logf("%s %d: HUNG", mode, i)
				_ = proto.TargetActivateTarget{TargetID: page.TargetID}.Call(d.browser)
				select {
				case err := <-done:
					t.Logf("  released by activating the tab: %v", err)
				case <-time.After(5 * time.Second):
					t.Fatalf("%s: still hung once the tab was activated; hung so far %v", mode, hung)
				}
			}
		}
	}
	t.Logf("RESULT hung of %d each: %v", runs, hung)
}
