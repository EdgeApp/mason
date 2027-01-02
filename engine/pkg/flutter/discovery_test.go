package flutter

import (
	"context"
	"errors"
	"os/exec"
	"strings"
	"testing"
)

// shellDevice answers the log command with out and err.
type shellDevice struct {
	DeviceExecutor
	out string
	err error
}

func (s shellDevice) ShellContext(context.Context, string) (string, error) { return s.out, s.err }

func TestDiscoverVMService(t *testing.T) {
	for name, c := range map[string]struct {
		log   string
		port  int
		token string
	}{
		"announced": {"01-02 07:36:00.123  1234  1300 I flutter : The Dart VM service is listening on http://127.0.0.1:54321/xYz789Token=/\n", 54321, "xYz789Token="},
		// The app may have restarted: the last one counts.
		"restarted": {"I/flutter ( 1000): The Dart VM service is listening on http://127.0.0.1:11111/oldToken/\n" +
			"I/flutter ( 2000): The Dart VM service is listening on http://127.0.0.1:22222/newToken/\n", 22222, "newToken"},
		"no Flutter app": {"", 0, ""},
		"no address":     {"I flutter : The Dart VM service is listening on nothing\n", 0, ""},
	} {
		port, token, err := DiscoverVMService(context.Background(), shellDevice{out: c.log})
		if err != nil || port != c.port || token != c.token {
			t.Errorf("%s: got %d %q, %v; want %d %q", name, port, token, err, c.port, c.token)
		}
	}
	if _, _, err := DiscoverVMService(context.Background(), shellDevice{err: errors.New("adb error")}); err == nil {
		t.Error("expected error when shell fails")
	}
}

// The command, run by a shell with a logcat that prints a phone's log, prints
// the announcements alone, and succeeds without any.
func TestVMServiceLogCommand(t *testing.T) {
	const announced = "01-02 07:36:00.123  1234  1300 I flutter : The Dart VM service is listening on http://127.0.0.1:54321/tok=/"
	run := func(log string) string {
		t.Helper()
		out, err := exec.Command("sh", "-c", "logcat() { printf '%s\\n' \"$LOG\"; }; LOG='"+log+"'; "+vmServiceLogCommand).Output()
		if err != nil {
			t.Fatalf("the command failed: %v", err)
		}
		return strings.TrimSpace(string(out))
	}
	log := "--------- beginning of main\n" +
		"01-02 07:36:00.100  1234  1300 I flutter : Hello\n" + announced + "\n" +
		"01-02 07:36:00.200  4321  4321 I other   : The Dart VM service is listening on http://127.0.0.1:1/other/"
	if got := run(log); got != announced {
		t.Errorf("printed %q", got)
	}
	if got := run("01-02 07:36:00.100  1 1 I other : Hello"); got != "" {
		t.Errorf("printed %q for a log without an announcement", got)
	}
}
