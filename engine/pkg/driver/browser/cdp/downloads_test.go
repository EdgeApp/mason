package cdp

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/flow"
)

// A download's suggested name only ever names a file in its directory:
// directory parts are dropped, and an absolute name or one with ".." is
// refused.
func TestDownloadName(t *testing.T) {
	for in, want := range map[string]string{
		"report.pdf":            "report.pdf",
		"a/b/report.pdf":        "report.pdf",
		`dir\sub\report.pdf`:    "report.pdf",
		"./report.pdf":          "report.pdf",
		"authorized_keys":       "authorized_keys",
		".bashrc":               ".bashrc",
		"name with spaces.txt":  "name with spaces.txt",
		"sub/./x.csv":           "x.csv",
		"résumé.docx":           "résumé.docx",
		"a.b.c":                 "a.b.c",
		"trailing.dot.":         "trailing.dot.",
		"...":                   "...",
		"x..y":                  "x..y",
		"sub/..hidden":          "..hidden",
		"deep/er/name.tar.gz":   "name.tar.gz",
		`mixed/sep\name.zip`:    "name.zip",
		"C_drive_lookalike.txt": "C_drive_lookalike.txt",
	} {
		got, err := downloadName(in)
		if err != nil || got != want {
			t.Errorf("downloadName(%q) = %q, %v; want %q", in, got, err, want)
		}
	}
	for _, bad := range []string{"", ".", "..", "../x", "a/../../x", `..\x`, "/etc/passwd", `\\server\share\x`, "/", "dir/", "a/..", "x\x00y"} {
		if got, err := downloadName(bad); err == nil {
			t.Errorf("downloadName(%q) = %q, want a refusal", bad, got)
		}
	}
}

// placeDownload renames the GUID file to its name inside dir, never onto a
// symlink or a directory there, and never outside dir.
func TestPlaceDownload(t *testing.T) {
	outside := t.TempDir()
	victim := filepath.Join(outside, "authorized_keys")
	if err := os.WriteFile(victim, []byte("keep"), 0o600); err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	write := func(guid string) {
		t.Helper()
		if err := os.WriteFile(filepath.Join(dir, guid), []byte("downloaded"), 0o600); err != nil {
			t.Fatal(err)
		}
	}

	write("g1")
	if name, err := placeDownload(dir, "g1", "../"+filepath.Base(outside)+"/authorized_keys"); err == nil {
		t.Fatalf("a .. name was placed as %q", name)
	}
	write("g2")
	if name, err := placeDownload(dir, "g2", victim); err == nil {
		t.Fatalf("an absolute name was placed as %q", name)
	}
	// A symlink already in dir by the download's name is not followed.
	if err := os.Symlink(victim, filepath.Join(dir, "authorized_keys")); err != nil {
		t.Fatal(err)
	}
	write("g3")
	if _, err := placeDownload(dir, "g3", "authorized_keys"); err == nil || !strings.Contains(err.Error(), "symlink") {
		t.Fatalf("onto a symlink: %v", err)
	}
	if err := os.Mkdir(filepath.Join(dir, "sub"), 0o700); err != nil {
		t.Fatal(err)
	}
	write("g4")
	if _, err := placeDownload(dir, "g4", "sub"); err == nil {
		t.Fatal("onto a directory")
	}
	if b, _ := os.ReadFile(victim); string(b) != "keep" {
		t.Fatalf("the file outside the directory changed: %q", b)
	}
	// Directory parts are dropped: the file lands in dir.
	write("g5")
	name, err := placeDownload(dir, "g5", "reports/2026/report.pdf")
	if err != nil || name != "report.pdf" {
		t.Fatalf("place: %q %v", name, err)
	}
	if b, err := os.ReadFile(filepath.Join(dir, "report.pdf")); err != nil || string(b) != "downloaded" {
		t.Fatalf("placed file: %q %v", b, err)
	}
}

// With no saveTo a web-only browser saves into its own profile's
// downloads/, never the shared temporary directory; other browsers keep
// upstream's default, and a named saveTo is used as given (the caller
// policy confined a remote caller's).
func TestDownloadDir(t *testing.T) {
	profile := t.TempDir()
	web := &Driver{config: Config{WebOnly: true, UserDataDir: profile}}
	if got, err := web.downloadDir(""); err != nil || got != filepath.Join(profile, downloadsSubdir) {
		t.Fatalf("web-only default: %q %v", got, err)
	}
	if got, _ := web.downloadDir("/outputs/x"); got != "/outputs/x" {
		t.Fatalf("named: %q", got)
	}
	if _, err := (&Driver{config: Config{WebOnly: true}}).downloadDir(""); err == nil {
		t.Fatal("a web-only browser with no profile fell back to the temporary directory")
	}
	if got, _ := (&Driver{}).downloadDir(""); got != os.TempDir() {
		t.Fatalf("local default: %q", got)
	}
	if err := (&Driver{}).denyDownloads(); err != nil {
		t.Fatalf("a browser that is not web-only: %v", err)
	}
	// A web-only waitForDownload with nowhere to save fails before it
	// touches the browser (there is none here).
	if res := (&Driver{config: Config{WebOnly: true}}).waitForDownload(&flow.WaitForDownloadStep{}); res.Success {
		t.Fatal("waitForDownload succeeded with nowhere to save")
	}
}

// A web-only browser grants no permission that reaches the host; others,
// and camera and microphone (synthetic on a web-only browser), pass.
func TestHostPermissions(t *testing.T) {
	web := &Driver{config: Config{WebOnly: true}}
	for _, name := range []string{"displayCapture", "local-fonts", "midi", "midiSysex", "idle-detection", "window-placement", "capturedSurfaceControl", "geolocation", "location"} {
		perms, err := browserPermissionTypes([]string{name})
		if err != nil {
			t.Fatal(err)
		}
		if web.checkHostPermissions(perms) == nil {
			t.Errorf("web-only granted %s", name)
		}
		if (&Driver{}).checkHostPermissions(perms) != nil {
			t.Errorf("a local browser refused %s", name)
		}
	}
	for _, name := range []string{"camera", "microphone", "notifications", "clipboard-read"} {
		perms, err := browserPermissionTypes([]string{name})
		if err != nil {
			t.Fatal(err)
		}
		if err := web.checkHostPermissions(perms); err != nil {
			t.Errorf("web-only refused %s: %v", name, err)
		}
	}
	if res := web.grantPermissions(&flow.GrantPermissionsStep{Permissions: []string{"displayCapture"}}); res.Success {
		t.Fatal("grantPermissions displayCapture on a web-only browser")
	}
}

// A web-only browser launches with a synthetic camera and microphone.
func TestWebOnlyFakeMedia(t *testing.T) {
	if l := browserLauncher(Config{WebOnly: true, Headless: true}, "/bin/true"); !l.Has("use-fake-device-for-media-stream") {
		t.Fatal("web-only launch has no fake media devices")
	}
	if l := browserLauncher(Config{Headless: true}, "/bin/true"); l.Has("use-fake-device-for-media-stream") {
		t.Fatal("a local launch got fake media devices")
	}
}

// A canceled download's partial file is removed even when Chrome leaves
// it, or writes it once more after the cancel; other files stay.
func TestRemovePartialDownloads(t *testing.T) {
	dir := t.TempDir()
	for _, name := range []string{"left-guid", "kept.bin"} {
		if err := os.WriteFile(filepath.Join(dir, name), []byte("x"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	go func() {
		// Chrome writing the second download's file late.
		time.Sleep(50 * time.Millisecond)
		_ = os.WriteFile(filepath.Join(dir, "late-guid"), []byte("x"), 0o600)
	}()
	removePartialDownloads(dir, []string{"left-guid", "late-guid", "never-guid"})
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 1 || entries[0].Name() != "kept.bin" {
		t.Fatalf("dir holds %v", entries)
	}
	removePartialDownloads(dir, nil) // nothing to do, returns at once
}
