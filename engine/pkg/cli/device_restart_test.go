package cli

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/cli/common"
	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
)

// restartNode answers POST …/restart as begun, and GET …/restart with the
// phone's answers in turn, the last one on and on.
type restartNode struct {
	*testNode
	mu      sync.Mutex
	answers map[string][]string
	asked   map[string]int
	posts   []string // each POST's body
	leases  []string // the lease of each request
	at      []time.Time
}

// "drop" ends the connection unanswered.
var restartAnswers = map[string][]string{
	"works": {`{"running":true,"seen":["sent"]}`, `{"running":true,"seen":["sent","left"]}`,
		`{"running":false,"outcome":"ok","seen":["sent","left","returned","prepared"]}`},
	"fails":   {`{"running":false,"outcome":"failed","seen":["sent"],"reason":"it took the command and did not restart"}`},
	"locked":  {`{"running":false,"outcome":"unsure","seen":["sent","left","returned"],"reason":"waits for its first unlock","needsHand":{"reason":"passcode","message":"enter the passcode on the phone","since":"2026-12-06T10:01:30Z"}}`},
	"no-team": {`{"running":false,"outcome":"ok","seen":["sent","left","returned"],"reason":"its preparation was skipped: no Apple team for test devices"}`},
	"silent":  {"drop", "drop", "drop", "drop", "drop", "drop", "drop", `{"running":false,"outcome":"ok","seen":["sent","left","returned","prepared","new"]}`},
	"dead":    {"drop"},
	"endless": {`{"running":true,"seen":["sent"]}`},
	"unknown": {"gone"},
}

func newRestartNode(t *testing.T) *restartNode {
	t.Helper()
	brandEnv(t)
	t.Setenv("MASON_DAEMON_HOME", t.TempDir())
	prevEvery, prevMax, prevSilence := restartPollEvery, restartWaitMax, restartSilenceMax
	restartPollEvery = 20 * time.Millisecond
	t.Cleanup(func() { restartPollEvery, restartWaitMax, restartSilenceMax = prevEvery, prevMax, prevSilence })
	n := &restartNode{answers: restartAnswers, asked: map[string]int{}}
	n.testNode = frontDoor(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		n.mu.Lock()
		defer n.mu.Unlock()
		id, ok := strings.CutSuffix(strings.TrimPrefix(r.URL.Path, "/v1/devices/"), "/restart")
		if !ok {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		n.leases = append(n.leases, r.Header.Get(daemon.HeaderLease))
		n.at = append(n.at, time.Now())
		w.Header().Set("Content-Type", "application/json")
		if r.Method == http.MethodPost {
			var req daemon.RestartRequest
			_ = json.NewDecoder(r.Body).Decode(&req)
			n.posts = append(n.posts, fmt.Sprintf("%s %v", id, req.AllowPasscode))
			if id == "pin" && !req.AllowPasscode {
				w.WriteHeader(http.StatusBadRequest)
				fmt.Fprint(w, `{"ok":false,"error":{"code":"USAGE","message":"device pin has a passcode","details":{"passcode":"set"}}}`)
				return
			}
			fmt.Fprintf(w, `{"ok":true,"device":{"id":%q,"state":"restarting","prep":{"state":"preparing","step":"restart"}},"restart":{"reattach":true}}`, id)
			return
		}
		answers := n.answers[id]
		answer := answers[min(n.asked[id], len(answers)-1)]
		n.asked[id]++
		switch answer {
		case "drop":
			panic(http.ErrAbortHandler)
		case "gone":
			w.WriteHeader(http.StatusNotFound)
			fmt.Fprint(w, `{"ok":false,"error":{"code":"DEVICE_NOT_FOUND","message":"no restart of it is on record"}}`)
		default:
			fmt.Fprintf(w, `{"ok":true,"restart":%s}`, answer)
		}
	}))
	return n
}

func (n *restartNode) restart(t *testing.T, args ...string) (stdout, stderr string, code int) {
	t.Helper()
	return runApp(t, NewApp(hookBrand(n.testNode)), append([]string{"device", "restart", "--target", "t"}, args...)...)
}

func TestDeviceRestart_Ends(t *testing.T) {
	steps := "sent: it took the restart command\nleft: it is restarting\nreturned: it is back\n"
	for id, want := range map[string]struct {
		out, err string
		code     int
	}{
		"works":   {steps + "prepared\nworks is ready again\n", "", 0},
		"no-team": {steps + "no-team is back; its preparation was skipped: no Apple team for test devices\n", "", 0},
		"silent":  {steps + "prepared\nnew\nsilent is ready again\n", "", 0},
		"fails":   {"sent: it took the restart command\n", "the restart of fails failed: it took the command and did not restart", 1},
		"locked":  {steps, "the restart of locked ended unsure: waits for its first unlock; enter the passcode on the phone", 1},
		"unknown": {"", "no restart of it is on record", 4},
	} {
		t.Run(id, func(t *testing.T) {
			n := newRestartNode(t)
			out, errOut, code := n.restart(t, id)
			if code != want.code || out != "Restarting "+id+"\n"+want.out || !strings.Contains(errOut, want.err) {
				t.Errorf("exit %d, %q %q", code, out, errOut)
			}
			if len(n.posts) != 1 {
				t.Errorf("%d POSTs", len(n.posts))
			}
		})
	}
}

func TestDeviceRestart_JSON(t *testing.T) {
	for id, outcome := range map[string]string{"works": "ok", "locked": "unsure"} {
		n := newRestartNode(t)
		out, _, code := n.restart(t, id, "--json")
		var r daemon.RestartResult
		if err := json.Unmarshal([]byte(out), &r); err != nil || r.Restart.Outcome != outcome || r.OK != (code == 0) || r.ExitCode != code || (r.Error == nil) != r.OK {
			t.Errorf("%s: exit %d, %v, %+v", id, code, err, r)
		}
	}
	n := newRestartNode(t)
	out, _, code := n.restart(t, "works", "--json", "--no-wait")
	if code != 0 || !strings.Contains(out, `"state": "restarting"`) || !strings.Contains(out, `"reattach": true`) || len(n.leases) != 1 {
		t.Errorf("--no-wait: exit %d, %s", code, out)
	}
}

func TestDeviceRestart_NoWaitAndRefusals(t *testing.T) {
	n := newRestartNode(t)
	if out, _, code := n.restart(t, "works", "--no-wait"); code != 0 || out != "Restarting works\n" || len(n.leases) != 1 {
		t.Errorf("--no-wait: exit %d, %q, %d requests", code, out, len(n.leases))
	}
	if out, errOut, code := n.restart(t, "pin"); code != 2 || out != "" || !strings.Contains(errOut, "device pin has a passcode") {
		t.Errorf("with a passcode: exit %d, %q %q", code, out, errOut)
	}
	if _, _, code := n.restart(t, "pin", "--allow-passcode", "--no-wait"); code != 0 || n.posts[len(n.posts)-1] != "pin true" {
		t.Errorf("--allow-passcode: exit %d, %q", code, n.posts)
	}
	if _, errOut, code := n.restart(t); code != 2 || !strings.Contains(errOut, "usage: mason devices restart <device-id>") {
		t.Errorf("no id: exit %d, %q", code, errOut)
	}
	if out := appHelp(t, hookBrand(n.testNode), "device", "restart"); !strings.Contains(out, "mason devices restart <id> --allow-passcode") {
		t.Errorf("help:\n%s", out)
	}
	if _, _, code := runApp(t, NewApp(masonBrand), "device", "restart", "x"); code != daemon.CodeDaemonUnavailable.ExitCode() {
		t.Errorf("with no daemon: exit %d", code)
	}
}

// Every wait ends: the engine out of reach, and a restart that never ends.
func TestDeviceRestart_Bounds(t *testing.T) {
	n := newRestartNode(t)
	restartSilenceMax = 50 * time.Millisecond
	if _, _, code := n.restart(t, "dead"); code != daemon.CodeDaemonUnavailable.ExitCode() {
		t.Errorf("out of reach: exit %d", code)
	}
	restartWaitMax = 50 * time.Millisecond
	if _, errOut, code := n.restart(t, "endless"); code != 1 || !strings.Contains(errOut, "the restart of endless has not ended within 50ms") {
		t.Errorf("endless: exit %d, %q", code, errOut)
	}
	restartPollEvery, restartWaitMax = time.Hour, time.Hour
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	_, err := followRestart(ctx, nil, "x", nil)
	if de, ok := err.(*daemon.Error); !ok || de.Code != daemon.CodeInterrupted || !strings.Contains(de.Message, "the restart of x goes on") {
		t.Errorf("interrupted: %v", err)
	}
}

// The requests of a wait are one POST, then GETs restartPollEvery apart.
func TestDeviceRestart_Polls(t *testing.T) {
	if restartPollEvery != 2*time.Second || restartWaitMax != 13*time.Minute {
		t.Errorf("asks every %v for %v", restartPollEvery, restartWaitMax)
	}
	n := newRestartNode(t)
	restartPollEvery = 200 * time.Millisecond
	n.restart(t, "works")
	if len(n.posts) != 1 || len(n.at) != 4 || len(n.seen) != 4 {
		t.Fatalf("%d POSTs of %d requests (%d in all), want one and three GETs", len(n.posts), len(n.at), len(n.seen))
	}
	for i := 1; i < len(n.at); i++ {
		if gap := n.at[i].Sub(n.at[i-1]); gap < restartPollEvery {
			t.Errorf("request %d came %v after the last", i, gap)
		}
	}
}

// mustTarget is hookBrand's target "t".
func mustTarget(t *testing.T, n *testNode) *common.Target {
	t.Helper()
	target, err := hookBrand(n).Remote.Resolve("t", "", "")
	if err != nil {
		t.Fatal(err)
	}
	return target
}

// The lease on file goes with the restart, by the phone's id with or without
// its hub; --lease goes before it.
func TestDeviceRestart_Lease(t *testing.T) {
	n := newRestartNode(t)
	NewApp(hookBrand(n.testNode)) // the brand's home has the leases
	c, err := connectTarget(&daemonOpts{Remote: mustTarget(t, n.testNode)})
	if err != nil {
		t.Fatal(err)
	}
	for device, id := range map[string]string{"works@one": "l1", "fails@one": "l2", "fails@two": "l3"} {
		recordLease(c.BaseURL(), daemon.Lease{ID: id, Device: device})
	}
	sent := func(args ...string) string {
		t.Helper()
		if _, _, code := n.restart(t, append(args, "--no-wait")...); code != 0 {
			t.Fatalf("%v: exit %d", args, code)
		}
		return n.leases[len(n.leases)-1]
	}
	for want, args := range map[string][]string{"l1": {"works@one"}, "l2": {"fails@one"}, "mine": {"works", "--lease", "mine"}} {
		if got := sent(args...); got != want {
			t.Errorf("%v sends lease %q, want %q", args, got, want)
		}
	}
	if got := sent("works"); got != "l1" {
		t.Errorf("by the bare id: lease %q", got)
	}
	if got := sent("fails"); got != "" {
		t.Errorf("an id of two phones sends lease %q", got)
	}
}

func TestPrepCell_Restart(t *testing.T) {
	hand := &daemon.NeedsHand{Reason: daemon.NeedsUnreachable, Message: "x"}
	for want, prep := range map[string]*daemon.DevicePrep{
		"preparing (restart)":   {State: daemon.PrepPreparing, Step: daemon.PrepStepRestart},
		"failed (needs a hand)": {State: daemon.PrepFailed, Step: daemon.PrepStepConnection, NeedsHand: hand},
		"failed":                {State: daemon.PrepFailed, Step: daemon.PrepStepConnection},
	} {
		if got := prepCell(daemon.DeviceInfo{Prep: prep}); got != want {
			t.Errorf("PREP %q, want %q", got, want)
		}
	}
}
