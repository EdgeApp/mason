package cmds

import (
	"encoding/json"
	"net/http"
	"os"
	"strings"
	"testing"
	"time"
)

// recordedSnapshots is snapshot.api.json: the snapshot routes' answers,
// written by hand and checked against the routes by snapshotsApi.test.ts.
type recordedSnapshots struct {
	Take           exchange `json:"take"`
	TakeStop       exchange `json:"takeStop"`
	Creating       exchange `json:"creating"`
	Available      exchange `json:"available"`
	Failed         exchange `json:"failed"`
	CreatingStop   exchange `json:"creatingStop"`
	AvailableStop  exchange `json:"availableStop"`
	ShowByName     exchange `json:"showByName"`
	List           exchange `json:"list"`
	ListMachine    exchange `json:"listMachine"`
	ListDeleted    exchange `json:"listDeleted"`
	Delete         exchange `json:"delete"`
	Deleting       exchange `json:"deleting"`
	Deleted        exchange `json:"deleted"`
	Taken          exchange `json:"taken"`
	NoSnapshots    exchange `json:"noSnapshots"`
	Busy           exchange `json:"busy"`
	Missing        exchange `json:"missing"`
	Transfer       exchange `json:"transfer"`
	Transferring   exchange `json:"transferring"`
	Transferred    exchange `json:"transferred"`
	TransferFailed exchange `json:"transferFailed"`
}

func loadSnapshots(t *testing.T) recordedSnapshots {
	t.Helper()
	var r recordedSnapshots
	data, err := os.ReadFile("testdata/snapshot.api.json")
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(data, &r); err != nil {
		t.Fatal(err)
	}
	return r
}

// fastSnapshots shortens the polls.
func fastSnapshots(t *testing.T) {
	t.Helper()
	fastMachines(t)
	poll, transfer, wait := snapshotPoll, transferPoll, transferWait
	t.Cleanup(func() { snapshotPoll, transferPoll, transferWait = poll, transfer, wait })
	snapshotPoll = time.Millisecond
	transferPoll = time.Millisecond
}

// with is an exchange with its answer's fields replaced.
func with(t *testing.T, e exchange, fields map[string]any) exchange {
	t.Helper()
	var answer map[string]any
	if err := json.Unmarshal(e.Answer, &answer); err != nil {
		t.Fatal(err)
	}
	for k, v := range fields {
		if v == nil {
			delete(answer, k)
		} else {
			answer[k] = v
		}
	}
	data, err := json.Marshal(answer)
	if err != nil {
		t.Fatal(err)
	}
	e.Answer = data
	return e
}

// lostAfter is a stand-in that answers the exchanges for n requests, then
// drops every connection, as a master that went away.
func lostAfter(t *testing.T, n int, exchanges ...exchange) *machinesAPI {
	t.Helper()
	m := newMachinesAPI(t, exchanges...)
	inner := m.Config.Handler
	count := 0
	m.Config.Handler = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		m.mu.Lock()
		count++
		drop := count > n
		m.mu.Unlock()
		if drop {
			conn, _, err := w.(http.Hijacker).Hijack()
			if err == nil {
				_ = conn.Close()
			}
			return
		}
		inner.ServeHTTP(w, r)
	})
	return m
}

func TestMachineSnapshotLive(t *testing.T) {
	fastSnapshots(t)
	rec := loadSnapshots(t)
	m := newMachinesAPI(t, rec.Take, rec.Creating, rec.Creating, rec.Available)
	out, _, err := runMachine(machineEnv(t), append([]string{"machine", "snapshot", "tm-abcdefghij", "--name", "e1-live", "--ttl", "2d"}, m.args()...)...)
	if err != nil || out != "ts-abcdefghij\ncreating\navailable\n" {
		t.Errorf("live = %q, %v", out, err)
	}
	if len(m.bodies) != 1 || m.bodies[0] != `{"name":"e1-live","ttlHours":48}` {
		t.Errorf("body = %v", m.bodies)
	}
	// --live exits at available without reading the machine.
	for _, seen := range m.seen() {
		if strings.HasPrefix(seen, "GET /api/v2/test-machines/") {
			t.Errorf("a live snapshot read the machine: %v", m.seen())
		}
	}
	// A failed snapshot exits 1 with its reason.
	failed := with(t, rec.Failed, map[string]any{"id": "ts-abcdefghij"})
	failed.Path = rec.Creating.Path
	m = newMachinesAPI(t, rec.Take, failed)
	out, _, err = runMachine(machineEnv(t), append([]string{"machine", "snapshot", "tm-abcdefghij", "--live"}, m.args()...)...)
	if exitCode(err) != 1 || out != "ts-abcdefghij\ncreating\nfailed: DigitalOcean action 2701 failed\n" {
		t.Errorf("failed = %q, %v", out, err)
	}
	if m.bodies[0] != `{"mode":"live"}` {
		t.Errorf("--live body = %v", m.bodies)
	}
	// --ttl 90m is two hours; --no-wait prints the id alone; --json the answer.
	m = newMachinesAPI(t, rec.Take)
	out, _, err = runMachine(machineEnv(t), append([]string{"machine", "snapshot", "tm-abcdefghij", "--ttl", "90m", "--no-wait"}, m.args()...)...)
	if err != nil || out != "ts-abcdefghij\n" || m.bodies[0] != `{"ttlHours":2}` {
		t.Errorf("--no-wait = %q %v %v", out, m.bodies, err)
	}
	m = newMachinesAPI(t, rec.Take)
	out, _, err = runMachine(machineEnv(t), append([]string{"machine", "snapshot", "tm-abcdefghij", "--no-wait", "--json"}, m.args()...)...)
	if err != nil || out != compact(t, rec.Take.Answer) {
		t.Errorf("--no-wait --json = %q, %v", out, err)
	}
	m = newMachinesAPI(t, rec.Take, rec.Available)
	out, errOut, err := runMachine(machineEnv(t), append([]string{"machine", "snapshot", "tm-abcdefghij", "--json"}, m.args()...)...)
	if err != nil || out != compact(t, rec.Available.Answer) || errOut != "ts-abcdefghij\ncreating\navailable\n" {
		t.Errorf("--json = %q %q, %v", out, errOut, err)
	}
}

func TestMachineSnapshotRefusals(t *testing.T) {
	fastSnapshots(t)
	rec := loadSnapshots(t)
	m := newMachinesAPI(t, rec.Take)
	for _, argv := range [][]string{
		{"machine", "snapshot", "tm-abcdefghij", "--live", "--stop"},
		{"machine", "snapshot", "tm-abcdefghij", "--ttl", "2w"},
		{"machine", "snapshot", "tm-abcdefghij", "--ttl", "0d"},
		{"machine", "snapshot", "tm-abcdefghij", "--ttl", "-1h"},
		{"machine", "snapshot", "tm-abcdefghij", "--name", "a", "--name", "b"},
		{"machine", "snapshot"},
		{"machine", "snapshot", "tm-abcdefghij", "--all"},
	} {
		if _, _, err := runMachine(machineEnv(t), append(argv, m.args()...)...); exitCode(err) != 2 {
			t.Errorf("%v: exit %d (%v)", argv, exitCode(err), err)
		}
	}
	_, _, err := runMachine(machineEnv(t), append([]string{"machine", "snapshot", "tm-abcdefghij", "--ttl", "2w"}, m.args()...)...)
	if err == nil || err.Error() != "--ttl is a duration such as 2h or 7d, not 2w" {
		t.Errorf("--ttl 2w: %v", err)
	}
	if len(m.seen()) != 0 {
		t.Errorf("a usage error asked the master: %v", m.seen())
	}
	_, _, err = runMachine([]string{"HOME=" + t.TempDir()}, "machine", "snapshot", "tm-abcdefghij", "--data", t.TempDir())
	if exitCode(err) != 2 || !strings.Contains(err.Error(), "needs an HTTPS target") {
		t.Errorf("--data: %v", err)
	}
	for _, e := range []exchange{rec.Taken, rec.NoSnapshots, rec.Busy} {
		m = newMachinesAPI(t, e)
		id := strings.Split(e.Path, "/")[4]
		_, _, err := runMachine(machineEnv(t), append([]string{"machine", "snapshot", id, "--name", "e1-live"}, m.args()...)...)
		var answer struct{ Error string }
		_ = json.Unmarshal(e.Answer, &answer)
		if exitCode(err) != 1 || err.Error() != "HTTP 409: "+answer.Error {
			t.Errorf("%s: %v", answer.Error, err)
		}
	}
	notJSON := exchange{Method: "POST", Path: rec.Take.Path, Status: 202, Answer: json.RawMessage(`[]`)}
	m = newMachinesAPI(t, notJSON)
	if _, _, err := runMachine(machineEnv(t), append([]string{"machine", "snapshot", "tm-abcdefghij"}, m.args()...)...); err == nil ||
		!strings.Contains(err.Error(), "not the JSON expected") {
		t.Errorf("not JSON: %v", err)
	}
}

func TestMachineSnapshotLostMaster(t *testing.T) {
	fastSnapshots(t)
	rec := loadSnapshots(t)
	m := lostAfter(t, 2, rec.Take, rec.Creating)
	out, _, err := runMachine(machineEnv(t), append([]string{"machine", "snapshot", "tm-abcdefghij"}, m.args()...)...)
	if exitCode(err) != 1 || err.Error() != "Lost the master; the snapshot goes on: mason snapshot show ts-abcdefghij" ||
		out != "ts-abcdefghij\ncreating\n" {
		t.Errorf("lost = %q, %v", out, err)
	}
	// A refusal while waiting is not a lost master.
	m = newMachinesAPI(t, rec.Take)
	if _, _, err := runMachine(machineEnv(t), append([]string{"machine", "snapshot", "tm-abcdefghij"}, m.args()...)...); exitCode(err) != 1 ||
		!strings.Contains(err.Error(), "HTTP 404") {
		t.Errorf("a 404 while waiting: %v", err)
	}
}

func TestMachineSnapshotStop(t *testing.T) {
	fastSnapshots(t)
	rec := loadSnapshots(t)
	machines := loadMachines(t)
	state := func(s string, reason any) exchange {
		return with(t, machines.Show, map[string]any{"state": s, "reason": reason})
	}
	run := func(exchanges ...exchange) (string, error, *machinesAPI) {
		m := newMachinesAPI(t, exchanges...)
		out, _, err := runMachine(machineEnv(t), append([]string{"machine", "snapshot", "tm-abcdefghij", "--stop", "--name", "e1-stop"}, m.args()...)...)
		return out, err, m
	}
	// It keeps polling the machine until it is out of snapshotting.
	out, err, m := run(rec.TakeStop, rec.CreatingStop, rec.AvailableStop,
		state("snapshotting", nil), state("snapshotting", nil), state("ready", nil))
	if err != nil || out != "ts-bcdefghijk\ncreating\navailable\nmachine ready\n" {
		t.Errorf("stop = %q, %v", out, err)
	}
	if m.bodies[0] != `{"name":"e1-stop","mode":"stop"}` {
		t.Errorf("body = %v", m.bodies)
	}
	// The machine did not come back from ready.
	out, err, _ = run(rec.TakeStop, rec.AvailableStop,
		state("init-failed", "The stop snapshot ts-bcdefghijk left the machine unreachable"))
	if exitCode(err) != 1 || err.Error() != "The machine did not come back: The stop snapshot ts-bcdefghijk left the machine unreachable" ||
		out != "ts-bcdefghijk\ncreating\navailable\nmachine init-failed\n" {
		t.Errorf("unreachable = %q, %v", out, err)
	}
	// Back in init-failed from init-failed: its old reason is not judged.
	fromFailed := with(t, rec.AvailableStop, map[string]any{"priorState": "init-failed"})
	out, err, _ = run(rec.TakeStop, fromFailed, state("init-failed", "the init script exited 3"))
	if err != nil || out != "ts-bcdefghijk\ncreating\navailable\nmachine init-failed\n" {
		t.Errorf("init-failed back = %q, %v", out, err)
	}
	// A failed snapshot waits for the machine the same way.
	failed := with(t, rec.AvailableStop, map[string]any{"state": "failed", "reason": "DigitalOcean action 2702 failed"})
	out, err, _ = run(rec.TakeStop, failed, state("snapshotting", nil), state("ready", nil))
	if exitCode(err) != 1 || err.Error() != "Snapshot failed: DigitalOcean action 2702 failed" ||
		out != "ts-bcdefghijk\ncreating\nmachine ready\n" {
		t.Errorf("failed = %q, %v", out, err)
	}
	// Failed, and the machine did not come back either.
	_, err, _ = run(rec.TakeStop, failed, state("init-failed", "gone quiet"))
	if exitCode(err) != 1 || err.Error() != "Snapshot failed: DigitalOcean action 2702 failed\nThe machine did not come back: gone quiet" {
		t.Errorf("failed and unreachable = %v", err)
	}
	// Destroyed meanwhile.
	_, err, _ = run(rec.TakeStop, rec.AvailableStop, state("destroyed", "ttl"))
	if exitCode(err) != 1 || err.Error() != "Test machine tm-abcdefghij is destroyed" {
		t.Errorf("destroyed = %v", err)
	}
	// The master lost during the machine wait.
	lostM := lostAfter(t, 3, rec.TakeStop, rec.AvailableStop, state("snapshotting", nil))
	_, _, err = runMachine(machineEnv(t), append([]string{"machine", "snapshot", "tm-abcdefghij", "--stop"}, lostM.args()...)...)
	if exitCode(err) != 1 || err.Error() != "Lost the master; the machine is resuming: mason machine show tm-abcdefghij" {
		t.Errorf("lost = %v", err)
	}
	// A refusal during the machine wait ends it.
	m = newMachinesAPI(t, rec.TakeStop, rec.AvailableStop)
	if _, _, err := runMachine(machineEnv(t), append([]string{"machine", "snapshot", "tm-abcdefghij", "--stop"}, m.args()...)...); exitCode(err) != 1 ||
		!strings.Contains(err.Error(), "HTTP 404") {
		t.Errorf("machine 404: %v", err)
	}
	// --json: progress on stderr, the snapshot on stdout.
	m = newMachinesAPI(t, rec.TakeStop, rec.AvailableStop, state("ready", nil))
	out, errOut, err := runMachine(machineEnv(t), append([]string{"machine", "snapshot", "tm-abcdefghij", "--stop", "--json"}, m.args()...)...)
	if err != nil || out != compact(t, rec.AvailableStop.Answer) || errOut != "ts-bcdefghijk\ncreating\navailable\nmachine ready\n" {
		t.Errorf("--json = %q %q, %v", out, errOut, err)
	}
}

func TestSnapshotList(t *testing.T) {
	rec := loadSnapshots(t)
	m := newMachinesAPI(t, rec.List, rec.ListMachine, rec.ListDeleted)
	out, _, err := runMachine(machineEnv(t), append([]string{"snapshot", "list"}, m.args()...)...)
	lines := strings.Split(strings.TrimSuffix(out, "\n"), "\n")
	if err != nil || len(lines) != 4 {
		t.Fatalf("list = %q, %v", out, err)
	}
	for _, want := range []string{"ID", "NAME", "MACHINE", "PLATFORM", "REGION", "GB", "STATE", "EXPIRES", "CREATOR"} {
		if !strings.Contains(lines[0], want) {
			t.Errorf("header %q lacks %s", lines[0], want)
		}
	}
	if f := strings.Fields(lines[2]); len(f) != 10 || f[0] != "ts-abcdefghij" || f[1] != "e1-live" || f[2] != "tm-abcdefghij" ||
		f[3] != "ubuntu" || f[4] != "24.04" || f[5] != "nyc3" || f[6] != "2.31" || f[7] != "available" ||
		f[8] != "2026-12-02T09:10:00Z" || f[9] != "key:k1" {
		t.Errorf("row = %q", f)
	}
	if f := strings.Fields(lines[3]); f[6] != "-" || f[7] != "failed" {
		t.Errorf("failed row = %q", f)
	}
	out, _, err = runMachine(machineEnv(t), append([]string{"snapshot", "list", "--machine", "tm-abcdefghij", "--json"}, m.args()...)...)
	if err != nil || out != compact(t, rec.ListMachine.Answer) {
		t.Errorf("--machine --json = %q, %v", out, err)
	}
	if _, _, err = runMachine(machineEnv(t), append([]string{"snapshot", "list", "--deleted"}, m.args()...)...); err != nil {
		t.Errorf("--deleted: %v", err)
	}
	if seen := m.seen(); seen[len(seen)-1] != "GET /api/v2/snapshots?deleted=1" {
		t.Errorf("--deleted asked %v", seen)
	}
	empty := exchange{Method: "GET", Path: "/api/v2/snapshots", Status: 200, Answer: json.RawMessage(`[]`)}
	m = newMachinesAPI(t, empty)
	if out, _, err = runMachine(machineEnv(t), append([]string{"snapshot", "list"}, m.args()...)...); err != nil || out != "No snapshots\n" {
		t.Errorf("empty = %q, %v", out, err)
	}
	for _, argv := range [][]string{{"snapshot", "list", "--all"}, {"snapshot", "list", "extra"}, {"snapshot"}, {"snapshot", "copy"},
		{"snapshot", "show"}, {"snapshot", "delete"}, {"snapshot", "list", "--machine", "a", "--machine", "b"}} {
		if _, _, err := runMachine(machineEnv(t), append(argv, m.args()...)...); exitCode(err) != 2 {
			t.Errorf("%v: exit %d (%v)", argv, exitCode(err), err)
		}
	}
	_, _, err = runMachine([]string{"HOME=" + t.TempDir()}, "snapshot", "list", "--data", t.TempDir())
	if exitCode(err) != 2 || !strings.Contains(err.Error(), "needs an HTTPS target") {
		t.Errorf("--data: %v", err)
	}
	notJSON := exchange{Method: "GET", Path: "/api/v2/snapshots", Status: 200, Answer: json.RawMessage(`{}`)}
	m = newMachinesAPI(t, notJSON)
	if _, _, err := runMachine(machineEnv(t), append([]string{"snapshot", "list"}, m.args()...)...); err == nil ||
		!strings.Contains(err.Error(), "not the JSON expected") {
		t.Errorf("not JSON: %v", err)
	}
}

func TestSnapshotShowAndDelete(t *testing.T) {
	fastSnapshots(t)
	rec := loadSnapshots(t)
	m := newMachinesAPI(t, rec.ShowByName, rec.AvailableStop, rec.Missing, rec.Failed, rec.Deleted)
	out, _, err := runMachine(machineEnv(t), append([]string{"snapshot", "show", "e1-live"}, m.args()...)...)
	for _, want := range []string{"id:           ts-abcdefghij", "name:         e1-live", "regions:      nyc3", "snapshot:     2.31 GB",
		"minimum disk: 80 GB", "state:        available", "creator:      key:k1", "ttl:          48 hours", "completed:    2026-11-30T09:13:00Z"} {
		if err != nil || !strings.Contains(out, want+"\n") {
			t.Errorf("show lacks %q: %q, %v", want, out, err)
		}
	}
	out, _, err = runMachine(machineEnv(t), append([]string{"snapshot", "show", "ts-bcdefghijk"}, m.args()...)...)
	if err != nil || !strings.Contains(out, "prior state:  ready\n") || !strings.Contains(out, "mode:         stop\n") {
		t.Errorf("show stop = %q, %v", out, err)
	}
	// A name only a failed row carries is no snapshot; its id reads it.
	if _, _, err := runMachine(machineEnv(t), append([]string{"snapshot", "show", "e1-failed"}, m.args()...)...); exitCode(err) != 1 ||
		err.Error() != "HTTP 404: No snapshot e1-failed" {
		t.Errorf("failed by name: %v", err)
	}
	out, _, err = runMachine(machineEnv(t), append([]string{"snapshot", "show", "ts-cdefghijkl"}, m.args()...)...)
	if err != nil || !strings.Contains(out, "state:    failed\nreason:   DigitalOcean action 2701 failed\n") {
		t.Errorf("failed by id = %q, %v", out, err)
	}
	out, _, err = runMachine(machineEnv(t), append([]string{"snapshot", "show", "ts-abcdefghij", "--json"}, m.args()...)...)
	if err != nil || out != compact(t, rec.Deleted.Answer) {
		t.Errorf("--json = %q, %v", out, err)
	}
	m = newMachinesAPI(t, rec.Deleted)
	out, _, err = runMachine(machineEnv(t), append([]string{"snapshot", "show", "ts-abcdefghij"}, m.args()...)...)
	if err != nil || !strings.Contains(out, "deleted via:  request\n") || !strings.Contains(out, "deleted:      ") {
		t.Errorf("deleted = %q, %v", out, err)
	}
	// delete waits for deleted, by id; --no-wait does not.
	m = newMachinesAPI(t, rec.Delete, rec.Deleting, rec.Deleted)
	out, _, err = runMachine(machineEnv(t), append([]string{"snapshot", "delete", "e1-live"}, m.args()...)...)
	if err != nil || out != "ts-abcdefghij deleted\n" {
		t.Errorf("delete = %q, %v", out, err)
	}
	m = newMachinesAPI(t, rec.Delete)
	out, _, err = runMachine(machineEnv(t), append([]string{"snapshot", "delete", "e1-live", "--no-wait"}, m.args()...)...)
	if err != nil || out != "ts-abcdefghij deleting\n" || len(m.seen()) != 1 {
		t.Errorf("--no-wait = %q, %v %v", out, err, m.seen())
	}
	// One left deleting past the wait exits 1.
	wait := machineDestroyWait
	t.Cleanup(func() { machineDestroyWait = wait })
	machineDestroyWait = 5 * time.Millisecond
	m = newMachinesAPI(t, rec.Delete, rec.Deleting)
	out, _, err = runMachine(machineEnv(t), append([]string{"snapshot", "delete", "e1-live"}, m.args()...)...)
	if exitCode(err) != 1 || out != "ts-abcdefghij deleting\n" {
		t.Errorf("stuck = %q, %v", out, err)
	}
	m = newMachinesAPI(t, rec.Delete)
	if _, _, err := runMachine(machineEnv(t), append([]string{"snapshot", "delete", "e1-live"}, m.args()...)...); exitCode(err) != 1 {
		t.Errorf("404 while deleting: %v", err)
	}
	missing := rec.Missing
	missing.Method = "DELETE"
	m = newMachinesAPI(t, missing)
	if _, _, err := runMachine(machineEnv(t), append([]string{"snapshot", "delete", "e1-failed"}, m.args()...)...); exitCode(err) != 1 ||
		err.Error() != "HTTP 404: No snapshot e1-failed" {
		t.Errorf("delete by a failed name: %v", err)
	}
	notJSON := exchange{Method: "GET", Path: rec.ShowByName.Path, Status: 200, Answer: json.RawMessage(`[]`)}
	m = newMachinesAPI(t, notJSON)
	if _, _, err := runMachine(machineEnv(t), append([]string{"snapshot", "show", "e1-live"}, m.args()...)...); err == nil ||
		!strings.Contains(err.Error(), "not the JSON expected") {
		t.Errorf("not JSON: %v", err)
	}
	for _, argv := range [][]string{{"snapshot", "show", "x", "--data", t.TempDir()}, {"snapshot", "delete", "x", "--data", t.TempDir()}} {
		if _, _, err := runMachine([]string{"HOME=" + t.TempDir()}, argv...); exitCode(err) != 2 {
			t.Errorf("%v: %v", argv, err)
		}
	}
}

func TestSnapshotTransfer(t *testing.T) {
	fastSnapshots(t)
	rec := loadSnapshots(t)
	// It posts the region, then reads the snapshot by id until the copy is done.
	m := newMachinesAPI(t, rec.Transfer, rec.Transferring, rec.Transferring, rec.Transferred)
	out, _, err := runMachine(machineEnv(t), append([]string{"snapshot", "transfer", "ts-abcdefghij", "sfo3"}, m.args()...)...)
	if err != nil || out != "ts-abcdefghij copying to sfo3\nts-abcdefghij in sfo3\n" {
		t.Errorf("transfer = %q, %v", out, err)
	}
	if len(m.bodies) != 1 || m.bodies[0] != `{"region":"sfo3"}` {
		t.Errorf("body = %v", m.bodies)
	}
	if seen := m.seen(); len(seen) < 2 || seen[0] != "POST /api/v2/snapshots/ts-abcdefghij/regions" || seen[1] != "GET /api/v2/snapshots/ts-abcdefghij" {
		t.Errorf("seen = %v", seen)
	}
	// --no-wait stops after the first line.
	m = newMachinesAPI(t, rec.Transfer)
	out, _, err = runMachine(machineEnv(t), append([]string{"snapshot", "transfer", "ts-abcdefghij", "sfo3", "--no-wait"}, m.args()...)...)
	if err != nil || out != "ts-abcdefghij copying to sfo3\n" || len(m.seen()) != 1 {
		t.Errorf("--no-wait = %q, %v %v", out, err, m.seen())
	}
	// A failed copy exits 1 with its reason.
	m = newMachinesAPI(t, rec.Transfer, rec.TransferFailed)
	out, _, err = runMachine(machineEnv(t), append([]string{"snapshot", "transfer", "ts-abcdefghij", "sfo3"}, m.args()...)...)
	if exitCode(err) != 1 || out != "ts-abcdefghij copying to sfo3\n" || err.Error() != "Copy to sfo3 failed: DigitalOcean action 2704 failed" {
		t.Errorf("failed = %q, %v", out, err)
	}
	// Still copying past the wait exits 1 naming the snapshot.
	transferWait = 5 * time.Millisecond
	m = newMachinesAPI(t, rec.Transfer, rec.Transferring)
	if _, _, err := runMachine(machineEnv(t), append([]string{"snapshot", "transfer", "ts-abcdefghij", "sfo3"}, m.args()...)...); exitCode(err) != 1 ||
		err.Error() != "ts-abcdefghij is still copying to sfo3: mason snapshot show ts-abcdefghij" {
		t.Errorf("stuck: %v", err)
	}
	transferWait = 6 * time.Hour
	// The master lost while it waits.
	m = lostAfter(t, 1, rec.Transfer, rec.Transferring)
	if _, _, err := runMachine(machineEnv(t), append([]string{"snapshot", "transfer", "ts-abcdefghij", "sfo3"}, m.args()...)...); exitCode(err) != 1 ||
		err.Error() != "Lost the master; the copy goes on: mason snapshot show ts-abcdefghij" {
		t.Errorf("lost: %v", err)
	}
	// An answer with no copy to the region, and the master's refusal.
	m = newMachinesAPI(t, with(t, rec.Transfer, map[string]any{"transfers": nil}))
	if _, _, err := runMachine(machineEnv(t), append([]string{"snapshot", "transfer", "ts-abcdefghij", "sfo3"}, m.args()...)...); err == nil ||
		err.Error() != "the snapshot answer has no copy to sfo3" {
		t.Errorf("no copy: %v", err)
	}
	refused := exchange{Method: "POST", Path: rec.Transfer.Path, Status: 409, Answer: json.RawMessage(`{"error":"Snapshot ts-abcdefghij is being copied to sfo3"}`)}
	m = newMachinesAPI(t, refused)
	if _, _, err := runMachine(machineEnv(t), append([]string{"snapshot", "transfer", "ts-abcdefghij", "sfo3"}, m.args()...)...); exitCode(err) != 1 ||
		err.Error() != "HTTP 409: Snapshot ts-abcdefghij is being copied to sfo3" {
		t.Errorf("refused: %v", err)
	}
	// Show lists each copy.
	m = newMachinesAPI(t, rec.TransferFailed)
	out, _, err = runMachine(machineEnv(t), append([]string{"snapshot", "show", "ts-abcdefghij"}, m.args()...)...)
	if err != nil || !strings.Contains(out, "copy:         sfo3 failed 2026-11-30T09:30:00Z: DigitalOcean action 2704 failed\n") {
		t.Errorf("show = %q, %v", out, err)
	}
	for _, argv := range [][]string{{"snapshot", "transfer", "e1-live"}, {"snapshot", "transfer", "ts-abcdefghij", "sfo3", "nyc3"}, {"snapshot", "transfer", "x", "sfo3", "--data", t.TempDir()}} {
		if _, _, err := runMachine([]string{"HOME=" + t.TempDir()}, argv...); exitCode(err) != 2 {
			t.Errorf("%v: %v", argv, err)
		}
	}
}

func TestSnapshotHelp(t *testing.T) {
	sentence := "<s> is a snapshot id (ts-…), or the name of a snapshot being taken or\n   available; use the id for a failed or deleting one."
	out, _, err := runMachine([]string{"HOME=" + t.TempDir()}, "snapshot", "--help")
	for _, want := range []string{"mason snapshot list [--machine <id>] [--deleted] [--json]", "mason snapshot show <s> [--json]",
		"mason snapshot delete <s> [--no-wait]", "mason snapshot transfer <s> <region> [--no-wait]", sentence} {
		if err != nil || !strings.Contains(out, want) {
			t.Errorf("snapshot help lacks %q: %q, %v", want, out, err)
		}
	}
	out, _, err = runMachine([]string{"HOME=" + t.TempDir()}, "machine", "--help")
	if err != nil || !strings.Contains(out, sentence) || !strings.Contains(out, "mason machine snapshot <id> [--name <name>]") {
		t.Errorf("machine help = %q, %v", out, err)
	}
}

func TestMachineRestore(t *testing.T) {
	fastSnapshots(t)
	machines := loadMachines(t)
	restore := func(fields map[string]any) map[string]any {
		out := map[string]any{"id": 1, "snapshot": "ts-abcdefghij", "state": "done", "startedAt": 1796030400000, "endedAt": 1796030520000}
		for k, v := range fields {
			if v == nil {
				delete(out, k)
			} else {
				out[k] = v
			}
		}
		return out
	}
	shown := func(state string, reason any, r map[string]any) exchange {
		return with(t, machines.ShowRestored, map[string]any{"state": state, "reason": reason, "restore": r})
	}
	running := restore(map[string]any{"state": "running", "endedAt": nil})
	run := func(exchanges ...exchange) (string, error, *machinesAPI) {
		m := newMachinesAPI(t, exchanges...)
		out, _, err := runMachine(machineEnv(t), append([]string{"machine", "restore", "tm-abcdefghij", "e2-one"}, m.args()...)...)
		return out, err, m
	}
	first := "restoring: restore 1 from ts-abcdefghij\n"
	// It waits until the machine is out of restoring and the restore is done.
	out, err, m := run(machines.Restore, shown("restoring", nil, running), shown("restoring", nil, running), machines.ShowRestored)
	if err != nil || out != first+"machine ready\n" {
		t.Errorf("restore = %q, %v", out, err)
	}
	if len(m.bodies) != 1 || m.bodies[0] != `{"snapshot":"e2-one"}` {
		t.Errorf("body = %v", m.bodies)
	}
	// The machine out of restoring with the restore still running: it keeps polling.
	out, err, m = run(machines.Restore, shown("ready", nil, running), machines.ShowRestored)
	if err != nil || out != first+"machine ready\n" || len(m.seen()) != 3 {
		t.Errorf("still running = %q, %v %v", out, err, m.seen())
	}
	// A done restore of an init-failed machine exits 0 and does not judge its old reason.
	out, err, _ = run(machines.Restore, shown("init-failed", "the init script exited 3", restore(nil)))
	if err != nil || out != first+"machine init-failed\n" {
		t.Errorf("init-failed done = %q, %v", out, err)
	}
	// A failed restore exits 1 with its reason, whatever the machine's state.
	failed := restore(map[string]any{"state": "failed", "reason": "DigitalOcean action 2703 failed"})
	out, err, _ = run(machines.Restore, shown("ready", nil, failed))
	if exitCode(err) != 1 || err.Error() != "Restore failed: DigitalOcean action 2703 failed" || out != first+"machine ready\n" {
		t.Errorf("failed = %q, %v", out, err)
	}
	unreachable := "Restore from ts-abcdefghij left the machine unreachable"
	out, err, _ = run(machines.Restore, shown("init-failed", unreachable, restore(map[string]any{"state": "failed", "reason": unreachable})))
	if exitCode(err) != 1 || err.Error() != "Restore failed: "+unreachable || out != first+"machine init-failed\n" {
		t.Errorf("unreachable = %q, %v", out, err)
	}
	// Another restore after this one.
	_, err, _ = run(machines.Restore, shown("ready", nil, restore(map[string]any{"id": 2})))
	if exitCode(err) != 1 || err.Error() != "Another restore replaced this one: mason machine show tm-abcdefghij" {
		t.Errorf("replaced = %v", err)
	}
	_, err, _ = run(machines.Restore, shown("ready", nil, nil))
	if exitCode(err) != 1 || !strings.Contains(err.Error(), "Another restore replaced this one") {
		t.Errorf("no restore = %v", err)
	}
	// --no-wait prints the restore alone; --json the answer.
	m = newMachinesAPI(t, machines.Restore)
	out, _, err = runMachine(machineEnv(t), append([]string{"machine", "restore", "tm-abcdefghij", "e2-one", "--no-wait"}, m.args()...)...)
	if err != nil || out != first || len(m.seen()) != 1 {
		t.Errorf("--no-wait = %q, %v %v", out, err, m.seen())
	}
	m = newMachinesAPI(t, machines.Restore)
	out, _, err = runMachine(machineEnv(t), append([]string{"machine", "restore", "tm-abcdefghij", "e2-one", "--no-wait", "--json"}, m.args()...)...)
	if err != nil || out != compact(t, machines.Restore.Answer) {
		t.Errorf("--no-wait --json = %q, %v", out, err)
	}
	m = newMachinesAPI(t, machines.Restore, machines.ShowRestored)
	out, errOut, err := runMachine(machineEnv(t), append([]string{"machine", "restore", "tm-abcdefghij", "e2-one", "--json"}, m.args()...)...)
	if err != nil || out != compact(t, machines.ShowRestored.Answer) || errOut != first+"machine ready\n" {
		t.Errorf("--json = %q %q, %v", out, errOut, err)
	}
	// The master lost while it waits.
	lostM := lostAfter(t, 1, machines.Restore)
	_, _, err = runMachine(machineEnv(t), append([]string{"machine", "restore", "tm-abcdefghij", "e2-one"}, lostM.args()...)...)
	if exitCode(err) != 1 || err.Error() != "Lost the master; the restore goes on: mason machine show tm-abcdefghij" {
		t.Errorf("lost = %v", err)
	}
	// A refusal, and one while it waits.
	other := exchange{Method: "POST", Path: machines.Restore.Path, Status: 422,
		Answer: json.RawMessage(`{"error":"Snapshot ts-abcdefghij is of test machine tm-bcdefghijk, not tm-abcdefghij"}`)}
	m = newMachinesAPI(t, other)
	if _, _, err := runMachine(machineEnv(t), append([]string{"machine", "restore", "tm-abcdefghij", "e2-one"}, m.args()...)...); exitCode(err) != 1 ||
		err.Error() != "HTTP 422: Snapshot ts-abcdefghij is of test machine tm-bcdefghijk, not tm-abcdefghij" {
		t.Errorf("422: %v", err)
	}
	m = newMachinesAPI(t, machines.Restore)
	if _, _, err := runMachine(machineEnv(t), append([]string{"machine", "restore", "tm-abcdefghij", "e2-one"}, m.args()...)...); exitCode(err) != 1 ||
		!strings.Contains(err.Error(), "HTTP 404") {
		t.Errorf("404 while waiting: %v", err)
	}
	for _, answer := range []string{`[]`, `{"id":"tm-abcdefghij","state":"restoring"}`} {
		m = newMachinesAPI(t, exchange{Method: "POST", Path: machines.Restore.Path, Status: 202, Answer: json.RawMessage(answer)})
		if _, _, err := runMachine(machineEnv(t), append([]string{"machine", "restore", "tm-abcdefghij", "e2-one"}, m.args()...)...); err == nil ||
			!strings.Contains(err.Error(), "not the JSON expected") {
			t.Errorf("%s: %v", answer, err)
		}
	}
	for _, argv := range [][]string{{"machine", "restore", "tm-abcdefghij"}, {"machine", "restore", "a", "b", "c"}, {"machine", "restore", "a", "b", "--stop"}} {
		if _, _, err := runMachine(machineEnv(t), append(argv, m.args()...)...); exitCode(err) != 2 {
			t.Errorf("%v: %v", argv, err)
		}
	}
	if _, _, err := runMachine([]string{"HOME=" + t.TempDir()}, "machine", "restore", "a", "b", "--data", t.TempDir()); exitCode(err) != 2 {
		t.Errorf("--data: %v", err)
	}
	// show prints the restore line, with the reason when it failed.
	m = newMachinesAPI(t, machines.ShowRestored)
	out, _, err = runMachine(machineEnv(t), append([]string{"machine", "show", "tm-abcdefghij"}, m.args()...)...)
	if err != nil || !strings.HasSuffix(out, "restore:      ts-abcdefghij done\n") {
		t.Errorf("show = %q, %v", out, err)
	}
	m = newMachinesAPI(t, shown("ready", nil, failed))
	out, _, err = runMachine(machineEnv(t), append([]string{"machine", "show", "tm-abcdefghij"}, m.args()...)...)
	if err != nil || !strings.Contains(out, "restore:      ts-abcdefghij failed: DigitalOcean action 2703 failed\n") {
		t.Errorf("show failed = %q, %v", out, err)
	}
	m = newMachinesAPI(t, machines.Show)
	if out, _, err = runMachine(machineEnv(t), append([]string{"machine", "show", "tm-abcdefghij"}, m.args()...)...); err != nil || strings.Contains(out, "restore:") {
		t.Errorf("show never restored = %q, %v", out, err)
	}
}
