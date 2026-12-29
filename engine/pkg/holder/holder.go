// Package holder finds the holder session a mason or maestro-d command
// runs under: the id (hs_ and 26 characters) that names one agent under a
// shared API key. Every request to a Mason node carries it in
// X-Mason-Holder, so a lease or a test machine belongs to that agent.
package holder

import (
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
)

const (
	// Env names the holder session, before any holder file.
	Env = "MASON_HOLDER"
	// Header carries it on every request to a Mason node.
	Header = "X-Mason-Holder"
	// maxParents is how far up its ancestors a command looks for a file.
	maxParents = 32
	// psTimeout bounds the one process listing.
	psTimeout = 10 * time.Second
)

// File is ~/.mason/holders/<pid>.json: the session of the process PID and
// of every command it starts.
type File struct {
	ID  string `json:"id"`
	PID int    `json:"pid"`
	// Started is when PID started, as Process.Started gives it, so a
	// later process with the same pid does not match.
	Started string `json:"started"`
	// Beater is the pid of the session's `mason session beat`.
	Beater int `json:"beater"`
}

// Process is one row of a process listing.
type Process struct {
	Parent int
	// Started is ps's lstart in UTC and the C locale.
	Started string
}

// Current is the holder session this process runs under, "" for none:
// MASON_HOLDER, else the file of the nearest ancestor that has a live one.
// A malformed MASON_HOLDER is USAGE. It is resolved once per process.
var Current = sync.OnceValues(func() (string, error) { return resolver{dir: Dir(), list: Processes}.current() })

// Dir is where the holder files are: ~/.mason/holders ("" with no home).
func Dir() string {
	home, err := os.UserHomeDir()
	if err != nil {
		return ""
	}
	return filepath.Join(home, ".mason", "holders")
}

// resolver looks for the session from dir's files and list's processes.
type resolver struct {
	dir  string
	list func() (map[int]Process, error)
}

func (r resolver) current() (string, error) {
	if id := os.Getenv(Env); id != "" {
		if !daemon.ValidHolderID(id) {
			return "", daemon.Errorf(daemon.CodeUsage, "%s %q is not a holder session id (hs_ and 26 lowercase letters or digits)", Env, id)
		}
		return id, nil
	}
	f := r.ancestor()
	if f == nil {
		return "", nil
	}
	return f.ID, nil
}

// ancestor is the file of the nearest live ancestor that has one. With no
// file at all it lists no processes. Where they cannot be listed (a sandbox
// without ps) no session is found, as none could have been started there.
func (r resolver) ancestor() *File {
	if runtime.GOOS == "windows" || r.dir == "" {
		return nil
	}
	if files, err := filepath.Glob(filepath.Join(r.dir, "*.json")); err != nil || len(files) == 0 {
		return nil
	}
	procs, err := r.list()
	if err != nil {
		return nil
	}
	pid := os.Getppid()
	for i := 0; i < maxParents && pid > 1; i++ {
		p, ok := procs[pid]
		if !ok {
			return nil
		}
		if f := Read(r.dir, pid); f != nil && f.Started == p.Started {
			return f
		}
		pid = p.Parent
	}
	return nil
}

// Read is dir's file for pid, or nil when there is none or it is not one.
func Read(dir string, pid int) *File {
	data, err := os.ReadFile(filepath.Join(dir, strconv.Itoa(pid)+".json"))
	if err != nil {
		return nil
	}
	var f File
	if json.Unmarshal(data, &f) != nil || f.PID != pid || !daemon.ValidHolderID(f.ID) {
		return nil
	}
	return &f
}

// Processes lists every process by pid, with one ps.
func Processes() (map[int]Process, error) {
	ctx, cancel := context.WithTimeout(context.Background(), psTimeout)
	defer cancel()
	cmd := exec.CommandContext(ctx, "ps", "-A", "-o", "pid=", "-o", "ppid=", "-o", "lstart=")
	cmd.Env = append(os.Environ(), "LC_ALL=C", "TZ=UTC")
	out, err := cmd.Output()
	if err != nil {
		return nil, err
	}
	return parseProcesses(string(out)), nil
}

func parseProcesses(out string) map[int]Process {
	procs := map[int]Process{}
	for _, line := range strings.Split(out, "\n") {
		f := strings.Fields(line)
		if len(f) < 3 {
			continue
		}
		pid, err1 := strconv.Atoi(f[0])
		parent, err2 := strconv.Atoi(f[1])
		if err1 == nil && err2 == nil {
			procs[pid] = Process{Parent: parent, Started: strings.Join(f[2:], " ")}
		}
	}
	return procs
}
