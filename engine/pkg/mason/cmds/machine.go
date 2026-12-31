package cmds

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/url"
	"os"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"text/tabwriter"
	"time"

	"github.com/urfave/cli/v2"

	"github.com/devicelab-dev/maestro-runner/pkg/mason/client"
)

const machineUsage = `mason machine platforms [<os>@<range>] [--region <region>] [--cpu-class <class>] [--arch <arch>] [--min-cores <n>] [--min-memory <gb>] [--min-disk <gb>] [--lts] [--public-ip] [--address-pair] [--snapshot] [--json]
   mason machine create <os>@<range> --ttl <duration> [--region <region>] [--cpu-class <class>] [--arch <arch>] [--lts] [--min-cores <n>] [--min-memory <gb>] [--min-disk <gb>] [--purpose <text>] [--label <label>]... [--init <file>] [--public-ip] [--address-pair] [--address-pair-name <name>] [--address-pair-label <label>] [--snapshot] [--no-wait] [--json]
   mason machine create --from-snapshot <s> --ttl <duration> [<os>@<range>] [the create options above]
   mason machine list [--all] [--json]
   mason machine show <id> [--json]
   mason machine logs <id> [--follow]
   mason machine keep <id> [--json]
   mason machine destroy <id>
   mason machine spend [--by key|label|project] [--month YYYY-MM] [--json]
   mason machine address claim <id> [<name>] [--json]
   mason machine address release <id>
   mason machine snapshot <id> [--name <name>] [--ttl <duration>] [--live | --stop] [--no-wait] [--json]
   mason machine restore <id> <s> [--no-wait] [--json]
   (each with --target <name>, or --url <origin> with --key-file)`

// machineLine is the one-line usage a usage error prints.
const machineLine = "mason machine platforms [<os>@<range>] | create <os>@<range> --ttl <duration> | create --from-snapshot <s> --ttl <duration> [<os>@<range>] | list [--all] | show <id> | logs <id> [--follow] | keep <id> | destroy <id> | spend [--by key|label|project] [--month YYYY-MM] | address claim <id> [<name>] | address release <id> | snapshot <id> [--live | --stop] | restore <id> <s>"

func machineCommand(version string) *cli.Command {
	return command("machine", "Ask a master for test machines by platform", machineUsage+`

Test machines are asked for by platform and version range, never by
provider: the master makes them in its pools labelled tester, each request
in the cheapest pool that fits it, and in the next cheapest while that one
is full. platforms lists every platform those pools offer, with the
capabilities (publicIp, addressPair, snapshot) some region of it has. Given
<os>@<range> (ubuntu@'>=24.04 <26', debian@12, rockylinux@^9) and the
minimums and flags, it prints what the request resolves to: the exact
version, the provider, region and size, its hourly price and the pool,
whether or not that pool is full now; a request nothing satisfies exits 1
with the reason. A provider that did not answer
is named on stderr. --region <region> (sfo3) keeps only that region's
offers, for the listing and the resolution alike. --cpu-class <class>
(regular, premium-amd, premium-intel, cpu-optimized, cpu-optimized-intel,
general-purpose, memory-optimized, storage-optimized, gpu, other) lists
only the platforms with a size of that class and resolves to the cheapest
size of that class meeting the minimums; the resolution names the size's
class either way. --arch <arch> (arm64) resolves for that architecture,
as create does; without it a request resolves for x64.

create asks for a machine for --ttl (30m, 2h; whole minutes, rounded up)
and prints its id and the pool it is made in, then follows it: the init script's (--init) output and
each state (creating, initializing, ready) as it comes, until it is ready
(exit 0) or its init failed or it is being or was destroyed (exit 1, with
the reason). While every pool that fits is full nothing is made: it names
them and exits 1, and the same create may be run again.
--no-wait prints the id alone; --json prints only the final machine as JSON
on stdout, and the rest on stderr. --purpose defaults to "mason machine
create <this computer's name>"; --label may be given more than once.
--region <region> makes the machine in that region: a named pair must be
in it, and a snapshot (--from-snapshot) stored in it. --cpu-class <class>
makes it in the cheapest size of that class meeting the minimums.
--from-snapshot <s> makes a new machine on a snapshot's disk, whoever took
the snapshot: its platform is the snapshot's and its region one of the
snapshot's, with its own id and keys. <os>@<range> is optional with it,
and when given must match the snapshot (as must --arch and --lts, which
need it). No init script runs unless --init is given.
list shows your machines (--all: every machine), show one machine (with
its size slug and CPU class, its public ip once the provider has given
one, and on Linux how busy it is: its CPU, load, memory, disk and network,
read about every 2 minutes, or why that failed, and since when it is idle),
logs its init output (--follow until the script ends), keep says a machine
is in use, for a run that waits with nothing passing over SSH: its pool
destroys an idle one, and keep starts the idle time again. destroy ends a
machine and waits until it is destroyed, and spend sums a month's cloud
spend (UTC; this month by default) by key, by label or by project, the
largest first: test machines and their snapshots, test Spaces, Device Farm
sessions and the pools' machines. Someone who may not manage test machines
sees their own alone. A charge with several labels is in each label's row
and once in the total; none is the charges with no label or project, and
pools the pools' own. MACHINES and HOURS are the machines' alone. One
instance-wide line for the snapshots stored that month and their storage
follows, and stderr names any kind whose spend could not be read.
--address-pair gives the machine one of the master's DNS/IP address pairs
(mason address), in a region that has a free one; --address-pair-name
names the pair, and --address-pair-label <label> asks for a free pair
carrying that label (mason address label); the two cannot both be given. The pair's reserved IP is assigned once the machine is up,
before its init script, which runs with MASON_ADDRESS_NAME and
MASON_ADDRESS_IP. address claim assigns a free pair (the one named, else
the first in the machine's region) to a live machine, and address release
takes it off; destroying a machine releases its pair. list shows each
machine's capability flags and pair, and show its pair.
snapshot takes a snapshot of a machine whose provider takes them and
prints its id, then each state until it is available (exit 0) or failed
(exit 1). --live (the default) snapshots the running machine; --stop holds
it, powers it off, snapshots it and powers it on, and waits until the
machine is back in the state it was in (machine <state>; exit 1 if it did
not come back). --name is unique among snapshots being taken or
available (the default is <id>-<UTC minute>); --ttl (2h, 7d; whole hours,
rounded up, at most 720) is how long the snapshot lives after its last
use. mason snapshot lists, shows and deletes snapshots.
restore puts a machine back on a snapshot of itself, whoever took it: the
machine keeps its id, its address and its expiry, and its SSH sessions
end. It prints the restore, then waits until the machine is out of
restoring and the restore has ended, prints machine <state>, and exits 0
when the restore is done (the machine answered SSH and is back in the state
it was in) or 1 with Restore failed: <reason>.
`+snapshotArg+`
Over HTTPS only (--target, else MASON_TARGET, else the builds default): a
control socket is refused.`, func(c *cli.Context, argv []string) error {
		return machine(envOf(c, version), argv)
	})
}

// machineCapabilities is a platform's or a region's capability flags.
type machineCapabilities struct {
	PublicIP    bool `json:"publicIp"`
	AddressPair bool `json:"addressPair"`
	Snapshot    bool `json:"snapshot"`
}

// words is the flags that hold, as show prints them, or "-".
func (c machineCapabilities) words() string {
	var out []string
	if c.PublicIP {
		out = append(out, "publicIp")
	}
	if c.AddressPair {
		out = append(out, "addressPair")
	}
	if c.Snapshot {
		out = append(out, "snapshot")
	}
	if len(out) == 0 {
		return "-"
	}
	return strings.Join(out, " ")
}

// machinePlatforms is the platforms route's answer (src/shared/api/testMachines.ts).
type machinePlatforms struct {
	Platforms []struct {
		OS           string              `json:"os"`
		Version      string              `json:"version"`
		Arch         string              `json:"arch"`
		LTS          bool                `json:"lts"`
		Capabilities machineCapabilities `json:"capabilities"`
		Providers    []string            `json:"providers"`
	} `json:"platforms"`
	Skipped    int              `json:"skipped"`
	Failed     []machineFailure `json:"failed"`
	Resolution *struct {
		Version      string              `json:"version"`
		Provider     string              `json:"provider"`
		Region       string              `json:"region"`
		Pool         string              `json:"pool"` // the tester pool that makes it, "" when none does
		Size         string              `json:"size"`
		CPUClass     string              `json:"cpuClass"`
		Cores        float64             `json:"cores"`
		MemoryGb     float64             `json:"memoryGb"`
		DiskGb       float64             `json:"diskGb"`
		PriceHourly  float64             `json:"priceHourly"`
		Capabilities machineCapabilities `json:"capabilities"`
	} `json:"resolution"`
}

// machineFailure is a provider that did not answer.
type machineFailure struct {
	Provider string `json:"provider"`
	Account  string `json:"account"`
	Reason   string `json:"reason"`
}

func (f machineFailure) label() string {
	if f.Account == "" {
		return f.Provider
	}
	return f.Provider + " " + f.Account
}

// number prints a count or a size as JavaScript would: 4, 0.5.
func number(x float64) string { return strconv.FormatFloat(x, 'f', -1, 64) }

// machineRemote resolves a machine command's endpoint: HTTPS only.
func machineRemote(env Env, a *args) (*remote, error) {
	ep, err := resolve(env, a)
	if err != nil {
		return nil, err
	}
	if !ep.HTTPS() {
		return nil, usagef("mason machine needs an HTTPS target: test machines are the master's. Use --target, or sign in with mason login.")
	}
	return open(env, ep)
}

func machine(env Env, argv []string) error {
	if len(argv) == 0 {
		return machineUsageError()
	}
	action, rest := argv[0], argv[1:]
	switch action {
	case "platforms":
		a, err := parseArgs(rest, valued("--min-cores", "--min-memory", "--min-disk", "--region", "--cpu-class", "--arch"),
			[]string{"--json", "--lts", "--public-ip", "--address-pair", "--snapshot"})
		if err != nil {
			return err
		}
		if len(a.positional) <= 1 {
			return machinePlatformsCommand(env, a)
		}
	case "create":
		a, err := parseArgs(rest, valued("--ttl", "--arch", "--min-cores", "--min-memory", "--min-disk", "--purpose", "--label", "--init", "--address-pair-name", "--from-snapshot", "--region", "--address-pair-label", "--cpu-class"),
			[]string{"--json", "--lts", "--public-ip", "--address-pair", "--snapshot", "--no-wait"})
		if err != nil {
			return err
		}
		if len(a.positional) == 1 || (len(a.positional) == 0 && len(a.values["--from-snapshot"]) != 0) {
			return machineCreate(env, a)
		}
	case "list":
		a, err := parseArgs(rest, valued(), []string{"--all", "--json"})
		if err != nil {
			return err
		}
		if len(a.positional) == 0 {
			return machineList(env, a)
		}
	case "show", "logs", "keep", "destroy":
		switches := map[string][]string{"show": {"--json"}, "logs": {"--follow"}, "keep": {"--json"}, "destroy": nil}[action]
		a, err := parseArgs(rest, valued(), switches)
		if err != nil {
			return err
		}
		if len(a.positional) == 1 {
			return map[string]func(Env, *args) error{"show": machineShow, "logs": machineLogsCommand, "keep": machineKeep, "destroy": machineDestroy}[action](env, a)
		}
	case "spend":
		a, err := parseArgs(rest, valued("--by", "--month"), []string{"--json"})
		if err != nil {
			return err
		}
		if len(a.positional) == 0 {
			return machineSpend(env, a)
		}
	case "address":
		if len(rest) == 0 {
			break
		}
		switch rest[0] {
		case "claim":
			a, err := parseArgs(rest[1:], valued(), []string{"--json"})
			if err != nil {
				return err
			}
			if len(a.positional) == 1 || len(a.positional) == 2 {
				return machineAddressClaim(env, a)
			}
		case "release":
			a, err := parseArgs(rest[1:], valued(), nil)
			if err != nil {
				return err
			}
			if len(a.positional) == 1 {
				return machineAddressRelease(env, a)
			}
		}
	case "snapshot":
		a, err := parseArgs(rest, valued("--name", "--ttl"), []string{"--live", "--stop", "--no-wait", "--json"})
		if err != nil {
			return err
		}
		if len(a.positional) == 1 {
			return machineSnapshot(env, a)
		}
	case "restore":
		a, err := parseArgs(rest, valued(), []string{"--no-wait", "--json"})
		if err != nil {
			return err
		}
		if len(a.positional) == 2 {
			return machineRestore(env, a)
		}
	}
	return machineUsageError()
}

func machineUsageError() error {
	return usagef("usage: %s (see `mason machine --help`)", machineLine)
}

// machineMinimums is --min-cores, --min-memory and --min-disk, 0 when not
// given: a positive whole number each.
func machineMinimums(a *args) ([3]int, error) {
	var out [3]int
	for i, name := range []string{"--min-cores", "--min-memory", "--min-disk"} {
		v, err := a.single(name)
		if err != nil {
			return out, err
		}
		if v == "" {
			continue
		}
		n, err := strconv.Atoi(v)
		if err != nil || n < 1 {
			return out, usagef("%s is a positive whole number", name)
		}
		out[i] = n
	}
	return out, nil
}

// machineCall is one request to a test-machine route. A refusal is
// returned as it is (exit 1), and a 422's or 502's providers that did not
// answer are named on stderr first.
func machineCall(env Env, r *remote, method, path string, body, out any) error {
	err := r.json(method, path, body, out)
	var refused *client.StatusError
	if errors.As(err, &refused) {
		var answer struct {
			Failed []machineFailure `json:"failed"`
		}
		if json.Unmarshal(refused.Body, &answer) == nil {
			printFailed(env, answer.Failed)
		}
	}
	return err
}

// machinePlatformsCommand is mason machine platforms.
func machinePlatformsCommand(env Env, a *args) error {
	query := url.Values{}
	if len(a.positional) == 1 {
		query.Set("request", a.positional[0])
	}
	minimums, err := machineMinimums(a)
	if err != nil {
		return err
	}
	for i, name := range []string{"minCores", "minMemoryGb", "minDiskGb"} {
		if minimums[i] != 0 {
			query.Set(name, strconv.Itoa(minimums[i]))
		}
	}
	for _, f := range [][2]string{{"--lts", "lts"}, {"--public-ip", "publicIp"}, {"--address-pair", "addressPair"}, {"--snapshot", "snapshot"}} {
		if a.flags[f[0]] {
			query.Set(f[1], "true")
		}
	}
	arch, err := a.single("--arch")
	if err != nil {
		return err
	}
	if arch != "" {
		query.Set("arch", arch)
	} else {
		arch = "x64"
	}
	if len(a.positional) == 0 && len(query) != 0 {
		return usagef("the minimums and flags need <os>@<range>: %s", machineLine)
	}
	// The region and the CPU class narrow the bare listing too, so they
	// need no request.
	for _, f := range [][2]string{{"--region", "region"}, {"--cpu-class", "cpuClass"}} {
		value, err := a.single(f[0])
		if err != nil {
			return err
		}
		if value != "" {
			query.Set(f[1], value)
		}
	}
	r, err := machineRemote(env, a)
	if err != nil {
		return err
	}
	path := "/api/v2/test-machines/platforms"
	if len(query) != 0 {
		path += "?" + query.Encode()
	}
	var answer raw
	if err := machineCall(env, r, "GET", path, nil, &answer); err != nil {
		return err
	}
	var p machinePlatforms
	if err := json.Unmarshal(answer, &p); err != nil {
		return fmt.Errorf("the platforms answer is not the JSON expected: %w", err)
	}
	printFailed(env, p.Failed)
	if a.flags["--json"] {
		return printCompact(env.Stdout, answer)
	}
	if res := p.Resolution; res != nil {
		name := a.positional[0]
		if at := strings.IndexByte(name, '@'); at != -1 {
			name = name[:at]
		}
		size := res.Size
		if res.CPUClass != "" {
			size += " (" + res.CPUClass + ")"
		}
		fmt.Fprintf(env.Stdout, "%s %s %s on %s: %s in %s\n", name, res.Version, arch, res.Provider, size, res.Region)
		fmt.Fprintf(env.Stdout, "  %s cores, %s GB memory, %s GB disk, $%s an hour\n", number(res.Cores), number(res.MemoryGb), number(res.DiskGb), number(res.PriceHourly))
		if res.Pool != "" {
			fmt.Fprintf(env.Stdout, "  pool: %s\n", res.Pool)
		}
		fmt.Fprintf(env.Stdout, "  capabilities: %s\n", res.Capabilities.words())
		return nil
	}
	w := tabwriter.NewWriter(env.Stdout, 0, 0, 2, ' ', 0)
	fmt.Fprintln(w, "PLATFORM\tARCH\tLTS\tCAPABILITIES\tPROVIDERS")
	for _, pl := range p.Platforms {
		lts := "-"
		if pl.LTS {
			lts = "lts"
		}
		fmt.Fprintf(w, "%s %s\t%s\t%s\t%s\t%s\n", pl.OS, pl.Version, pl.Arch, lts, pl.Capabilities.words(), strings.Join(pl.Providers, ", "))
	}
	if err := w.Flush(); err != nil {
		return err
	}
	if p.Skipped > 0 {
		fmt.Fprintf(env.Stdout, "%d provider images are not a platform\n", p.Skipped)
	}
	return nil
}

// printFailed names each provider that did not answer, on stderr.
func printFailed(env Env, failed []machineFailure) {
	for _, f := range failed {
		fmt.Fprintf(env.Stderr, "mason: provider %s did not answer: %s\n", f.label(), f.Reason)
	}
}

// machineLogsPage is the most chunks one logs answer holds (TestMachines.logs
// in src/master/machines/machines.ts); a full page has more after it.
const machineLogsPage = 1000

// machinePoll is how often create, logs --follow and destroy ask again;
// tests shorten it.
var machinePoll = time.Second

// machineDestroyWait is how long destroy waits for the machine to be
// destroyed; tests shorten it.
var machineDestroyWait = 10 * time.Minute

// testMachinesPath is the test-machine routes' root (src/shared/api/testMachines.ts).
const testMachinesPath = "/api/v2/test-machines"

// machineRequest is what create posts (TestMachineRequest): only the
// fields given.
type machineRequest struct {
	// Platform is absent only with FromSnapshot, whose platform is the snapshot's.
	Platform *machinePlatformRequest `json:"platform,omitempty"`

	MinCores    int      `json:"minCores,omitempty"`
	MinMemoryGb int      `json:"minMemoryGb,omitempty"`
	MinDiskGb   int      `json:"minDiskGb,omitempty"`
	TTLMinutes  int      `json:"ttlMinutes"`
	Purpose     string   `json:"purpose"`
	Labels      []string `json:"labels,omitempty"`
	InitScript  *string  `json:"initScript,omitempty"`
	PublicIP    bool     `json:"publicIp,omitempty"`
	AddressPair bool     `json:"addressPair,omitempty"`
	Snapshot    bool     `json:"snapshot,omitempty"`
	// Region is the region slug to make the machine in.
	Region string `json:"region,omitempty"`
	// CPUClass is the CPU class to make the machine in: the cheapest size of it.
	CPUClass string `json:"cpuClass,omitempty"`
	// AddressPairName names the pair; it implies AddressPair.
	AddressPairName string `json:"addressPairName,omitempty"`
	// AddressPairLabel asks for a free pair carrying the label; it implies AddressPair.
	AddressPairLabel string `json:"addressPairLabel,omitempty"`
	// FromSnapshot is the snapshot to make the machine from: an id or a live snapshot's name.
	FromSnapshot string `json:"fromSnapshot,omitempty"`
}

// machinePair is the address pair a machine holds.
type machinePair struct {
	Name string `json:"name"`
	IP   string `json:"ip"`
}

// machinePlatformRequest is the platform create asks for.
type machinePlatformRequest struct {
	OS      string `json:"os"`
	Version string `json:"version"`
	Arch    string `json:"arch,omitempty"`
	LTS     bool   `json:"lts,omitempty"`
}

// testMachine is a test machine as every route answers it (TestMachine).
type testMachine struct {
	ID       string `json:"id"`
	Platform struct {
		OS      string `json:"os"`
		Version string `json:"version"`
		Arch    string `json:"arch"`
	} `json:"platform"`
	Cores        float64             `json:"cores"`
	MemoryGb     float64             `json:"memoryGb"`
	DiskGb       float64             `json:"diskGb"`
	Region       string              `json:"region"`
	Size         string              `json:"size"`     // the provider's size slug
	CPUClass     string              `json:"cpuClass"` // that size's CPU class
	Provider     string              `json:"provider"`
	Pool         string              `json:"pool"` // the pool it was made in, "" when none made it
	Capabilities machineCapabilities `json:"capabilities"`
	Address      string              `json:"address"` // its public IPv4, once the provider gives one
	AddressPair  *machinePair        `json:"addressPair"`
	State        string              `json:"state"`
	Reason       string              `json:"reason"`
	Purpose      string              `json:"purpose"`
	Labels       []string            `json:"labels"`
	Owner        string              `json:"owner"`
	Holder       string              `json:"holder"` // the holder session it was made under, "" for none
	CreatedAt    int64               `json:"createdAt"`
	ReadyAt      *int64              `json:"readyAt"`
	ExpiresAt    int64               `json:"expiresAt"`
	DestroyedAt  *int64              `json:"destroyedAt"`
	InitSha256   string              `json:"initSha256"`
	InitExit     *float64            `json:"initExit"`
	// Restore is the machine's latest restore, nil when it has none.
	Restore *machineRestoreState `json:"restore"`
	// FromSnapshot is the snapshot (ts-…) the machine was made from, empty when none.
	FromSnapshot string `json:"fromSnapshot"`
	// Monitor is the latest reading of its monitor, nil before the first.
	Monitor *machineMonitor `json:"monitor"`
	// MonitorError is why the last collection of a reading failed.
	MonitorError string `json:"monitorError"`
	// IdleSince is since when it is idle, nil while it is not.
	IdleSince *int64 `json:"idleSince"`
	// IdleEndsAt is when its pool destroys it, if it stays idle.
	IdleEndsAt *int64 `json:"idleEndsAt"`
}

// idle is how long a machine has been idle, in whole minutes, or "-".
func (m testMachine) idle() string {
	if m.IdleSince == nil {
		return "-"
	}
	minutes := int(time.Since(time.UnixMilli(*m.IdleSince)).Minutes())
	return strconv.Itoa(max(0, minutes)) + "m"
}

// machineMonitor is how busy a machine is (TestMachineMonitor); a figure
// between two readings is nil on the first one and after a reboot.
type machineMonitor struct {
	At               int64     `json:"at"`
	CPUPercent       *float64  `json:"cpuPercent"`
	CPUPeakPercent   float64   `json:"cpuPeakPercent"`
	Load             []float64 `json:"load"`
	MemoryUsedBytes  float64   `json:"memoryUsedBytes"`
	MemoryTotalBytes float64   `json:"memoryTotalBytes"`
	DiskUsedBytes    float64   `json:"diskUsedBytes"`
	DiskTotalBytes   float64   `json:"diskTotalBytes"`
	ReceivedKbps     *float64  `json:"receivedKbps"`
	SentKbps         *float64  `json:"sentKbps"`
}

// percent prints a share as the VMs tab does (src/shared/format.ts): one
// decimal under 10%.
func percent(x float64) string {
	if x < 9.95 {
		return toFixed(x, 1) + "%"
	}
	return toFixed(x, 0) + "%"
}

// cpu is the CPU figure, or "-" when there is none.
func (m *machineMonitor) cpu() string {
	if m == nil || m.CPUPercent == nil {
		return "-"
	}
	return percent(*m.CPUPercent)
}

// gigabytes prints what is used of a total: "3.1 of 7.8 GB (40%)".
func gigabytes(used, total float64) string {
	line := fmt.Sprintf("%.1f of %.1f GB", used/(1<<30), total/(1<<30))
	if total > 0 {
		line += " (" + percent(used/total*100) + ")"
	}
	return line
}

// bitRate prints kilobits a second as the VMs tab does
// (src/shared/format.ts): "0 kbps", "1.7 kbps", "26 kbps", "1.7 Mbps".
func bitRate(kbps float64) string {
	unit := "kbps"
	for _, next := range []string{"Mbps", "Gbps"} {
		if kbps < 999.5 {
			break
		}
		kbps, unit = kbps/1000, next
	}
	digits := 0
	if kbps >= 0.05 && kbps < 9.95 {
		digits = 1
	}
	return toFixed(kbps, digits) + " " + unit
}

// fields prints the reading's lines of machine show.
func (m *machineMonitor) fields(field func(name, value string)) {
	field("cpu", fmt.Sprintf("%s (peak %s in the last 2 minutes)", m.cpu(), percent(m.CPUPeakPercent)))
	load := make([]string, len(m.Load))
	for i, x := range m.Load {
		load[i] = strconv.FormatFloat(x, 'f', 2, 64)
	}
	field("load", strings.Join(load, " "))
	field("memory", gigabytes(m.MemoryUsedBytes, m.MemoryTotalBytes))
	field("disk", gigabytes(m.DiskUsedBytes, m.DiskTotalBytes))
	network := "-"
	if m.ReceivedKbps != nil && m.SentKbps != nil {
		network = bitRate(*m.ReceivedKbps) + " in, " + bitRate(*m.SentKbps) + " out"
	}
	field("network", network)
	field("read at", machineTime(m.At))
}

// machineRestoreState is a machine's latest restore (TestMachineRestore).
type machineRestoreState struct {
	ID        int64  `json:"id"`
	Snapshot  string `json:"snapshot"`
	State     string `json:"state"`
	Reason    string `json:"reason"`
	StartedAt int64  `json:"startedAt"`
	EndedAt   *int64 `json:"endedAt"`
}

// ended is the state line a machine that will not become ready ends
// with: `init-failed: <reason> (exit <n>)`.
func (m testMachine) ended() string {
	line := m.State
	if m.Reason != "" {
		line += ": " + m.Reason
	}
	if m.InitExit != nil {
		line += fmt.Sprintf(" (exit %s)", number(*m.InitExit))
	}
	return line
}

// machineLogs is the logs route's answer (TestMachineLogs).
type machineLogs struct {
	State  string `json:"state"`
	Chunks []struct {
		Seq  int64  `json:"seq"`
		At   int64  `json:"at"`
		Data string `json:"data"`
	} `json:"chunks"`
	Done bool `json:"done"`
}

// machineSpendAnswer is the spend route's answer (TestMachineSpend).
type machineSpendAnswer struct {
	Month string `json:"month"`
	By    string `json:"by"`
	Rows  []struct {
		Key      string  `json:"key"`
		Label    string  `json:"label"`
		Project  string  `json:"project"`
		Machines float64 `json:"machines"`
		Hours    float64 `json:"hours"`
		Dollars  float64 `json:"dollars"`
	} `json:"rows"`
	Total     float64 `json:"total"`
	Snapshots *struct {
		Count    float64 `json:"count"`
		Dollars  float64 `json:"dollars"`
		Included bool    `json:"included"`
	} `json:"snapshots"`
	Unread []string `json:"unread"`
}

// machineFinal is whether a state is one create stops following a machine
// at, once its init output is done: one it stays in, or destroying, which
// never becomes ready and whose teardown can fail and leave it there.
func machineFinal(state string) bool {
	return state == "ready" || state == "init-failed" || state == "destroying" || state == "destroyed"
}

// machinePath is a machine's route, with suffix after it.
func machinePath(id, suffix string) string {
	return testMachinesPath + "/" + url.PathEscape(id) + suffix
}

// machineTime is a time the routes answer (milliseconds since the epoch)
// as UTC RFC 3339.
func machineTime(ms int64) string {
	return time.UnixMilli(ms).UTC().Format(time.RFC3339)
}

// machineGet is GET /:id, as its bytes and read.
func machineGet(env Env, r *remote, id string) (raw, testMachine, error) {
	var answer raw
	var m testMachine
	if err := machineCall(env, r, "GET", machinePath(id, ""), nil, &answer); err != nil {
		return nil, m, err
	}
	if err := json.Unmarshal(answer, &m); err != nil {
		return nil, m, fmt.Errorf("the test machine answer is not the JSON expected: %w", err)
	}
	return answer, m, nil
}

// progress writes a machine's init output as it is and its states each on
// a line of its own.
type progress struct {
	w       io.Writer
	midLine bool
}

func (p *progress) output(data string) {
	if data == "" {
		return
	}
	fmt.Fprint(p.w, data)
	p.midLine = !strings.HasSuffix(data, "\n")
}

func (p *progress) line(s string) {
	if p.midLine {
		fmt.Fprintln(p.w)
	}
	fmt.Fprintln(p.w, s)
	p.midLine = false
}

// machineCreate is mason machine create.
func machineCreate(env Env, a *args) error {
	var body machineRequest
	v, err := a.singles("--ttl", "--arch", "--purpose", "--init", "--address-pair-name", "--from-snapshot", "--region", "--address-pair-label", "--cpu-class")
	if err != nil {
		return err
	}
	body.FromSnapshot, body.Region, body.CPUClass = v[5], v[6], v[8]
	if len(a.positional) == 1 {
		osName, versions, _ := strings.Cut(a.positional[0], "@")
		if osName == "" {
			return usagef("create needs <os>@<range>: %s", machineLine)
		}
		if versions == "" {
			versions = "*"
		}
		body.Platform = &machinePlatformRequest{OS: osName, Version: versions, Arch: v[1], LTS: a.flags["--lts"]}
	} else if body.FromSnapshot == "" {
		return usagef("create needs <os>@<range> or --from-snapshot <s>: %s", machineLine)
	} else if v[1] != "" || a.flags["--lts"] {
		return usagef("--arch and --lts with --from-snapshot need <os>@<range>: %s", machineLine)
	}
	if v[0] == "" {
		return usagef("create needs --ttl <duration> (30m, 2h): %s", machineLine)
	}
	ttl, err := time.ParseDuration(v[0])
	if err != nil || ttl <= 0 {
		return usagef("--ttl is a duration such as 30m or 2h, not %q", v[0])
	}
	body.TTLMinutes = int((ttl + time.Minute - 1) / time.Minute)
	minimums, err := machineMinimums(a)
	if err != nil {
		return err
	}
	body.MinCores, body.MinMemoryGb, body.MinDiskGb = minimums[0], minimums[1], minimums[2]
	body.Purpose, body.Labels = v[2], a.values["--label"]
	if body.Purpose == "" {
		body.Purpose = "mason machine create"
		if host, err := hostname(); err == nil && host != "" {
			body.Purpose += " " + host
		}
	}
	if v[3] != "" {
		script, err := os.ReadFile(v[3])
		if err != nil {
			return err
		}
		s := string(script)
		body.InitScript = &s
	}
	body.PublicIP, body.AddressPair, body.Snapshot = a.flags["--public-ip"], a.flags["--address-pair"], a.flags["--snapshot"]
	if v[4] != "" && v[7] != "" {
		return usagef("--address-pair-name and --address-pair-label cannot both be given: %s", machineLine)
	}
	if v[4] != "" {
		body.AddressPair, body.AddressPairName = true, v[4]
	}
	if v[7] != "" {
		body.AddressPair, body.AddressPairLabel = true, v[7]
	}
	r, err := machineRemote(env, a)
	if err != nil {
		return err
	}
	var answer raw
	if err := machineCall(env, r, "POST", testMachinesPath, body, &answer); err != nil {
		return err
	}
	var created testMachine
	if err := json.Unmarshal(answer, &created); err != nil {
		return fmt.Errorf("the test machine answer is not the JSON expected: %w", err)
	}
	if id, _ := r.https.HolderID(); id != "" && created.Holder == "" {
		fmt.Fprintf(env.Stderr, "warning: %s was made under no holder session: the Mason host that was asked is from before them. It runs for its whole --ttl, also when this agent dies\n", created.ID)
	}
	jsonOut := a.flags["--json"]
	if a.flags["--no-wait"] {
		if jsonOut {
			return printCompact(env.Stdout, answer)
		}
		_, err := fmt.Fprintln(env.Stdout, created.ID)
		return err
	}
	out := &progress{w: env.Stdout}
	if jsonOut {
		out.w = env.Stderr
	}
	out.line(created.ID)
	if created.Pool != "" {
		out.line("pool: " + created.Pool)
	}
	out.line(created.State)
	printed, after := created.State, int64(0)
	var logs machineLogs
	for {
		time.Sleep(machinePoll)
		logs = machineLogs{}
		if err := machineCall(env, r, "GET", machinePath(created.ID, "/logs?after="+strconv.FormatInt(after, 10)), nil, &logs); err != nil {
			return err
		}
		// initializing can begin and end between two polls. The init output,
		// init-failed, and ready after a script all come after it, so it is
		// printed before them.
		if printed == "creating" && (len(logs.Chunks) > 0 || logs.State == "initializing" ||
			logs.State == "init-failed" || logs.State == "ready" && body.InitScript != nil) {
			out.line("initializing")
			printed = "initializing"
		}
		for _, c := range logs.Chunks {
			out.output(c.Data)
			after = max(after, c.Seq)
		}
		if machineFinal(logs.State) {
			if logs.Done {
				break
			}
			continue // its output first, then the state it ends in
		}
		if logs.State != printed {
			out.line(logs.State)
			printed = logs.State
		}
	}
	if logs.State == "ready" && !jsonOut {
		if printed != "ready" {
			out.line("ready")
		}
		return nil
	}
	final, m, err := machineGet(env, r, created.ID)
	if err != nil {
		return err
	}
	if m.State == "ready" {
		if printed != "ready" {
			out.line("ready")
		}
	} else {
		out.line(m.ended())
	}
	if jsonOut {
		if err := printCompact(env.Stdout, final); err != nil {
			return err
		}
	}
	if m.State != "ready" {
		return cli.Exit("", 1)
	}
	return nil
}

// machineList is mason machine list.
func machineList(env Env, a *args) error {
	r, err := machineRemote(env, a)
	if err != nil {
		return err
	}
	path := testMachinesPath
	if a.flags["--all"] {
		path += "?all=1"
	}
	var answer raw
	if err := machineCall(env, r, "GET", path, nil, &answer); err != nil {
		return err
	}
	if a.flags["--json"] {
		return printCompact(env.Stdout, answer)
	}
	var machines []testMachine
	if err := json.Unmarshal(answer, &machines); err != nil {
		return fmt.Errorf("the test machines answer is not the JSON expected: %w", err)
	}
	if len(machines) == 0 {
		_, err := fmt.Fprintln(env.Stdout, "No test machines")
		return err
	}
	w := tabwriter.NewWriter(env.Stdout, 0, 0, 2, ' ', 0)
	// A master without monitors answers none: the table is then as it was.
	monitored := slices.ContainsFunc(machines, func(m testMachine) bool { return m.Monitor != nil || m.MonitorError != "" })
	head := "ID\tPLATFORM\tSTATE\tREGION\tPROVIDER\tEXPIRES\tFLAGS\tADDRESS\t"
	if monitored {
		head += "CPU\tIDLE\t"
	}
	fmt.Fprintln(w, head+"PURPOSE")
	for _, m := range machines {
		address := "-"
		if m.AddressPair != nil {
			address = m.AddressPair.Name
		}
		// The flags are one cell: the words joined by commas.
		flags := strings.ReplaceAll(m.Capabilities.words(), " ", ",")
		fmt.Fprintf(w, "%s\t%s %s\t%s\t%s\t%s\t%s\t%s\t%s\t", m.ID, m.Platform.OS, m.Platform.Version, m.State, m.Region, m.Provider, machineTime(m.ExpiresAt), flags, address)
		if monitored {
			fmt.Fprintf(w, "%s\t%s\t", m.Monitor.cpu(), m.idle())
		}
		fmt.Fprintln(w, m.Purpose)
	}
	return w.Flush()
}

// machineShow is mason machine show.
func machineShow(env Env, a *args) error {
	r, err := machineRemote(env, a)
	if err != nil {
		return err
	}
	answer, m, err := machineGet(env, r, a.positional[0])
	if err != nil {
		return err
	}
	return printMachine(env, a, answer, m)
}

// machineKeep is mason machine keep: the machine is in use, so its idle
// time starts again.
func machineKeep(env Env, a *args) error {
	r, err := machineRemote(env, a)
	if err != nil {
		return err
	}
	var answer raw
	err = machineCall(env, r, "POST", machinePath(a.positional[0], "/keep"), nil, &answer)
	// A machine it does not have is "No test machine <id>".
	var refused *client.StatusError
	if errors.As(err, &refused) {
		if note, bare := refused.BareNotFound(); bare {
			return errors.New("this master does not have keep: it is older than this mason, and destroys no machine for being idle" + note)
		}
	}
	if err != nil {
		return err
	}
	var m testMachine
	if err := json.Unmarshal(answer, &m); err != nil {
		return fmt.Errorf("the test machine answer is not the JSON expected: %w", err)
	}
	return printMachine(env, a, answer, m)
}

// printMachine prints a machine's answer as lines, or as it is with --json.
func printMachine(env Env, a *args, answer raw, m testMachine) error {
	if a.flags["--json"] {
		return printCompact(env.Stdout, answer)
	}
	labels := "-"
	if len(m.Labels) != 0 {
		labels = strings.Join(m.Labels, ", ")
	}
	w := tabwriter.NewWriter(env.Stdout, 0, 0, 1, ' ', 0)
	field := func(name, value string) { fmt.Fprintf(w, "%s:\t%s\n", name, value) }
	field("id", m.ID)
	field("platform", m.Platform.OS+" "+m.Platform.Version+" "+m.Platform.Arch)
	field("size", fmt.Sprintf("%s cores, %s GB memory, %s GB disk", number(m.Cores), number(m.MemoryGb), number(m.DiskGb)))
	if m.Size != "" {
		slug := m.Size
		if m.CPUClass != "" {
			slug += " (" + m.CPUClass + ")"
		}
		field("size slug", slug)
	}
	field("region", m.Region)
	if m.Address != "" {
		field("public ip", m.Address)
	}
	field("provider", m.Provider)
	if m.Pool != "" {
		field("pool", m.Pool)
	}
	field("capabilities", m.Capabilities.words())
	if m.AddressPair != nil {
		field("address", fmt.Sprintf("%s (%s)", m.AddressPair.Name, m.AddressPair.IP))
	}
	field("state", m.State)
	if m.Reason != "" {
		field("reason", m.Reason)
	}
	field("purpose", m.Purpose)
	field("labels", labels)
	field("owner", m.Owner)
	field("created", machineTime(m.CreatedAt))
	if m.ReadyAt != nil {
		field("ready", machineTime(*m.ReadyAt))
	}
	field("expires", machineTime(m.ExpiresAt))
	if m.DestroyedAt != nil {
		field("destroyed", machineTime(*m.DestroyedAt))
	}
	if m.InitSha256 != "" {
		field("init sha256", m.InitSha256)
	}
	if m.InitExit != nil {
		field("init exit", number(*m.InitExit))
	}
	if m.FromSnapshot != "" {
		field("from snapshot", m.FromSnapshot)
	}
	if m.Restore != nil {
		line := m.Restore.Snapshot + " " + m.Restore.State
		if m.Restore.Reason != "" {
			line += ": " + m.Restore.Reason
		}
		field("restore", line)
	}
	if m.Monitor != nil {
		m.Monitor.fields(field)
	}
	if m.IdleSince != nil {
		line := m.idle() + ", since " + machineTime(*m.IdleSince)
		if m.IdleEndsAt != nil {
			line += "; destroyed at " + machineTime(*m.IdleEndsAt) + " if it stays idle"
		}
		field("idle", line)
	}
	if m.MonitorError != "" {
		field("monitor error", m.MonitorError)
	}
	return w.Flush()
}

// machineLogsCommand is mason machine logs.
func machineLogsCommand(env Env, a *args) error {
	r, err := machineRemote(env, a)
	if err != nil {
		return err
	}
	id, after := a.positional[0], int64(0)
	for {
		var logs machineLogs
		if err := machineCall(env, r, "GET", machinePath(id, "/logs?after="+strconv.FormatInt(after, 10)), nil, &logs); err != nil {
			return err
		}
		for _, c := range logs.Chunks {
			if _, err := fmt.Fprint(env.Stdout, c.Data); err != nil {
				return err
			}
			after = max(after, c.Seq)
		}
		// A full page means more is already written: ask for it at once,
		// with or without --follow.
		if len(logs.Chunks) >= machineLogsPage {
			continue
		}
		if logs.Done || !a.flags["--follow"] {
			return nil
		}
		time.Sleep(machinePoll)
	}
}

// machineDestroy is mason machine destroy.
func machineDestroy(env Env, a *args) error {
	r, err := machineRemote(env, a)
	if err != nil {
		return err
	}
	id := a.positional[0]
	var m testMachine
	if err := machineCall(env, r, "DELETE", machinePath(id, ""), nil, &m); err != nil {
		return err
	}
	deadline := time.Now().Add(machineDestroyWait)
	for m.State != "destroyed" {
		if time.Now().After(deadline) {
			fmt.Fprintf(env.Stdout, "%s %s\n", id, m.State)
			return cli.Exit("", 1)
		}
		time.Sleep(machinePoll)
		if _, m, err = machineGet(env, r, id); err != nil {
			return err
		}
	}
	_, err = fmt.Fprintf(env.Stdout, "%s destroyed\n", id)
	return err
}

var machineMonth = regexp.MustCompile(`^\d{4}-(0[1-9]|1[0-2])$`)

// machineSpend is mason machine spend.
func machineSpend(env Env, a *args) error {
	v, err := a.singles("--by", "--month")
	if err != nil {
		return err
	}
	query := url.Values{}
	by := v[0]
	if by == "" {
		by = "key"
	}
	if by != "key" && by != "label" && by != "project" {
		return usagef("--by is key, label or project, not %q", by)
	}
	query.Set("by", by)
	if v[1] != "" {
		if !machineMonth.MatchString(v[1]) {
			return usagef("--month is YYYY-MM, not %q", v[1])
		}
		query.Set("month", v[1])
	}
	r, err := machineRemote(env, a)
	if err != nil {
		return err
	}
	var answer raw
	if err := machineCall(env, r, "GET", testMachinesPath+"/spend?"+query.Encode(), nil, &answer); err != nil {
		return err
	}
	if a.flags["--json"] {
		return printCompact(env.Stdout, answer)
	}
	var s machineSpendAnswer
	if err := json.Unmarshal(answer, &s); err != nil {
		return fmt.Errorf("the spend answer is not the JSON expected: %w", err)
	}
	w := tabwriter.NewWriter(env.Stdout, 0, 0, 2, ' ', 0)
	fmt.Fprintf(w, "%s\tMACHINES\tHOURS\tDOLLARS\n", strings.ToUpper(by))
	for _, row := range s.Rows {
		name := map[string]string{"key": row.Key, "label": row.Label, "project": row.Project}[by]
		fmt.Fprintf(w, "%s\t%s\t%.2f\t$%.4f\n", name, number(row.Machines), row.Hours, row.Dollars)
	}
	if err := w.Flush(); err != nil {
		return err
	}
	note := ""
	if by == "label" {
		note = " (a charge with several labels is in each label's row)"
	}
	if _, err := fmt.Fprintf(env.Stdout, "Total $%.4f for %s%s\n", s.Total, s.Month, note); err != nil {
		return err
	}
	// The instance's snapshots, one line for everyone. An older master's rows
	// leave them out, and a caller who sees only their own has not got them all.
	if s.Snapshots != nil {
		note = ""
		if s.Snapshots.Included {
			note = " (included above, for whoever took them)"
		}
		if _, err := fmt.Fprintf(env.Stdout, "snapshots  %s $%.4f%s\n", number(s.Snapshots.Count), s.Snapshots.Dollars, note); err != nil {
			return err
		}
	}
	if len(s.Unread) > 0 {
		_, err = fmt.Fprintf(env.Stderr, "Not read: %s\n", strings.Join(s.Unread, ", "))
	}
	return err
}

// machineAddressClaim is mason machine address claim.
func machineAddressClaim(env Env, a *args) error {
	r, err := machineRemote(env, a)
	if err != nil {
		return err
	}
	id, body := a.positional[0], map[string]string{}
	if len(a.positional) == 2 {
		body["name"] = a.positional[1]
	}
	var answer raw
	if err := machineCall(env, r, "POST", machinePath(id, "/address"), body, &answer); err != nil {
		return err
	}
	if a.flags["--json"] {
		return printCompact(env.Stdout, answer)
	}
	var claim struct {
		Name    string `json:"name"`
		IP      string `json:"ip"`
		Machine string `json:"machine"`
	}
	if err := json.Unmarshal(answer, &claim); err != nil {
		return fmt.Errorf("the claim answer is not the JSON expected: %w", err)
	}
	_, err = fmt.Fprintf(env.Stdout, "Assigned %s (%s) to %s\n", claim.Name, claim.IP, claim.Machine)
	return err
}

// machineAddressRelease is mason machine address release.
func machineAddressRelease(env Env, a *args) error {
	r, err := machineRemote(env, a)
	if err != nil {
		return err
	}
	id := a.positional[0]
	var answer struct {
		Released string `json:"released"`
	}
	if err := machineCall(env, r, "DELETE", machinePath(id, "/address"), nil, &answer); err != nil {
		return err
	}
	_, err = fmt.Fprintf(env.Stdout, "Released %s from %s\n", answer.Released, id)
	return err
}
