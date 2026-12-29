package cmds

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"os/user"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/urfave/cli/v2"

	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
	"github.com/devicelab-dev/maestro-runner/pkg/holder"
	"github.com/devicelab-dev/maestro-runner/pkg/mason/client"
)

const sessionUsage = `mason session start [--pid <pid>] [--label <text>] [--json]
   mason session status [--json]
   mason session end [--json]
   (each with --target <name>, or --url <origin> with --key-file)`

const sessionLine = "mason session start [--pid <pid>] [--label <text>] | status | end"

const (
	// watchEvery is how often the beater looks at the watched process.
	watchEvery = 2 * time.Second
	// touchEvery is how often the beater marks its file as in use.
	touchEvery = 24 * time.Hour
	// beatTimeout bounds one heartbeat, so a master that hangs does not
	// keep the beater from seeing the process die.
	beatTimeout = 10 * time.Second
	// endTimeout bounds a session's end: the master waits up to 5 s for its
	// nodes before it answers.
	endTimeout = 30 * time.Second
)

func sessionCommand(version string) *cli.Command {
	return command("session", "Hold one agent's leases and test machines together, and free them when it dies", sessionUsage+`

A holder session is one agent under a shared API key. The leases and test
machines taken under it are its own: no other session of the key can use,
renew or release them. When it ends the master ends its leases and destroys
its test machines; test storage is kept for its own time.

start begins one for the process that runs this command: the nearest one
above it that is not a shell or a wrapper (sh, bash, zsh, dash, fish, ksh,
env, timeout, nohup, script), or --pid. A shell script is a shell, also when it
is run by its own name; on Linux start names each one it skipped on stderr,
with the --pid that watches it. In a container that can be process 1,
unless it is an init. It prints
export MASON_HOLDER=<id> on stdout, for eval, and names the process it
watches on stderr. Every mason command that process starts finds the
session in ~/.mason/holders, with or without the variable. A
background process beats the master and watches the process: when it is gone,
however it died, the session ends within seconds. If this computer goes
away too, the master ends the session once two beats are missed and the next
is 15 s late. A lease or a
test machine asked for under a session that has ended is refused: start
again begins a new one. Under the same process as a live session, start
prints that session. A process has a session of its own for each master and
API key, and a command uses the one of the master and key it runs with;
MASON_HOLDER, when set, is used for all of them. Run through npx, whose own
process ends with the command, give --pid.

status shows the session this command runs under, and end ends it.

Over HTTPS only (--target, else MASON_TARGET, else the builds default): a
control socket is refused.`, func(c *cli.Context, argv []string) error {
		return session(envOf(c, version), argv)
	})
}

// holderView is the master's HolderView (src/shared/api/holders.ts).
type holderView struct {
	ID          string `json:"id"`
	Sub         string `json:"sub"`
	Label       string `json:"label,omitempty"`
	StartedAt   int64  `json:"startedAt"`
	LastSeenAt  int64  `json:"lastSeenAt"`
	EndedAt     int64  `json:"endedAt,omitempty"`
	EndedVia    string `json:"endedVia,omitempty"`
	IntervalSec int    `json:"intervalSec"`
	MissedLimit int    `json:"missedLimit"`
}

// interval is the time between beats the master asks for, at least 1 s.
func (v holderView) interval() time.Duration {
	return max(time.Duration(v.IntervalSec)*time.Second, time.Second)
}

// holderEnded is what a session's end reached at once.
type holderEnded struct {
	Leases    []string `json:"leases"`
	Machines  []string `json:"machines"`
	Ending    []string `json:"ending"`
	Unreached []string `json:"unreached"`
}

// sessions is the master's holder routes. Each names its session in its
// path, so none is sent as a request of the session this command runs under.
type sessions struct{ c *client.Client }

func (r *remote) sessions() sessions { return sessions{r.https.WithoutHolder()} }

// holderKey is the fingerprint of r's key, as a session's file has it.
func (r *remote) holderKey() string { return holder.KeyFingerprint(r.ep.Key) }

func (s sessions) beat(id, label string) (holderView, error) {
	body := map[string]string{}
	if label != "" {
		body["label"] = label
	}
	var out struct{ Holder holderView }
	err := s.send(beatTimeout, http.MethodPost, id+"/heartbeat", body, &out)
	return out.Holder, err
}

func (s sessions) get(id string) (holderView, error) {
	var out struct{ Holder holderView }
	err := s.send(beatTimeout, http.MethodGet, id, nil, &out)
	return out.Holder, err
}

func (s sessions) end(id string) (holderEnded, error) {
	var out struct{ Ended holderEnded }
	err := s.send(endTimeout, http.MethodDelete, id, nil, &out)
	return out.Ended, err
}

func (s sessions) send(limit time.Duration, method, path string, body, out any) error {
	ctx, cancel := context.WithTimeout(context.Background(), limit)
	defer cancel()
	return s.c.JSON(ctx, method, "/api/v2/holders/"+path, body, out)
}

// sessionEnded is the master's 410: the session has ended, for good.
func sessionEnded(err error) bool {
	var se *client.StatusError
	return errors.As(err, &se) && se.Status == http.StatusGone
}

func session(env Env, argv []string) error {
	a, err := parseArgs(argv, valued("--pid", "--label", "--holder", "--started", "--interval"), []string{"--json"})
	if err != nil {
		return err
	}
	if len(a.positional) != 1 {
		return sessionUsageError()
	}
	verb := a.positional[0]
	for _, o := range []struct {
		name  string
		verbs string
	}{{"--pid", "start beat"}, {"--label", "start"}, {"--holder", "beat"}, {"--started", "beat"}, {"--interval", "beat"}} {
		if len(a.values[o.name]) != 0 && !strings.Contains(" "+o.verbs+" ", " "+verb+" ") {
			return sessionUsageError()
		}
	}
	run := map[string]func(Env, *args, *remote) error{"start": sessionStart, "beat": sessionBeat, "end": sessionEnd, "status": sessionStatus}[verb]
	if run == nil {
		return sessionUsageError()
	}
	ep, err := resolve(env, a)
	if err != nil {
		return err
	}
	if !ep.HTTPS() {
		return usagef("mason session needs an HTTPS target: the master holds the session. Use --target, or sign in with mason login.")
	}
	r, err := open(env, ep)
	if err != nil {
		return err
	}
	return refusedExit(run(env, a, r))
}

func sessionUsageError() error {
	return usagef("usage: %s (see `mason session --help`)", sessionLine)
}

// spawnBeater starts `mason session beat` detached, and answers its pid;
// tests swap it.
var spawnBeater = func(args, environ []string) (int, error) {
	exe, err := os.Executable()
	if err != nil {
		return 0, err
	}
	// It serves the agent, not this command's directory or terminal.
	cmd := exec.Command(exe, args...)
	cmd.Dir, cmd.Env = "/", environ
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
	if err := cmd.Start(); err != nil {
		return 0, err
	}
	pid := cmd.Process.Pid // Release forgets it
	return pid, cmd.Process.Release()
}

// startTries is how often a start begins again when another command changed
// the session under it.
const startTries = 5

func sessionStart(env Env, a *args, r *remote) error {
	v, err := a.singles("--pid", "--label")
	if err != nil {
		return err
	}
	dir := holder.Dir()
	if dir == "" {
		return errors.New("mason session needs a home directory for ~/.mason/holders, and a /proc on Linux")
	}
	pid, watched, err := watchedProcess(env, v[0])
	if err != nil {
		return err
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	start := starter{env: env, r: r, dir: dir, label: v[1], of: holder.File{PID: pid, Started: watched.Started, URL: r.https.Origin(), Key: r.holderKey()}}
	var f *holder.File
	for try := 0; f == nil; try++ {
		if try == startTries {
			return fmt.Errorf("the holder session of pid %d kept changing: another command is starting or ending it", pid)
		}
		if f, err = start.once(); err != nil {
			return err
		}
	}
	fmt.Fprintf(env.Stderr, "Holder session %s: watching %s (pid %d)\n", f.ID, watched.Name, pid)
	if other := env.Getenv(holder.Env); other != "" && other != f.ID {
		fmt.Fprintf(env.Stderr, "%s is set to %s, which commands use before this session: set it to the new one, or unset it to use each master's own\n", holder.Env, other)
	}
	if a.flags["--json"] {
		return printJSONValue(env.Stdout, map[string]any{"ok": true, "holder": f.ID, "pid": pid, "beater": f.Beater})
	}
	fmt.Fprintf(env.Stdout, "export %s=%s\n", holder.Env, f.ID)
	return nil
}

// watchedProcess is the process start watches: named, or the agent above
// this command.
func watchedProcess(env Env, named string) (int, *holder.Process, error) {
	if named == "" {
		pid, p, scripts, err := holder.Agent(holder.Look, defaultOwner(env))
		for _, s := range scripts {
			fmt.Fprintf(env.Stderr, "Skipped %s (pid %d), a shell script: if it is the agent, --pid %d watches it\n", s.Name, s.PID, s.PID)
		}
		if err != nil {
			return 0, nil, fmt.Errorf("looking for the process to watch: %w", err)
		}
		if p == nil {
			return 0, nil, usagef("no process above this command but shells, wrappers and the init: name the one to watch with --pid")
		}
		return pid, p, nil
	}
	pid, err := strconv.Atoi(named)
	if err != nil || pid < 1 {
		return 0, nil, usagef("--pid %q is not a process id", named)
	}
	p, err := holder.Look(pid)
	if err != nil {
		return 0, nil, fmt.Errorf("looking at the process to watch: %w", err)
	}
	if p == nil || p.Exited {
		return 0, nil, usagef("no process %d is running", pid)
	}
	if holder.Init(pid, p) {
		return 0, nil, usagef("process 1 (%s) outlives every agent: name the agent's own process", p.Name)
	}
	return pid, p, nil
}

// starter starts the session of one process at one master under one key.
type starter struct {
	env Env
	r   *remote
	dir string
	// label is the label asked for, "" for none.
	label string
	// of is the file of a session to begin, without its id and beater.
	of holder.File
}

// once beats the session on file, or a new one, and sees that it has a
// beater. It answers nil when another command changed the file meanwhile,
// to begin again. The lock is held for the files and the beater's launch
// alone, never for a request: every start of this computer takes it. Only a
// session this call made is ended when it fails.
func (st starter) once() (*holder.File, error) {
	s := st.r.sessions()
	var had *holder.File
	if err := holder.Locked(st.dir, func() (err error) {
		holder.Prune(st.dir)
		had, err = st.onFile()
		return err
	}); err != nil {
		return nil, err
	}
	f, minted := had, had == nil
	var view holderView
	var err error
	if !minted {
		// It keeps the label it has, unless another is asked for.
		view, err = s.beat(f.ID, st.label)
		// Ended: missed while this computer slept, say.
		minted = sessionEnded(err)
	}
	if minted {
		label := st.label
		if label == "" {
			label = userAtHost()
		}
		f = st.mint()
		view, err = s.beat(f.ID, label)
	}
	if err != nil {
		return nil, err
	}
	changed := false
	err = holder.Locked(st.dir, func() error {
		now, err := st.onFile()
		if err != nil {
			return err
		}
		if changed = (now == nil) != (had == nil) || (now != nil && now.ID != had.ID); changed {
			return nil
		}
		if !minted {
			f = now
			if f.Beater != 0 && holder.Alive(f.Beater, f.BeaterStarted) {
				return nil
			}
		}
		err = startBeater(st.env, st.r, st.dir, f, view.interval())
		if err != nil && minted {
			_ = holder.RemoveLocked(st.dir, *f)
		}
		return err
	})
	if (err != nil || changed) && minted {
		_, _ = s.end(f.ID)
	}
	if err != nil {
		return nil, fmt.Errorf("starting the session's beater: %w", err)
	}
	if changed {
		return nil, nil
	}
	return f, nil
}

// onFile is the process's session on file, nil for none. One that cannot be
// read is an error: a session begun in its place would take the file, and
// so the beater, from a live one.
func (st starter) onFile() (*holder.File, error) {
	f, err := holder.Read(st.dir, st.of.PID, st.of.URL, st.of.Key)
	if err != nil {
		return nil, fmt.Errorf("the holder session of pid %d: %w", st.of.PID, err)
	}
	if f != nil && f.Started != st.of.Started {
		return nil, nil
	}
	return f, nil
}

func (st starter) mint() *holder.File {
	f := st.of
	f.ID = holder.NewID()
	return &f
}

// startBeater puts f on file and starts its beater. The file comes first:
// a beater whose session is not on file has nothing to do.
func startBeater(env Env, r *remote, dir string, f *holder.File, interval time.Duration) error {
	f.Beater, f.BeaterStarted = 0, ""
	if err := holder.Save(dir, *f); err != nil {
		return err
	}
	args := []string{"session", "beat", "--holder", f.ID, "--pid", strconv.Itoa(f.PID), "--started", f.Started, "--interval", interval.String()}
	pid, err := spawnBeater(args, beaterEnv(os.Environ(), r.ep, env.Home))
	if err != nil {
		return err
	}
	f.Beater, f.BeaterStarted = pid, holder.StartedAt(pid)
	return holder.Save(dir, *f)
}

// beaterEnv is environ with this command's resolved endpoint and key in
// place of whatever chose them, so the beater reaches the same master and
// the key is on no command line.
func beaterEnv(environ []string, ep client.Endpoint, home string) []string {
	set := map[string]string{"MASON_URL": ep.URL, "MASON_API_KEY": ep.Key, "MASON_PIN": ep.Pin, "HOME": home}
	out := []string{}
	for _, kv := range environ {
		k, _, _ := strings.Cut(kv, "=")
		if _, ours := set[k]; !ours && k != "MASON_TARGET" && k != launcherEnv && k != holder.Env {
			out = append(out, kv)
		}
	}
	for _, k := range []string{"MASON_URL", "MASON_API_KEY", "MASON_PIN", "HOME"} {
		if set[k] != "" {
			out = append(out, k+"="+set[k])
		}
	}
	return out
}

// userAtHost is the default label: <user>@<short host>, as a lease's holder.
func userAtHost() string {
	name := os.Getenv("USER")
	if u, err := user.Current(); err == nil && u.Username != "" {
		name = u.Username
	}
	host, _ := hostname()
	host, _, _ = strings.Cut(host, ".")
	return strings.Trim(name+"@"+host, "@")
}

// sameMaster refuses a session on file that another master holds, or that
// another key began: status and end act at the one that holds it, with the
// key it belongs to.
func sameMaster(f *holder.File, r *remote) error {
	if f == nil {
		return nil
	}
	if f.URL == r.https.Origin() {
		if f.Key == r.holderKey() {
			return nil
		}
		return usagef("holder session %s, which %s names, belongs to another API key: give that key, or unset %s to use this key's own session", f.ID, holder.Env, holder.Env)
	}
	return usagef("holder session %s is held by %s, not %s: name that master with --target or --url", f.ID, f.URL, r.https.Origin())
}

func sessionBeat(env Env, a *args, r *remote) error {
	v, err := a.singles("--holder", "--pid", "--started", "--interval")
	if err != nil {
		return err
	}
	pid, perr := strconv.Atoi(v[1])
	interval, ierr := time.ParseDuration(v[3])
	if !daemon.ValidHolderID(v[0]) || perr != nil || ierr != nil || v[2] == "" {
		return usagef("mason session beat is run by mason session start")
	}
	s := r.sessions()
	(&beater{
		dir: holder.Dir(), file: holder.File{ID: v[0], PID: pid, Started: v[2], URL: r.https.Origin(), Key: r.holderKey()}, interval: interval,
		beat:  func() (holderView, error) { return s.beat(v[0], "") },
		end:   func() { _, _ = s.end(v[0]) },
		alive: holder.Alive, now: wallClock, sleep: time.Sleep,
	}).run()
	return nil
}

// wallClock is the time without Go's monotonic reading, which stands still
// while the computer sleeps: a beat that came due then goes out on waking.
func wallClock() time.Time { return time.Now().Round(0) }

// beater keeps one session alive for as long as its process lives.
type beater struct {
	dir      string
	file     holder.File
	interval time.Duration
	beat     func() (holderView, error)
	end      func()
	alive    func(pid int, started string) bool
	now      func() time.Time
	sleep    func(time.Duration)
}

// run beats every interval the master last asked for, and returns when the
// process is gone (the session is ended) or its file is gone or another's
// (`mason session end` or `start` took it). A file that cannot be read is
// neither: it beats on. A session the master answers has
// ended gets no more beats, but its file stays while the process lives, so
// the process's next lease is refused HOLDER_ENDED: with no file it would
// go under no session, and nothing would end it. An end the master does not
// hear is a missed beat to it. A failed beat waits for the next one, counted
// from when it began: one that hangs never costs the session the next beat
// too. A beat due later than an interval from now was timed by a clock that
// has since been set back, and goes out at once.
func (b *beater) run() {
	next := b.now().Add(b.interval)
	untilNext := func() time.Duration {
		if wait := next.Sub(b.now()); wait <= b.interval {
			return max(wait, 0)
		}
		return 0
	}
	touched := b.now()
	ended := false
	for {
		wait := watchEvery
		if !ended {
			wait = min(wait, untilNext())
		}
		b.sleep(wait)
		if !b.alive(b.file.PID, b.file.Started) {
			if !ended {
				b.end()
			}
			_ = holder.Remove(b.dir, b.file)
			return
		}
		if b.dir == "" {
			// This computer's directory could not be told; start found it.
			b.dir = holder.Dir()
		}
		if f, err := holder.Read(b.dir, b.file.PID, b.file.URL, b.file.Key); err == nil && (f == nil || f.ID != b.file.ID) {
			return
		}
		if now := b.now(); now.Sub(touched).Abs() > touchEvery {
			holder.Touch(b.dir, b.file)
			touched = now
		}
		if ended || untilNext() > 0 {
			continue
		}
		began := b.now()
		view, err := b.beat()
		if sessionEnded(err) {
			ended = true
			continue
		}
		if err == nil {
			b.interval = view.interval()
		}
		next = began.Add(b.interval)
	}
}

var errNoSession = errors.New("this command runs under no holder session at this master with this API key: start one with mason session start")

func sessionEnd(env Env, a *args, r *remote) error {
	found, err := holder.Find(r.https.Origin(), r.ep.Key)
	if err != nil {
		return err
	}
	if found == nil {
		return errNoSession
	}
	if err := sameMaster(found.File, r); err != nil {
		return err
	}
	ended, err := r.sessions().end(found.ID)
	already := sessionEnded(err)
	if err != nil && !already {
		return err
	}
	// The beater stops when its session's file is gone.
	if found.File != nil {
		if err := holder.Remove(holder.Dir(), *found.File); err != nil {
			return fmt.Errorf("holder session %s has ended, but its file stays, and this agent's commands are refused under it: run mason session end again: %w", found.ID, err)
		}
	}
	if a.flags["--json"] {
		return printJSONValue(env.Stdout, map[string]any{"ok": true, "holder": found.ID, "already": already, "ended": ended})
	}
	if already {
		fmt.Fprintf(env.Stdout, "Holder session %s had already ended\n", found.ID)
		return nil
	}
	fmt.Fprintf(env.Stdout, "Ended holder session %s: %s, %s\n", found.ID, counted(len(ended.Leases), "lease"), counted(len(ended.Machines), "test machine"))
	if len(ended.Ending) != 0 {
		fmt.Fprintf(env.Stdout, "Still ending its leases: %s\n", strings.Join(ended.Ending, ", "))
	}
	if len(ended.Unreached) != 0 {
		fmt.Fprintf(env.Stdout, "Not done yet, and asked again for 7 days: %s\n", strings.Join(ended.Unreached, ", "))
	}
	return nil
}

func counted(n int, what string) string {
	if n == 1 {
		return "1 " + what
	}
	return fmt.Sprintf("%d %ss", n, what)
}

func sessionStatus(env Env, a *args, r *remote) error {
	found, err := holder.Find(r.https.Origin(), r.ep.Key)
	if err != nil {
		return err
	}
	if found == nil {
		return errNoSession
	}
	if err := sameMaster(found.File, r); err != nil {
		return err
	}
	view, err := r.sessions().get(found.ID)
	if err != nil {
		return err
	}
	from := "file"
	if found.FromEnv {
		from = "env"
	}
	out := map[string]any{"ok": true, "holder": found.ID, "from": from, "session": view}
	running := false
	if f := found.File; f != nil {
		running = f.Beater != 0 && holder.Alive(f.Beater, f.BeaterStarted)
		out["pid"], out["beater"], out["beaterRunning"] = f.PID, f.Beater, running
	}
	if a.flags["--json"] {
		return printJSONValue(env.Stdout, out)
	}
	source := holder.Env
	if !found.FromEnv {
		source = holder.Path(holder.Dir(), found.File.PID, found.File.URL, found.File.Key)
	}
	fmt.Fprintf(env.Stdout, "Holder session %s, from %s\n", found.ID, source)
	if f := found.File; f != nil {
		beats := "not running"
		if running {
			beats = "running"
		}
		fmt.Fprintf(env.Stdout, "Watching pid %d; beater %s (pid %d)\n", f.PID, beats, f.Beater)
	}
	if view.EndedAt != 0 {
		fmt.Fprintf(env.Stdout, "Ended %s (%s): start a new one with mason session start\n", time.UnixMilli(view.EndedAt).UTC().Format(time.RFC3339), view.EndedVia)
		return nil
	}
	fmt.Fprintf(env.Stdout, "Live; last beat %s, one every %ds\n", time.UnixMilli(view.LastSeenAt).UTC().Format(time.RFC3339), view.IntervalSec)
	return nil
}

func printJSONValue(w io.Writer, v any) error {
	enc := json.NewEncoder(w)
	enc.SetIndent("", "  ")
	return enc.Encode(v)
}
