package cmds

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"strconv"
	"strings"
	"text/tabwriter"
	"time"

	"github.com/urfave/cli/v2"

	"github.com/devicelab-dev/maestro-runner/pkg/mason/client"
)

const snapshotUsage = `mason snapshot list [--machine <id>] [--deleted] [--json]
   mason snapshot show <s> [--json]
   mason snapshot delete <s> [--no-wait]
   mason snapshot transfer <s> <region> [--no-wait]
   (each with --target <name>, or --url <origin> with --key-file)`

// snapshotLine is the one-line usage a usage error prints.
const snapshotLine = "mason snapshot list [--machine <id>] [--deleted] | show <s> | delete <s> [--no-wait] | transfer <s> <region> [--no-wait]"

// snapshotArg says what a snapshot argument may be, in every help that takes one.
const snapshotArg = `<s> is a snapshot id (ts-…), or the name of a snapshot being taken or
available; use the id for a failed or deleting one.`

func snapshotCommand(version string) *cli.Command {
	return command("snapshot", "List, show, delete and copy snapshots of test machines", snapshotUsage+`

Snapshots of test machines belong to the Mason instance: any key with
testMachines.lease lists, shows and deletes every one, whoever took it.
mason machine snapshot takes one. list prints every snapshot that is not
deleted (--deleted: those too; --machine: one machine's), show one,
and delete deletes one and waits until it is deleted (--no-wait: it
prints the snapshot being deleted). transfer copies an available
snapshot to another region of its cloud account, prints
"<id> copying to <region>", then reads the snapshot every 5 s for up to
six hours and prints "<id> in <region>" once the copy is done, or exits 1
with the reason it failed (--no-wait: it stops after the first line).
A machine is then made there with mason machine create --from-snapshot
<s> --region <region>.
`+snapshotArg+`
Over HTTPS only: a control socket is refused.`, func(c *cli.Context, argv []string) error {
		return snapshot(envOf(c, version), argv)
	})
}

// testSnapshot is a snapshot as every route answers it (TestSnapshot in
// src/shared/api/snapshots.ts).
type testSnapshot struct {
	ID       string `json:"id"`
	Name     string `json:"name"`
	Machine  string `json:"machine"`
	Platform struct {
		OS      string `json:"os"`
		Version string `json:"version"`
		Arch    string `json:"arch"`
	} `json:"platform"`
	Provider    string   `json:"provider"`
	Region      string   `json:"region"`
	Regions     []string `json:"regions"`
	Size        string   `json:"size"`
	SizeGb      *float64 `json:"sizeGb"`
	MinDiskGb   *float64 `json:"minDiskGb"`
	Mode        string   `json:"mode"`
	PriorState  string   `json:"priorState"`
	TTLHours    float64  `json:"ttlHours"`
	State       string   `json:"state"`
	Reason      string   `json:"reason"`
	DeletedVia  string   `json:"deletedVia"`
	Creator     string   `json:"creator"`
	CreatedAt   int64    `json:"createdAt"`
	CompletedAt *int64   `json:"completedAt"`
	ExpiresAt   int64    `json:"expiresAt"`
	DeletedAt   *int64   `json:"deletedAt"`
	// Transfers are its copies to other regions, newest first.
	Transfers []snapshotTransfer `json:"transfers"`
}

// snapshotTransfer is one copy of a snapshot to another region
// (TestSnapshotTransfer in src/shared/api/snapshots.ts).
type snapshotTransfer struct {
	Region    string `json:"region"`
	State     string `json:"state"`
	Reason    string `json:"reason"`
	StartedAt int64  `json:"startedAt"`
	EndedAt   *int64 `json:"endedAt"`
}

// transfer is the newest copy to a region, if any.
func (s testSnapshot) transfer(region string) *snapshotTransfer {
	for i := range s.Transfers {
		if s.Transfers[i].Region == region {
			return &s.Transfers[i]
		}
	}
	return nil
}

// ended is the state line a snapshot that failed ends with.
func (s testSnapshot) ended() string {
	if s.Reason == "" {
		return s.State
	}
	return s.State + ": " + s.Reason
}

// snapshotsPath is the snapshot routes' root (src/shared/api/snapshots.ts).
const snapshotsPath = "/api/v2/snapshots"

func snapshotPath(s string) string { return snapshotsPath + "/" + url.PathEscape(s) }

// snapshotPoll is how often machine snapshot and snapshot delete ask
// again; tests shorten it.
var snapshotPoll = 2 * time.Second

// transferPoll is how often snapshot transfer reads the snapshot, for up
// to transferWait: the six hours the master waits for a copy's action
// (TRANSFER_MS in src/master/machines/snapshots.ts), by which time the
// master has ended the copy done or failed; tests shorten both.
var (
	transferPoll = 5 * time.Second
	transferWait = 6 * time.Hour
)

func snapshot(env Env, argv []string) error {
	if len(argv) == 0 {
		return snapshotUsageError()
	}
	action, rest := argv[0], argv[1:]
	switch action {
	case "list":
		a, err := parseArgs(rest, valued("--machine"), []string{"--deleted", "--json"})
		if err != nil {
			return err
		}
		if len(a.positional) == 0 {
			return snapshotList(env, a)
		}
	case "show":
		a, err := parseArgs(rest, valued(), []string{"--json"})
		if err != nil {
			return err
		}
		if len(a.positional) == 1 {
			return snapshotShow(env, a)
		}
	case "delete":
		a, err := parseArgs(rest, valued(), []string{"--no-wait"})
		if err != nil {
			return err
		}
		if len(a.positional) == 1 {
			return snapshotDelete(env, a)
		}
	case "transfer":
		a, err := parseArgs(rest, valued(), []string{"--no-wait"})
		if err != nil {
			return err
		}
		if len(a.positional) == 2 {
			return snapshotTransferCmd(env, a)
		}
	}
	return snapshotUsageError()
}

func snapshotUsageError() error {
	return usagef("usage: %s (see `mason snapshot --help`)", snapshotLine)
}

// snapshotRemote is machineRemote for the snapshot commands: HTTPS only.
func snapshotRemote(env Env, a *args) (*remote, error) {
	ep, err := resolve(env, a)
	if err != nil {
		return nil, err
	}
	if !ep.HTTPS() {
		return nil, usagef("mason snapshot needs an HTTPS target: snapshots are the master's. Use --target, or sign in with mason login.")
	}
	return open(env, ep)
}

// snapshotGet is GET /api/v2/snapshots/:s, as its bytes and read.
func snapshotGet(r *remote, s string) (raw, testSnapshot, error) {
	var answer raw
	var out testSnapshot
	if err := r.json("GET", snapshotPath(s), nil, &answer); err != nil {
		return nil, out, err
	}
	if err := json.Unmarshal(answer, &out); err != nil {
		return nil, out, fmt.Errorf("the snapshot answer is not the JSON expected: %w", err)
	}
	return answer, out, nil
}

// lost is whether an error is the master gone, not an answer from it.
func lost(err error) bool {
	var status *client.StatusError
	var exit cli.ExitCoder
	return err != nil && !errors.As(err, &status) && !errors.As(err, &exit)
}

// gb prints a size in GB, or "-" before the snapshot has one.
func gb(x *float64) string {
	if x == nil {
		return "-"
	}
	return number(*x)
}

// snapshotList is mason snapshot list.
func snapshotList(env Env, a *args) error {
	machine, err := a.single("--machine")
	if err != nil {
		return err
	}
	query := url.Values{}
	if machine != "" {
		query.Set("machine", machine)
	}
	if a.flags["--deleted"] {
		query.Set("deleted", "1")
	}
	r, err := snapshotRemote(env, a)
	if err != nil {
		return err
	}
	path := snapshotsPath
	if len(query) != 0 {
		path += "?" + query.Encode()
	}
	var answer raw
	if err := r.json("GET", path, nil, &answer); err != nil {
		return err
	}
	if a.flags["--json"] {
		return printCompact(env.Stdout, answer)
	}
	var snapshots []testSnapshot
	if err := json.Unmarshal(answer, &snapshots); err != nil {
		return fmt.Errorf("the snapshots answer is not the JSON expected: %w", err)
	}
	if len(snapshots) == 0 {
		_, err := fmt.Fprintln(env.Stdout, "No snapshots")
		return err
	}
	w := tabwriter.NewWriter(env.Stdout, 0, 0, 2, ' ', 0)
	fmt.Fprintln(w, "ID\tNAME\tMACHINE\tPLATFORM\tREGION\tGB\tSTATE\tEXPIRES\tCREATOR")
	for _, s := range snapshots {
		fmt.Fprintf(w, "%s\t%s\t%s\t%s %s\t%s\t%s\t%s\t%s\t%s\n", s.ID, s.Name, s.Machine, s.Platform.OS, s.Platform.Version,
			s.Region, gb(s.SizeGb), s.State, machineTime(s.ExpiresAt), s.Creator)
	}
	return w.Flush()
}

// snapshotShow is mason snapshot show.
func snapshotShow(env Env, a *args) error {
	r, err := snapshotRemote(env, a)
	if err != nil {
		return err
	}
	answer, s, err := snapshotGet(r, a.positional[0])
	if err != nil {
		return err
	}
	if a.flags["--json"] {
		return printCompact(env.Stdout, answer)
	}
	w := tabwriter.NewWriter(env.Stdout, 0, 0, 1, ' ', 0)
	field := func(name, value string) { fmt.Fprintf(w, "%s:\t%s\n", name, value) }
	field("id", s.ID)
	field("name", s.Name)
	field("machine", s.Machine)
	field("platform", s.Platform.OS+" "+s.Platform.Version+" "+s.Platform.Arch)
	field("provider", s.Provider)
	field("region", s.Region)
	if len(s.Regions) != 0 {
		field("regions", strings.Join(s.Regions, ", "))
	}
	field("size", s.Size)
	if s.SizeGb != nil {
		field("snapshot", gb(s.SizeGb)+" GB")
	}
	if s.MinDiskGb != nil {
		field("minimum disk", gb(s.MinDiskGb)+" GB")
	}
	field("mode", s.Mode)
	if s.PriorState != "" {
		field("prior state", s.PriorState)
	}
	field("state", s.State)
	if s.Reason != "" {
		field("reason", s.Reason)
	}
	if s.DeletedVia != "" {
		field("deleted via", s.DeletedVia)
	}
	field("creator", s.Creator)
	field("ttl", number(s.TTLHours)+" hours")
	field("created", machineTime(s.CreatedAt))
	if s.CompletedAt != nil {
		field("completed", machineTime(*s.CompletedAt))
	}
	field("expires", machineTime(s.ExpiresAt))
	if s.DeletedAt != nil {
		field("deleted", machineTime(*s.DeletedAt))
	}
	for _, t := range s.Transfers {
		line := t.Region + " " + t.State + " " + machineTime(t.StartedAt)
		if t.Reason != "" {
			line += ": " + t.Reason
		}
		field("copy", line)
	}
	return w.Flush()
}

// snapshotTransferCmd is mason snapshot transfer: it asks for a copy of a
// snapshot in another region and, unless --no-wait, follows it by id.
func snapshotTransferCmd(env Env, a *args) error {
	r, err := snapshotRemote(env, a)
	if err != nil {
		return err
	}
	key, region := a.positional[0], a.positional[1]
	var s testSnapshot
	if err := r.json("POST", snapshotPath(key)+"/regions", map[string]string{"region": region}, &s); err != nil {
		return err
	}
	if _, err := fmt.Fprintf(env.Stdout, "%s copying to %s\n", s.ID, region); err != nil {
		return err
	}
	if a.flags["--no-wait"] {
		return nil
	}
	deadline := time.Now().Add(transferWait)
	for {
		t := s.transfer(region)
		switch {
		case t == nil:
			return fmt.Errorf("the snapshot answer has no copy to %s", region)
		case t.State == "done":
			_, err := fmt.Fprintf(env.Stdout, "%s in %s\n", s.ID, region)
			return err
		case t.State == "failed":
			return cli.Exit(fmt.Sprintf("Copy to %s failed: %s", region, t.Reason), 1)
		case time.Now().After(deadline):
			return cli.Exit(fmt.Sprintf("%s is still copying to %s: mason snapshot show %s", s.ID, region, s.ID), 1)
		}
		time.Sleep(transferPoll)
		id := s.ID
		if _, s, err = snapshotGet(r, id); lost(err) {
			return cli.Exit(fmt.Sprintf("Lost the master; the copy goes on: mason snapshot show %s", id), 1)
		} else if err != nil {
			return err
		}
	}
}

// snapshotDelete is mason snapshot delete.
func snapshotDelete(env Env, a *args) error {
	r, err := snapshotRemote(env, a)
	if err != nil {
		return err
	}
	var s testSnapshot
	if err := r.json("DELETE", snapshotPath(a.positional[0]), nil, &s); err != nil {
		return err
	}
	if a.flags["--no-wait"] {
		_, err := fmt.Fprintf(env.Stdout, "%s %s\n", s.ID, s.State)
		return err
	}
	deadline := time.Now().Add(machineDestroyWait)
	for s.State != "deleted" {
		if time.Now().After(deadline) {
			fmt.Fprintf(env.Stdout, "%s %s\n", s.ID, s.State)
			return cli.Exit("", 1)
		}
		time.Sleep(snapshotPoll)
		// By id: a deleting snapshot holds no name.
		if _, s, err = snapshotGet(r, s.ID); err != nil {
			return err
		}
	}
	_, err = fmt.Fprintf(env.Stdout, "%s deleted\n", s.ID)
	return err
}

// snapshotRequest is what machine snapshot posts (TestSnapshotRequest):
// only the fields given.
type snapshotRequest struct {
	Name     string `json:"name,omitempty"`
	TTLHours int    `json:"ttlHours,omitempty"`
	Mode     string `json:"mode,omitempty"`
}

// snapshotTTL reads --ttl: a Go duration (90m, 2h) or whole days (7d),
// rounded up to whole hours.
func snapshotTTL(v string) (int, error) {
	bad := usagef("--ttl is a duration such as 2h or 7d, not %s", v)
	if days, ok := strings.CutSuffix(v, "d"); ok {
		n, err := strconv.Atoi(days)
		if err != nil || n < 1 {
			return 0, bad
		}
		return n * 24, nil
	}
	d, err := time.ParseDuration(v)
	if err != nil || d <= 0 {
		return 0, bad
	}
	return int((d + time.Hour - 1) / time.Hour), nil
}

// machineSnapshot is mason machine snapshot: it takes a snapshot and, unless
// --no-wait, follows it; a stop snapshot also follows the machine back.
func machineSnapshot(env Env, a *args) error {
	if a.flags["--live"] && a.flags["--stop"] {
		return usagef("--live and --stop cannot both be given: %s", machineLine)
	}
	v, err := a.singles("--name", "--ttl")
	if err != nil {
		return err
	}
	body := snapshotRequest{Name: v[0]}
	if v[1] != "" {
		if body.TTLHours, err = snapshotTTL(v[1]); err != nil {
			return err
		}
	}
	switch {
	case a.flags["--stop"]:
		body.Mode = "stop"
	case a.flags["--live"]:
		body.Mode = "live"
	}
	r, err := machineRemote(env, a)
	if err != nil {
		return err
	}
	id := a.positional[0]
	var answer raw
	if err := r.json("POST", machinePath(id, "/snapshots"), body, &answer); err != nil {
		return err
	}
	var s testSnapshot
	if err := json.Unmarshal(answer, &s); err != nil {
		return fmt.Errorf("the snapshot answer is not the JSON expected: %w", err)
	}
	jsonOut := a.flags["--json"]
	if a.flags["--no-wait"] {
		if jsonOut {
			return printCompact(env.Stdout, answer)
		}
		_, err := fmt.Fprintln(env.Stdout, s.ID)
		return err
	}
	out := &progress{w: env.Stdout}
	if jsonOut {
		out.w = env.Stderr
	}
	sid := s.ID
	out.line(sid)
	out.line(s.State)
	printed := s.State
	for s.State == "creating" {
		time.Sleep(snapshotPoll)
		answer, s, err = snapshotGet(r, sid)
		if lost(err) {
			return cli.Exit(fmt.Sprintf("Lost the master; the snapshot goes on: mason snapshot show %s", sid), 1)
		}
		if err != nil {
			return err
		}
		if s.State != printed && s.State != "failed" {
			out.line(s.State)
			printed = s.State
		}
	}
	if jsonOut {
		defer func() { _ = printCompact(env.Stdout, answer) }()
	}
	if s.Mode != "stop" {
		if s.State != "available" {
			out.line(s.ended())
			return cli.Exit("", 1)
		}
		return nil
	}
	return snapshotResume(env, r, out, id, s)
}

// snapshotResume follows a stop snapshot's machine until it is out of
// snapshotting, then judges by the snapshot's state and prior state.
func snapshotResume(env Env, r *remote, out *progress, id string, s testSnapshot) error {
	var m testMachine
	for {
		_, got, err := machineGet(env, r, id)
		if lost(err) {
			return cli.Exit(fmt.Sprintf("Lost the master; the machine is resuming: mason machine show %s", id), 1)
		}
		if err != nil {
			return err
		}
		if m = got; m.State != "snapshotting" {
			break
		}
		time.Sleep(snapshotPoll)
	}
	out.line("machine " + m.State)
	unreachable := m.State == "init-failed" && s.PriorState == "ready"
	switch {
	case s.State != "available":
		msg := "Snapshot failed: " + s.Reason
		if unreachable {
			msg += "\nThe machine did not come back: " + m.Reason
		}
		return cli.Exit(msg, 1)
	case unreachable:
		return cli.Exit("The machine did not come back: "+m.Reason, 1)
	case m.State == s.PriorState:
		return nil
	}
	return cli.Exit(fmt.Sprintf("Test machine %s is %s", id, m.State), 1)
}

// machineRestore is mason machine restore: it restores a machine in place
// from a snapshot of itself and, unless --no-wait, waits until the machine
// is out of restoring and the restore has ended, then judges by the
// restore's state alone: the server writes done only once the machine
// answered SSH and is back in its prior state.
func machineRestore(env Env, a *args) error {
	r, err := machineRemote(env, a)
	if err != nil {
		return err
	}
	id, s := a.positional[0], a.positional[1]
	var answer raw
	if err := machineCall(env, r, "POST", machinePath(id, "/restore"), map[string]string{"snapshot": s}, &answer); err != nil {
		return err
	}
	var m testMachine
	if err := json.Unmarshal(answer, &m); err != nil {
		return fmt.Errorf("the restore answer is not the JSON expected: %w", err)
	}
	if m.Restore == nil {
		return errors.New("the restore answer is not the JSON expected: it has no restore")
	}
	jsonOut := a.flags["--json"]
	out := &progress{w: env.Stdout}
	if jsonOut {
		out.w = env.Stderr
	}
	rid := m.Restore.ID
	first := fmt.Sprintf("restoring: restore %d from %s", rid, m.Restore.Snapshot)
	if a.flags["--no-wait"] {
		if jsonOut {
			return printCompact(env.Stdout, answer)
		}
		out.line(first)
		return nil
	}
	out.line(first)
	for m.State == "restoring" || m.Restore.State == "running" {
		time.Sleep(snapshotPoll)
		answer, m, err = machineGet(env, r, id)
		if lost(err) {
			return cli.Exit(fmt.Sprintf("Lost the master; the restore goes on: mason machine show %s", id), 1)
		}
		if err != nil {
			return err
		}
		if m.Restore == nil || m.Restore.ID != rid {
			return cli.Exit(fmt.Sprintf("Another restore replaced this one: mason machine show %s", id), 1)
		}
	}
	if jsonOut {
		defer func() { _ = printCompact(env.Stdout, answer) }()
	}
	out.line("machine " + m.State)
	if m.Restore.State != "done" {
		return cli.Exit("Restore failed: "+m.Restore.Reason, 1)
	}
	return nil
}
