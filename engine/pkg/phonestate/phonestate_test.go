package phonestate

import (
	"errors"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"

	"howett.net/plist"
)

func fixture(t *testing.T, name string) string {
	t.Helper()
	b, err := os.ReadFile(filepath.Join("testdata", name))
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

func lockdownValue(t *testing.T, answer string) any {
	t.Helper()
	var response struct{ Value any }
	if _, err := plist.Unmarshal([]byte(answer), &response); err != nil {
		t.Fatal(err)
	}
	return response.Value
}

func TestAndroidPasscode(t *testing.T) {
	pixel := fixture(t, "lock_settings_pixel6pro_android17.txt")
	galaxy := fixture(t, "lock_settings_galaxys23_android17.txt")
	with := func(credential string) string {
		return strings.Replace(pixel, "CredentialType: NONE", "CredentialType: "+credential, 1)
	}
	beforeType, _, _ := strings.Cut(pixel, "    CredentialType:")
	_, afterState, _ := strings.Cut(pixel, "Keys in namespace:")
	laterUser := "\nLSSLog:\n  User 0\n    CredentialType: NONE\n"
	for name, c := range map[string]struct {
		dump string
		want Passcode
	}{
		"pixel":                         {pixel, PasscodeNone},
		"galaxy":                        {galaxy, PasscodeNone},
		"crlf":                          {strings.ReplaceAll(pixel, "\n", "\r\n"), PasscodeNone},
		"pin":                           {with("PIN"), PasscodeSet},
		"pattern":                       {with("PATTERN"), PasscodeSet},
		"password":                      {with("PASSWORD"), PasscodeSet},
		"older mixed case":              {with("Password"), PasscodeSet},
		"new type":                      {with("UNKNOWN_7"), PasscodeUnknown},
		"no type":                       {with(""), PasscodeUnknown},
		"cut inside the type":           {beforeType + "    CredentialType: PI", PasscodeUnknown},
		"cut before the type":           {beforeType, PasscodeUnknown},
		"pin, and a later user says no": {with("PIN") + laterUser, PasscodeSet},
		"only a later user":             {beforeType + laterUser, PasscodeUnknown},
		"no user state section":         {"Keys in namespace:" + afterState + laterUser, PasscodeUnknown},
		"another user":                  {strings.Replace(pixel, "  User 0\n", "  User 10\n", 1), PasscodeUnknown},
		"another user first": {strings.Replace(with("PIN"), "  User 0\n",
			"  User 10\n    CredentialType: NONE\n  User 0\n", 1), PasscodeSet},
		"empty":     {"", PasscodeUnknown},
		"adb error": {"error: device offline\n", PasscodeUnknown},
		"no service": {"Can't find service: lock_settings\n",
			PasscodeUnknown},
	} {
		if got := AndroidPasscode(c.dump); got != c.want {
			t.Errorf("%s: %s, want %s", name, got, c.want)
		}
	}
}

func TestIPhonePasscode(t *testing.T) {
	inSession := fixture(t, "lockdown_password_protected_false.plist")
	noSession := fixture(t, "lockdown_password_protected_no_session.plist")
	if value := lockdownValue(t, inSession); value != false {
		t.Fatalf("the paired session's fixture holds %v", value)
	}
	for name, c := range map[string]struct {
		value any
		want  Passcode
	}{
		"false in a session":    {lockdownValue(t, inSession), PasscodeUnknown},
		"true in a session":     {lockdownValue(t, strings.Replace(inSession, "<false/>", "<true/>", 1)), PasscodeSet},
		"GetProhibited":         {lockdownValue(t, noSession), PasscodeUnknown},
		"no value":              {nil, PasscodeUnknown},
		"a value of other kind": {"true", PasscodeUnknown},
	} {
		if got := LockdownPasscode(c.value); got != c.want {
			t.Errorf("lockdown, %s: %s, want %s", name, got, c.want)
		}
	}

	state := fixture(t, "devicectl_lock_state.json")
	locked := strings.Replace(state, `"passcodeRequired": false`, `"passcodeRequired": true`, 1)
	for name, c := range map[string]struct {
		output string
		want   Passcode
	}{
		"not required": {state, PasscodeUnknown},
		"required":     {locked, PasscodeSet},
		"cut":          {locked[:len(locked)-3], PasscodeUnknown},
		"empty":        {"", PasscodeUnknown},
		"foreign":      {`{"info":{"outcome":"failed"},"error":{"code":1}}`, PasscodeUnknown},
	} {
		if got := DevicectlPasscode([]byte(c.output)); got != c.want {
			t.Errorf("devicectl, %s: %s, want %s", name, got, c.want)
		}
	}
}

func TestAndroidUnlock(t *testing.T) {
	unlocked := fixture(t, "user_state_unlocked.txt")
	for name, c := range map[string]struct {
		state, ce string
		want      Unlock
	}{
		"unlocked":                 {unlocked, "true\n", UnlockDone},
		"the state goes first":     {unlocked, "false\n", UnlockDone},
		"locked":                   {"RUNNING_LOCKED\n", "false\n", UnlockWaiting},
		"locked, whatever ce says": {"RUNNING_LOCKED\n", "true\n", UnlockWaiting},
		"unlocking":                {"RUNNING_UNLOCKING\n", "", UnlockWaiting},
		"ce alone, true":           {"", "true\n", UnlockDone},
		"ce alone, false":          {"User is not started: 0\n", "false\n", UnlockWaiting},
		"cut":                      {"RUNNING_UN", "tr", UnlockUnknown},
		"empty":                    {"", "\n", UnlockUnknown},
		"foreign":                  {"Unknown command: get-started-user-state\n", "1\n", UnlockUnknown},
	} {
		if got := AndroidUnlock(c.state, c.ce); got != c.want {
			t.Errorf("%s: %s, want %s", name, got, c.want)
		}
	}
}

func TestBootID(t *testing.T) {
	const id = "00000000-0000-0000-0000-00000000000a"
	for output, want := range map[string]string{
		id + "\n":               id,
		id + "\r\n":             id,
		"":                      "",
		id[:20]:                 "",
		id + "\n1\n":            "",
		"error: device offline": "",
	} {
		if got := BootID(output); got != want {
			t.Errorf("BootID(%q) = %q, want %q", output, got, want)
		}
	}
}

func TestLockdownFault(t *testing.T) {
	seen := map[Fault]int{}
	for _, line := range strings.Split(strings.TrimSpace(fixture(t, "lockdown_errors.txt")), "\n") {
		if strings.HasPrefix(line, "#") {
			continue
		}
		kind, text, ok := strings.Cut(line, "\t")
		if !ok {
			t.Fatalf("no kind in %q", line)
		}
		seen[Fault(kind)]++
		if got := LockdownFault(errors.New(text)); got != Fault(kind) {
			t.Errorf("%q: %s, want %s", text, got, kind)
		}
	}
	for _, kind := range []Fault{FaultUntrusted, FaultUnreachable, FaultOther} {
		if seen[kind] == 0 {
			t.Errorf("no fixture is %s", kind)
		}
	}
}

func TestAdbFault(t *testing.T) {
	for text, want := range map[string]Fault{
		"offline":                 FaultUnreachable,
		"error: device offline\n": FaultUnreachable,
		"adb: device offline":     FaultUnreachable,
		"adb shell true: exit status 1: error: device offline": FaultUnreachable,
		"unauthorized": FaultUntrusted,
		"error: device unauthorized.\nThis adb server's $ADB_VENDOR_KEYS is not set": FaultUntrusted,
		"authorizing":                       FaultOther,
		"no permissions":                    FaultOther,
		"error: device 'EXAMPLE' not found": FaultOther,
		"the app said: device offline":      FaultOther,
		"":                                  FaultOther,
	} {
		if got := AdbFault(text); got != want {
			t.Errorf("%q: %s, want %s", text, got, want)
		}
	}
}

// The fixtures are real phones' answers, in a public repository.
func TestFixturesNameNoPhone(t *testing.T) {
	shapes := map[string]*regexp.Regexp{
		"an iPhone's UDID":   regexp.MustCompile(`(?i)\b([0-9a-f]{8}-[0-9a-f]{16}|[0-9a-f]{40})\b`),
		"an IPv4 address":    regexp.MustCompile(`\b\d{1,3}(\.\d{1,3}){3}\b`),
		"a hardware address": regexp.MustCompile(`(?i)\b[0-9a-f]{2}(:[0-9a-f]{2}){5}\b`),
		"a home directory":   regexp.MustCompile(`/Users/|/home/|/var/folders/`),
	}
	uuid := regexp.MustCompile(`(?i)\b[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}\b`)
	protector := regexp.MustCompile(`\b[0-9a-f]{16}\b`)
	files, err := filepath.Glob("testdata/*")
	if err != nil || len(files) == 0 {
		t.Fatalf("no fixtures: %v", err)
	}
	for _, file := range files {
		text := fixture(t, filepath.Base(file))
		for what, shape := range shapes {
			if found := shape.FindString(text); found != "" {
				t.Errorf("%s holds %s: %s", file, what, found)
			}
		}
		for _, id := range uuid.FindAllString(text, -1) {
			if !strings.HasPrefix(id, "00000000-") {
				t.Errorf("%s holds the identifier %s", file, id)
			}
		}
		for _, id := range protector.FindAllString(text, -1) {
			if strings.Trim(id, id[:1]) != "" {
				t.Errorf("%s holds the protector id %s", file, id)
			}
		}
	}
}
