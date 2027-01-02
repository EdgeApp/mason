package procmem

import (
	"context"
	"errors"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/core"
)

type fakeShell struct {
	answers map[string]string // by the command's first word
	errs    map[string]error
	cmds    []string
}

func (f *fakeShell) ShellContext(_ context.Context, c string) (string, error) {
	f.cmds = append(f.cmds, c)
	word, _, _ := strings.Cut(c, " ")
	return f.answers[word], f.errs[word]
}

const (
	androidPS = `  PID   UID NAME
 3210 10200 com.example.app
 3211 10200 com.example.app:push
 3212 10200 org.example.global
 3213 99001 com.example.app:sandboxed_process0:x:0
 3300 10300 com.shared.one
 3301 10300 com.shared.helper
  400  1000 system_server
`
	androidPackages = "package:com.example.app uid:10200\npackage:com.shared.one uid:10300\npackage:com.shared.two uid:10300\n"
)

func report(pid, name, pss string) string {
	return "PROCESS " + pid + "\nApplications Memory Usage (in Kilobytes):\n\n** MEMINFO in pid " + pid + " [" + name + "] **\n App Summary\n   TOTAL PSS:   " + pss + "   TOTAL RSS: 9\n"
}

func newFakeShell() *fakeShell {
	return &fakeShell{errs: map[string]error{}, answers: map[string]string{"ps": androidPS, "pm": androidPackages,
		"for": report("3210", "com.example.app", "100") + report("3211", "com.example.app:push", "300") +
			"PROCESS 3212\nNo process found for: 3212\n" + report("3213", "com.example.app:sandboxed_process0:x:0", "200") + report("3300", "com.shared.one", "50")}}
}

func read(t *testing.T, s Source, targets ...Target) []Usage {
	t.Helper()
	r, err := s.Read(context.Background(), targets)
	if err != nil {
		t.Fatal(err)
	}
	if r.At.IsZero() || len(r.Usages) != len(targets) {
		t.Fatalf("reading %+v", r)
	}
	return r.Usages
}

func TestAndroid_TargetsAndProcesses(t *testing.T) {
	sh := newFakeShell()
	s := NewAndroid(sh)
	u := read(t, s, Target{AppID: "com.example.app"}, Target{Process: "com.example.app:push"},
		Target{AppID: "com.example.app", Process: "org.example.global"}, Target{AppID: "com.shared.one"}, Target{AppID: "com.gone"})
	// Largest first; 3212 (another name, the app's uid) ended before it was measured.
	if app := u[0]; app.Bytes != 600*1024 || len(app.Processes) != 3 || app.Processes[0].PID != 3211 || app.Processes[1].PID != 3213 || app.Processes[2].AppID != "com.example.app" || app.SharedUID {
		t.Errorf("app: %+v", app)
	}
	if u[1].Bytes != 300*1024 || u[1].Processes[0].Name != "com.example.app:push" {
		t.Errorf("process: %+v", u[1])
	}
	if u[2].Running() {
		t.Errorf("ended: %+v", u[2])
	}
	// A shared uid counts only the package's own names, and says so.
	if u[3].Bytes != 50*1024 || len(u[3].Processes) != 1 || !u[3].SharedUID {
		t.Errorf("shared: %+v", u[3])
	}
	if u[4].Running() || u[4].Processes == nil {
		t.Errorf("absent: %+v", u[4])
	}
	// Every pid once, in one shell, with the globally named one among them.
	if want := "for p in 3210 3211 3212 3213 3300; do echo \"PROCESS $p\"; if [ $SECONDS -lt 20 ]; then dumpsys -t 5 meminfo --local $p; fi; done"; len(sh.cmds) != 3 || !strings.HasPrefix(sh.cmds[2], want) {
		t.Errorf("commands %q", sh.cmds)
	}
	if s.Measure() != MeasurePSS || s.Close() != nil {
		t.Error("measure or close")
	}
}

func TestAndroid_CommandsPerReading(t *testing.T) {
	sh := newFakeShell()
	s := NewAndroid(sh)
	targets := make([]Target, 16)
	for i := range targets {
		targets[i] = Target{AppID: "com.example.app"}
	}
	for range 3 {
		read(t, s, targets...)
	}
	// The package list once, then ps and one meminfo shell a reading.
	if len(sh.cmds) != 1+3*2 {
		t.Errorf("%d commands: %q", len(sh.cmds), sh.cmds)
	}
	// An app that is not installed asks for the list again, but not each time.
	at := time.Now()
	now = func() time.Time { return at }
	defer func() { now = time.Now }()
	sh = newFakeShell()
	s = NewAndroid(sh)
	read(t, s, Target{AppID: "com.gone"})
	read(t, s, Target{AppID: "com.gone"})
	if got := strings.Count(strings.Join(sh.cmds, "\n"), "pm list"); got != 1 {
		t.Errorf("%d package lists", got)
	}
	at = at.Add(packagesEvery)
	read(t, s, Target{AppID: "com.gone"})
	if got := strings.Count(strings.Join(sh.cmds, "\n"), "pm list"); got != 2 {
		t.Errorf("%d package lists", got)
	}
}

func TestAndroid_OutOfTime(t *testing.T) {
	sh := newFakeShell()
	sh.answers["for"] = report("3210", "com.example.app", "100") + "PROCESS 3211\nPROCESS 3212\nPROCESS 3213\n"
	u := read(t, NewAndroid(sh), Target{AppID: "com.example.app"}, Target{Process: "com.example.app:push"})
	if u[0].Bytes != 100*1024 || u[0].More != 3 || u[1].More != 1 || !u[1].Running() {
		t.Errorf("%+v", u)
	}
}

func TestAndroid_BeforeAndroid8(t *testing.T) {
	sh := newFakeShell()
	sh.answers["ps"] = "USER      PID   PPID  VSIZE  RSS   WCHAN              PC  NAME\n"
	var unsupported *core.UnsupportedError
	if _, err := NewAndroid(sh).Read(context.Background(), []Target{{AppID: "com.example.app"}}); !errors.As(err, &unsupported) {
		t.Errorf("%v", err)
	}
}

func TestAndroid_Errors(t *testing.T) {
	for word, want := range map[string]string{"pm": "pm list packages", "ps": "ps:", "for": "dumpsys meminfo"} {
		sh := newFakeShell()
		sh.errs[word] = errors.New("device offline")
		if _, err := NewAndroid(sh).Read(context.Background(), []Target{{AppID: "com.example.app"}}); err == nil || !strings.Contains(err.Error(), want) {
			t.Errorf("%s: %v", word, err)
		}
	}
	sh := newFakeShell()
	sh.answers["ps"] = "bad -o\nmore"
	if _, err := NewAndroid(sh).Read(context.Background(), []Target{{Process: "x"}}); err == nil || !strings.Contains(err.Error(), "bad -o") {
		t.Errorf("no rows: %v", err)
	}
}

func TestParseMeminfo_Recorded(t *testing.T) {
	out, err := os.ReadFile("testdata/meminfo-android17.txt")
	if err != nil {
		t.Fatal(err)
	}
	ps, _ := parseMeminfo("PROCESS 3210\n" + string(out))
	p := ps[3210]
	want := map[string]int64{"javaHeap": 36216, "nativeHeap": 54832, "code": 51492, "stack": 2400, "graphics": 21008, "privateOther": 12912, "system": 33224, "swapPss": 4715}
	if p.Bytes != 212084*1024 || len(p.Breakdown) != len(want) {
		t.Fatalf("%+v", p)
	}
	for k, kb := range want {
		if p.Breakdown[k] != kb*1024 {
			t.Errorf("%s = %d", k, p.Breakdown[k])
		}
	}
	if got, un := parseMeminfo("PROCESS 5\n garbage"); len(got) != 0 || len(un) != 1 || un[0] != 5 {
		t.Errorf("garbage: %v %v", got, un)
	}
}

// A native process's report has no MEMINFO line that names it, and one
// that runs but gives no total is not taken for one that ended.
func TestAndroid_NativeProcesses(t *testing.T) {
	sh := newFakeShell()
	sh.answers["ps"] = "  PID   UID NAME\n  683  1000 surfaceflinger\n  700  1000 silent\n"
	sh.answers["for"] = "PROCESS 683\nApplications Memory Usage (in Kilobytes):\nUptime: 1 Realtime: 1\n App Summary\n  TOTAL PSS:   41292   TOTAL RSS: 9\n" +
		"PROCESS 700\n*** SERVICE 'meminfo' DUMP TIMEOUT (10000ms) EXPIRED ***\n"
	u := read(t, NewAndroid(sh), Target{Process: "surfaceflinger"}, Target{Process: "silent"})
	if p := u[0].Processes; len(p) != 1 || p[0].PID != 683 || p[0].Name != "surfaceflinger" || p[0].Bytes != 41292*1024 {
		t.Errorf("native: %+v", u[0])
	}
	if !u[1].Running() || u[1].More != 1 || len(u[1].Processes) != 0 {
		t.Errorf("silent: %+v", u[1])
	}
}

func TestPick_Limit(t *testing.T) {
	var procs []int
	for i := range MaxProcesses + 10 {
		procs = append(procs, i)
	}
	p := pick(MaxProcesses, make([]Target, 2), procs, func(i int) int { return i }, func(Target, int) bool { return true })
	if len(p.pids) != MaxProcesses || p.more[0] != 10 || p.more[1] != 10 || len(p.targets[1]) != MaxProcesses {
		t.Errorf("%d pids, more %v", len(p.pids), p.more)
	}
	if u := p.usages(nil)[0]; u.More != 10 || !u.Running() {
		t.Errorf("%+v", u)
	}
}

func TestSummarize_ForegroundFirst(t *testing.T) {
	yes, no := true, false
	u := summarize([]Process{{PID: 3, Bytes: 9, Foreground: &no}, {PID: 2, Bytes: 1, Foreground: &yes}, {PID: 1, Bytes: 9, Foreground: &no}})
	if u.Bytes != 19 || u.Processes[0].PID != 2 || u.Processes[1].PID != 1 || u.Processes[2].PID != 3 {
		t.Errorf("%+v", u)
	}
}

const (
	simJobs = `PID	Status	Label
-	0	com.apple.idle
501	0	com.apple.SpringBoard
502	0	UIKitApplication:com.example.app[ab12][rb-legacy]
`
	simTable = `    1     0 /sbin/launchd
  500     1 launchd_sim
  501   500 /Library/SpringBoard.app/SpringBoard
  502   500 /Users/x/My App.app/My App
  503   500 /System/com.apple.WebKit.WebContent
  504   500 /System/com.apple.WebKit.WebContent
  900   800 /System/com.apple.WebKit.WebContent
bad row
  x y z
`
)

func fakeSim(t *testing.T) {
	t.Helper()
	xcrun, procs, foot := core.RunXcrunContext, hostProcesses, hostFootprint
	t.Cleanup(func() { core.RunXcrunContext, hostProcesses, hostFootprint = xcrun, procs, foot })
	core.RunXcrunContext = func(_ context.Context, args ...string) ([]byte, error) {
		if strings.Join(args, " ") != "simctl spawn SIM launchctl list" {
			t.Errorf("xcrun %q", args)
		}
		return []byte(simJobs), nil
	}
	hostProcesses = func(context.Context) ([]byte, error) { return []byte(simTable), nil }
	hostFootprint = func(pid int) (int64, error) {
		if pid == 504 {
			return 0, errors.New("no such process")
		}
		return int64(pid) * 10, nil
	}
}

func TestSimulator(t *testing.T) {
	fakeSim(t)
	s := NewSimulator("SIM")
	u := read(t, s, Target{AppID: "com.example.app"}, Target{Process: "com.apple.WebKit.WebContent"}, Target{AppID: "com.gone"})
	if p := u[0].Processes; len(p) != 1 || p[0].PID != 502 || p[0].Name != "My App" || u[0].Bytes != 5020 {
		t.Errorf("app: %+v", u[0])
	}
	// Another simulator's process is not this one's, and 504 had ended.
	if p := u[1].Processes; len(p) != 1 || p[0].PID != 503 {
		t.Errorf("process: %+v", u[1])
	}
	if u[2].Running() {
		t.Errorf("absent: %+v", u[2])
	}
	var unsupported *core.UnsupportedError
	if _, err := s.Read(context.Background(), []Target{{AppID: "a", Process: "b"}}); !errors.As(err, &unsupported) {
		t.Errorf("both: %v", err)
	}
	hostProcesses = func(context.Context) ([]byte, error) { return nil, errors.New("no ps") }
	if _, err := s.Read(context.Background(), []Target{{AppID: "a"}}); err == nil || !strings.Contains(err.Error(), "no ps") {
		t.Errorf("ps: %v", err)
	}
	core.RunXcrunContext = func(context.Context, ...string) ([]byte, error) { return []byte("not booted"), errors.New("exit 1") }
	if _, err := s.Read(context.Background(), []Target{{AppID: "a"}}); err == nil || !strings.Contains(err.Error(), "not booted") {
		t.Errorf("simctl: %v", err)
	}
	if s.Measure() != MeasureFootprint || s.Close() != nil {
		t.Error("measure or close")
	}
}

// The host's ps ends with the reading's time.
func TestSimulator_PsEndsWithTheReading(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := hostProcesses(ctx); !errors.Is(err, context.Canceled) {
		t.Errorf("%v", err)
	}
}

// An app that is installed anew has another uid.
func TestAndroid_InstalledAnew(t *testing.T) {
	at := time.Now()
	now = func() time.Time { return at }
	defer func() { now = time.Now }()
	sh := newFakeShell()
	s := NewAndroid(sh)
	app := Target{AppID: "com.example.app"}
	read(t, s, app)
	sh.answers["ps"] = "  PID   UID NAME\n 4210 10400 com.example.app\n 4212 10400 org.example.global\n"
	sh.answers["pm"] = "package:com.example.app uid:10400\n"
	sh.answers["for"] = report("4210", "com.example.app", "100") + report("4212", "org.example.global", "7")
	at = at.Add(packagesEvery)
	for range 2 {
		if u := read(t, s, app); u[0].Bytes != 107*1024 {
			t.Errorf("%+v", u)
		}
	}
	if got := strings.Count(strings.Join(sh.cmds, "\n"), "pm list"); got != 2 {
		t.Errorf("%d package lists", got)
	}
}

// ps prints the user's uid, and pm the uids of every user that has the app.
func TestAndroid_WorkProfile(t *testing.T) {
	for _, pm := range []string{"uid:10200", "uid:10200,1010200", "uid:1010200"} {
		sh := newFakeShell()
		sh.answers["ps"] = "  PID   UID NAME\n 3210 1010200 com.example.app\n 3212 1010200 org.example.global\n"
		sh.answers["pm"] = "package:com.example.app " + pm + "\n"
		sh.answers["for"] = report("3210", "com.example.app", "100") + report("3212", "org.example.global", "7")
		if u := read(t, NewAndroid(sh), Target{AppID: "com.example.app"}); u[0].Bytes != 107*1024 {
			t.Errorf("%s: %+v", pm, u)
		}
	}
}

// An app started from Xcode has the debugger as its parent.
func TestParseSimProcesses_ADebuggedApp(t *testing.T) {
	jobs := simJobs + "505\t0\tcom.apple.backboardd\n"
	table := "  502   700 /Users/x/My App.app/My App\n  700     1 /Xcode/debugserver\n  501   500 /System/SpringBoard\n  505   500 /System/backboardd\n  503   500 /System/com.apple.WebKit.WebContent\n  701   700 /Xcode/helper\n"
	got := map[int]string{}
	for _, p := range parseSimProcesses(jobs, table) {
		got[p.pid] = p.app
	}
	if len(got) != 4 || got[502] != "com.example.app" {
		t.Errorf("%v", got)
	}
}
