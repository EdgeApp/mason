package launchjob

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"encoding/xml"
	"errors"
	"fmt"
	"io/fs"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
)

// labelPrefix starts every job's label: <prefix><owner's pid>.<random>.
const labelPrefix = "app.mason.browser-job."

const (
	launchctlWait = 10 * time.Second // the longest one launchctl call may take
	maxSocketPath = 103              // sockaddr_un's 104 bytes, less the NUL
	maxNoFile     = 65536            // the most open files a command is given
)

// startWait bounds a job's start, from the caller's directory to the
// command's pid.
var startWait = 10 * time.Second

// hooked is set by Main: this executable knows the hidden argument.
var hooked atomic.Bool

// umask is this process's, read by Main.
var umask int

// getwd is os.Getwd; tests replace it.
var getwd = os.Getwd

// launchctl runs /bin/launchctl and answers what it printed. Tests replace it.
var launchctl = func(ctx context.Context, args ...string) ([]byte, error) {
	cmd := exec.CommandContext(ctx, "/bin/launchctl", args...)
	cmd.WaitDelay = time.Second
	return cmd.CombinedOutput()
}

func unavailable(format string, args ...any) error {
	return fmt.Errorf("%w: %w", ErrUnavailable, fmt.Errorf(format, args...))
}

func unsupported(format string, args ...any) error {
	return fmt.Errorf("%w: %w", ErrUnsupported, fmt.Errorf(format, args...))
}

// domain is the launchd domain of this user's desktop session.
func domain() string { return "gui/" + strconv.Itoa(os.Getuid()) }

// Available is nil when a job can be started from this process, else an
// ErrUnavailable that says why not.
func Available() error {
	if err := capable(); err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(context.Background(), launchctlWait)
	defer cancel()
	out, err := launchctl(ctx, "print", domain())
	switch {
	case err == nil:
		return nil
	case bytes.Contains(out, []byte("Could not find domain")):
		return unavailable("launchd has no %s domain (nobody is logged in to the desktop): %w", domain(), err)
	}
	// What a print that was cut short did print is the domain, at length.
	said := bytes.TrimSpace(out)
	return unavailable("launchctl print %s: %w: %s", domain(), withCause(ctx, err), said[:min(len(said), 300)])
}

// capable is Available without asking launchd: its reasons are the ones that
// last.
func capable() error {
	if !hooked.Load() {
		return unsupported("this program does not call launchjob.Main")
	}
	if os.Geteuid() == 0 {
		return unsupported("running as root")
	}
	if name := missingSymbol(); name != "" {
		return unsupported("this macOS has no %s", name)
	}
	return nil
}

// Loaded reports whether launchd still has the job with this label.
func Loaded(label string) bool {
	ctx, cancel := context.WithTimeout(context.Background(), launchctlWait)
	defer cancel()
	_, err := launchctl(ctx, "print", domain()+"/"+label)
	return err == nil
}

// bootOut takes a job out of launchd, which ends what still runs in it.
// A job that is gone already is no error.
func bootOut(target string) {
	ctx, cancel := context.WithTimeout(context.Background(), launchctlWait)
	defer cancel()
	_, _ = launchctl(ctx, "bootout", target)
}

// Start runs a command in a job of its own. It answers ErrUnavailable when
// the job could not be made, which includes the end of ctx and a supervisor
// that does not answer in 10 s; no command is left running then. Once Start
// has returned, ctx no longer matters.
func Start(ctx context.Context, s Spec) (*Process, error) {
	j, err := start(ctx, s)
	if err != nil {
		return nil, err
	}
	go j.watch()
	return j.Process, nil
}

// job is a started command with the connection to its supervisor.
type job struct {
	*Process
	supervisor int // its pid, which is the id of the job's process group
	conn       *net.UnixConn
	replies    *json.Decoder
}

func start(ctx context.Context, s Spec) (*job, error) {
	if err := capable(); err != nil {
		return nil, err
	}
	ctx, cancel := context.WithTimeout(ctx, startWait)
	defer cancel()
	req, output, err := newRequest(ctx, s)
	if err != nil {
		return nil, unavailable("%w", err)
	}
	if s.Output == nil {
		defer output.Close()
	}
	sweepOnce.Do(func() { sweep(ctx) })

	label := labelPrefix + strconv.Itoa(os.Getpid()) + "." + randomHex()
	conn, err := launch(ctx, label)
	if err != nil {
		bootOut(domain() + "/" + label)
		return nil, unavailable("%w", withCause(ctx, err))
	}

	// The end of ctx fails the reads and writes below.
	stop := context.AfterFunc(ctx, func() { _ = conn.SetDeadline(time.Unix(1, 0)) })
	replies := json.NewDecoder(conn)
	supervisor, r, err := converse(conn, replies, req, append([]*os.File{output}, s.ExtraFiles...))
	if err == nil && !stop() {
		err = ctx.Err()
	}
	switch {
	case err != nil:
		// The command may have started: nothing of the job may stay.
		_ = conn.Close()
		killGroup(supervisor)
		bootOut(domain() + "/" + label)
		return nil, unavailable("the job's supervisor did not answer: %w", withCause(ctx, err))
	case r.Errno != 0:
		_ = conn.Close() // the supervisor boots its job out
		if r.NoDir {
			return nil, &fs.PathError{Op: "chdir", Path: string(req.Dir), Err: r.Errno}
		}
		return nil, &fs.PathError{Op: "start", Path: s.Path, Err: r.Errno}
	case r.Err != "":
		_ = conn.Close()
		return nil, unavailable("%s", r.Err)
	}
	p := &Process{label: label, pid: r.PID, exited: make(chan struct{}), kill: func() { killGroup(supervisor) }}
	return &job{Process: p, supervisor: supervisor, conn: conn, replies: replies}, nil
}

// withCause adds the end of ctx to the error it led to.
func withCause(ctx context.Context, err error) error {
	if cause := ctx.Err(); cause != nil && !errors.Is(err, cause) {
		return fmt.Errorf("%w (%w)", err, cause)
	}
	return err
}

// newRequest is what the supervisor is told, and the command's output: the
// caller's, else /dev/null.
func newRequest(ctx context.Context, s Spec) (request, *os.File, error) {
	env, dir := s.Env, s.Dir
	if env == nil {
		env = os.Environ()
	}
	if dir == "" {
		var err error
		if dir, err = ownDir(ctx); err != nil {
			return request{}, nil, err
		}
	}
	req := request{Path: []byte(s.Path), Args: toBytes(s.Args), Env: toBytes(env), Dir: []byte(dir),
		Files: 1 + len(s.ExtraFiles), Umask: umask}
	var lim syscall.Rlimit
	if err := syscall.Getrlimit(syscall.RLIMIT_NOFILE, &lim); err != nil {
		return req, nil, os.NewSyscallError("getrlimit", err)
	}
	req.NoFile = min(lim.Cur, maxNoFile)
	if s.Output != nil {
		return req, s.Output, nil
	}
	null, err := os.OpenFile(os.DevNull, os.O_WRONLY, 0)
	return req, null, err
}

// ownDir is this process's working directory, or / when that has been
// removed: a direct child would run on in it, but the job's cannot enter it.
// The path of a removed one takes as long as reading its parent does.
func ownDir(ctx context.Context) (string, error) {
	found, find := make(chan string, 1), getwd
	go func() {
		dir, err := find()
		if err != nil || !isDir(dir) {
			dir = "/"
		}
		found <- dir
	}()
	select {
	case dir := <-found:
		return dir, nil
	case <-ctx.Done():
		return "", fmt.Errorf("find this process's working directory: %w", ctx.Err())
	}
}

func isDir(path string) bool {
	st, err := os.Stat(path)
	return err == nil && st.IsDir()
}

// launch bootstraps a job and answers its supervisor's connection. The
// job's directory is gone when it returns.
func launch(ctx context.Context, label string) (*net.UnixConn, error) {
	dir, err := jobDir()
	if err != nil {
		return nil, err
	}
	defer os.RemoveAll(dir)
	socket := filepath.Join(dir, socketName)
	l, err := net.ListenUnix("unix", &net.UnixAddr{Name: socket, Net: "unix"})
	if err != nil {
		return nil, err
	}
	defer l.Close()
	self, err := os.Executable()
	if err != nil {
		return nil, err
	}
	plist := filepath.Join(dir, "job.plist")
	if err := os.WriteFile(plist, jobPlist(label, self, hiddenArg, socket, domain()+"/"+label), 0o600); err != nil {
		return nil, err
	}
	if out, err := launchctl(ctx, "bootstrap", domain(), plist); err != nil {
		return nil, fmt.Errorf("launchctl bootstrap: %w: %s", err, strings.TrimSpace(string(out)))
	}
	defer context.AfterFunc(ctx, func() { _ = l.Close() })()
	conn, err := l.AcceptUnix()
	if err != nil {
		return nil, fmt.Errorf("the job's supervisor did not connect: %w", err)
	}
	return conn, nil
}

const socketName = "s"

// jobDir makes a directory only this user can enter, with a path short
// enough for a socket in it.
func jobDir() (string, error) {
	const pattern = "mason-job-"
	dir, err := os.MkdirTemp("", pattern)
	if err != nil || len(filepath.Join(dir, socketName)) <= maxSocketPath {
		return dir, err
	}
	_ = os.Remove(dir)
	return os.MkdirTemp("/tmp", pattern)
}

// jobPlist describes a job. Any process of this user can read it back from
// launchd, so it holds nothing of the command.
func jobPlist(label string, program ...string) []byte {
	var b bytes.Buffer
	str := func(s string) {
		b.WriteString("<string>")
		_ = xml.EscapeText(&b, []byte(s)) // a bytes.Buffer takes every write
		b.WriteString("</string>")
	}
	b.WriteString(xml.Header + `<plist version="1.0"><dict><key>Label</key>`)
	str(label)
	b.WriteString("<key>ProcessType</key><string>Interactive</string><key>RunAtLoad</key><true/><key>ProgramArguments</key><array>")
	for _, arg := range program {
		str(arg)
	}
	b.WriteString("</array></dict></plist>\n")
	return b.Bytes()
}

func randomHex() string {
	b := make([]byte, 8)
	_, _ = rand.Read(b) // crypto/rand does not fail on macOS
	return hex.EncodeToString(b)
}

// converse sends the request and answers the supervisor's pid, 0 when it
// said none, and its reply about the command.
func converse(conn *net.UnixConn, replies *json.Decoder, req request, files []*os.File) (int, reply, error) {
	var hello, r reply
	if err := replies.Decode(&hello); err != nil {
		return 0, r, err
	}
	fds := make([]int, len(files))
	for i, f := range files {
		fds[i] = int(f.Fd()) // in blocking mode from here on, as with os/exec
	}
	_, _, err := conn.WriteMsgUnix([]byte{0}, syscall.UnixRights(fds...), nil)
	runtime.KeepAlive(files)
	if err != nil {
		return hello.Supervisor, r, err
	}
	if err := json.NewEncoder(conn).Encode(req); err != nil {
		return hello.Supervisor, r, err
	}
	err = replies.Decode(&r)
	if err == nil && r.PID == 0 && r.Err == "" {
		err = errors.New("no pid in its reply")
	}
	return hello.Supervisor, r, err
}

// watch closes exited when the command has ended. A supervisor that ends
// with no report was killed or terminated, and the command's end and the
// job's label are then this side's to see to. So is the label after a Kill
// that came once the command had ended by itself: it may have ended the
// supervisor between its report and its own boot-out.
func (j *job) watch() {
	defer j.conn.Close()
	var r reply
	if err := j.replies.Decode(&r); err != nil || !r.Exited {
		j.kill()
		bootOut(domain() + "/" + j.label)
		for processExists(j.pid) {
			// Another group is a later process with the command's pid. A
			// command that launchd has yet to reap has none.
			if group, err := syscall.Getpgid(j.pid); err == nil && group != j.supervisor {
				break
			}
			time.Sleep(10 * time.Millisecond)
		}
	}
	j.mu.Lock()
	defer j.mu.Unlock()
	if r.Exited && j.killed {
		bootOut(domain() + "/" + j.label)
	}
	close(j.exited)
}

// killGroup kills a job's process group, whose id is its supervisor's pid.
func killGroup(supervisor int) {
	if supervisor > 1 && supervisor != os.Getpid() {
		_ = syscall.Kill(-supervisor, syscall.SIGKILL)
	}
}

// sweepOnce makes the sweep run before this process's first job only.
var sweepOnce sync.Once

// sweep boots out the jobs that lost both their owner and their supervisor:
// the labels of ours with no running process and an owner that is gone.
func sweep(ctx context.Context) {
	out, err := launchctl(ctx, "list")
	if err != nil {
		return
	}
	for _, label := range orphans(string(out), processExists) {
		if ctx.Err() != nil {
			return
		}
		bootOut(domain() + "/" + label)
	}
}

// orphans finds those labels in `launchctl list`'s lines: pid or "-", last
// exit status, label.
func orphans(list string, exists func(pid int) bool) []string {
	var out []string
	for _, line := range strings.Split(list, "\n") {
		f := strings.Fields(line)
		if len(f) != 3 || f[0] != "-" {
			continue
		}
		rest, ours := strings.CutPrefix(f[2], labelPrefix)
		owner, _, _ := strings.Cut(rest, ".")
		pid, err := strconv.Atoi(owner)
		if ours && err == nil && pid > 0 && !exists(pid) {
			out = append(out, f[2])
		}
	}
	return out
}

func processExists(pid int) bool { return !errors.Is(syscall.Kill(pid, 0), syscall.ESRCH) }
