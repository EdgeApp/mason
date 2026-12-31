package wda

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/config"
	"github.com/devicelab-dev/maestro-runner/pkg/simulator"
)

// Tests for PortFromUDID function

func TestPortFromUDID_StandardUUID(t *testing.T) {
	// Standard iOS simulator UDID format: XXXXXXXX-XXXX-XXXX-XXXX-XXXXXXXXXXXX
	// The last segment (12 hex chars) is used for port calculation
	udid := "12345678-1234-1234-1234-ABCDEF123456"

	port := PortFromUDID(udid)

	// Verify port is in expected range (8100-9099)
	if port < wdaBasePort || port >= wdaBasePort+wdaPortRange {
		t.Errorf("port %d outside expected range %d-%d", port, wdaBasePort, wdaBasePort+wdaPortRange-1)
	}
}

func TestPortFromUDID_Deterministic(t *testing.T) {
	// Same UDID should always produce same port
	udid := "AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE"

	port1 := PortFromUDID(udid)
	port2 := PortFromUDID(udid)

	if port1 != port2 {
		t.Errorf("same UDID produced different ports: %d vs %d", port1, port2)
	}
}

func TestPortFromUDID_DifferentUDIDs(t *testing.T) {
	// Different UDIDs should (usually) produce different ports
	// Note: Due to modulo, collisions are possible but unlikely for random UUIDs
	udid1 := "12345678-1234-1234-1234-000000000001"
	udid2 := "12345678-1234-1234-1234-000000000002"

	port1 := PortFromUDID(udid1)
	port2 := PortFromUDID(udid2)

	// These specific UDIDs should produce different ports
	if port1 == port2 {
		t.Errorf("different UDIDs produced same port: %d", port1)
	}
}

func TestPortFromUDID_NoHyphen(t *testing.T) {
	// UDID without hyphens should use entire string
	udid := "ABCDEF123456"

	port := PortFromUDID(udid)

	// Should still produce valid port in range
	if port < wdaBasePort || port >= wdaBasePort+wdaPortRange {
		t.Errorf("port %d outside expected range", port)
	}
}

func TestPortFromUDID_InvalidHex(t *testing.T) {
	// Non-hex UDID should fallback to base port
	udid := "invalid-udid-with-ZZZZZZZZZZZZ"

	port := PortFromUDID(udid)

	// Should fallback to base port 8100
	if port != wdaBasePort {
		t.Errorf("expected fallback to base port %d, got %d", wdaBasePort, port)
	}
}

func TestPortFromUDID_EmptyString(t *testing.T) {
	// Empty string should fallback to base port
	port := PortFromUDID("")

	if port != wdaBasePort {
		t.Errorf("expected fallback to base port %d, got %d", wdaBasePort, port)
	}
}

func TestPortFromUDID_PortRange(t *testing.T) {
	// Test several UDIDs to verify ports are always in valid range
	testUDIDs := []string{
		"00000000-0000-0000-0000-000000000000",
		"FFFFFFFF-FFFF-FFFF-FFFF-FFFFFFFFFFFF",
		"12345678-ABCD-EF01-2345-6789ABCDEF01",
		"A1B2C3D4-E5F6-7890-ABCD-EF1234567890",
	}

	for _, udid := range testUDIDs {
		port := PortFromUDID(udid)
		if port < wdaBasePort || port >= wdaBasePort+wdaPortRange {
			t.Errorf("UDID %q produced out-of-range port %d", udid, port)
		}
	}
}

func TestPortFromUDID_LastSegmentUsed(t *testing.T) {
	// Verify that only the last segment affects the port
	// These should produce different ports because last segments differ
	udid1 := "SAME-SAME-SAME-SAME-000000000001"
	udid2 := "SAME-SAME-SAME-SAME-000000000002"

	port1 := PortFromUDID(udid1)
	port2 := PortFromUDID(udid2)

	if port1 == port2 {
		t.Error("different last segments should produce different ports")
	}
}

func TestPortFromUDID_SameLastSegment(t *testing.T) {
	// UDIDs with same last segment should produce same port
	udid1 := "AAAA-BBBB-CCCC-DDDD-123456789ABC"
	udid2 := "XXXX-YYYY-ZZZZ-WWWW-123456789ABC"

	port1 := PortFromUDID(udid1)
	port2 := PortFromUDID(udid2)

	if port1 != port2 {
		t.Errorf("same last segment should produce same port, got %d vs %d", port1, port2)
	}
}

// Tests for NewRunner

func TestNewRunner_SetsPort(t *testing.T) {
	udid := "12345678-1234-1234-1234-ABCDEF123456"
	teamID := "ABC123DEF"

	runner := NewRunner(udid, teamID, "")

	expectedPort := PortFromUDID(udid)
	if runner.Port() != expectedPort {
		t.Errorf("expected port %d, got %d", expectedPort, runner.Port())
	}
}

func TestNewRunner_StoresUDID(t *testing.T) {
	udid := "test-udid-1234"
	teamID := "TEAM123"

	runner := NewRunner(udid, teamID, "")

	if runner.deviceUDID != udid {
		t.Errorf("expected deviceUDID %q, got %q", udid, runner.deviceUDID)
	}
}

func TestNewRunner_StoresTeamID(t *testing.T) {
	udid := "test-udid-1234"
	teamID := "TEAM456"

	runner := NewRunner(udid, teamID, "")

	if runner.teamID != teamID {
		t.Errorf("expected teamID %q, got %q", teamID, runner.teamID)
	}
}

func TestRunner_Port(t *testing.T) {
	runner := &Runner{port: 8150}

	if runner.Port() != 8150 {
		t.Errorf("expected Port() to return 8150, got %d", runner.Port())
	}
}

func TestRunner_Destination(t *testing.T) {
	// Fake UDID — isSimulator() runs `simctl get_app_container` which won't
	// match → we get the real-device branch ("platform=iOS,id=<udid>").
	// Pinning platform explicitly is the workaround for the Xcode 26 / iOS 26
	// destination-ambiguity bug that stalls test-without-building (the
	// resolver returns both arm64 and x86_64 entries for a sim UDID, picks
	// the wrong one, and testmanagerd never spawns the test bundle).
	runner := &Runner{deviceUDID: "my-device-udid"}
	dest := runner.destination()
	expected := "platform=iOS,id=my-device-udid"

	if dest != expected {
		t.Errorf("expected destination %q, got %q", expected, dest)
	}
}

// --- #118: fast-exiting xcodebuild must surface its real error, not "stalled" ---

func TestWaitForStartup_FastExitSurfacesRealError(t *testing.T) {
	logPath := filepath.Join(t.TempDir(), "runner.log")
	logContent := "xcodebuild: error: Unable to find a device matching the provided destination specifier\n"
	if err := os.WriteFile(logPath, []byte(logContent), 0o644); err != nil {
		t.Fatal(err)
	}

	exit := make(chan error, 1)
	exit <- fmt.Errorf("exit status 70")

	r := &Runner{}
	err := r.waitForStartup(logPath, exit)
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

func TestWaitForStartup_FastExitWithoutKnownErrorIsRetryable(t *testing.T) {
	logPath := filepath.Join(t.TempDir(), "runner.log")
	if err := os.WriteFile(logPath, []byte("some unrelated output\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	exit := make(chan error, 1)
	exit <- fmt.Errorf("signal: killed")

	r := &Runner{}
	err := r.waitForStartup(logPath, exit)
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

func TestWaitForStartup_ExitAfterReadyMarkerStillFails(t *testing.T) {
	// WDA runs inside xcodebuild: if the process exited, a ready marker in
	// the log must not be treated as success.
	logPath := filepath.Join(t.TempDir(), "runner.log")
	if err := os.WriteFile(logPath, []byte("ServerURLHere->http://127.0.0.1:8100\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	exit := make(chan error, 1)
	exit <- nil // exited with status 0

	r := &Runner{}
	err := r.waitForStartup(logPath, exit)
	if err == nil {
		t.Fatal("expected error when process exited, got nil")
	}
}

func TestCheckLog_XcodebuildErrorIsPermanent(t *testing.T) {
	r := &Runner{}
	err := r.checkLog("blah\nxcodebuild: error: Unable to find a device matching X\nmore", "/tmp/x.log")
	var perm *permanentStartupError
	if !errors.As(err, &perm) {
		t.Fatalf("expected permanentStartupError, got %T: %v", err, err)
	}
	if !strings.Contains(err.Error(), "Unable to find a device matching X") {
		t.Errorf("expected error line surfaced, got: %v", err)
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
func TestCheckLog_CarriesIneligibleReasons(t *testing.T) {
	r := &Runner{deviceUDID: "00008120-0011223344556677"}
	err := r.checkLog(ineligibleLog, "/tmp/x.log")
	var perm *permanentStartupError
	if !errors.As(err, &perm) {
		t.Fatalf("expected permanentStartupError, got %T: %v", err, err)
	}
	want := "xcodebuild: error: Unable to find a destination matching the provided destination specifier:\n" +
		"Ineligible destination: Lab iPhone is not available because it is unpaired. Pair with the device in the Xcode Devices Window, and respond to any pairing prompts on the device.\n\n" +
		"Full log: /tmp/x.log"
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
func TestCheckLog_OtherPhonesIneligibleReasons(t *testing.T) {
	r := &Runner{deviceUDID: "00008120-0011223344556677"}
	err := r.checkLog(otherPhoneLog, "/tmp/x.log")
	want := "xcodebuild: error: Unable to find a destination matching the provided destination specifier:\n\nFull log: /tmp/x.log"
	if err == nil || err.Error() != want {
		t.Fatalf("error:\n%v\nwant:\n%s", err, want)
	}
	r = &Runner{deviceUDID: "00008110-000A1B2C3D4E5F60"}
	err = r.checkLog(otherPhoneLog, "/tmp/x.log")
	want = "xcodebuild: error: Unable to find a destination matching the provided destination specifier:\n" +
		"Ineligible destination: Other iPhone is locked. Unlock it to continue.\n\nFull log: /tmp/x.log"
	if err == nil || err.Error() != want {
		t.Fatalf("error:\n%v\nwant:\n%s", err, want)
	}
}

// A poll can read xcodebuild's error line before the "Ineligible
// destinations" block that follows it: the error is built once the log has
// stopped growing, so it carries the block's reasons.
func TestWaitForStartup_ErrorLineBeforeIneligibleBlock(t *testing.T) {
	quiet := errorSettleQuiet
	errorSettleQuiet = 500 * time.Millisecond
	t.Cleanup(func() { errorSettleQuiet = quiet })
	logPath := filepath.Join(t.TempDir(), "runner.log")
	head, block, _ := strings.Cut(ineligibleLog, "\n\t\t{ id:")
	block = "\n\t\t{ id:" + block
	if err := os.WriteFile(logPath, []byte(head), 0o644); err != nil {
		t.Fatal(err)
	}
	r := &Runner{deviceUDID: "00008120-0011223344556677"}
	done := make(chan error, 1)
	go func() { done <- r.waitForStartup(logPath, make(chan error)) }()
	// The first poll, at 500 ms, reads the error line alone; the block
	// comes one poll later, before the log is read again.
	time.Sleep(650 * time.Millisecond)
	f, err := os.OpenFile(logPath, os.O_APPEND|os.O_WRONLY, 0o644)
	if err != nil {
		t.Fatal(err)
	}
	_, _ = io.WriteString(f, block)
	_ = f.Close()
	select {
	case err := <-done:
		var perm *permanentStartupError
		if !errors.As(err, &perm) {
			t.Fatalf("expected permanentStartupError, got %T: %v", err, err)
		}
		if !strings.Contains(err.Error(), "\nIneligible destination: Lab iPhone is not available because it is unpaired.") {
			t.Fatalf("the error lacks the ineligible reason:\n%v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("startup did not end on the error")
	}
}

// The wait for the rest of the failure is bounded while the log goes on
// growing, and ends at once when xcodebuild exits.
func TestSettledError_Bounds(t *testing.T) {
	max, quiet := errorSettleMax, errorSettleQuiet
	errorSettleMax, errorSettleQuiet = 600*time.Millisecond, 100*time.Millisecond
	t.Cleanup(func() { errorSettleMax, errorSettleQuiet = max, quiet })
	logPath := filepath.Join(t.TempDir(), "runner.log")
	if err := os.WriteFile(logPath, []byte(ineligibleLog), 0o644); err != nil {
		t.Fatal(err)
	}
	r := &Runner{deviceUDID: "00008120-0011223344556677"}
	first := errors.New("first")

	// The log grows between every two quiet ticks: only the bound ends it.
	stop := make(chan struct{})
	grown := make(chan struct{})
	go func() {
		defer close(grown)
		f, err := os.OpenFile(logPath, os.O_APPEND|os.O_WRONLY, 0o644)
		if err != nil {
			return
		}
		defer f.Close()
		for {
			select {
			case <-stop:
				return
			case <-time.After(20 * time.Millisecond):
				_, _ = io.WriteString(f, "still writing\n")
			}
		}
	}()
	start := time.Now()
	err := r.settledError(logPath, make(chan error), -1, first)
	d := time.Since(start)
	close(stop)
	<-grown
	if d < 550*time.Millisecond || d > 2*time.Second {
		t.Fatalf("waited %v, want the 600ms bound", d)
	}
	if !strings.Contains(err.Error(), "Ineligible destination: Lab iPhone") {
		t.Fatalf("error %v", err)
	}

	exit := make(chan error, 1)
	exit <- errors.New("exit status 70")
	start = time.Now()
	err = r.settledError(logPath, exit, -1, first)
	if d := time.Since(start); d > 90*time.Millisecond {
		t.Fatalf("waited %v after the exit", d)
	}
	if !strings.Contains(err.Error(), "Ineligible destination: Lab iPhone") {
		t.Fatalf("error %v", err)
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

// TestPortFromUDID_Legacy40CharUDID verifies that legacy 40-character
// hyphenless UDIDs get distinct in-range ports instead of all overflowing
// uint64 and falling back to 8100 (#129).
func TestPortFromUDID_Legacy40CharUDID(t *testing.T) {
	// Two real-shaped 40-hex-char UDIDs differing only in the tail.
	a := "a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4"
	b := "a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3e5"

	pa, pb := PortFromUDID(a), PortFromUDID(b)

	for _, p := range []uint16{pa, pb} {
		if p < wdaBasePort || p >= wdaBasePort+wdaPortRange {
			t.Errorf("legacy UDID produced out-of-range port %d", p)
		}
	}
	if pa == wdaBasePort && pb == wdaBasePort {
		t.Errorf("both legacy UDIDs fell back to base port %d — the #129 bug", wdaBasePort)
	}
	if pa == pb {
		t.Errorf("distinct legacy UDIDs collided on port %d", pa)
	}
}

// TestPortFromUDID_UUIDPortUnchanged pins that the bounded-tail change does not
// shift ports for standard UUIDs (their final segment is already 12 chars).
func TestPortFromUDID_UUIDPortUnchanged(t *testing.T) {
	udid := "00008101-001C0C660A13001E"
	seg := "001C0C660A13001E"[len("001C0C660A13001E")-12:] // last 12 of the final group
	val, _ := strconv.ParseUint(seg, 16, 64)
	want := wdaBasePort + uint16(val%uint64(wdaPortRange))
	if got := PortFromUDID(udid); got != want {
		t.Errorf("UUID port changed: got %d, want %d", got, want)
	}
}

func TestWDABuildCacheName(t *testing.T) {
	tests := []struct {
		name        string
		isSimulator bool
		iosVersion  string
		teamID      string
		bundleID    string
		want        string
	}{
		{"simulator ignores the team", true, "27.1", "TEAMENV001", "", "sim-ios27.1-iphone"},
		{"device with team", false, "27.0.1", "ABCDE12345", "", "device-ios27.0.1-teamABCDE12345"},
		{"device without team", false, "27.0.1", "", "", "device-ios27.0.1-teamdefault"},
		{"custom bundle", false, "26.6.1", "FGHIJ67890", "com.example.wda", "device-ios26.6.1-teamFGHIJ67890-bundlecom.example.wda"},
		{"simulator custom bundle", true, "26.5", "", "com.example.wda", "sim-ios26.5-iphone-bundlecom.example.wda"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			if got := wdaBuildCacheName(tt.isSimulator, tt.iosVersion, tt.teamID, tt.bundleID); got != tt.want {
				t.Errorf("wdaBuildCacheName = %q, want %q", got, tt.want)
			}
		})
	}
}

func TestParseXcodeMajor(t *testing.T) {
	tests := []struct {
		out  string
		want int
	}{
		{"Xcode 27.1\nBuild version 27A9275\n", 27},
		{"Xcode 26.6\nBuild version 17F113\n", 26},
		{"Xcode 28\n", 28},
		{"\n  Xcode 27.0.1\n", 27},
		{"Xcode beta\n", 0},
		{"xcode-select: error: tool 'xcodebuild' requires Xcode\n", 0},
		{"", 0},
	}
	for _, tt := range tests {
		if got := parseXcodeMajor(tt.out); got != tt.want {
			t.Errorf("parseXcodeMajor(%q) = %d, want %d", tt.out, got, tt.want)
		}
	}
}

func TestWDABuildArgs(t *testing.T) {
	base := []string{
		"build-for-testing",
		"-project", "/wda/WebDriverAgent.xcodeproj",
		"-scheme", "WebDriverAgentRunner",
		"-destination", "id=UDID",
		"-derivedDataPath", "/cache/DerivedData",
		"-allowProvisioningUpdates",
		"DEVELOPMENT_TEAM=TEAM000001",
		"COMPILER_INDEX_STORE_ENABLE=NO",
	}
	args := func(bundle string, xcode int) []string {
		return wdaBuildArgs("/wda/WebDriverAgent.xcodeproj", "id=UDID", "/cache/DerivedData", "TEAM000001", bundle, xcode)
	}

	if got := args("", 26); !reflect.DeepEqual(got, base) {
		t.Errorf("Xcode 26 args = %q, want %q (project targets kept)", got, base)
	}
	if got := args("", 0); !reflect.DeepEqual(got, base) {
		t.Errorf("unknown Xcode args = %q, want %q", got, base)
	}
	for _, xcode := range []int{27, 28} {
		want := append(append([]string{}, base...), "IPHONEOS_DEPLOYMENT_TARGET=15.0")
		if got := args("", xcode); !reflect.DeepEqual(got, want) {
			t.Errorf("Xcode %d args = %q, want %q", xcode, got, want)
		}
	}
	want := append(append([]string{}, base...), "PRODUCT_BUNDLE_IDENTIFIER=com.example.wda", "IPHONEOS_DEPLOYMENT_TARGET=15.0")
	if got := args("com.example.wda", 27); !reflect.DeepEqual(got, want) {
		t.Errorf("bundle args = %q, want %q", got, want)
	}
	if got := wdaBuildArgs("p", "d", "dd", "", "", 26); !slices.Contains(got, "DEVELOPMENT_TEAM=") {
		t.Errorf("no team: args %q lack DEVELOPMENT_TEAM=", got)
	}
}

func TestRunnerBuildDir(t *testing.T) {
	r := NewRunner("UDID", "TEAM000001", "")
	if r.BuildDir() != "" {
		t.Errorf("BuildDir before Build = %q, want empty", r.BuildDir())
	}
	r.buildDir = "/cache/wda-builds/sim-ios27.1-iphone"
	if r.BuildDir() != "/cache/wda-builds/sim-ios27.1-iphone" {
		t.Errorf("BuildDir = %q", r.BuildDir())
	}
}

// failedBuild is the error of a WebDriverAgent build for udid whose
// xcodebuild prints log and fails.
func failedBuild(t *testing.T, udid, log string) error {
	t.Helper()
	root := t.TempDir()
	t.Setenv("MAESTRO_RUNNER_HOME", root)
	config.ResetHome()
	t.Cleanup(config.ResetHome)
	bin := filepath.Join(root, "bin")
	if err := os.Mkdir(bin, 0o700); err != nil {
		t.Fatal(err)
	}
	for name, body := range map[string]string{
		"build.txt":  log,
		"xcrun":      "#!/bin/sh\nexit 1\n",
		"xcodebuild": "#!/bin/sh\nif [ \"$1\" = -version ]; then echo 'Xcode 27.2'; exit 0; fi\ncat '" + filepath.Join(bin, "build.txt") + "'\nexit 70\n",
	} {
		if err := os.WriteFile(filepath.Join(bin, name), []byte(body), 0o700); err != nil {
			t.Fatal(err)
		}
	}
	t.Setenv("PATH", bin+string(os.PathListSeparator)+os.Getenv("PATH"))
	r := NewRunner(udid, "FIXTURETEAM", "example.fixture.wda")
	r.listSimulators = func() ([]simulator.SimulatorDevice, error) { return nil, nil }
	r.lookupTV = notTV
	err := r.Build(context.Background())
	if err == nil || !strings.HasPrefix(err.Error(), "build failed:\n") {
		t.Fatalf("error %v", err)
	}
	return err
}

// A build that finds no destination carries xcodebuild's reasons for the
// device, as a start does, also when they are above the log's quoted end; no
// other device's, and none when the build failed for another reason.
func TestBuild_CarriesIneligibleReasons(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("Apple builds require macOS")
	}
	t.Setenv("MAESTRO_TV_REMOTE_CONFIG", "")
	const reason = "Ineligible destination: Other iPhone is locked. Unlock it to continue.\n"
	for _, tc := range []struct {
		name, udid, log string
		reasons         int
	}{
		{"locked", "00008110-000A1B2C3D4E5F60", otherPhoneLog, 1},
		{"locked, far above", "00008110-000A1B2C3D4E5F60", otherPhoneLog + strings.Repeat("noise\n", 40), 1},
		{"lost", "00008120-0011223344556677", otherPhoneLog, 0},
		{"signing", "00008110-000A1B2C3D4E5F60", "Signing for \"WebDriverAgentRunner\" requires a development team.\n", 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			err := failedBuild(t, tc.udid, tc.log)
			if n := strings.Count(err.Error(), "Ineligible destination: "); n != tc.reasons || n == 1 && !strings.Contains(err.Error(), "\n"+reason) {
				t.Fatalf("%d reasons in:\n%v", n, err)
			}
		})
	}
}

// A build that finds no destination carries xcodebuild's error line, once,
// also when the destinations listed after it fill the log's quoted end.
func TestBuild_CarriesXcodebuildsError(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("Apple builds require macOS")
	}
	t.Setenv("MAESTRO_TV_REMOTE_CONFIG", "")
	const line = "xcodebuild: error: Unable to find a destination matching the provided destination specifier:"
	for _, simulators := range []int{0, 5, 25} {
		t.Run(strconv.Itoa(simulators), func(t *testing.T) {
			log := "Resolve Package Graph\n" + line + "\n\t\t{ id:00008120-0011223344556677 }\n\n\tAvailable destinations for the \"WebDriverAgentRunner\" scheme:\n" +
				strings.Repeat("\t\t{ platform:iOS Simulator, arch:arm64, id:SIM, OS:27.0, name:iPhone }\n", simulators)
			err := failedBuild(t, "00008120-0011223344556677", log)
			if n := strings.Count(err.Error(), line); n != 1 {
				t.Fatalf("the error line is there %d times in:\n%v", n, err)
			}
		})
	}
}
