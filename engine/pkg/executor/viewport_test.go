package executor

import (
	"context"
	"strings"
	"testing"
)

// setViewport reaches a browser's driver and no other, on both routes a step
// takes to the driver.
func TestSetViewport_BrowserOnly(t *testing.T) {
	const step = "setViewport: {width: 1440, height: 900}"
	for _, platform := range []string{"web", "android", "ios", "macos"} {
		for route, src := range map[string]string{"direct": step, "nested": "repeat: {times: 1, commands: [{" + step + "}]}"} {
			d := newEmulatingDriver(platform)
			out := textSizeSession(t, d, nil).Execute(context.Background(), mustStep(t, src))
			if platform == "web" {
				if !out.Success || !strings.Contains(d.seen(), "setViewport") {
					t.Errorf("web, %s: %+v, calls %q", route, out, d.seen())
				}
				continue
			}
			if out.Success || !strings.Contains(out.Message, "only a browser's viewport can be set, this device is "+platform) || strings.Contains(d.seen(), "setViewport") {
				t.Errorf("%s, %s: %+v, calls %q", platform, route, out, d.seen())
			}
			if route == "direct" && out.Code != codeUnsupported {
				t.Errorf("%s: code %s", platform, out.Code)
			}
		}
	}
}
