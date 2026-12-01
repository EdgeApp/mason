// Package config reads and writes the mason CLI's named targets,
// ~/.mason/config.json: the masters and hosts `mason login` signed in to,
// each with its key and pin, and the default target for each use.
package config

import (
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"sort"
	"syscall"

	"github.com/devicelab-dev/maestro-runner/pkg/fsage"
)

// Version is the file format this mason reads and writes.
const Version = 1

// Target is one master or host the CLI talks to over HTTPS.
type Target struct {
	URL   string `json:"url"`
	Pin   string `json:"pin,omitempty"`
	Key   string `json:"key"`
	KeyID string `json:"keyId,omitempty"`
	// Node is the role the target answered at sign-in: master or host.
	Node string `json:"node,omitempty"`
}

// Defaults names the target each use reads when none is given.
type Defaults struct {
	// Test is stored and not read: the testing commands run on this
	// computer without --target (MASON_TARGET included), and on the node
	// --target names with it.
	Test string `json:"test,omitempty"`
	// Builds is the remote groups' target, builds and test --build included.
	Builds string `json:"builds,omitempty"`
}

// File is config.json.
type File struct {
	Version  int               `json:"version"`
	Defaults Defaults          `json:"defaults"`
	Targets  map[string]Target `json:"targets"`
}

// Kinds are the uses a default names, in the order they print.
var Kinds = []string{"test", "builds"}

// Default is the target named for kind ("test" or "builds"), or "".
func (f *File) Default(kind string) string {
	if kind == "test" {
		return f.Defaults.Test
	}
	return f.Defaults.Builds
}

// SetDefault names target as kind's default.
func (f *File) SetDefault(kind, target string) {
	if kind == "test" {
		f.Defaults.Test = target
	} else {
		f.Defaults.Builds = target
	}
}

// DefaultsOf lists the kinds whose default is name.
func (f *File) DefaultsOf(name string) []string {
	var out []string
	for _, k := range Kinds {
		if f.Default(k) == name {
			out = append(out, k)
		}
	}
	return out
}

// Names are the targets' names, sorted.
func (f *File) Names() []string {
	names := make([]string, 0, len(f.Targets))
	for n := range f.Targets {
		names = append(names, n)
	}
	sort.Strings(names)
	return names
}

// Remove drops the target and any default that names it.
func (f *File) Remove(name string) {
	delete(f.Targets, name)
	for _, k := range Kinds {
		if f.Default(k) == name {
			f.SetDefault(k, "")
		}
	}
}

// Path is MASON_CONFIG, else <home>/.mason/config.json.
func Path(getenv func(string) string, home string) string {
	if p := getenv("MASON_CONFIG"); p != "" {
		return p
	}
	return filepath.Join(home, ".mason", "config.json")
}

// Refused is a config file mason will not read, with the reason.
type Refused struct {
	Path   string
	Reason string
}

func (e *Refused) Error() string { return fmt.Sprintf("%s %s", e.Path, e.Reason) }

// Load reads the file at path. A missing file reads as empty. A symlink,
// a file others may read or that another user owns, broken JSON, or
// another version is refused, with the reason.
func Load(path string) (*File, error) {
	st, err := os.Lstat(path)
	if errors.Is(err, fs.ErrNotExist) {
		return &File{Version: Version, Targets: map[string]Target{}}, nil
	}
	if err != nil {
		return nil, err
	}
	switch {
	case st.Mode()&fs.ModeSymlink != 0:
		return nil, &Refused{path, "is a symlink; mason reads only a regular file"}
	case !st.Mode().IsRegular():
		return nil, &Refused{path, "is not a regular file"}
	case st.Mode().Perm()&0o077 != 0:
		return nil, &Refused{path, fmt.Sprintf("is readable by others (mode %04o); it holds API keys, so make it 0600", st.Mode().Perm())}
	}
	if sys, ok := st.Sys().(*syscall.Stat_t); ok && int(sys.Uid) != os.Getuid() {
		return nil, &Refused{path, fmt.Sprintf("is owned by another user (uid %d)", sys.Uid)}
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	var f File
	if err := json.Unmarshal(data, &f); err != nil {
		return nil, &Refused{path, fmt.Sprintf("is not valid JSON: %v", err)}
	}
	if f.Version != Version {
		return nil, &Refused{path, fmt.Sprintf("has version %d; this mason reads version %d", f.Version, Version)}
	}
	if f.Targets == nil {
		f.Targets = map[string]Target{}
	}
	return &f, nil
}

// Update loads the file at path, lets change edit it, and saves it,
// holding an exclusive lock (<path>.lock) from the read to the write, so two
// mason logins at once each keep their target. An error from change skips
// the save.
func Update(path string, change func(*File) error) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return err
	}
	lock, err := fsage.LockFile(path + ".lock")
	if err != nil {
		return err
	}
	defer fsage.UnlockFile(lock)
	f, err := Load(path)
	if err != nil {
		return err
	}
	if err := change(f); err != nil {
		return err
	}
	return Save(path, f)
}

// writeAll writes the new file's bytes; tests swap it to fail mid-write.
var writeAll = func(f *os.File, data []byte) error {
	_, err := f.Write(data)
	return err
}

// Save writes f to path at mode 0600 through a temporary file and a
// rename, so a failure leaves the old file whole. The directory is made
// 0700 when missing.
func Save(path string, f *File) (err error) {
	f.Version = Version
	if f.Targets == nil {
		f.Targets = map[string]Target{}
	}
	data, err := json.MarshalIndent(f, "", "  ")
	if err != nil {
		return err
	}
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	if st, err := os.Lstat(path); err == nil && st.Mode()&fs.ModeSymlink != 0 {
		return &Refused{path, "is a symlink; mason writes only a regular file"}
	}
	tmp, err := os.CreateTemp(dir, ".config.json.*")
	if err != nil {
		return err
	}
	defer func() {
		if err != nil {
			_ = tmp.Close()
			_ = os.Remove(tmp.Name())
		}
	}()
	if err := tmp.Chmod(0o600); err != nil {
		return err
	}
	if err := writeAll(tmp, append(data, '\n')); err != nil {
		return err
	}
	if err := tmp.Sync(); err != nil {
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	return os.Rename(tmp.Name(), path)
}
