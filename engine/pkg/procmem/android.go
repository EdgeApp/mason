package procmem

import (
	"context"
	"fmt"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/core"
)

// Shell runs a command in an Android device's shell and ends it with ctx.
// device.AndroidDevice is one.
type Shell interface {
	ShellContext(ctx context.Context, command string) (string, error)
}

// packagesEvery is how often an app that is not installed, or that runs
// under another uid than the one known, makes the package list be read
// again.
const packagesEvery = 10 * time.Second

// android reads processes with ps and dumpsys meminfo: two shell commands
// a reading, whatever the targets, and the package list once.
type android struct {
	shell    Shell
	packages map[string]int // uid by package
	sharing  map[int]int    // packages by uid
	listed   time.Time
}

// firstAPILevel is Android 8, whose ps has the options a reading needs.
const firstAPILevel = 26

// ForAndroid is the source of the Android device info describes, with the
// API level as its OSVersion.
func ForAndroid(info *core.PlatformInfo, sh Shell) (Source, error) {
	if info != nil {
		if level, err := strconv.Atoi(info.OSVersion); err == nil && level < firstAPILevel {
			return nil, errOldAndroid
		}
	}
	return NewAndroid(sh), nil
}

var errOldAndroid = &core.UnsupportedError{Msg: "reading memory needs Android 8 or later"}

// NewAndroid is the source of an Android device. Nothing runs until Read.
func NewAndroid(sh Shell) Source { return &android{shell: sh} }

func (a *android) Measure() string { return MeasurePSS }
func (a *android) Close() error    { return nil }

// usersUIDs is how many uids each Android user has: a uid is the user's
// number times that, plus the app's id.
const usersUIDs = 100000

// androidProc is a row of ps; uid is without the user, so that an app in a
// work profile is the same app.
type androidProc struct {
	pid, uid int
	name     string
}

func (a *android) Read(ctx context.Context, targets []Target) (Reading, error) {
	start := now()
	out, err := a.shell.ShellContext(ctx, "ps -A -o PID,UID,NAME")
	if err != nil {
		return Reading{}, fmt.Errorf("ps: %w", err)
	}
	if strings.HasPrefix(out, "USER") { // the ps of Android 7 and older, which knows neither option
		return Reading{}, errOldAndroid
	}
	procs := parseAndroidPS(out)
	if len(procs) == 0 {
		return Reading{}, fmt.Errorf("ps listed no process: %s", firstLine(out))
	}
	if err := a.readPackages(ctx, targets, procs); err != nil {
		return Reading{}, err
	}
	picked := pick(MaxProcesses, targets, procs, func(p androidProc) int { return p.pid }, a.matches)
	r := Reading{At: now()}
	measured := map[int]Process{}
	if len(picked.pids) > 0 {
		out, err := a.shell.ShellContext(ctx, meminfoCommand(picked.pids))
		if err != nil {
			return Reading{}, fmt.Errorf("dumpsys meminfo: %w", err)
		}
		var unmeasured []int
		measured, unmeasured = parseMeminfo(out)
		picked.skip(unmeasured)
		for _, p := range procs {
			if m, ok := measured[p.pid]; ok {
				m.Name = p.name
				measured[p.pid] = m
			}
		}
	}
	r.Usages = picked.usages(measured)
	for i, t := range targets {
		r.Usages[i].SharedUID = t.AppID != "" && a.sharing[a.packages[t.AppID]] > 1
		for j := range r.Usages[i].Processes {
			r.Usages[i].Processes[j].AppID = t.AppID
		}
	}
	r.Took = now().Sub(start)
	return r, nil
}

// matches reports whether p is one of t's. An app's processes are those
// under its uid, whatever android:process calls them, and those named
// after the package, which an isolated process is under a uid of its own.
func (a *android) matches(t Target, p androidProc) bool {
	if t.Process != "" && p.name != t.Process {
		return false
	}
	if t.AppID == "" {
		return true
	}
	if p.name == t.AppID || strings.HasPrefix(p.name, t.AppID+":") {
		return true
	}
	uid, ok := a.packages[t.AppID]
	return ok && uid == p.uid && a.sharing[uid] == 1
}

// readPackages reads which uid each package has, when a target names an
// app it does not know, or one that was installed anew since: its main
// process, which has the package's name, then runs under another uid.
func (a *android) readPackages(ctx context.Context, targets []Target, procs []androidProc) error {
	missing := false
	for _, t := range targets {
		if t.AppID == "" {
			continue
		}
		uid, ok := a.packages[t.AppID]
		missing = missing || !ok || slices.ContainsFunc(procs, func(p androidProc) bool { return p.name == t.AppID && p.uid != uid })
	}
	if !missing || (a.packages != nil && now().Sub(a.listed) < packagesEvery) {
		return nil
	}
	out, err := a.shell.ShellContext(ctx, "pm list packages -U")
	if err != nil {
		return fmt.Errorf("pm list packages: %w", err)
	}
	a.packages, a.sharing, a.listed = map[string]int{}, map[int]int{}, now()
	for _, m := range packageRow.FindAllStringSubmatch(out, -1) {
		if uid, err := strconv.Atoi(m[2]); err == nil {
			a.packages[m[1]] = uid % usersUIDs
			a.sharing[uid%usersUIDs]++
		}
	}
	return nil
}

var (
	packageRow  = regexp.MustCompile(`(?m)^package:(\S+)\s+uid:(\d+)`)
	reportStart = regexp.MustCompile(`(?m)^PROCESS (\d+)\r?$`)
	summaryRow  = regexp.MustCompile(`(?m)^\s*(Java Heap|Native Heap|Code|Stack|Graphics|Private Other|System):\s+(\d+)`)
	swapPSS     = regexp.MustCompile(`TOTAL SWAP PSS:\s+(\d+)`)
)

// summaryNames names meminfo's App Summary rows in Process.Breakdown.
var summaryNames = map[string]string{
	"Java Heap": "javaHeap", "Native Heap": "nativeHeap", "Code": "code", "Stack": "stack",
	"Graphics": "graphics", "Private Other": "privateOther", "System": "system",
}

// meminfoSeconds is how long one reading goes on measuring: dumpsys takes
// up to 0.6 s a process, and a reading that ran into ReadTimeout would
// lose what it had. meminfoWait is how long dumpsys waits for one report,
// 10 s by itself, so that the last one ends in time too.
const (
	meminfoSeconds = 20
	meminfoWait    = 5
)

// meminfoCommand measures pids in one shell, as dumpsys meminfo takes one,
// each after its pid, since the report of a native process does not name
// it. A pid it has no time left for gets no report. With --local the system
// reads the process without calling into it, which disturbs it less and is
// the only way for one that has no Java code to answer, such as the process
// that holds a page of Chrome on Android 17.
func meminfoCommand(pids []int) string {
	var b strings.Builder
	b.WriteString("for p in")
	for _, p := range pids {
		b.WriteString(" " + strconv.Itoa(p))
	}
	fmt.Fprintf(&b, "; do echo \"PROCESS $p\"; if [ $SECONDS -lt %d ]; then dumpsys -t %d meminfo --local $p; fi; done", meminfoSeconds, meminfoWait)
	return b.String()
}

// skip counts the unmeasured pids in their targets' More.
func (r picks) skip(unmeasured []int) {
	for _, pid := range unmeasured {
		for i, ids := range r.targets {
			if slices.Contains(ids, pid) {
				r.more[i]++
			}
		}
	}
}

func parseAndroidPS(out string) []androidProc {
	var ps []androidProc
	for _, line := range strings.Split(out, "\n") {
		f := strings.Fields(line)
		if len(f) < 3 {
			continue
		}
		pid, err1 := strconv.Atoi(f[0])
		uid, err2 := strconv.Atoi(f[1])
		if err1 == nil && err2 == nil {
			ps = append(ps, androidProc{pid, uid % usersUIDs, strings.Join(f[2:], " ")})
		}
	}
	return ps
}

// parseMeminfo reads what meminfoCommand printed: the processes measured,
// by pid, and the pids that were not, since no time was left or the report
// has no total. A pid that had ended is in neither.
func parseMeminfo(out string) (map[int]Process, []int) {
	ps := map[int]Process{}
	var unmeasured []int
	heads := reportStart.FindAllStringSubmatchIndex(out, -1)
	for i, h := range heads {
		end := len(out)
		if i+1 < len(heads) {
			end = heads[i+1][0]
		}
		body := out[h[1]:end]
		pid, _ := strconv.Atoi(out[h[2]:h[3]]) // digits only, so it parses
		if strings.Contains(body, "No process found for:") {
			continue
		}
		kb, ok := core.ParseMeminfoPSS(body)
		if !ok {
			unmeasured = append(unmeasured, pid)
			continue
		}
		p := Process{PID: pid, Bytes: kb * 1024, Breakdown: map[string]int64{}}
		if _, summary, ok := strings.Cut(body, "App Summary"); ok {
			for _, m := range summaryRow.FindAllStringSubmatch(summary, -1) {
				p.Breakdown[summaryNames[m[1]]] = kilobytes(m[2])
			}
			if m := swapPSS.FindStringSubmatch(summary); m != nil {
				p.Breakdown["swapPss"] = kilobytes(m[1])
			}
		}
		ps[pid] = p
	}
	return ps, unmeasured
}

// kilobytes is digits kB in bytes.
func kilobytes(digits string) int64 {
	n, _ := strconv.ParseInt(digits, 10, 64) // digits only, so it parses
	return n * 1024
}

func firstLine(s string) string {
	line, _, _ := strings.Cut(strings.TrimSpace(s), "\n")
	return line
}
