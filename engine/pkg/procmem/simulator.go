package procmem

import (
	"context"
	"fmt"
	"os/exec"
	"path"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/core"
)

// simulator reads a simulator's processes, which are this Mac's: the
// children of the simulator's own launchd.
type simulator struct{ udid string }

// NewSimulator is the source of an iOS or tvOS simulator on this Mac.
func NewSimulator(udid string) Source { return &simulator{udid} }

func (s *simulator) Measure() string { return MeasureFootprint }
func (s *simulator) Close() error    { return nil }

// hostFootprint reads a process of this host's footprint. hostProcesses
// lists this host's processes as ps prints pid, parent and path, without
// their arguments. Tests replace both.
var (
	hostFootprint = footprint
	hostProcesses = func(ctx context.Context) ([]byte, error) {
		cmd := exec.CommandContext(ctx, "ps", "-axo", "pid=,ppid=,comm=")
		cmd.WaitDelay = 500 * time.Millisecond
		return cmd.Output()
	}
)

// simProc is a process of the simulator; app is its bundle id, "" for
// one launchd does not list as an app.
type simProc struct {
	pid       int
	name, app string
}

func (s *simulator) Check(targets []Target) error {
	for _, t := range targets {
		if t.AppID != "" && t.Process != "" {
			return &core.UnsupportedError{Msg: "a simulator does not tell which app a process belongs to: give appId or process, not both"}
		}
	}
	return nil
}

func (s *simulator) Read(ctx context.Context, targets []Target) (Reading, error) {
	if err := s.Check(targets); err != nil {
		return Reading{}, err
	}
	start := now()
	jobs, err := core.RunXcrunContext(ctx, "simctl", "spawn", s.udid, "launchctl", "list")
	if err != nil {
		return Reading{}, fmt.Errorf("simctl spawn launchctl list: %w: %s", err, firstLine(string(jobs)))
	}
	table, err := hostProcesses(ctx)
	if err != nil {
		return Reading{}, fmt.Errorf("ps: %w", err)
	}
	procs := parseSimProcesses(string(jobs), string(table))
	picked := pick(0, targets, procs, func(p simProc) int { return p.pid }, func(t Target, p simProc) bool {
		if t.AppID != "" {
			return p.app == t.AppID
		}
		return p.name == t.Process
	})
	r := Reading{At: now()}
	measured := map[int]Process{}
	for _, p := range procs {
		if !slices.Contains(picked.pids, p.pid) {
			continue
		}
		if n, err := hostFootprint(p.pid); err == nil { // else it ended
			measured[p.pid] = Process{PID: p.pid, Name: p.name, AppID: p.app, Bytes: n}
		}
	}
	r.Usages = picked.usages(measured)
	r.Took = now().Sub(start)
	return r, nil
}

// parseSimProcesses joins the simulator's `launchctl list` with the Mac's
// process table. The parent of most jobs launchd lists is the simulator's
// launchd, whose children are the simulator's processes. A debugger is the
// parent of the process it is attached to, so the jobs count by themselves.
func parseSimProcesses(jobs, table string) []simProc {
	apps, listed := map[int]string{}, map[int]bool{}
	for _, line := range strings.Split(jobs, "\n") {
		f := strings.Fields(line)
		if len(f) < 3 {
			continue
		}
		pid, err := strconv.Atoi(f[0])
		if err != nil || pid <= 0 {
			continue
		}
		listed[pid] = true
		if app, ok := strings.CutPrefix(f[2], "UIKitApplication:"); ok {
			apps[pid], _, _ = strings.Cut(app, "[")
		}
	}
	type row struct {
		pid, parent int
		name        string
	}
	var rows []row
	launchd, children := 0, map[int]int{}
	for _, line := range strings.Split(table, "\n") {
		f := strings.Fields(line)
		if len(f) < 3 {
			continue
		}
		pid, err1 := strconv.Atoi(f[0])
		parent, err2 := strconv.Atoi(f[1])
		if err1 != nil || err2 != nil {
			continue
		}
		rows = append(rows, row{pid, parent, path.Base(strings.Join(f[2:], " "))})
		if listed[pid] && parent > 1 {
			if children[parent]++; children[parent] > children[launchd] {
				launchd = parent
			}
		}
	}
	var procs []simProc
	for _, r := range rows {
		if listed[r.pid] || launchd != 0 && r.parent == launchd {
			procs = append(procs, simProc{r.pid, r.name, apps[r.pid]})
		}
	}
	return procs
}
