// Package holder finds the holder session a mason or maestro-d command
// runs under: the id (hs_ and 26 characters) that names one agent under a
// shared API key. Every request to a Mason node carries it in
// X-Mason-Holder, so a lease or a test machine belongs to that agent.
package holder

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/base32"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
	"github.com/devicelab-dev/maestro-runner/pkg/fsage"
)

const (
	// Env names the holder session, before any holder file.
	Env = "MASON_HOLDER"
	// Header carries it on every request to a Mason node.
	Header = "X-Mason-Holder"
	// maxParents is how far up its ancestors a command looks for a file.
	maxParents = 32
	// unusedKeep is how long another computer's directory of files is kept
	// after its last beater touched it.
	unusedKeep = 30 * 24 * time.Hour
)

// File is one session: of the process PID, at the master at URL, under one
// API key, and of every command PID starts. The master keeps a session for
// the key that began it alone. It is ~/.mason/holders/<computer>/<name>.json
// (Dir and Path).
type File struct {
	ID  string `json:"id"`
	PID int    `json:"pid"`
	// Started is when PID started, as Process.Started gives it, so a
	// later process with the same pid does not match.
	Started string `json:"started"`
	// Beater is the pid of the session's `mason session beat`, and
	// BeaterStarted when it started.
	Beater        int    `json:"beater"`
	BeaterStarted string `json:"beaterStarted,omitempty"`
	// URL is the origin of the master that holds the session.
	URL string `json:"url"`
	// Key is KeyFingerprint of the API key that began it.
	Key string `json:"key"`
}

// KeyFingerprint is how an API key enters a file and its name: the hex
// SHA-256 of the key, so the key itself is never written there.
func KeyFingerprint(key string) string {
	sum := sha256.Sum256([]byte(key))
	return hex.EncodeToString(sum[:])
}

// Process is one running process.
type Process struct {
	Parent int
	// Started tells it from every other process this computer has given the
	// same pid since it booted. A step of the wall clock does not change it.
	Started string
	// Name is its executable's base name, which the system may cut short. On
	// Linux an executable script's is the script's own.
	Name string
	// Program is the base name of the program file it runs, for a script its
	// interpreter's; "" where it is not known (Name is it on macOS).
	Program string
	// Script is whether it is a shell script that the system names after the
	// script, and only Program tells for a shell. macOS names it its shell.
	Script bool
	// Exited is whether it has exited, and its parent has not reaped it.
	Exited bool
}

// Look is process pid, nil when there is none. It starts no process.
func Look(pid int) (*Process, error) {
	if pid < 1 {
		return nil, nil
	}
	return look(pid)
}

// above is the files of this process's ancestors, looked up until they are
// known: what could not be read once may be read for the next request.
var above = known(func() ([][]File, error) { return here().ancestors() })

func known(ancestors func() ([][]File, error)) func() ([][]File, error) {
	var mu sync.Mutex
	var files [][]File
	done := false
	return func() ([][]File, error) {
		mu.Lock()
		defer mu.Unlock()
		if done {
			return files, nil
		}
		found, err := ancestors()
		if err != nil {
			return nil, err
		}
		files, done = found, true
		return files, nil
	}
}

// For is the holder session this process runs under at the master at origin
// with the API key key, "" for none: MASON_HOLDER, else a file of its
// ancestors, as choose picks it. A malformed MASON_HOLDER is USAGE.
func For(origin, key string) (string, error) { return resolve(origin, key, above) }

func resolve(origin, key string, ancestors func() ([][]File, error)) (string, error) {
	id, err := fromEnv()
	if id != "" || err != nil {
		return id, err
	}
	files, err := ancestors()
	if err != nil {
		return "", err
	}
	f, err := choose(files, origin, KeyFingerprint(key))
	if f == nil || err != nil {
		return "", err
	}
	return f.ID, nil
}

// Found is the holder session a process runs under.
type Found struct {
	ID string
	// FromEnv is whether MASON_HOLDER named it, else its file did.
	FromEnv bool
	// File is its file, nil when MASON_HOLDER names a session with none
	// here.
	File *File
}

// Find is For with where the session came from, looked up afresh; nil for
// none.
func Find(origin, key string) (*Found, error) { return here().find(origin, key) }

// Dir is where this computer's holder files are, "" with no home, or when
// the computer cannot be told from others. A home that several computers or
// containers share has a directory for each: a pid means nothing in another.
func Dir() string { return here().dir }

func here() resolver {
	home, err := os.UserHomeDir()
	if err != nil {
		return resolver{}
	}
	root := filepath.Join(home, ".mason", "holders")
	id, err := computer()
	if err != nil {
		return resolver{root: root, err: err}
	}
	return resolver{root: root, dir: filepath.Join(root, short(id)), look: Look}
}

// short is a file name's worth of text.
func short(text string) string {
	sum := sha256.Sum256([]byte(text))
	return hex.EncodeToString(sum[:8])
}

// resolver looks for the session in dir's files and look's processes.
type resolver struct {
	root, dir string
	// err is why there is no dir.
	err  error
	look func(int) (*Process, error)
}

func (r resolver) find(origin, key string) (*Found, error) {
	id, err := fromEnv()
	if err != nil {
		return nil, err
	}
	if id != "" {
		err := r.unsure()
		if err == nil {
			var all []File
			var unread map[int]error
			all, unread, err = files(r.dir)
			for _, f := range all {
				if f.ID == id {
					return &Found{ID: id, FromEnv: true, File: &f}, nil
				}
			}
			for _, e := range unread {
				err = e
			}
		}
		if err != nil {
			return nil, fmt.Errorf("whether holder session %s has a file in %s cannot be told: %w", id, r.root, err)
		}
		return &Found{ID: id, FromEnv: true}, nil
	}
	near, err := r.ancestors()
	if err != nil {
		return nil, err
	}
	f, err := choose(near, origin, KeyFingerprint(key))
	if f == nil || err != nil {
		return nil, err
	}
	return &Found{ID: f.ID, File: f}, nil
}

// fromEnv is MASON_HOLDER, "" when it is not set.
func fromEnv() (string, error) {
	id := os.Getenv(Env)
	if id != "" && !daemon.ValidHolderID(id) {
		return "", daemon.Errorf(daemon.CodeUsage, "%s %q is not a holder session id (hs_ and 26 lowercase letters or digits)", Env, id)
	}
	return id, nil
}

// choose is the session for origin and the key with fingerprint key among
// the ancestors' files, the nearest ancestor's first: the nearest at origin
// itself, else the only one of the nearest ancestor that has any, as a
// host's address and its master's are one cluster and this side cannot tell
// which hosts are whose. When that ancestor has several, none is a guess to
// make. Another key's session is never the answer: a key is one cluster's,
// and no master takes one key's session from another.
func choose(near [][]File, origin, key string) (*File, error) {
	var nearest []File
	for _, own := range near {
		var mine []File
		for _, f := range own {
			if f.Key != key {
				continue
			}
			if f.URL == origin {
				return &f, nil
			}
			mine = append(mine, f)
		}
		if len(nearest) == 0 {
			nearest = mine
		}
	}
	switch len(nearest) {
	case 0:
		return nil, nil
	case 1:
		return &nearest[0], nil
	}
	urls := make([]string, len(nearest))
	for i, f := range nearest {
		urls[i] = f.URL
	}
	return nil, daemon.Errorf(daemon.CodeUsage, "this command runs under holder sessions at %s, and none at %s: name one of those masters, set %s to the session to use, or start one there with mason session start", strings.Join(urls, " and "), origin, Env)
}

// ancestors is the files of this process's live ancestors, the nearest
// first. With no file at all it looks at no process. Processes that cannot
// be looked at where there are files, and files that cannot be read, are
// USAGE: going on would take leases under no session, for nobody to end. A
// file of a process that is no ancestor may be unreadable.
func (r resolver) ancestors() ([][]File, error) {
	if runtime.GOOS == "windows" {
		return nil, nil
	}
	if err := r.unsure(); err != nil {
		return nil, r.unknown(err)
	}
	found, unread, err := files(r.dir)
	if err != nil {
		return nil, r.unknown(err)
	}
	all := map[int][]File{}
	for _, f := range found {
		all[f.PID] = append(all[f.PID], f)
	}
	if len(all)+len(unread) == 0 {
		return nil, nil
	}
	var near [][]File
	pid := os.Getppid()
	for i := 0; i < maxParents && pid > 0; i++ {
		p, err := r.look(pid)
		if err != nil {
			return nil, r.unknown(err)
		}
		if p == nil {
			break
		}
		if err := unread[pid]; err != nil {
			return nil, r.unknown(err)
		}
		if own := slices.DeleteFunc(all[pid], func(f File) bool { return f.Started != p.Started }); len(own) != 0 {
			near = append(near, own)
		}
		// A chain that comes round again adds nothing.
		delete(all, pid)
		pid = p.Parent
	}
	return near, nil
}

func (r resolver) unknown(err error) error {
	return daemon.Errorf(daemon.CodeUsage, "there are holder sessions in %s, and whether this command runs under one cannot be told (%v): set %s to its session, or delete that directory if none is in use", r.root, err, Env)
}

// unsure is why this computer's own files cannot be told from another's,
// nil when they can, or when there are none at all.
func (r resolver) unsure() error {
	if r.err == nil {
		return nil
	}
	if entries, err := os.ReadDir(r.root); missing(err) || (err == nil && len(entries) == 0) {
		return nil
	}
	return r.err
}

// missing is whether err says that there is no such file, and not that it
// could not be read.
func missing(err error) bool {
	return errors.Is(err, fs.ErrNotExist) || errors.Is(err, syscall.ENOTDIR)
}

// files is every session on file in dir, in the order of their names, and
// why the file of a process could not be read, by its pid.
func files(dir string) ([]File, map[int]error, error) {
	found, err := paths(dir)
	if err != nil {
		return nil, nil, err
	}
	var out []File
	unread := map[int]error{}
	for _, path := range found {
		f, err := read(path)
		if err != nil {
			// No session's file has a name without a pid.
			pid, _, _ := strings.Cut(filepath.Base(path), "-")
			if n, bad := strconv.Atoi(pid); bad == nil {
				unread[n] = err
			}
		} else if f != nil {
			out = append(out, *f)
		}
	}
	return out, unread, nil
}

func paths(dir string) ([]string, error) {
	if dir == "" {
		return nil, nil
	}
	entries, err := os.ReadDir(dir)
	if missing(err) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var out []string
	for _, e := range entries {
		if strings.HasSuffix(e.Name(), ".json") {
			out = append(out, filepath.Join(dir, e.Name()))
		}
	}
	return out, nil
}

// Path is dir's file for pid's session at the master at origin under the key
// with fingerprint key.
func Path(dir string, pid int, origin, key string) string {
	return filepath.Join(dir, strconv.Itoa(pid)+"-"+short(origin+"\x00"+key)+".json")
}

func (f File) path(dir string) string { return Path(dir, f.PID, f.URL, f.Key) }

var errNoDir = errors.New("the directory of holder sessions is not known")

// Read is dir's file for pid's session at origin under the key with
// fingerprint key, or nil when there is none or it is not one. An error is
// a file that could not be read, which says nothing of its session.
func Read(dir string, pid int, origin, key string) (*File, error) {
	if dir == "" {
		return nil, errNoDir
	}
	return read(Path(dir, pid, origin, key))
}

func read(path string) (*File, error) {
	data, err := os.ReadFile(path)
	if missing(err) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var f File
	if json.Unmarshal(data, &f) != nil || !daemon.ValidHolderID(f.ID) || f.path("") != filepath.Base(path) {
		return nil, nil
	}
	return &f, nil
}

// Save writes f as dir's file for its process, master and key, whole or not
// at all.
func Save(dir string, f File) error {
	data, err := json.Marshal(f)
	if err != nil {
		return err
	}
	path := f.path(dir)
	if err := os.WriteFile(path+".tmp", append(data, '\n'), 0o600); err != nil {
		return err
	}
	return os.Rename(path+".tmp", path)
}

// Locked runs do while no other process, and no other caller of this one,
// begins a session in dir or removes one. do must not call Remove, which waits
// for the same lock. The system frees it when its process dies.
func Locked(dir string, do func() error) error {
	if dir == "" {
		return errNoDir
	}
	lock, err := fsage.LockFile(filepath.Join(dir, ".lock"))
	if err != nil {
		return err
	}
	defer fsage.UnlockFile(lock)
	return do()
}

// Remove deletes f's file, unless another session has taken its place. None
// can take it between the look and the deletion: that needs the lock too.
func Remove(dir string, f File) error {
	err := Locked(dir, func() error { return RemoveLocked(dir, f) })
	if missing(err) {
		// No directory, so no file.
		return nil
	}
	return err
}

// removeFile is os.Remove; tests act before it.
var removeFile = os.Remove

// RemoveLocked is Remove for a caller that Locked runs.
func RemoveLocked(dir string, f File) error {
	now, err := Read(dir, f.PID, f.URL, f.Key)
	if now == nil || now.ID != f.ID {
		return err
	}
	if err := removeFile(f.path(dir)); !missing(err) {
		return err
	}
	return nil
}

// Touch marks f's file, and so its directory, as in use.
func Touch(dir string, f File) {
	now := time.Now()
	_ = os.Chtimes(f.path(dir), now, now)
}

// Prune, which Locked runs, deletes the files in dir whose process is gone,
// its pid reused or not, and the directories beside it that no beater has
// touched for unusedKeep. What cannot be read or looked at stays. Another
// computer's processes cannot be looked at from here.
func Prune(dir string) { prune(dir, Look, time.Now()) }

func prune(dir string, look func(int) (*Process, error), now time.Time) {
	found, _ := paths(dir)
	for _, path := range found {
		f, err := read(path)
		if err != nil {
			continue
		}
		if f == nil {
			_ = os.Remove(path)
		} else if p, err := look(f.PID); err == nil && (p == nil || p.Started != f.Started) {
			_ = os.Remove(path)
		}
	}
	root := filepath.Dir(dir)
	entries, _ := os.ReadDir(root)
	for _, e := range entries {
		other := filepath.Join(root, e.Name())
		if !e.IsDir() || other == dir {
			continue
		}
		if last, err := lastUse(other); err == nil && now.Sub(last) > unusedKeep {
			_ = os.RemoveAll(other)
		}
	}
}

// lastUse is when dir, or a file in it, last changed.
func lastUse(dir string) (time.Time, error) {
	var last time.Time
	found, err := paths(dir)
	if err != nil {
		return last, err
	}
	for _, path := range append(found, dir) {
		st, err := os.Stat(path)
		if missing(err) {
			continue
		}
		if err != nil {
			return last, err
		}
		if st.ModTime().After(last) {
			last = st.ModTime()
		}
	}
	return last, nil
}

// NewID mints a holder session's id: 128 random bits.
func NewID() string {
	b := make([]byte, 16)
	_, _ = rand.Read(b)
	return "hs_" + strings.ToLower(base32.StdEncoding.WithPadding(base32.NoPadding).EncodeToString(b))
}

// wrappers are the programs that only run another: none of them is an
// agent. An agent's harness starts a new shell for each command.
var wrappers = []string{"sh", "bash", "zsh", "dash", "fish", "ksh", "env", "timeout", "nohup", "script"}

// inits are the programs that run as process 1 and only look after others.
// In a container process 1 can also be the agent itself.
var inits = []string{"launchd", "systemd", "init", "tini", "dumb-init", "docker-init", "podman-init", "catatonit", "s6-svscan", "runit"}

// Init reports whether p, process pid, is the system's or a container's
// init, which outlives every agent.
func Init(pid int, p *Process) bool { return pid == 1 && slices.Contains(inits, p.Name) }

// wrapper reports whether p only runs another program, by either of its
// names: a shell script is its shell, and in busybox, one file that is every
// shell and tool of a small system, no agent runs.
func wrapper(p *Process) bool {
	return slices.Contains(wrappers, p.Name) || shell(p.Program)
}

// shell reports whether program, a file's base name, is a wrapper's.
func shell(program string) bool {
	if program == "busybox" {
		return true
	}
	// Some systems name the file by its version or build: zsh5, ksh93, bash-static.
	program = strings.TrimRight(strings.TrimSuffix(program, "-static"), "0123456789.-")
	return slices.Contains(wrappers, program)
}

// Skipped is a shell script that Agent went past.
type Skipped struct {
	PID  int
	Name string
}

// Agent is the nearest process from pid up that is neither a wrapper nor
// the init, and its pid; nil for none. The scripts are those it went past,
// the nearest first: one of them may be the agent itself.
func Agent(look func(int) (*Process, error), pid int) (int, *Process, []Skipped, error) {
	var scripts []Skipped
	for i := 0; i < maxParents && pid > 0; i++ {
		p, err := look(pid)
		if p == nil || err != nil {
			return 0, nil, scripts, err
		}
		if !wrapper(p) {
			if Init(pid, p) {
				break
			}
			return pid, p, scripts, nil
		}
		if p.Script {
			scripts = append(scripts, Skipped{PID: pid, Name: p.Name})
		}
		pid = p.Parent
	}
	return 0, nil, scripts, nil
}

// Alive reports whether the process pid that started at started still
// runs. One that has exited and is not reaped yet does not. When it cannot
// be looked at it says yes: a busy machine must not end a session.
func Alive(pid int, started string) bool {
	p, err := Look(pid)
	return err != nil || (p != nil && p.Started == started && !p.Exited)
}

// StartedAt is when process pid started, "" when it is gone.
func StartedAt(pid int) string {
	if p, err := Look(pid); err == nil && p != nil {
		return p.Started
	}
	return ""
}
