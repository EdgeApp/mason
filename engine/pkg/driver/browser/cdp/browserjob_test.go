//go:build !windows

package cdp

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"image"
	"image/color"
	"image/jpeg"
	"log"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/go-rod/rod/lib/launcher"

	"github.com/devicelab-dev/maestro-runner/internal/launchjob"
)

// fakeJobs starts a job's command as an ordinary child, in a process group
// of its own.
type fakeJobs struct {
	script string // run in the browser's place, in a job only
	start  func(ctx context.Context) error

	mu    sync.Mutex
	specs []launchjob.Spec
}

type fakeJob struct {
	cmd    *exec.Cmd
	exited chan struct{}
}

func (j *fakeJob) PID() int                { return j.cmd.Process.Pid }
func (j *fakeJob) Label() string           { return "fake.job" }
func (j *fakeJob) Exited() <-chan struct{} { return j.exited }
func (j *fakeJob) Kill()                   { _ = syscall.Kill(-j.PID(), syscall.SIGKILL) }

func (f *fakeJobs) run(ctx context.Context, s launchjob.Spec) (jobProcess, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.specs = append(f.specs, s)
	if f.start != nil {
		if err := f.start(ctx); err != nil {
			return nil, err
		}
	}
	cmd := exec.Command(s.Path, s.Args...)
	if f.script != "" {
		cmd = exec.Command("/bin/sh", "-c", f.script)
	}
	cmd.Env, cmd.Dir, cmd.ExtraFiles = s.Env, s.Dir, s.ExtraFiles
	cmd.Stdout, cmd.Stderr = s.Output, s.Output
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	if err := cmd.Start(); err != nil {
		return nil, err
	}
	j := &fakeJob{cmd: cmd, exited: make(chan struct{})}
	go func() {
		_ = cmd.Wait()
		close(j.exited)
	}()
	return j, nil
}

func (f *fakeJobs) count() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return len(f.specs)
}

// setJobs makes j this process's for the test.
func setJobs(t *testing.T, j *browserJobs) {
	t.Helper()
	old := jobs
	jobs = j
	t.Cleanup(func() { jobs = old })
}

// useFakeJobs has every launch of the test run in a fake job.
func useFakeJobs(t *testing.T) *fakeJobs {
	t.Helper()
	f := &fakeJobs{}
	setJobs(t, &browserJobs{coalesced: func() bool { return true }, available: func() error { return nil }, start: f.run})
	return f
}

// logBuffer is what the test logs.
type logBuffer struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (l *logBuffer) Write(p []byte) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.b.Write(p)
}

func (l *logBuffer) count(s string) int {
	l.mu.Lock()
	defer l.mu.Unlock()
	return strings.Count(l.b.String(), s)
}

func (l *logBuffer) String() string {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.b.String()
}

func captureLog(t *testing.T) *logBuffer {
	t.Helper()
	l := &logBuffer{}
	old := log.Writer()
	log.SetOutput(l)
	t.Cleanup(func() { log.SetOutput(old) })
	return l
}

const (
	inJobLine  = "running the browser in an Interactive launchd job ("
	directLine = "the browser could not run in a launchd job: "
	giveUpLine = "Launching it and every later one directly"
)

// script writes an executable shell script.
func script(t *testing.T, body string) string {
	t.Helper()
	bin := filepath.Join(t.TempDir(), "fake-chromium")
	if err := os.WriteFile(bin, []byte("#!/bin/sh\n"+body+"\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	return bin
}

// launchForms are the two launches, each with a fake browser that answers
// as its form expects and then runs on.
func launchForms(t *testing.T) map[string]struct {
	answers string
	launch  func(bin string) (profileLauncher, error)
} {
	newLauncher := func(cfg Config, bin string) func() *launcher.Launcher {
		return func() *launcher.Launcher { return browserLauncher(cfg, bin) }
	}
	return map[string]struct {
		answers string
		launch  func(bin string) (profileLauncher, error)
	}{
		"port": {
			fmt.Sprintf("echo 'DevTools listening on ws://%s/devtools/browser/fake' >&2; exec sleep 600", fakeDevTools(t)),
			func(bin string) (profileLauncher, error) {
				l, _, err := launchBrowser(newLauncher(Config{Headless: true}, bin), true)
				return l, err
			},
		},
		"pipe": {
			fmt.Sprintf(`printf '{"id":%d}\0' >&4; exec sleep 600`, pipeReadyID),
			func(bin string) (profileLauncher, error) {
				p, err := launchPipeBrowser(newLauncher(Config{Headless: true, WebOnly: true}, bin), true)
				if err != nil {
					return nil, err
				}
				return p, nil
			},
		},
	}
}

// C1: where a browser runs, and what the log says about it.
func TestBrowserJobDecision(t *testing.T) {
	reason := func(s string) error { return fmt.Errorf("%w: %s", launchjob.ErrUnavailable, s) }
	for _, tc := range []struct {
		name      string
		off       string
		coalesced bool
		available error
		want      bool
	}{
		{"switched off", "off", true, nil, false},
		{"another value of the switch", "on", true, nil, true},
		{"timers not coalesced", "", false, reason("not asked"), false},
		{"coalesced", "", true, nil, true},
		{"nobody at the desktop", "", true, reason("launchd has no gui/501 domain"), false},
		{"root", "", true, reason("running as root"), false},
		{"no hook", "", true, reason("this program does not call launchjob.Main"), false},
		{"no disclaim call", "", true, reason("this macOS has no responsibility_spawnattrs_setdisclaim"), false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Setenv(envBrowserJob, tc.off)
			logged := captureLog(t)
			setJobs(t, &browserJobs{coalesced: func() bool { return tc.coalesced }, available: func() error { return tc.available }})
			for range 3 {
				if got, _ := jobs.use(); got != tc.want {
					t.Errorf("in a job: %v, want %v", got, tc.want)
				}
			}
			warnings := 0
			if tc.coalesced && tc.available != nil {
				warnings = 1
			}
			if logged.count("\n") != warnings {
				t.Errorf("logged %q, want %d warnings", logged.b.String(), warnings)
			}
			if warnings == 1 && logged.count(directLine+tc.available.Error()+". Launching it directly") != 1 {
				t.Errorf("the warning lacks its reason: %q", logged.b.String())
			}
		})
	}
}

// The process's own decision asks launchjob.
func TestBrowserJobsAreLaunchjobs(t *testing.T) {
	j := newBrowserJobs()
	if j.coalesced() != launchjob.Coalesced() || (j.available() == nil) != (launchjob.Available() == nil) {
		t.Error("the decision does not ask launchjob")
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if p, err := j.start(ctx, launchjob.Spec{Path: "/usr/bin/true"}); p != nil || !errors.Is(err, launchjob.ErrUnavailable) {
		t.Errorf("start after the end of its context: %v, %v", p, err)
	}
}

// C2, C4: a browser in a job is the one New drives and ends, on the port
// and on the pipe.
func TestLaunchInAJob(t *testing.T) {
	for name, form := range launchForms(t) {
		t.Run(name, func(t *testing.T) {
			f, logged := useFakeJobs(t), captureLog(t)
			pidFile := filepath.Join(t.TempDir(), "pid")
			l, err := form.launch(script(t, fmt.Sprintf("echo $$ > %q; ", pidFile)+form.answers))
			if err != nil {
				t.Fatal(err)
			}
			defer l.Kill()
			pid := l.(interface{ PID() int }).PID()
			if own, _ := os.ReadFile(pidFile); strings.TrimSpace(string(own)) != fmt.Sprint(pid) {
				t.Errorf("PID %d, the browser's is %s", pid, own)
			}
			if f.count() != 1 || logged.count(inJobLine+"fake.job)") != 1 || logged.count(directLine) != 0 {
				t.Errorf("%d jobs, logged %q", f.count(), logged.b.String())
			}
			profile := l.Get("user-data-dir")
			if _, err := os.Stat(profile); err != nil {
				t.Fatalf("no profile while the browser runs: %v", err)
			}
			if got := l.Get("bin"); got != "" {
				t.Errorf("Get answers more than the profile: %q", got)
			}
			removeProfile(l, true)
			waitGone(t, []int{pid})
			if _, err := os.Stat(profile); !os.IsNotExist(err) {
				t.Errorf("the profile is left: %v", err)
			}
		})
	}
}

// C2: a browser that fails in its job, by its exit or by its silence, took
// one attempt, and the others are direct.
func TestLaunchDirectlyAfterAFailedJob(t *testing.T) {
	for name, form := range launchForms(t) {
		for how, failing := range map[string]string{"exits": "echo no sandbox; exit 1", "is silent": "exec sleep 600"} {
			t.Run(name+" "+how, func(t *testing.T) {
				shortLaunch(t)
				launchTimeout = 3 * time.Second
				f, logged := useFakeJobs(t), captureLog(t)
				f.script = failing
				l, err := form.launch(script(t, form.answers))
				if err != nil {
					t.Fatal(err)
				}
				removeProfile(l, true)
				if f.count() != 1 || logged.count("failed in its launchd job") != 1 || logged.count("(attempt 1 of 3); launching it directly") != 1 {
					t.Errorf("%d jobs, logged %q", f.count(), logged.b.String())
				}
				if how == "exits" && logged.count("no sandbox") != 1 {
					t.Errorf("the browser's own reason is lost: %q", logged.b.String())
				}
				if logged.count(directLine) != 0 {
					t.Error("one failure warns")
				}
			})
		}
		t.Run(name+" gives up", func(t *testing.T) {
			shortLaunch(t)
			f := useFakeJobs(t)
			dir := t.TempDir()
			_, err := form.launch(fakeBrowser(t, dir, 0, ""))
			if !errors.Is(err, context.DeadlineExceeded) || !strings.Contains(err.Error(), "in 3 attempts") {
				t.Errorf("err = %v, want a deadline error naming 3 attempts", err)
			}
			if f.count() != 1 {
				t.Errorf("%d attempts in a job, want 1", f.count())
			}
			waitGone(t, fakePids(t, dir))
		})
	}
}

// C2: jobs stop after two launches in a row that failed in a job and then
// worked directly.
func TestJobsStopAfterTwoFailedLaunches(t *testing.T) {
	for name, form := range launchForms(t) {
		t.Run(name, func(t *testing.T) {
			f, logged := useFakeJobs(t), captureLog(t)
			works, fails := script(t, form.answers), script(t, "exit 1")
			launch := func(jobScript, bin string, ok bool, wantJobs int) {
				t.Helper()
				f.script = jobScript
				l, err := form.launch(bin)
				if (err == nil) != ok {
					t.Fatalf("launch: %v", err)
				}
				if ok {
					removeProfile(l, true)
				}
				if f.count() != wantJobs {
					t.Fatalf("%d jobs so far, want %d", f.count(), wantJobs)
				}
			}
			launch("exit 1", works, true, 1)
			launch("", works, true, 2) // starts the count again
			launch("exit 1", works, true, 3)
			launch("exit 1", fails, false, 4) // failed directly too: does not count
			if logged.count(directLine) != 0 {
				t.Fatalf("gave up early: %q", logged.b.String())
			}
			launch("exit 1", works, true, 5)
			launch("", works, true, 5)
			launch("", works, true, 5)
			if logged.count(directLine) != 1 || logged.count(giveUpLine) != 1 {
				t.Errorf("logged %q, want one warning", logged.b.String())
			}
		})
	}
}

// C2: two launches under way at once that meet one stall count as one whose
// job failed, so the next launch runs in a job again.
func TestLaunchesAtOnceCountOneFailure(t *testing.T) {
	for name, form := range launchForms(t) {
		t.Run(name, func(t *testing.T) {
			f, logged := useFakeJobs(t), captureLog(t)
			f.start = func(context.Context) error { return fmt.Errorf("%w: a stall", launchjob.ErrUnavailable) }
			var both sync.WaitGroup // under way, before either job is asked for
			both.Add(2)
			jobs.available = func() error {
				both.Done()
				both.Wait()
				return nil
			}
			bin := script(t, form.answers)
			errs := make(chan error, 2)
			for range 2 {
				go func() {
					l, err := form.launch(bin)
					if err == nil {
						removeProfile(l, true)
					}
					errs <- err
				}()
			}
			for range 2 {
				if err := <-errs; err != nil {
					t.Fatal(err)
				}
			}
			f.start, jobs.available = nil, func() error { return nil }
			l, err := form.launch(bin)
			if err != nil {
				t.Fatal(err)
			}
			removeProfile(l, true)
			if f.count() != 3 || logged.count(directLine) != 0 {
				t.Errorf("%d jobs, want 3; logged %q", f.count(), logged.b.String())
			}
		})
	}
}

// C2: which orders of launches end the use of jobs. "a" begins a launch,
// "a-" ends it after its job failed, and "a+" ends it in its job.
func TestFailuresInARow(t *testing.T) {
	for order, off := range map[string]bool{
		"a a- b b-":                true,
		"a b a- b-":                false,
		"a b a- b- c c-":           true,
		"a b a- c b- c-":           true, // c began after a had failed
		"a b a- b+ c c-":           false,
		"a b a+ b- c c-":           true,
		"a a- b c c+ b- d d-":      true,  // the success of c does not hide the failure of b
		"a a- b c c+ d d- b-":      false, // b and d overlap, and c was in between
		"a a- b c c+ d d- b- e e-": true,
		"a a- b b+ c c- d d+ e e-": false,
		"a b c d a- b- c- d- e e+": false,
	} {
		t.Run(order, func(t *testing.T) {
			useFakeJobs(t)
			captureLog(t)
			began := map[string]int{}
			for _, event := range strings.Fields(order) {
				switch launch := event[:1]; event[1:] {
				case "":
					_, began[launch] = jobs.use()
				case "-":
					jobs.launched(began[launch], errors.New("a stall"))
				case "+":
					jobs.launched(began[launch], nil)
				}
			}
			if inJob, _ := jobs.use(); inJob == off {
				t.Errorf("jobs are off: %v, want %v", !inJob, off)
			}
		})
	}
}

// C3: a job that cannot be made costs no attempt: the same one is made
// directly with its own launchTimeout. A cause that can pass, as a slow
// start does, counts as a job that failed, so one of them, or two with a job
// that works between them, changes nothing for the next launch. One that
// lasts ends the use of jobs at once.
func TestLaunchDirectlyWhenNoJobCanBeMade(t *testing.T) {
	late := func(ctx context.Context) error {
		<-ctx.Done()
		return fmt.Errorf("%w: no supervisor: %w", launchjob.ErrUnavailable, ctx.Err())
	}
	refused := func(context.Context) error { return fmt.Errorf("%w: no supervisor", launchjob.ErrUnavailable) }
	lasting := func(context.Context) error { return fmt.Errorf("%w: no supervisor", launchjob.ErrUnsupported) }
	type launch struct {
		start    func(context.Context) error
		wantJobs int // so far
		wantWarn int
	}
	for name, form := range launchForms(t) {
		for cause, launches := range map[string][]launch{
			"late":    {{late, 1, 0}, {nil, 2, 0}, {late, 3, 0}, {late, 4, 1}, {nil, 4, 1}},
			"refused": {{refused, 1, 0}, {nil, 2, 0}, {refused, 3, 0}, {refused, 4, 1}, {nil, 4, 1}},
			"lasting": {{lasting, 1, 1}, {nil, 1, 1}},
		} {
			t.Run(name+" "+cause, func(t *testing.T) {
				shortLaunch(t)
				launchTimeout, launchAttempts = 3*time.Second, 1
				f, logged := useFakeJobs(t), captureLog(t)
				bin := script(t, form.answers)
				for i, want := range launches {
					f.start = want.start
					l, err := form.launch(bin)
					if err != nil {
						t.Fatal(err)
					}
					removeProfile(l, true)
					if f.count() != want.wantJobs || logged.count(directLine) != want.wantWarn {
						t.Fatalf("launch %d: %d jobs, want %d; %d warnings, want %d; logged %q",
							i+1, f.count(), want.wantJobs, logged.count(directLine), want.wantWarn, logged.b.String())
					}
				}
				if logged.count(directLine) != 1 || logged.count("no supervisor") < 1 {
					t.Errorf("the reason is lost: %q", logged.b.String())
				}
			})
		}
	}
}

// A launchd that does not answer once makes that launch direct, not the
// next one. Its warning does not take the place of the one that jobs stop.
func TestJobsAreAskedForAgain(t *testing.T) {
	logged := captureLog(t)
	err := fmt.Errorf("%w: launchctl print gui/501: signal: killed", launchjob.ErrUnavailable)
	setJobs(t, &browserJobs{coalesced: func() bool { return true }, available: func() error { return err }})
	if inJob, _ := jobs.use(); inJob {
		t.Error("in a job that is not available")
	}
	err = nil
	if inJob, _ := jobs.use(); !inJob {
		t.Error("the next launch is direct too")
	}
	if logged.count(directLine) != 1 || logged.count(giveUpLine) != 0 {
		t.Errorf("logged %q, want one warning about one launch", logged.b.String())
	}
	for _, failures := range []int{0, 1, 1} { // the last was under way when jobs stopped
		jobs.launched(failures, errors.New("no sandbox"))
	}
	if inJob, _ := jobs.use(); inJob || logged.count("no sandbox. "+giveUpLine) != 1 {
		t.Errorf("logged %q, want one line that jobs stopped", logged.b.String())
	}
}

// The error of a browser that is silent in its job keeps what it printed,
// in the line about the launch and in the warning when jobs stop.
func TestSilentBrowsersOutputIsLogged(t *testing.T) {
	shortLaunch(t)
	launchTimeout = 3 * time.Second
	f, logged := useFakeJobs(t), captureLog(t)
	f.script = "echo no sandbox; exec sleep 600"
	form := launchForms(t)["pipe"]
	for range jobFailuresAllowed {
		l, err := form.launch(script(t, form.answers))
		if err != nil {
			t.Fatal(err)
		}
		removeProfile(l, true)
	}
	if logged.count("no sandbox") != jobFailuresAllowed+1 || logged.count(directLine) != 1 {
		t.Errorf("logged %q", logged.b.String())
	}
}

// A browser in a job that prints an address and then does not answer on it
// is killed when its time is up; an answer cut short or refused is an error.
func TestPortBrowserThatDoesNotAnswer(t *testing.T) {
	silent, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer silent.Close()
	cut := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Length", "100")
		_, _ = w.Write([]byte("{"))
	}))
	defer cut.Close()
	reset := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		if conn, _, err := w.(http.Hijacker).Hijack(); err == nil {
			_ = conn.Close()
		}
	}))
	defer reset.Close()
	for name, tc := range map[string]struct {
		host    string
		timeout time.Duration
		late    bool
	}{
		"silent": {silent.Addr().String(), 3 * time.Second, true},
		"cut":    {strings.TrimPrefix(cut.URL, "http://"), time.Minute, false},
		"reset":  {strings.TrimPrefix(reset.URL, "http://"), time.Minute, false},
	} {
		t.Run(name, func(t *testing.T) {
			useFakeJobs(t)
			dir := t.TempDir()
			bin := fakeBrowser(t, dir, 1, tc.host)
			ctx, cancel := context.WithTimeout(context.Background(), tc.timeout)
			defer cancel()
			_, _, err := startPortBrowser(ctx, browserLauncher(Config{Headless: true, UserDataDir: filepath.Join(dir, "profile")}, bin))
			if err == nil || errors.Is(err, context.DeadlineExceeded) != tc.late {
				t.Errorf("err = %v", err)
			}
			waitGone(t, fakePids(t, dir))
		})
	}
	if _, err := startProcess(context.Background(), launcher.New().Bin(""), false, nil); err == nil {
		t.Error("started a browser with no binary")
	}
}

// C7: a job changes nothing in the browser's command line, and only an
// attach that asks for headless gets it.
func TestArgumentsAreTheSameInAJob(t *testing.T) {
	for _, cfg := range []Config{{Headless: true}, {}, {Headless: true, WebOnly: true}, {WebOnly: true}} {
		t.Run(fmt.Sprintf("headless %v web-only %v", cfg.Headless, cfg.WebOnly), func(t *testing.T) {
			cfg.UserDataDir = t.TempDir()
			dump := filepath.Join(t.TempDir(), "args")
			bin := script(t, fmt.Sprintf(`printf '%%s\n' "$@" > %q; exit 1`, dump))
			args := func(inJob bool) string {
				_ = os.Remove(dump)
				start := func(ctx context.Context, l *launcher.Launcher) (err error) {
					switch {
					case cfg.WebOnly:
						_, err = startPipeBrowser(ctx, l, inJob)
					case inJob:
						_, _, err = startPortBrowser(ctx, l)
					default:
						_, err = l.Context(ctx).Launch()
					}
					return err
				}
				ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
				defer cancel()
				if err := start(ctx, browserLauncher(cfg, bin)); err == nil {
					t.Fatal("a browser that exited started")
				}
				data, err := os.ReadFile(dump)
				if err != nil {
					t.Fatal(err)
				}
				return string(data)
			}
			direct := args(false)
			useFakeJobs(t)
			if job := args(true); job != direct {
				t.Errorf("in a job:\n%s\ndirectly:\n%s", job, direct)
			}
			if got := strings.Contains("\n"+direct, "\n--headless"); got != cfg.Headless {
				t.Errorf("--headless %v, asked for %v", got, cfg.Headless)
			}
		})
	}
}

// useRealJobs has every launch of the test run in a real launchd job, and
// answers the labels of those it made.
func useRealJobs(t *testing.T) func() []string {
	t.Helper()
	if os.Getenv("CI") != "" {
		t.Skip("CI: no launchd job is started there")
	}
	if err := launchjob.Available(); err != nil {
		t.Skip(err)
	}
	var mu sync.Mutex
	var labels []string
	j := newBrowserJobs()
	j.coalesced = func() bool { return true }
	start := j.start
	j.start = func(ctx context.Context, s launchjob.Spec) (jobProcess, error) {
		p, err := start(ctx, s)
		if err == nil {
			mu.Lock()
			labels = append(labels, p.Label())
			mu.Unlock()
			t.Cleanup(p.Kill)
		}
		return p, err
	}
	setJobs(t, j)
	return func() []string {
		mu.Lock()
		defer mu.Unlock()
		return append([]string(nil), labels...)
	}
}

// wantOneJob is the label of the only job made.
func wantOneJob(t *testing.T, labels []string) string {
	t.Helper()
	if len(labels) != 1 {
		t.Fatalf("jobs %q, want one", labels)
	}
	return labels[0]
}

// wantUnloaded fails unless launchd forgets the label within 5 s.
func wantUnloaded(t *testing.T, label string) {
	t.Helper()
	for end := time.Now().Add(5 * time.Second); launchjob.Loaded(label); time.Sleep(50 * time.Millisecond) {
		if time.Now().After(end) {
			t.Fatalf("launchd still has %s", label)
		}
	}
}

// C5: a real browser in a real job, over the port and over the pipe.
func TestRealBrowserInAJob(t *testing.T) {
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/html")
		fmt.Fprint(w, `<!DOCTYPE html><title>in a job</title>`)
	}))
	defer ts.Close()
	host, _ := fakeWebHost(t, ts)
	_, port, _ := net.SplitHostPort(ts.Listener.Addr().String())
	for _, tc := range []struct {
		name string
		cfg  Config
		url  string
	}{
		{"port", Config{}, ts.URL},
		{"port, a caller's profile", Config{UserDataDir: t.TempDir()}, ts.URL},
		{"pipe", Config{WebOnly: true}, "http://" + host + ":" + port + "/"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			labels := useRealJobs(t)
			tc.cfg.Headless, tc.cfg.URL = true, tc.url
			d, err := New(tc.cfg)
			if err != nil {
				t.Fatal(err)
			}
			defer d.Close()
			label := wantOneJob(t, labels())
			if got, err := d.page.Eval(`() => document.title`); err != nil || got.Value.Str() != "in a job" {
				t.Fatalf("title %v, %v", got, err)
			}
			pid, profile := d.chromePID(), d.launcher.Get("user-data-dir")
			if pid <= 1 || launchjob.Responsible(pid) != pid {
				t.Errorf("pid %d is responsible for the browser, %d", launchjob.Responsible(pid), pid)
			}
			if !launchjob.Loaded(label) {
				t.Error("launchd has no such job while the browser runs")
			}
			if err := d.Close(); err != nil {
				t.Errorf("Close: %v", err)
			}
			if !chromeGone(pid) {
				t.Errorf("browser %d survived Close", pid)
			}
			_, err = os.Stat(profile)
			if owned := tc.cfg.UserDataDir == ""; os.IsNotExist(err) != owned {
				t.Errorf("profile owned by the driver %v, after Close: %v", owned, err)
			}
			wantUnloaded(t, label)
		})
	}
}

// C6: a stall in a browser that runs in a job is captured and ended as in
// one launched directly.
func TestStall_InAJob(t *testing.T) {
	labels := useRealJobs(t)
	ts := stallServer(t)
	d := stallDriver(t, ts.URL+"/spin?ms=60000", Config{})
	label, pid := wantOneJob(t, labels()), d.chromePID()
	out, err := exec.Command("ps", "-o", "comm=", "-p", fmt.Sprint(pid)).Output()
	if err != nil || strings.TrimSpace(string(out)) != d.chromeBin(t) {
		t.Errorf("the evidence is taken of pid %d, %q (%v)", pid, out, err)
	}
	if r := d.Execute(tapText("Freeze", 100)); stallOf(r) == nil || r.Evidence == nil || !r.Evidence.Stalled {
		t.Fatalf("no stall with evidence: %+v", r)
	}
	start := time.Now()
	_ = d.Close()
	if took := time.Since(start); took > closeBrowserWait+5*time.Second {
		t.Errorf("Close took %s", took)
	}
	if !chromeGone(pid) {
		t.Error("Chrome survived Close after a stall")
	}
	wantUnloaded(t, label)
}

// wantVideoFPS is what every tile of the frame-rate page must reach.
const wantVideoFPS = 25

// videoRate is how one tile of the frame-rate page played.
type videoRate struct {
	cadence  float64 // from the median gap between its video-frame callbacks
	count    float64 // those callbacks a second
	pictures float64 // the times a second its picture changed in the screencast
}

// videoPage is a browser, launched as this process's own decision has it, on
// a page of four looping 720p30 videos.
type videoPage struct {
	*Driver
	inJob bool
}

// newVideoPage skips the test where a frame rate would say nothing.
func newVideoPage(t *testing.T) *videoPage {
	t.Helper()
	switch {
	case runtime.GOOS != "darwin":
		t.Skip("only macOS coalesces timers")
	case os.Getenv("CI") != "":
		t.Skip("CI: a shared machine's frame rate says nothing")
	case testing.Short():
		t.Skip("-short")
	}
	if err := launchjob.Available(); err != nil {
		t.Skip(err) // nobody is logged in to the desktop
	}
	if one := loadAverage(t); one > float64(2*runtime.NumCPU()) {
		t.Skipf("the load is %.1f on %d CPUs", one, runtime.NumCPU())
	}
	mux := http.NewServeMux()
	mux.HandleFunc("/", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/html")
		fmt.Fprint(w, `<!DOCTYPE html><style>body{margin:0;display:grid;grid-template-columns:1fr 1fr}video{width:100%}</style>`+
			strings.Repeat(`<video src="/tile.webm" muted autoplay loop playsinline></video>`, 4))
	})
	mux.HandleFunc("/tile.webm", func(w http.ResponseWriter, r *http.Request) {
		http.ServeFile(w, r, filepath.Join("testdata", "frame-rate.webm"))
	})
	ts := httptest.NewServer(mux)
	t.Cleanup(ts.Close)
	setJobs(t, newBrowserJobs())
	d, err := New(Config{Headless: true, URL: ts.URL, ViewportW: 1280, ViewportH: 800})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = d.Close() })
	_, inJob := d.launcher.(*browserProcess)
	v := &videoPage{Driver: d, inJob: inJob}
	v.settle(t)
	return v
}

// settle waits, up to 10 s, until the page draws at wantVideoFPS, and logs
// how long that took.
func (v *videoPage) settle(t *testing.T) {
	t.Helper()
	start := time.Now()
	var draws []string
	for time.Since(start) < 10*time.Second {
		res, err := v.page.Eval(`() => new Promise((done) => {
			let n = 0;
			const start = performance.now();
			const draw = (now) => {
				if (now - start >= 1000) done(n * 1000 / (now - start));
				else { n++; requestAnimationFrame(draw); }
			};
			requestAnimationFrame(draw);
		})`)
		if err != nil {
			t.Fatal(err)
		}
		draws = append(draws, fmt.Sprintf("%.0f", res.Value.Num()))
		if res.Value.Num() >= wantVideoFPS {
			break
		}
	}
	t.Logf("waited %.1f s for the page to settle; draws a second: %s", time.Since(start).Seconds(), strings.Join(draws, " "))
}

// rates measures the four tiles: their callbacks for 3 s, and then, since a
// screencast can wake a slow page, their pictures for 3 s of screencast.
func (v *videoPage) rates(t *testing.T) []videoRate {
	t.Helper()
	res, err := v.page.Eval(`() => new Promise((done) => {
		const tiles = [...document.querySelectorAll('video')], times = tiles.map(() => []);
		let counting = true;
		tiles.forEach((tile, i) => {
			const frame = (now) => { if (counting) { times[i].push(now); tile.requestVideoFrameCallback(frame); } };
			tile.requestVideoFrameCallback(frame);
		});
		setTimeout(() => {
			counting = false;
			done(tiles.map((tile, i) => {
				const r = tile.getBoundingClientRect();
				return { x: r.x, y: r.y, w: r.width, h: r.height, times: times[i] };
			}));
		}, 3000);
	})`)
	if err != nil {
		t.Fatal(err)
	}
	tiles := res.Value.Arr()
	if len(tiles) != 4 {
		t.Fatalf("%d videos on the page, want 4", len(tiles))
	}

	var mu sync.Mutex
	var jpegs [][]byte
	var at []time.Time
	stop, err := v.screencast().start(v.viewportW, v.viewportH, func(jpeg []byte, drawn time.Time) {
		mu.Lock()
		defer mu.Unlock()
		jpegs, at = append(jpegs, jpeg), append(at, drawn)
	})
	if err != nil {
		t.Fatal(err)
	}
	time.Sleep(3 * time.Second)
	if err := stop(true); err != nil {
		t.Fatal(err)
	}
	mu.Lock()
	defer mu.Unlock()
	if len(at) < 2 {
		t.Fatalf("%d screencast pictures in 3 s", len(at))
	}
	pictures := make([]image.Image, len(jpegs))
	for i, data := range jpegs {
		if pictures[i], err = jpeg.Decode(bytes.NewReader(data)); err != nil {
			t.Fatal(err)
		}
	}

	out := make([]videoRate, len(tiles))
	for i, tile := range tiles {
		var times []float64
		for _, now := range tile.Get("times").Arr() {
			times = append(times, now.Num())
		}
		changes, last := 0, -1
		for n, picture := range pictures {
			number := frameNumber(picture, float64(picture.Bounds().Dx())/float64(v.viewportW),
				tile.Get("x").Num(), tile.Get("y").Num(), tile.Get("w").Num(), tile.Get("h").Num())
			if n > 0 && number != last {
				changes++
			}
			last = number
		}
		out[i] = videoRate{cadence: cadence(times), count: float64(len(times)) / 3,
			pictures: float64(changes) / at[len(at)-1].Sub(at[0]).Seconds()}
	}
	return out
}

// frameNumber reads the number in a tile of frame-rate.webm: seven black or
// white cells across its width, the lowest bit on the left, from 600 to 720
// of its 720 lines.
func frameNumber(picture image.Image, scale, x, y, w, h float64) int {
	number := 0
	for bit := range 7 {
		px, py := (x+w*(float64(bit)+0.5)/7)*scale, (y+h*660/720)*scale
		if color.GrayModel.Convert(picture.At(int(px), int(py))).(color.Gray).Y > 128 {
			number |= 1 << bit
		}
	}
	return number
}

// cadence is the frame rate of the median gap between frames at these
// milliseconds, 0 for fewer than two.
func cadence(times []float64) float64 {
	var gaps []float64
	for i := 1; i < len(times); i++ {
		gaps = append(gaps, times[i]-times[i-1])
	}
	if len(gaps) == 0 {
		return 0
	}
	slices.Sort(gaps)
	return 2000 / (gaps[(len(gaps)-1)/2] + gaps[len(gaps)/2])
}

// slowest is the lowest cadence and the lowest rate of pictures of the
// tiles, and a line that says all of it.
func slowest(t *testing.T, rates []videoRate) (cadence, pictures float64, line string) {
	t.Helper()
	cadence, pictures = rates[0].cadence, rates[0].pictures
	line = fmt.Sprintf("load %.1f; a second, by tile (cadence, pictures, callbacks):", loadAverage(t))
	for _, r := range rates {
		cadence, pictures = min(cadence, r.cadence), min(pictures, r.pictures)
		line += fmt.Sprintf(" (%.1f, %.1f, %.1f)", r.cadence, r.pictures, r.count)
	}
	return cadence, pictures, line
}

// C8: video plays at its own rate in a browser that this process launches as
// a daemon would, whatever started this process. The count of callbacks is
// logged only: it misses some whenever the page's 30 Hz clock drifts against
// the video's, while every picture is drawn.
func TestBrowserPlaysVideoAtFullRate(t *testing.T) {
	v := newVideoPage(t)
	for range 3 {
		cadence, pictures, line := slowest(t, v.rates(t))
		t.Logf("in a job: %v; %s", v.inJob, line)
		if cadence >= wantVideoFPS && pictures >= wantVideoFPS {
			return
		}
	}
	t.Errorf("no reading has all four videos at %d fps (coalesced timers: %v, in a job: %v)", wantVideoFPS, launchjob.Coalesced(), v.inJob)
}

// C8's control: the same browser launched directly by a process with
// coalesced timers fails both measures, so passing them means something.
func TestCoalescedBrowserPlaysVideoSlowly(t *testing.T) {
	if !launchjob.Coalesced() {
		t.Skip("this process's timers are not coalesced")
	}
	t.Setenv(envBrowserJob, "off")
	v := newVideoPage(t)
	if v.inJob {
		t.Fatal("launched in a job with jobs switched off")
	}
	cadence, pictures, line := slowest(t, v.rates(t))
	t.Log(line)
	if cadence >= wantVideoFPS || pictures >= wantVideoFPS {
		t.Errorf("a direct launch passes: cadence %.1f, pictures %.1f", cadence, pictures)
	}
}

// loadAverage is the Mac's 1-minute load.
func loadAverage(t *testing.T) float64 {
	t.Helper()
	out, err := exec.Command("sysctl", "-n", "vm.loadavg").Output()
	if err != nil {
		t.Fatal(err)
	}
	var one float64
	if _, err := fmt.Sscanf(string(out), "{ %f", &one); err != nil {
		t.Fatalf("%q: %v", out, err)
	}
	return one
}
