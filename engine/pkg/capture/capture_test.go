package capture_test

import (
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/capture"
	"github.com/devicelab-dev/maestro-runner/pkg/capture/quicktime"
)

// quicktime.Result is capture.StartResult, so QuickTime's callers and the
// CoreDevice route share one result type.
func TestStartResultIsQuickTimeResult(t *testing.T) {
	at := time.Unix(1, 0)
	var q quicktime.Result = capture.StartResult{Found: true, At: at, Match: "screen"}
	var r capture.StartResult = q
	if !r.Found || !r.At.Equal(at) || r.Match != "screen" || r.Err != nil {
		t.Fatalf("result %+v", r)
	}
}
