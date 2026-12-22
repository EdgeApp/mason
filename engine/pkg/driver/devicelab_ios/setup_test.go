package devicelab_ios

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

// --- #118: fast-exiting xcodebuild must surface its real error, not "stalled" ---

func TestExitedBeforeReadyError_XcodebuildErrorIsPermanent(t *testing.T) {
	logPath := filepath.Join(t.TempDir(), "runner.log")
	content := "noise\nxcodebuild: error: Unable to find a device matching the provided destination specifier\n"
	if err := os.WriteFile(logPath, []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}

	err := exitedBeforeReadyError(logPath, "", fmt.Errorf("exit status 70"))
	if err == nil {
		t.Fatal("expected error, got nil")
	}
	if !strings.Contains(err.Error(), "Unable to find a device") {
		t.Errorf("expected the real xcodebuild error to surface, got: %v", err)
	}
	var perm *permanentStartupError
	if !errors.As(err, &perm) {
		t.Errorf("expected permanentStartupError (skips retries), got %T: %v", err, err)
	}
}

const ineligibleLog = "2026-12-19 10:00:00.000 xcodebuild[1:2] Writing error result bundle\n" +
	"xcodebuild: error: Unable to find a destination matching the provided destination specifier:\n" +
	"\t\t{ id:00008120-0011223344556677 }\n" +
	"\n" +
	"\tIneligible destinations for the \"WebDriverAgentRunner\" scheme:\n" +
	"\t\t{ platform:iOS, arch:arm64e, id:00008120-0011223344556677, name:Lab iPhone, error:Lab iPhone is not available because it is unpaired. Pair with the device in the Xcode Devices Window, and respond to any pairing prompts on the device. }\n" +
	"\t\t{ platform:iOS, id:dvtdevice-DVTiPhonePlaceholder-iphoneos:placeholder, name:Any iOS Device, error:iOS 26.2 is not installed. }\n" +
	"\n" +
	"Testing failed:\n"

// The error carries xcodebuild's reason for each ineligible destination,
// the "Any iOS Device" placeholder left out.
func TestExitedBeforeReadyError_CarriesIneligibleReasons(t *testing.T) {
	logPath := filepath.Join(t.TempDir(), "runner.log")
	if err := os.WriteFile(logPath, []byte(ineligibleLog), 0o644); err != nil {
		t.Fatal(err)
	}
	err := exitedBeforeReadyError(logPath, "00008120-0011223344556677", fmt.Errorf("exit status 70"))
	var perm *permanentStartupError
	if !errors.As(err, &perm) {
		t.Fatalf("expected permanentStartupError, got %T: %v", err, err)
	}
	want := "xcodebuild: error: Unable to find a destination matching the provided destination specifier:\n" +
		"Ineligible destination: Lab iPhone is not available because it is unpaired. Pair with the device in the Xcode Devices Window, and respond to any pairing prompts on the device.\n\n" +
		"Full log: " + logPath
	if err.Error() != want {
		t.Fatalf("error:\n%s\nwant:\n%s", err, want)
	}
}

// otherPhoneLog is xcodebuild's failure for a phone CoreDevice has lost,
// on a Mac with two more phones: the lost phone has no ineligible entry of
// its own, and the others' entries give states that are theirs alone.
const otherPhoneLog = "xcodebuild: error: Unable to find a destination matching the provided destination specifier:\n" +
	"\t\t{ id:00008120-0011223344556677 }\n" +
	"\n" +
	"\tIneligible destinations for the \"WebDriverAgentRunner\" scheme:\n" +
	"\t\t{ platform:iOS, arch:arm64e, id:00008110-000A1B2C3D4E5F60, name:Other iPhone, error:Other iPhone is locked. Unlock it to continue. }\n" +
	"\t\t{ platform:iOS, arch:arm64e, id:00008030-001122334455667E, name:Third iPhone, error:Third iPhone is running iOS 27.0, which is not supported by this version of Xcode. }\n" +
	"\t\t{ platform:iOS, id:dvtdevice-DVTiPhonePlaceholder-iphoneos:placeholder, name:Any iOS Device, error:iOS 26.2 is not installed. }\n" +
	"\n" +
	"Testing failed:\n"

// The error for one phone carries no other phone's ineligible reason: the
// lost phone's carries none, and a phone with an entry of its own carries
// that entry's reason alone.
func TestExitedBeforeReadyError_OtherPhonesIneligibleReasons(t *testing.T) {
	logPath := filepath.Join(t.TempDir(), "runner.log")
	if err := os.WriteFile(logPath, []byte(otherPhoneLog), 0o644); err != nil {
		t.Fatal(err)
	}
	err := exitedBeforeReadyError(logPath, "00008120-0011223344556677", fmt.Errorf("exit status 70"))
	want := "xcodebuild: error: Unable to find a destination matching the provided destination specifier:\n\nFull log: " + logPath
	if err == nil || err.Error() != want {
		t.Fatalf("error:\n%v\nwant:\n%s", err, want)
	}
	err = exitedBeforeReadyError(logPath, "00008110-000A1B2C3D4E5F60", fmt.Errorf("exit status 70"))
	want = "xcodebuild: error: Unable to find a destination matching the provided destination specifier:\n" +
		"Ineligible destination: Other iPhone is locked. Unlock it to continue.\n\nFull log: " + logPath
	if err == nil || err.Error() != want {
		t.Fatalf("error:\n%v\nwant:\n%s", err, want)
	}
}

func TestIneligibleReasons(t *testing.T) {
	if got := ineligibleReasons("xcodebuild: error: Unable to find a destination matching\n\t\t{ id:X }\n", "X"); got != nil {
		t.Fatalf("no ineligible list: %q", got)
	}
	log := "\tIneligible destinations for the \"S\" scheme:\n" +
		"\t\t{ platform:iOS, id:A, error:A is busy: Preparing iPhone for development }\n" +
		"\t\t{ id:a, name:A, error:A is busy: Connecting to A }\n" +
		"\t\t{ platform:iOS, id:B, name:B, error:B is locked }\n" +
		"\t\t{ id:C, error: }\n\t\t{ id:C, name:C }\n" +
		"after\n\t\t{ id:A, error:A is locked }\n"
	cases := []struct {
		id   string
		want []string
	}{
		// Each of A's entries, its id matched whatever its case, and
		// nothing after the list.
		{"A", []string{"A is busy: Preparing iPhone for development", "A is busy: Connecting to A"}},
		// B's entry alone: A's reasons are not B's.
		{"B", []string{"B is locked"}},
		// An entry without a reason, or a destination without an entry.
		{"C", nil},
		{"E", nil},
		{"", nil},
	}
	for _, c := range cases {
		if got := ineligibleReasons(log, c.id); !reflect.DeepEqual(got, c.want) {
			t.Fatalf("%q: reasons %q, want %q", c.id, got, c.want)
		}
	}
}

func TestEntryID(t *testing.T) {
	for entry, want := range map[string]string{
		"{ platform:iOS, arch:arm64e, id:00008120-0011223344556677, name:Lab iPhone, error:x }": "00008120-0011223344556677",
		"{ id:X }":                                 "X",
		"{ id:X, name:My id:Y }":                   "X",
		"{ platform:iOS, name:Phone }":             "",
		"{ platform:iOS, name:Phone, error:id:Z }": "",
	} {
		if got := entryID(entry); got != want {
			t.Errorf("entryID(%q) = %q, want %q", entry, got, want)
		}
	}
}

func TestExitedBeforeReadyError_CrashIsRetryable(t *testing.T) {
	logPath := filepath.Join(t.TempDir(), "runner.log")
	if err := os.WriteFile(logPath, []byte("some unrelated output\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	err := exitedBeforeReadyError(logPath, "", fmt.Errorf("signal: killed"))
	if err == nil {
		t.Fatal("expected error, got nil")
	}
	if !strings.Contains(err.Error(), "exited") {
		t.Errorf("expected exit-status error, got: %v", err)
	}
	var perm *permanentStartupError
	if errors.As(err, &perm) {
		t.Errorf("crash exits should stay retryable, got permanent error: %v", err)
	}
}

func TestExitedBeforeReadyError_NoLogPath(t *testing.T) {
	err := exitedBeforeReadyError("", "", nil)
	if err == nil {
		t.Fatal("expected error, got nil")
	}
	if !strings.Contains(err.Error(), "status 0") {
		t.Errorf("expected status-0 description, got: %v", err)
	}
}
