package launchjob

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io/fs"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"
)

const (
	// envCalls makes this binary's launchctl append its arguments to the
	// file it names. The fake sets it on the supervisors it starts.
	envCalls = "LAUNCHJOB_TEST_CALLS"
	// envTimers makes this binary print the median of nine 16 ms sleeps.
	envTimers = "LAUNCHJOB_TEST_TIMERS"
)

func TestMain(m *testing.M) {
	if file := os.Getenv(envCalls); file != "" {
		launchctl = func(_ context.Context, args ...string) ([]byte, error) {
			f, err := os.OpenFile(file, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o600)
			if err != nil {
				return nil, err
			}
			defer f.Close()
			_, err = fmt.Fprintln(f, strings.Join(args, " "))
			return nil, err
		}
	}
	Main()
	if os.Getenv(envTimers) != "" {
		var took []time.Duration
		for len(took) < 9 {
			if d, err := selectSleep(); err == nil {
				took = append(took, d)
			}
		}
		slices.Sort(took)
		fmt.Println(took[4].Microseconds())
		os.Exit(0)
	}
	os.Exit(m.Run())
}

// fakeLaunchd stands in for launchctl: bootstrap starts the plist's program
// as a child of the test, in a process group of its own.
type fakeLaunchd struct {
	t *testing.T

	// Set before the job starts.
	inProcess    bool  // run the supervisor in this process, where coverage sees it
	noSupervisor bool  // bootstrap starts nothing
	leaveGroup   bool  // do not end the group with the supervisor, as launchd would
	bootstrapErr error // bootstrap's answer
	printErr     error // print's answer
	printed      string
	list         string
	stray        []*os.File // the supervisor's fds 3 and up, not close-on-exec

	mu         sync.Mutex
	calls      []string
	plist      []byte
	dir        string
	modes      [2]fs.FileMode // the directory's, the plist's
	selfCalls  string         // the file of the supervisor's own calls
	supervisor chan struct{}  // closed when the last one has ended
}

func newFake(t *testing.T) *fakeLaunchd {
	f := &fakeLaunchd{t: t, selfCalls: filepath.Join(t.TempDir(), "calls")}
	real := launchctl
	launchctl = f.run
	sweepOnce = sync.Once{}
	t.Cleanup(func() { launchctl = real })
	return f
}

var stringRe = regexp.MustCompile(`<string>([^<]*)</string>`)

func (f *fakeLaunchd) run(_ context.Context, args ...string) ([]byte, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.calls = append(f.calls, strings.Join(args, " "))
	switch args[0] {
	case "list":
		return []byte(f.list), nil
	case "print":
		return []byte(f.printed), f.printErr
	case "bootstrap":
		return f.bootstrap(args[2])
	}
	return nil, nil
}

func (f *fakeLaunchd) bootstrap(plist string) ([]byte, error) {
	f.plist, _ = os.ReadFile(plist)
	f.dir = filepath.Dir(plist)
	for i, p := range []string{f.dir, plist} {
		if st, err := os.Stat(p); err == nil {
			f.modes[i] = st.Mode().Perm()
		}
	}
	if f.bootstrapErr != nil {
		return []byte("Bootstrap failed: 5\n"), f.bootstrapErr
	}
	if f.noSupervisor {
		return nil, nil
	}
	program, ended := f.program(), make(chan struct{})
	f.supervisor = ended
	if f.inProcess {
		go func() {
			serve(program[2:])
			close(ended)
		}()
		f.t.Cleanup(func() { <-ended })
		return nil, nil
	}
	cmd := exec.Command(program[0], program[1:]...)
	cmd.Env = append(os.Environ(), envCalls+"="+f.selfCalls)
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	cmd.ExtraFiles = f.stray
	if err := cmd.Start(); err != nil {
		return nil, err
	}
	go func() {
		_ = cmd.Wait()
		if !f.leaveGroup {
			_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
		}
		close(ended)
	}()
	f.t.Cleanup(func() {
		_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
		<-ended
	})
	return nil, nil
}

// program is the plist's ProgramArguments.
func (f *fakeLaunchd) program() []string {
	var out []string
	for _, m := range stringRe.FindAllSubmatch(f.plist, -1) {
		out = append(out, string(m[1]))
	}
	return out[2:] // after the label and the process type
}

func (f *fakeLaunchd) label() string {
	return string(stringRe.FindSubmatch(f.plist)[1])
}

// count is how often launchctl was called with these arguments, by the
// caller and by the supervisor.
func (f *fakeLaunchd) count(call string) (caller, supervisor int) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, c := range f.calls {
		if c == call {
			caller++
		}
	}
	own, _ := os.ReadFile(f.selfCalls)
	for _, c := range strings.Split(string(own), "\n") {
		if c == call {
			supervisor++
		}
	}
	return caller, supervisor
}

func (f *fakeLaunchd) wantBootOuts(caller, supervisor int) {
	f.t.Helper()
	c, s := f.count("bootout " + domain() + "/" + f.label())
	if c != caller || s != supervisor {
		f.t.Errorf("booted out %d times by the caller and %d by the supervisor, want %d and %d", c, s, caller, supervisor)
	}
}

// sh is a Spec for a shell script whose output goes to the returned file.
func sh(t *testing.T, script string, args ...string) (Spec, string) {
	out, err := os.Create(filepath.Join(t.TempDir(), "out"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { out.Close() })
	return Spec{Path: "/bin/sh", Args: append([]string{"-c", script, "sh"}, args...), Output: out}, out.Name()
}

func mustStart(t *testing.T, s Spec) *Process {
	t.Helper()
	p, err := Start(context.Background(), s)
	if err != nil {
		t.Fatal(err)
	}
	return p
}

func waitFor(t *testing.T, what string, done <-chan struct{}) {
	t.Helper()
	select {
	case <-done:
	case <-time.After(60 * time.Second):
		t.Fatalf("%s: not within 60 s", what)
	}
}

func eventually(t *testing.T, what string, ok func() bool) {
	t.Helper()
	for end := time.Now().Add(60 * time.Second); !ok(); time.Sleep(10 * time.Millisecond) {
		if time.Now().After(end) {
			t.Fatalf("%s: not within 60 s", what)
		}
	}
}

func gone(pid int) func() bool { return func() bool { return !processExists(pid) } }

func read(t *testing.T, file string) string {
	t.Helper()
	b, err := os.ReadFile(file)
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

// printedPID waits for a script's first line, a pid.
func printedPID(t *testing.T, file string) int {
	t.Helper()
	pid := 0
	eventually(t, "a pid in the output", func() bool {
		line, _, ok := strings.Cut(read(t, file), "\n")
		pid, _ = strconv.Atoi(line)
		return ok
	})
	if pid <= 1 {
		t.Fatalf("no pid in %q", read(t, file))
	}
	return pid
}

func limitFiles(t *testing.T, n uint64) {
	var old syscall.Rlimit
	if err := syscall.Getrlimit(syscall.RLIMIT_NOFILE, &old); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = syscall.Setrlimit(syscall.RLIMIT_NOFILE, &old) })
	if err := syscall.Setrlimit(syscall.RLIMIT_NOFILE, &syscall.Rlimit{Cur: n, Max: old.Max}); err != nil {
		t.Skipf("open-file limit %d: %v", n, err)
	}
}

func TestPlistHoldsNothingOfTheCommand(t *testing.T) {
	f := newFake(t)
	s, _ := sh(t, "exit 0", "sentinel-argument")
	s.Env = []string{"TOKEN=sentinel-secret"}
	p := mustStart(t, s)
	waitFor(t, "exit", p.Exited())

	plist := string(f.plist)
	if !strings.Contains(plist, "<key>ProcessType</key><string>Interactive</string>") || !strings.Contains(plist, "<key>RunAtLoad</key><true/>") {
		t.Errorf("not an Interactive job that runs at load: %s", plist)
	}
	self, _ := os.Executable()
	want := []string{self, hiddenArg, filepath.Join(f.dir, "s"), domain() + "/" + p.Label()}
	if got := f.program(); !reflect.DeepEqual(got, want) {
		t.Errorf("program %q, want %q", got, want)
	}
	if !regexp.MustCompile(`^app\.mason\.browser-job\.` + strconv.Itoa(os.Getpid()) + `\.[0-9a-f]{16}$`).MatchString(p.Label()) {
		t.Errorf("label %q", p.Label())
	}
	if strings.Contains(plist, "sentinel") {
		t.Errorf("the plist holds the command's: %s", plist)
	}
	if f.modes != [2]fs.FileMode{0o700, 0o600} {
		t.Errorf("modes %o, want 700 and 600", f.modes)
	}
}

func TestPlistEscapes(t *testing.T) {
	if got := string(jobPlist("l", "/a & <b>")); !strings.Contains(got, "<string>/a &amp; &lt;b&gt;</string>") {
		t.Error(got)
	}
}

func TestCommandGetsWhatTheCallerGave(t *testing.T) {
	f := newFake(t)
	for range 2 { // open in the supervisor, and overlapping the command's 3 and 4
		stray, err := os.Open("/etc/hosts")
		if err != nil {
			t.Fatal(err)
		}
		defer stray.Close()
		f.stray = append(f.stray, stray)
	}
	limitFiles(t, 4321)
	s, out := sh(t, `printf '%s|' "$@"; echo; pwd -P; ulimit -n; cat <&3; cat <&4; cat; echo to-stderr >&2
for i in $(seq 5 60); do (/usr/bin/true <&$i) 2>/dev/null && echo "open $i"; done; exit 7`,
		"one", "two words", `"quoted" $x`, "", "not-utf8-\xff")
	s.Dir = t.TempDir()
	for _, text := range []string{"three\n", "four\n"} {
		r, w, err := os.Pipe()
		if err != nil {
			t.Fatal(err)
		}
		defer r.Close()
		_, _ = w.WriteString(text)
		w.Close()
		s.ExtraFiles = append(s.ExtraFiles, r)
	}
	waitFor(t, "exit", mustStart(t, s).Exited())
	dir, _ := filepath.EvalSymlinks(s.Dir)
	want := "one|two words|\"quoted\" $x||not-utf8-\xff|\n" + dir + "\n4321\nthree\nfour\nto-stderr\n"
	if got := read(t, out); got != want {
		t.Errorf("got  %q\nwant %q", got, want)
	}
}

func TestCommandGetsTheWholeEnvironment(t *testing.T) {
	newFake(t)
	s, out := sh(t, "")
	s.Path, s.Args = "/usr/bin/env", nil
	s.Env = []string{"A=b c", "BIG=" + strings.Repeat("x", 100<<10), "EMPTY=", "RAW=\xfe"}
	waitFor(t, "exit", mustStart(t, s).Exited())
	if got, want := read(t, out), strings.Join(s.Env, "\n")+"\n"; got != want {
		t.Errorf("got %d bytes, want %d", len(got), len(want))
	}
}

func TestCommandDefaults(t *testing.T) {
	newFake(t)
	t.Setenv("LAUNCHJOB_TEST_VAR", "inherited")
	limitFiles(t, 70000)
	result := filepath.Join(t.TempDir(), "result")
	p := mustStart(t, Spec{Path: "/bin/sh", Args: []string{"-c",
		`{ echo "$LAUNCHJOB_TEST_VAR"; pwd -P; ulimit -n; } >"$1"; echo discarded`, "sh", result}})
	waitFor(t, "exit", p.Exited())
	wd, _ := os.Getwd()
	wd, _ = filepath.EvalSymlinks(wd)
	if got, want := read(t, result), "inherited\n"+wd+"\n65536\n"; got != want {
		t.Errorf("got %q, want %q", got, want)
	}
}

// A daemon keeps a directory that is removed under it, as a git worktree is.
func TestOwnDirectoryIsGone(t *testing.T) {
	newFake(t)
	dir := filepath.Join(t.TempDir(), "gone")
	if err := os.Mkdir(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	t.Chdir(dir)
	if err := os.Remove(dir); err != nil {
		t.Fatal(err)
	}
	s, out := sh(t, "pwd -P")
	waitFor(t, "exit", mustStart(t, s).Exited())
	if got := read(t, out); got != "/\n" {
		t.Errorf("the command ran in %q, want /", got)
	}
}

// Finding the directory's path is part of what startWait bounds.
func TestOwnDirectoryIsSlow(t *testing.T) {
	f := newFake(t)
	boundStart(t)
	release := make(chan struct{})
	getwd = func() (string, error) { <-release; return "/", nil }
	t.Cleanup(func() { close(release); getwd = os.Getwd })
	_, err := Start(context.Background(), Spec{Path: "/usr/bin/true"})
	wantUnavailable(t, err, "working directory: context deadline exceeded")
	wantPassing(t, err)
	if len(f.calls) != 0 {
		t.Errorf("launchctl ran: %q", f.calls)
	}
}

// launchd starts the supervisor with its own umask, not the caller's.
func TestCommandGetsTheUmask(t *testing.T) {
	own := syscall.Umask(0)
	syscall.Umask(own)
	if umask != own {
		t.Errorf("Main read umask %o, want %o", umask, own)
	}
	newFake(t)
	t.Cleanup(func() { umask = own })
	for _, want := range []int{0o077, 0o027, 0o002} {
		umask = want
		s, out := sh(t, "umask")
		waitFor(t, "exit", mustStart(t, s).Exited())
		if got := read(t, out); got != fmt.Sprintf("%04o\n", want) {
			t.Errorf("umask %q, want %04o", got, want)
		}
	}
}

// Eight extra files make the targets, 3 to 10, overlap the numbers the
// descriptors arrive under in the supervisor.
func TestOverlappingDescriptors(t *testing.T) {
	newFake(t)
	s, out := sh(t, "for i in 3 4 5 6 7 8 9 10; do cat <&$i; done")
	want := ""
	for i := range 8 {
		name := filepath.Join(t.TempDir(), "in")
		text := fmt.Sprintf("file %d\n", i)
		if err := os.WriteFile(name, []byte(text), 0o600); err != nil {
			t.Fatal(err)
		}
		file, err := os.Open(name)
		if err != nil {
			t.Fatal(err)
		}
		defer file.Close()
		s.ExtraFiles = append(s.ExtraFiles, file)
		want += text
	}
	waitFor(t, "exit", mustStart(t, s).Exited())
	if got := read(t, out); got != want {
		t.Errorf("got %q, want %q", got, want)
	}
}

func TestExit(t *testing.T) {
	for _, inProcess := range []bool{false, true} {
		t.Run(fmt.Sprintf("inProcess=%v", inProcess), func(t *testing.T) {
			f := newFake(t)
			f.inProcess = inProcess
			r, w, _ := os.Pipe()
			defer w.Close()
			s, out := sh(t, "echo $$; read line <&3")
			s.ExtraFiles = []*os.File{r}
			p := mustStart(t, s)
			r.Close()
			if got := printedPID(t, out); got != p.PID() {
				t.Errorf("PID %d, want %d", p.PID(), got)
			}
			if p.Label() != f.label() {
				t.Errorf("Label %q, want %q", p.Label(), f.label())
			}
			if _, err := os.Stat(f.dir); !errors.Is(err, fs.ErrNotExist) {
				t.Errorf("the job's directory is there while the command runs: %v", err)
			}
			select {
			case <-p.Exited():
				t.Error("Exited is closed while the command runs")
			default:
			}
			_, _ = w.WriteString("go\n")
			waitFor(t, "exit", p.Exited())
			waitFor(t, "the supervisor's end", f.supervisor)
			if inProcess {
				f.wantBootOuts(1, 0) // both sides call the one fake
			} else {
				f.wantBootOuts(0, 1)
			}
			p.kill = func() { t.Error("Kill after Exited signals") }
			p.Kill()
		})
	}
}

func TestKillEndsTheCommandAndItsChildren(t *testing.T) {
	f := newFake(t)
	f.leaveGroup = true // the kill alone must end them
	s, out := sh(t, "sleep 300 & echo $!; wait")
	p := mustStart(t, s)
	child := printedPID(t, out)
	p.Kill()
	waitFor(t, "exit", p.Exited())
	if processExists(p.PID()) {
		t.Error("Exited is closed and the command is there")
	}
	eventually(t, "the child's end", gone(child))
	f.wantBootOuts(1, 0)
}

// A Kill just after the command ended by itself takes the supervisor with
// it, after the report and before the supervisor has booted its job out.
func TestKillAfterTheReport(t *testing.T) {
	f := newFake(t)
	s, _ := sh(t, "exit 0")
	j, err := start(context.Background(), s)
	if err != nil {
		t.Fatal(err)
	}
	waitFor(t, "the supervisor's end", f.supervisor) // its report is waiting to be read
	j.kill = func() {}
	j.Kill()
	go j.watch()
	waitFor(t, "exit", j.Exited())
	f.wantBootOuts(1, 1) // the caller cannot know that the supervisor got to its own
}

func TestOwnerGone(t *testing.T) {
	for _, inProcess := range []bool{false, true} {
		t.Run(fmt.Sprintf("inProcess=%v", inProcess), func(t *testing.T) {
			f := newFake(t)
			f.inProcess = inProcess
			s, _ := sh(t, "exec sleep 300")
			j, err := start(context.Background(), s)
			if err != nil {
				t.Fatal(err)
			}
			j.conn.Close()
			eventually(t, "the command's end", gone(j.pid))
			waitFor(t, "the supervisor's end", f.supervisor)
			if inProcess {
				f.wantBootOuts(1, 0)
			} else {
				f.wantBootOuts(0, 1)
			}
		})
	}
}

func TestSupervisorKilled(t *testing.T) {
	f := newFake(t)
	f.leaveGroup = true
	s, _ := sh(t, "exec sleep 300")
	j, err := start(context.Background(), s)
	if err != nil {
		t.Fatal(err)
	}
	const late = 300 * time.Millisecond
	kill := j.kill
	j.kill = func() { time.AfterFunc(late, kill) }
	began := time.Now()
	if err := syscall.Kill(j.supervisor, syscall.SIGKILL); err != nil {
		t.Fatal(err)
	}
	go j.watch()
	waitFor(t, "exit", j.Exited())
	if processExists(j.pid) || time.Since(began) < late {
		t.Errorf("Exited closed after %v, before the command was gone", time.Since(began))
	}
	f.wantBootOuts(1, 0)
}

func TestSupervisorTerminated(t *testing.T) {
	f := newFake(t)
	s, _ := sh(t, "exec sleep 300")
	j, err := start(context.Background(), s)
	if err != nil {
		t.Fatal(err)
	}
	if err := syscall.Kill(j.supervisor, syscall.SIGTERM); err != nil {
		t.Fatal(err)
	}
	waitFor(t, "the supervisor's end", f.supervisor)
	eventually(t, "the command's end", gone(j.pid))
	f.wantBootOuts(0, 0)
	go j.watch()
	waitFor(t, "exit", j.Exited())
	f.wantBootOuts(1, 0)
}

func wantUnavailable(t *testing.T, err error, reason string) {
	t.Helper()
	if !errors.Is(err, ErrUnavailable) || !strings.Contains(err.Error(), reason) {
		t.Errorf("got %v, want ErrUnavailable with %q", err, reason)
	}
}

// The causes that may be gone at the next job are told from those that last.
func wantPassing(t *testing.T, err error) {
	t.Helper()
	if errors.Is(err, ErrUnsupported) {
		t.Errorf("%v is said to last", err)
	}
}

func wantLasting(t *testing.T, err error) {
	t.Helper()
	if !errors.Is(err, ErrUnsupported) {
		t.Errorf("%v is not said to last", err)
	}
}

func boundStart(t *testing.T) {
	old := startWait
	startWait = 200 * time.Millisecond
	t.Cleanup(func() { startWait = old })
}

func TestStartUnavailable(t *testing.T) {
	bound := boundStart
	t.Run("bootstrap fails", func(t *testing.T) {
		f := newFake(t)
		f.bootstrapErr = errors.New("exit status 5")
		_, err := Start(context.Background(), Spec{Path: "/usr/bin/true"})
		wantUnavailable(t, err, "exit status 5: Bootstrap failed: 5")
		wantPassing(t, err)
		if _, err := os.Stat(f.dir); !errors.Is(err, fs.ErrNotExist) {
			t.Errorf("the job's directory stays: %v", err)
		}
	})
	t.Run("no supervisor connects", func(t *testing.T) {
		f := newFake(t)
		f.noSupervisor = true
		bound(t)
		_, err := Start(context.Background(), Spec{Path: "/usr/bin/true"})
		wantUnavailable(t, err, "did not connect")
		wantPassing(t, err)
		f.wantBootOuts(1, 0)
	})
	t.Run("ctx ends", func(t *testing.T) {
		f := newFake(t)
		f.noSupervisor = true
		ctx, cancel := context.WithCancel(context.Background())
		time.AfterFunc(50*time.Millisecond, cancel)
		_, err := Start(ctx, Spec{Path: "/usr/bin/true"})
		wantUnavailable(t, err, "")
		wantPassing(t, err)
		if !errors.Is(err, context.Canceled) {
			t.Errorf("%v does not say that ctx ended", err)
		}
		f.wantBootOuts(1, 0)
	})
	t.Run("the supervisor does not answer", func(t *testing.T) {
		f := newFake(t)
		f.noSupervisor = true
		bound(t)
		launchctl = func(ctx context.Context, args ...string) ([]byte, error) {
			out, err := f.run(ctx, args...)
			if args[0] == "bootstrap" {
				conn := dial(t, f.program()[2])
				t.Cleanup(func() { conn.Close() })
			}
			return out, err
		}
		_, err := Start(context.Background(), Spec{Path: "/usr/bin/true"})
		wantUnavailable(t, err, "did not answer")
		f.wantBootOuts(1, 0)
	})
	t.Run("Main was not called", func(t *testing.T) {
		f := newFake(t)
		hooked.Store(false)
		t.Cleanup(func() { hooked.Store(true) })
		_, err := Start(context.Background(), Spec{Path: "/usr/bin/true"})
		wantUnavailable(t, err, "launchjob.Main")
		wantUnavailable(t, Available(), "launchjob.Main")
		wantLasting(t, err)
		if len(f.calls) != 0 {
			t.Errorf("launchctl ran: %q", f.calls)
		}
	})
	t.Run("the disclaim call fails", func(t *testing.T) {
		f := newFake(t)
		f.inProcess = true
		failCall(t, setDisclaim, errors.New("refused"))
		mark := filepath.Join(t.TempDir(), "ran")
		_, err := Start(context.Background(), Spec{Path: "/usr/bin/touch", Args: []string{mark}})
		wantUnavailable(t, err, "refused")
		waitFor(t, "the supervisor's end", f.supervisor)
		if _, err := os.Stat(mark); !errors.Is(err, fs.ErrNotExist) {
			t.Errorf("the command ran: %v", err)
		}
		f.wantBootOuts(1, 0)
	})
	t.Run("too many files to send", func(t *testing.T) {
		f := newFake(t)
		f.inProcess = true
		s := Spec{Path: "/usr/bin/true"}
		for range 2000 {
			s.ExtraFiles = append(s.ExtraFiles, os.Stdin)
		}
		_, err := Start(context.Background(), s)
		wantUnavailable(t, err, "did not answer")
		waitFor(t, "the supervisor's end", f.supervisor)
	})
}

// failCall makes one of spawn's calls answer an error.
func failCall(t *testing.T, name string, err error) {
	real := callC
	callC = func(n string, args ...uintptr) error {
		if n == name {
			return err
		}
		return real(n, args...)
	}
	t.Cleanup(func() { callC = real })
}

func TestCommandCannotStart(t *testing.T) {
	for _, inProcess := range []bool{false, true} {
		f := newFake(t)
		f.inProcess = inProcess
		for _, s := range []Spec{{Path: "/no/such/program"}, {Path: "/usr/bin/true", Dir: "/no/such/directory"}} {
			_, err := Start(context.Background(), s)
			missing := s.Path // what the error must name
			if s.Dir != "" {
				missing = "chdir " + s.Dir
			}
			if !errors.Is(err, fs.ErrNotExist) || errors.Is(err, ErrUnavailable) || !strings.Contains(err.Error(), missing) {
				t.Errorf("%+v: %v", s, err)
			}
			waitFor(t, "the supervisor's end", f.supervisor)
		}
		_, err := Start(context.Background(), Spec{Path: "/usr/bin/true", Args: []string{"a\x00b"}})
		if !errors.Is(err, syscall.EINVAL) || errors.Is(err, ErrUnavailable) {
			t.Errorf("an argument with a NUL: %v", err)
		}
	}
}

func TestAvailable(t *testing.T) {
	f := newFake(t)
	if err := Available(); err != nil {
		t.Errorf("Available: %v", err)
	}
	f.printErr, f.printed = errors.New("exit status 112"), "Bad request.\nCould not find domain for user gui: 501\n"
	wantUnavailable(t, Available(), "nobody is logged in")
	// Any other failure says what launchctl said, and no more than a part of
	// a domain's description.
	f.printErr, f.printed = errors.New("signal: killed"), "Operation not permitted\n"+strings.Repeat("x", 5000)
	err := Available()
	wantUnavailable(t, err, "print "+domain()+": signal: killed: Operation not permitted")
	if errors.Is(err, ErrUnsupported) || strings.Contains(err.Error(), "logged in") || len(err.Error()) > 500 {
		t.Errorf("Available: %v", err)
	}
	if Loaded("x") {
		t.Error("Loaded with a failing print")
	}
	f.printErr = nil
	if !Loaded("x") {
		t.Error("not Loaded with a print that finds it")
	}
	if n, _ := f.count("print " + domain() + "/x"); n != 2 {
		t.Errorf("%d prints of the label, want 2", n)
	}
}

func TestMissingSymbols(t *testing.T) {
	f := newFake(t)
	real := lookup
	t.Cleanup(func() { lookup = real })
	for _, missing := range symbols {
		lookup = func(name string) uintptr {
			if name == missing {
				return 0
			}
			return real(name)
		}
		wantUnavailable(t, Available(), missing)
		wantLasting(t, Available())
		_, err := Start(context.Background(), Spec{Path: "/usr/bin/true"})
		wantUnavailable(t, err, missing)
		if _, err := spawn("/usr/bin/true", nil, nil, "/", []int{0, 1, 2}, 0); err == nil && !strings.HasSuffix(missing, "_destroy") {
			t.Errorf("spawn works without %s", missing)
		}
	}
	if len(f.calls) != 0 {
		t.Errorf("launchctl ran: %q", f.calls)
	}
	if real("no_such_function") != 0 || real("a\x00b") != 0 {
		t.Error("a function that does not exist has an address")
	}
}

func TestSpawnErrors(t *testing.T) {
	for _, tc := range []struct{ path, env, dir string }{
		{"a\x00", "", "/"}, {"/usr/bin/true", "a\x00", "/"}, {"/usr/bin/true", "", "a\x00"},
	} {
		var pathErr *fs.PathError
		if _, err := spawn(tc.path, nil, []string{tc.env}, tc.dir, []int{0, 1, 2}, 0); !errors.As(err, &pathErr) {
			t.Errorf("%q: %v", tc, err)
		}
	}
	if _, err := spawn("/usr/bin/true", nil, nil, "/", []int{0, 1, 2, -1}, 0); !errors.Is(err, syscall.EBADF) {
		t.Errorf("a closed descriptor: %v", err)
	}
	failCall(t, "posix_spawn", errors.New("no errno"))
	if _, err := spawn("/usr/bin/true", nil, nil, "/", []int{0, 1, 2}, 0); err == nil || err.Error() != "no errno" {
		t.Errorf("got %v", err)
	}
}

func TestSweep(t *testing.T) {
	dead := exec.Command("/usr/bin/true")
	if err := dead.Run(); err != nil {
		t.Fatal(err)
	}
	owner := func(pid int, rest string) string { return labelPrefix + strconv.Itoa(pid) + rest }
	orphan := owner(dead.Process.Pid, ".aa")
	f := newFake(t)
	f.list = strings.Join([]string{
		"PID\tStatus\tLabel",
		"-\t0\t" + orphan,
		"77\t0\t" + owner(dead.Process.Pid, ".running"),
		"-\t0\t" + owner(os.Getpid(), ".live"),
		"-\t0\t" + labelPrefix + "x.notapid",
		"-\t0\tapp.mason.engine." + strconv.Itoa(dead.Process.Pid) + ".aa",
		"-\t0\tcom.apple.thing",
	}, "\n") + "\n"
	for range 2 {
		waitFor(t, "exit", mustStart(t, Spec{Path: "/usr/bin/true"}).Exited())
		waitFor(t, "the supervisor's end", f.supervisor)
	}
	var swept []string
	for _, c := range f.calls {
		if strings.HasPrefix(c, "bootout ") {
			swept = append(swept, c)
		}
	}
	if want := []string{"bootout " + domain() + "/" + orphan}; !reflect.DeepEqual(swept, want) {
		t.Errorf("booted out %q, want %q", swept, want)
	}
	if n, _ := f.count("list"); n != 1 {
		t.Errorf("listed %d times, want once", n)
	}

	f.calls = nil
	ended, cancel := context.WithCancel(context.Background())
	cancel()
	sweep(ended)
	if want := []string{"list"}; !reflect.DeepEqual(f.calls, want) {
		t.Errorf("with ctx ended: %q", f.calls)
	}
	launchctl = func(context.Context, ...string) ([]byte, error) { return []byte(f.list), errors.New("no") }
	sweep(context.Background()) // a failed list is not read
}

func TestLongTemporaryDirectory(t *testing.T) {
	short, err := jobDir()
	if err != nil {
		t.Fatal(err)
	}
	defer os.RemoveAll(short)
	if !strings.HasPrefix(short, filepath.Clean(os.TempDir())+"/") {
		t.Errorf("%s is not under %s", short, os.TempDir())
	}

	long := filepath.Join(t.TempDir(), strings.Repeat("d", 100))
	if err := os.Mkdir(long, 0o700); err != nil {
		t.Fatal(err)
	}
	f := newFake(t)
	t.Setenv("TMPDIR", long)
	waitFor(t, "exit", mustStart(t, Spec{Path: "/usr/bin/true"}).Exited())
	if !strings.HasPrefix(f.dir, "/tmp/mason-job-") || f.modes[0] != 0o700 {
		t.Errorf("the socket went to %s, mode %o", f.dir, f.modes[0])
	}
	if left, _ := os.ReadDir(long); len(left) != 0 {
		t.Errorf("left in the temporary directory: %v", left)
	}
	t.Setenv("TMPDIR", "/no/such/directory")
	_, err = Start(context.Background(), Spec{Path: "/usr/bin/true"})
	wantUnavailable(t, err, "/no/such/directory")
	wantPassing(t, err)
}

func TestServeRefuses(t *testing.T) {
	f := newFake(t)
	for _, args := range [][]string{nil, {"a"}, {"a", "b", "c"}} {
		if got := serve(args); got != exitUsage {
			t.Errorf("serve(%q) = %d, want %d", args, got, exitUsage)
		}
	}
	if len(f.calls) != 0 {
		t.Errorf("launchctl ran: %q", f.calls)
	}
	if got := serve([]string{filepath.Join(t.TempDir(), "none"), "gui/1/label"}); got != 1 {
		t.Errorf("with no socket: %d, want 1", got)
	}
	if n, _ := f.count("bootout gui/1/label"); n != 1 {
		t.Errorf("with no socket: booted out %d times, want once", n)
	}
}

// Real launchd, from here on.

func needLaunchd(t *testing.T) {
	if os.Getenv("CI") != "" {
		t.Skip("CI is set")
	}
	if err := Available(); err != nil {
		t.Skip(err)
	}
}

func startReal(t *testing.T, s Spec) *job {
	t.Helper()
	j, err := start(context.Background(), s)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		j.kill()
		bootOut(domain() + "/" + j.label)
		j.conn.Close()
	})
	return j
}

func responsibleFor(t *testing.T, pid int) int {
	fn := lookup("responsibility_get_pid_responsible_for_pid")
	if fn == 0 {
		t.Fatal("no responsibility_get_pid_responsible_for_pid")
	}
	r, _, _ := syscall_syscall(fn, uintptr(pid), 0, 0)
	return int(int32(r))
}

func TestLaunchdRunsTheCommandInteractive(t *testing.T) {
	needLaunchd(t)
	self, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	r, w, _ := os.Pipe()
	defer w.Close()
	s, out := sh(t, `"$1"; read line <&3`, self)
	s.Env = append(os.Environ(), envTimers+"=1")
	s.ExtraFiles = []*os.File{r}
	j := startReal(t, s)
	r.Close()
	go j.watch()

	eventually(t, "the timers", func() bool { return strings.HasSuffix(read(t, out), "\n") })
	micros, err := strconv.Atoi(strings.TrimSpace(read(t, out)))
	if err != nil {
		t.Fatal(err)
	}
	median := time.Duration(micros) * time.Microsecond
	t.Logf("a 16 ms select in the job: median %v; this process coalesced: %v", median, Coalesced())
	if median >= coalescedFrom {
		t.Errorf("the command's timers are coalesced: median %v", median)
	}
	if got := responsibleFor(t, j.pid); got != j.pid {
		t.Errorf("pid %d is responsible for the command, want itself, %d", got, j.pid)
	}
	if group, err := syscall.Getpgid(j.pid); err != nil || group != j.supervisor {
		t.Errorf("process group %d (%v), want the supervisor's, %d", group, err, j.supervisor)
	}
	if !Loaded(j.label) {
		t.Error("launchd has no such label while the command runs")
	}
	_, _ = w.WriteString("go\n")
	waitFor(t, "exit", j.Exited())
	eventually(t, "the label's end", func() bool { return !Loaded(j.label) })
}

func TestLaunchdEndsTheGroupWithTheSupervisor(t *testing.T) {
	needLaunchd(t)
	s, out := sh(t, "sleep 300 & echo $!; wait")
	j := startReal(t, s) // nobody watches it: launchd alone acts
	child := printedPID(t, out)
	if err := syscall.Kill(j.supervisor, syscall.SIGKILL); err != nil {
		t.Fatal(err)
	}
	eventually(t, "the command's end", gone(j.pid))
	eventually(t, "its child's end", gone(child))
}

func TestLaunchdKill(t *testing.T) {
	needLaunchd(t)
	s, out := sh(t, "sleep 300 & echo $!; wait")
	j := startReal(t, s)
	go j.watch()
	child := printedPID(t, out)
	j.Kill()
	waitFor(t, "exit", j.Exited())
	eventually(t, "the child's end", gone(child))
	eventually(t, "the label's end", func() bool { return !Loaded(j.label) })
}

// The engine's binaries call Main first: launchd may start any of them.
func TestBinariesAnswerTheHiddenArgument(t *testing.T) {
	if testing.Short() {
		t.Skip("builds the four binaries")
	}
	bin := t.TempDir()
	build := exec.Command("go", "build", "-o", bin+"/", "./cmd/mason", "./cmd/maestro-d", "./cmd/maestro-d-hub", "./cmd/mason-engine")
	build.Dir = "../.."
	if out, err := build.CombinedOutput(); err != nil {
		t.Fatalf("%v\n%s", err, out)
	}
	home := t.TempDir()
	run := func(name string, args ...string) (int, string) {
		cmd := exec.Command(filepath.Join(bin, name), args...)
		cmd.Env = []string{"HOME=" + home, "PATH=/usr/bin:/bin"}
		out, _ := cmd.CombinedOutput()
		return cmd.ProcessState.ExitCode(), string(bytes.TrimSpace(out))
	}
	for name, version := range map[string]string{"mason": "--version", "maestro-d": "--version", "maestro-d-hub": "--version", "mason-engine": "version"} {
		if code, out := run(name, hiddenArg); code != exitUsage || out != "" {
			t.Errorf("%s %s: exit %d, %q", name, hiddenArg, code, out)
		}
		if code, out := run(name, version); code != 0 || !regexp.MustCompile(`\d+\.\d+\.\d+`).MatchString(out) {
			t.Errorf("%s %s: exit %d, %q", name, version, code, out)
		}
	}
}

func dial(t *testing.T, socket string) net.Conn {
	conn, err := net.Dial("unix", socket)
	if err != nil {
		t.Fatal(err)
	}
	return conn
}
