// Package procmem reads the memory of a device's processes with the
// platform's own measure: the footprint (what Xcode's memory gauge shows)
// on iOS, tvOS and their simulators, and PSS with its breakdown on
// Android. A Source holds no driver, so it outlives the session that made
// it, and it never restarts or signals the processes it reads.
package procmem

import (
	"cmp"
	"context"
	"slices"
	"time"
)

// Measures, the platform's own number that Process.Bytes holds.
const (
	MeasureFootprint = "footprint"
	MeasurePSS       = "pss"
)

// MaxProcesses is the most processes one reading of an Android device
// measures, each of which costs it time. Usage.More counts the others.
const MaxProcesses = 32

// ReadTimeout bounds one reading.
const ReadTimeout = 30 * time.Second

// Target names the processes to read: AppID alone every process of the
// app (a bundle id or package), Process alone every process with that
// name, both the app's processes with that name.
type Target struct {
	AppID   string `json:"appId,omitempty"`
	Process string `json:"process,omitempty"`
}

// Process is one process's memory.
type Process struct {
	PID   int    `json:"pid"`
	Name  string `json:"name"`
	AppID string `json:"appId,omitempty"`
	Bytes int64  `json:"bytes"`
	// Foreground is known on iOS and tvOS hardware only: the process runs
	// at the priority of what is on screen. Of an app's WebContent
	// processes it marks the one that holds the page in front.
	Foreground *bool `json:"foreground,omitempty"`
	// Breakdown is Android's App Summary, in bytes.
	Breakdown map[string]int64 `json:"breakdown,omitempty"`
}

// Usage is one target's processes: foreground first, then the largest.
type Usage struct {
	Bytes     int64     `json:"bytes"`
	Processes []Process `json:"processes"`
	// More counts the processes found and not measured, on Android only:
	// those beyond MaxProcesses or the time one reading takes, and those
	// without a total in their report.
	More int `json:"more,omitempty"`
	// SharedUID says that other packages share the app's Android uid, so
	// only processes named after the package are counted.
	SharedUID bool `json:"sharedUid,omitempty"`
}

// Running reports whether the target has any process.
func (u Usage) Running() bool { return len(u.Processes)+u.More > 0 }

// Reading is one look at every target. Usages are in the targets' order.
type Reading struct {
	// At is when the values were measured.
	At     time.Time
	Took   time.Duration
	Usages []Usage
}

// Source reads processes of one device. It is used by one caller at a time.
type Source interface {
	// Measure is what Process.Bytes holds.
	Measure() string
	// Read measures the targets. A target with no process is no error.
	Read(ctx context.Context, targets []Target) (Reading, error)
	// Close ends what the source holds on the device.
	Close() error
}

// Checker is a Source that cannot read every kind of target. Check answers
// the error Read would, without the device.
type Checker interface {
	Check(targets []Target) error
}

// MemorySourcer is a driver whose device's processes can be read.
// MemorySource opens nothing on the device by itself; it answers a
// *core.UnsupportedError for a device that cannot be read.
type MemorySourcer interface {
	MemorySource() (Source, error)
}

// now is time.Now, a variable so tests control the clock.
var now = time.Now

// summarize sorts a target's processes and adds them up.
func summarize(ps []Process) Usage {
	u := Usage{Processes: append([]Process{}, ps...)}
	slices.SortStableFunc(u.Processes, func(a, b Process) int {
		if af, bf := isTrue(a.Foreground), isTrue(b.Foreground); af != bf {
			if af {
				return -1
			}
			return 1
		}
		return cmp.Or(cmp.Compare(b.Bytes, a.Bytes), cmp.Compare(a.PID, b.PID))
	})
	for _, p := range ps {
		u.Bytes += p.Bytes
	}
	return u
}

func isTrue(b *bool) bool { return b != nil && *b }

// picks is which processes each target matched, each pid measured once.
type picks struct {
	pids    []int // distinct, in the order found, at most the limit
	targets [][]int
	more    []int
}

// pick matches every process against every target and takes at most limit
// of them, or all with limit 0.
func pick[P any](limit int, targets []Target, procs []P, pid func(P) int, match func(Target, P) bool) picks {
	r := picks{targets: make([][]int, len(targets)), more: make([]int, len(targets))}
	taken := map[int]bool{}
	for i, t := range targets {
		for _, p := range procs {
			if !match(t, p) {
				continue
			}
			id := pid(p)
			if !taken[id] {
				if limit > 0 && len(r.pids) == limit {
					r.more[i]++
					continue
				}
				taken[id] = true
				r.pids = append(r.pids, id)
			}
			r.targets[i] = append(r.targets[i], id)
		}
	}
	return r
}

// usages answers each target from the processes measured. One that ended
// before it was measured is left out.
func (r picks) usages(measured map[int]Process) []Usage {
	out := make([]Usage, len(r.targets))
	for i, ids := range r.targets {
		var ps []Process
		for _, id := range ids {
			if p, ok := measured[id]; ok {
				ps = append(ps, p)
			}
		}
		out[i] = summarize(ps)
		out[i].More = r.more[i]
	}
	return out
}
