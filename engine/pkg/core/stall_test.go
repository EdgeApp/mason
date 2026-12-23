package core

import (
	"testing"
	"time"
)

func TestStallErrorMessages(t *testing.T) {
	for _, tc := range []struct {
		err  *StallError
		want string
	}{
		{&StallError{Step: "tapOn", Elapsed: 60*time.Second + 300*time.Millisecond, Captured: "the screen and window state were captured"},
			"browser command tapOn stalled for 1m0s; the screen and window state were captured"},
		{&StallError{Step: "closeTab", Elapsed: time.Second, Did: "the tab was closed", Captured: "the screen was captured"}, "browser command closeTab stalled for 1s; the tab was closed; the screen was captured"},
		{&StallError{Step: "tapOn", Elapsed: 412 * time.Millisecond}, "browser command tapOn stalled for 412ms"},
		{&StallError{Step: "assertVisible", Elapsed: 32 * time.Second, Behind: "tapOn"}, "browser command assertVisible stalled for 32s waiting behind tapOn"},
		{&StallError{Step: "tapOn", Elapsed: time.Second, Behind: "tapOn"}, "browser command tapOn stalled for 1s"},
		{&StallError{Step: "screenshot", Behind: "tapOn", Pending: true}, "browser is stalled on tapOn"},
	} {
		if got := tc.err.Error(); got != tc.want {
			t.Errorf("got %q, want %q", got, tc.want)
		}
	}
}
