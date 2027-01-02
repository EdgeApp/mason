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

// packagesEvery is how often an app that is not installed makes the
// package list be read again.
const packagesEvery = 10 * time.Second

// android reads processes with ps and dumpsys meminfo: two shell commands
// a reading, whatever the targets, and the package list once.
type android struct {
	shell    Shell
	packages map[string]int // uid by package
	sharing  map[int]int    // packages by uid
	listed   time.Time
}

// NewAndroid is the source of an Android device. Nothing runs until Read.
func NewAndroid(sh Shell) Source { return &android{shell: sh} }

func (a *android) Measure() string { return MeasurePSS }
func (a *android) Close() error    { return nil }

// androidProc is a row of ps.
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
		return Reading{}, &core.UnsupportedError{Msg: "reading memory needs Android 8 or later"}
	}
	if err := a.readPackages(ctx, targets); err != nil {
		return Reading{}, err
	}
	procs := parseAndroidPS(out)
	if len(procs) == 0 {
		return Reading{}, fmt.Errorf("ps listed no process: %s", firstLine(out))
	}
	picked := pick(targets, procs, func(p androidProc) int { return p.pid }, a.matches)
	r := Reading{At: now()}
	measured := map[int]Process{}
	if len(picked.pids) > 0 {
		out, err := a.shell.ShellContext(ctx, meminfoCommand(picked.pids))
		if err != nil {
			return Reading{}, fmt.Errorf("dumpsys meminfo: %w", err)
		}
		measured = parseMeminfo(out)
		picked.skip(out)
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
// app it does not know.
func (a *android) readPackages(ctx context.Context, targets []Target) error {
	missing := false
	for _, t := range targets {
		if _, ok := a.packages[t.AppID]; t.AppID != "" && !ok {
			missing = true
		}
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
			a.packages[m[1]] = uid
			a.sharing[uid]++
		}
	}
	return nil
}

var (
	packageRow    = regexp.MustCompile(`(?m)^package:(\S+)\s+uid:(\d+)`)
	meminfoHeader = regexp.MustCompile(`(?m)^\*\* MEMINFO in pid (\d+) \[(.*?)\]`)
	summaryRow    = regexp.MustCompile(`(?m)^\s*(Java Heap|Native Heap|Code|Stack|Graphics|Private Other|System):\s+(\d+)`)
	endedProcess  = regexp.MustCompile(`(?m)^(No process found for|NOT MEASURED):.*$`)
	notMeasured   = regexp.MustCompile(`(?m)^NOT MEASURED: (\d+)`)
	swapPSS       = regexp.MustCompile(`TOTAL SWAP PSS:\s+(\d+)`)
)

// summaryNames names meminfo's App Summary rows in Process.Breakdown.
var summaryNames = map[string]string{
	"Java Heap": "javaHeap", "Native Heap": "nativeHeap", "Code": "code", "Stack": "stack",
	"Graphics": "graphics", "Private Other": "privateOther", "System": "system",
}

// meminfoSeconds is how long one reading goes on measuring: dumpsys takes
// about 0.6 s a process, and a reading that ran into ReadTimeout would
// lose what it had.
const meminfoSeconds = 20

// meminfoCommand measures pids in one shell, as dumpsys meminfo takes one,
// and names those it has no time left for.
func meminfoCommand(pids []int) string {
	var b strings.Builder
	b.WriteString("for p in")
	for _, p := range pids {
		b.WriteString(" " + strconv.Itoa(p))
	}
	fmt.Fprintf(&b, "; do if [ $SECONDS -ge %d ]; then echo \"NOT MEASURED: $p\"; else dumpsys meminfo $p; fi; done", meminfoSeconds)
	return b.String()
}

// skip counts the pids the shell had no time left for in their targets' More.
func (r picks) skip(out string) {
	for _, m := range notMeasured.FindAllStringSubmatch(out, -1) {
		pid, _ := strconv.Atoi(m[1]) // digits only, so it parses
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
			ps = append(ps, androidProc{pid, uid, strings.Join(f[2:], " ")})
		}
	}
	return ps
}

// parseMeminfo reads one or more dumpsys meminfo reports, by pid. A pid
// that had ended has no report.
func parseMeminfo(out string) map[int]Process {
	// An ended pid's line must not count as part of the report before it.
	out = endedProcess.ReplaceAllString(out, "")
	ps := map[int]Process{}
	heads := meminfoHeader.FindAllStringSubmatchIndex(out, -1)
	for i, h := range heads {
		end := len(out)
		if i+1 < len(heads) {
			end = heads[i+1][0]
		}
		body := out[h[1]:end]
		pid, err := strconv.Atoi(out[h[2]:h[3]])
		kb, ok := core.ParseMeminfoPSS(body)
		if err != nil || !ok {
			continue
		}
		p := Process{PID: pid, Name: out[h[4]:h[5]], Bytes: kb * 1024, Breakdown: map[string]int64{}}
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
	return ps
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
