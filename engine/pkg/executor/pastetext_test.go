package executor

import (
	"context"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/core"
	"github.com/devicelab-dev/maestro-runner/pkg/flow"
	"github.com/devicelab-dev/maestro-runner/pkg/report"
)

// TestPasteTextTypesCopiedTextBeforeTheDriver: a flow's copiedText (from
// copyTextFrom) is typed with inputText and the driver's pasteText, which
// pastes the device pasteboard, is not reached; without copiedText the
// driver's pasteText runs.
func TestPasteTextTypesCopiedTextBeforeTheDriver(t *testing.T) {
	for _, tc := range []struct {
		name  string
		steps []flow.Step
		want  string
	}{
		{
			name: "copiedText",
			steps: []flow.Step{
				&flow.CopyTextFromStep{BaseStep: flow.BaseStep{StepType: flow.StepCopyTextFrom}, Selector: flow.Selector{Text: "Source"}},
				&flow.PasteTextStep{BaseStep: flow.BaseStep{StepType: flow.StepPasteText}},
			},
			want: "copyTextFrom inputText(copied value)",
		},
		{
			name:  "pasteboard",
			steps: []flow.Step{&flow.PasteTextStep{BaseStep: flow.BaseStep{StepType: flow.StepPasteText}}},
			want:  "pasteText",
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var calls []string
			driver := &mockDriver{executeFunc: func(step flow.Step) *core.CommandResult {
				switch s := step.(type) {
				case *flow.CopyTextFromStep:
					calls = append(calls, "copyTextFrom")
					return &core.CommandResult{Success: true, Data: "copied value", Duration: time.Millisecond}
				case *flow.InputTextStep:
					calls = append(calls, fmt.Sprintf("inputText(%s)", s.Text))
				case *flow.PasteTextStep:
					calls = append(calls, "pasteText")
					return &core.CommandResult{Success: true, Message: "Pasted the device pasteboard", Duration: time.Millisecond}
				}
				return &core.CommandResult{Success: true, Duration: time.Millisecond}
			}}
			runner := New(driver, RunnerConfig{
				OutputDir: t.TempDir(), Artifacts: ArtifactNever,
				Device: report.Device{ID: "test", Platform: "ios"}, App: report.App{ID: "com.test"},
				RunnerVersion: "1.0.0", DriverName: "mock",
			})
			result, err := runner.Run(context.Background(), []flow.Flow{{SourcePath: "paste.yaml", Config: flow.Config{Name: "paste"}, Steps: tc.steps}})
			if err != nil {
				t.Fatal(err)
			}
			if result.Status != report.StatusPassed {
				t.Errorf("status = %v", result.Status)
			}
			if got := strings.Join(calls, " "); got != tc.want {
				t.Errorf("driver calls = %q, want %q", got, tc.want)
			}
		})
	}
}
