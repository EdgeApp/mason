package emulator

import (
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/execbound"
)

func TestRunningAVDsBySerial(t *testing.T) {
	scriptExec(t, func(name string, args []string) (string, bool) {
		if len(args) == 1 && args[0] == "devices" {
			return "List of devices attached\nemulator-5554\tdevice\nemulator-5556\tdevice\nemulator-5558\toffline\n" +
				"emulator-5560\tdevice\nR58M00TEST\tdevice\n\n", true
		}
		switch args[1] {
		case "emulator-5554":
			return "Pixel_8_API_35\n", true
		case "emulator-5556":
			return "202611080630-maestroDHub", true
		case "emulator-5560":
			return "", false // still booting
		}
		t.Errorf("unexpected call %v", args)
		return "", false
	})
	got, complete := RunningAVDsBySerial()
	if complete {
		t.Error("complete, with one that did not say")
	}
	want := map[string]string{"emulator-5554": "Pixel_8_API_35", "emulator-5556": "202611080630-maestroDHub"}
	if len(got) != len(want) {
		t.Fatalf("got %v, want %v", got, want)
	}
	for k, v := range want {
		if got[k] != v {
			t.Errorf("%s = %q, want %q", k, got[k], v)
		}
	}
}

func TestRunningAVDsBySerial_EmptyNameAndNoAdb(t *testing.T) {
	scriptExec(t, func(name string, args []string) (string, bool) {
		if args[0] == "devices" {
			return "emulator-5554\tdevice\n", true
		}
		return "  \n", true
	})
	if got, complete := RunningAVDsBySerial(); len(got) != 0 || complete {
		t.Errorf("an empty avd_name is left out: %v, complete %t", got, complete)
	}
	for list, want := range map[string]bool{"emulator-5554\toffline\n": false, "R58M00TEST\toffline\n": true, "\n": true} {
		scriptExec(t, func(string, []string) (string, bool) { return "List of devices attached\n" + list, true })
		if got, complete := RunningAVDsBySerial(); len(got) != 0 || complete != want {
			t.Errorf("%q: %v, complete %t", list, got, complete)
		}
	}
	scriptExec(t, func(string, []string) (string, bool) { return "", false })
	if got, complete := RunningAVDsBySerial(); got == nil || len(got) != 0 || complete {
		t.Errorf("adb failing gives an empty map: %#v, complete %t", got, complete)
	}
}

// hangingTools makes every tool hang, past a shortened listing bound.
func hangingTools(t *testing.T) {
	t.Helper()
	withFakeExec(t, func(string, ...string) *exec.Cmd { return exec.Command("sleep", "5") })
	prev := execbound.ListingTimeout
	execbound.ListingTimeout = 50 * time.Millisecond
	t.Cleanup(func() { execbound.ListingTimeout = prev })
}

func TestAVDListingsGiveUpOnHungTools(t *testing.T) {
	sdk := t.TempDir()
	t.Setenv("ANDROID_HOME", sdk)
	if err := os.MkdirAll(filepath.Join(sdk, "emulator"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(sdk, "emulator", "emulator"), nil, 0o755); err != nil {
		t.Fatal(err)
	}
	hangingTools(t)
	start := time.Now()
	if _, err := ListAVDs(); !errors.Is(err, execbound.ErrTimeout) {
		t.Errorf("ListAVDs: %v", err)
	}
	if got, complete := RunningAVDsBySerial(); len(got) != 0 || complete {
		t.Errorf("RunningAVDsBySerial = %v, complete %t", got, complete)
	}
	if d := time.Since(start); d > 3*time.Second {
		t.Errorf("took %v", d)
	}
}
