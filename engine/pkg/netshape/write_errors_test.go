package netshape

import (
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

// An invalid id's error reads as the reason, and matches ErrInvalidDeviceID.
func TestEditDevice_InvalidIDMessage(t *testing.T) {
	path := filepath.Join(t.TempDir(), ConfigFileName)
	_, err := UpsertDevice(path, " ", DeviceFields{})
	if !errors.Is(err, ErrInvalidDeviceID) || err.Error() != "a device id is required" {
		t.Fatalf("blank id: %v", err)
	}
	err = RemoveDevice(path, "\xff")
	if !errors.Is(err, ErrInvalidDeviceID) || !strings.Contains(err.Error(), "UTF-8") {
		t.Fatalf("invalid UTF-8: %v", err)
	}
	if _, statErr := os.Stat(path); !errors.Is(statErr, os.ErrNotExist) {
		t.Fatalf("a refused id touched config.json: %v", statErr)
	}
}

// A path whose ".." climbs out of a directory that does not exist cannot be
// resolved, for the file itself or for an ancestor of a new file.
func TestResolveConfigPath_MissingParentOfDotDot(t *testing.T) {
	dir := t.TempDir()
	for _, path := range []string{
		filepath.Join(dir, "missing") + string(filepath.Separator) + "..",
		filepath.Join(dir, "missing") + string(filepath.Separator) + ".." + string(filepath.Separator) + "new",
		filepath.Join(dir, "missing") + string(filepath.Separator) + ".." + string(filepath.Separator) + "new" + string(filepath.Separator) + ConfigFileName,
	} {
		if got, err := ResolveConfigPath(path); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("ResolveConfigPath(%s) = %q, %v", path, got, err)
		}
		if _, err := UpsertDevice(path, "d", DeviceFields{}); err == nil {
			t.Fatalf("upsert through %s succeeded", path)
		}
	}
}

// A relative config path needs the working directory; once that is gone
// neither the absolute path nor an edit can be made.
func TestAbsoluteConfigPath_WorkingDirectoryRemoved(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("a working directory cannot be removed on Windows")
	}
	gone := filepath.Join(t.TempDir(), "cwd")
	if err := os.Mkdir(gone, 0o700); err != nil {
		t.Fatal(err)
	}
	t.Chdir(gone)
	if err := os.Remove(gone); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PWD", "")
	if _, err := os.Getwd(); err == nil {
		t.Skip("this system still reports a removed working directory")
	}
	if got, err := AbsoluteConfigPath(ConfigFileName); err == nil {
		t.Fatalf("AbsoluteConfigPath = %q", got)
	}
	if got, err := ResolveConfigPath(ConfigFileName); err == nil {
		t.Fatalf("ResolveConfigPath = %q", got)
	}
	if _, err := UpsertDevice(ConfigFileName, "d", DeviceFields{}); err == nil {
		t.Fatal("upsert without a working directory succeeded")
	}
}

// A read-only directory refuses both a new config directory inside it and
// the temporary file a rewrite of an existing config needs.
func TestEditDevice_ReadOnlyDirectory(t *testing.T) {
	if runtime.GOOS == "windows" || os.Geteuid() == 0 {
		t.Skip("file modes do not stop this process")
	}
	dir := t.TempDir()
	path := filepath.Join(dir, ConfigFileName)
	if _, err := UpsertDevice(path, "kept", DeviceFields{}); err != nil {
		t.Fatal(err)
	}
	before, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(dir, 0o500); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(dir, 0o700) })

	if _, err := UpsertDevice(filepath.Join(dir, "sub", ConfigFileName), "d", DeviceFields{}); !errors.Is(err, os.ErrPermission) {
		t.Fatalf("new directory under a read-only one: %v", err)
	}
	if _, err := UpsertDevice(path, "added", DeviceFields{}); !errors.Is(err, os.ErrPermission) {
		t.Fatalf("rewrite in a read-only directory: %v", err)
	}
	if after, err := os.ReadFile(path); err != nil || string(after) != string(before) {
		t.Fatalf("config changed: %s %v", after, err)
	}
}
