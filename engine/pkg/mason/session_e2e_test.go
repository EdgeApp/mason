package mason

// session_e2e_test.go: mason session under a real agent process, which the
// test kills.

import (
	"bufio"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/holder"
	"github.com/devicelab-dev/maestro-runner/pkg/tlspin"
)

// agentEnv makes this test binary an agent: it runs each line of its stdin
// through a new shell, as an agent's harness does, and answers each with
// one line of JSON.
const agentEnv = "MASON_TEST_AGENT"

type agentAnswer struct {
	Stdout, Stderr string
	Code           int
}

func runAgent(in io.Reader, out io.Writer) {
	lines := bufio.NewScanner(in)
	for lines.Scan() {
		var stdout, stderr strings.Builder
		cmd := exec.Command("sh", "-c", lines.Text())
		cmd.Stdout, cmd.Stderr = &stdout, &stderr
		_ = cmd.Run()
		_ = json.NewEncoder(out).Encode(agentAnswer{stdout.String(), stderr.String(), cmd.ProcessState.ExitCode()})
	}
}

type agent struct {
	t   *testing.T
	e   *binE2E
	cmd *exec.Cmd
	in  io.Writer
	out *json.Decoder
}

func startAgent(t *testing.T, e *binE2E, env ...string) *agent {
	t.Helper()
	cmd := exec.Command(os.Args[0])
	cmd.Env = append(append(slices.Clone(e.env), env...), agentEnv+"=1")
	cmd.Stderr = os.Stderr
	in, err := cmd.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	out, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	a := &agent{t: t, e: e, cmd: cmd, in: in, out: json.NewDecoder(out)}
	t.Cleanup(a.kill)
	return a
}

func (a *agent) kill() {
	_ = a.cmd.Process.Kill()
	_ = a.cmd.Wait()
}

func (a *agent) mason(args string) agentAnswer {
	a.t.Helper()
	fmt.Fprintf(a.in, "'%s' %s; exit $?\n", a.e.bin, args)
	var r agentAnswer
	if err := a.out.Decode(&r); err != nil {
		a.t.Fatalf("mason %s: %v", args, err)
	}
	a.t.Logf("agent %d $ mason %s\n%s%s(exit %d)", a.cmd.Process.Pid, args, r.Stdout, r.Stderr, r.Code)
	if r.Code != 0 {
		a.t.Fatalf("mason %s: exit %d", args, r.Code)
	}
	return r
}

// holderRequest is one request the master stand-in read.
type holderRequest struct {
	what, holder string
	at           time.Time
}

func TestE2E_MasonSession(t *testing.T) {
	e := newBinE2E(t)
	var mu sync.Mutex
	var requests []holderRequest
	hs := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		requests = append(requests, holderRequest{r.Method + " " + r.URL.Path, r.Header.Get(holder.Header), time.Now()})
		mu.Unlock()
		t.Logf("master < %s %s  %s: %q", r.Method, r.URL.Path, holder.Header, r.Header.Get(holder.Header))
		w.Header().Set("Content-Type", "application/json")
		if r.Header.Get("Authorization") != "Bearer agents-key" {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		rest, ok := strings.CutPrefix(r.URL.Path, "/api/v2/holders/")
		if !ok {
			fmt.Fprint(w, `{"machines":[]}`)
			return
		}
		id, _, _ := strings.Cut(rest, "/")
		now := time.Now().UnixMilli()
		fmt.Fprintf(w, `{"holder":{"id":%q,"sub":"key:7","startedAt":%d,"lastSeenAt":%d,"intervalSec":60,"missedLimit":2},"ended":{"leases":[],"machines":[],"ending":[],"unreached":[]}}`, id, now, now)
	}))
	defer hs.Close()
	seen := func(what string) (out []holderRequest) {
		mu.Lock()
		defer mu.Unlock()
		for _, r := range requests {
			if r.what == what {
				out = append(out, r)
			}
		}
		return out
	}
	env := []string{"MASON_URL=" + hs.URL, "MASON_PIN=" + tlspin.Of(hs.Certificate().RawSubjectPublicKeyInfo), "MASON_API_KEY=agents-key"}
	type started struct {
		Holder      string
		PID, Beater int
	}
	onFile := func(s started) *holder.File {
		dirs, _ := filepath.Glob(filepath.Join(e.dir, "home", ".mason", "holders", "*"))
		if len(dirs) != 1 {
			t.Errorf("one computer's files are in %v", dirs)
			return nil
		}
		f, err := holder.Read(dirs[0], s.PID, hs.URL, holder.KeyFingerprint("agents-key"))
		if err != nil {
			t.Error(err)
		}
		return f
	}
	start := func(a *agent) (s started) {
		t.Helper()
		if err := json.Unmarshal([]byte(a.mason("session start --json").Stdout), &s); err != nil || s.PID != a.cmd.Process.Pid || s.Beater == 0 {
			t.Fatalf("started %+v under agent %d: %v", s, a.cmd.Process.Pid, err)
		}
		if f := onFile(s); f == nil || f.ID != s.Holder {
			t.Errorf("on file: %+v", f)
		}
		if beats := seen("POST /api/v2/holders/" + s.Holder + "/heartbeat"); len(beats) != 1 {
			t.Errorf("%d heartbeats", len(beats))
		}
		return s
	}
	within := func(limit time.Duration, what string, done func() bool) {
		t.Helper()
		for from := time.Now(); !done(); time.Sleep(50 * time.Millisecond) {
			if time.Since(from) > limit {
				t.Fatalf("not within %v: %s", limit, what)
			}
		}
	}

	a := startAgent(t, e, env...)
	b := startAgent(t, e, env...)
	s, sb := start(a), start(b)
	if s.Holder == sb.Holder {
		t.Fatalf("two agents share session %s", s.Holder)
	}
	a.mason("machine list --json")
	b.mason("machine list --json")
	if lists := seen("GET /api/v2/test-machines"); len(lists) != 2 || lists[0].holder != s.Holder || lists[1].holder != sb.Holder {
		t.Errorf("machine list went under %+v, want %s and %s", lists, s.Holder, sb.Holder)
	}
	var st struct {
		Holder, From  string
		PID, Beater   int
		BeaterRunning bool
	}
	if err := json.Unmarshal([]byte(a.mason("session status --json").Stdout), &st); err != nil || st.Holder != s.Holder || st.From != "file" || st.PID != s.PID || st.Beater != s.Beater || !st.BeaterRunning {
		t.Errorf("status %+v: %v", st, err)
	}

	beater := holder.StartedAt(s.Beater)
	a.kill()
	killed := time.Now()
	t.Logf("$ kill -9 %d", s.PID)
	ends := func(id string) []holderRequest { return seen("DELETE /api/v2/holders/" + id) }
	within(10*time.Second, "the killed agent's session ends", func() bool { return len(ends(s.Holder)) != 0 })
	t.Logf("the session ended %.1f s after the kill", ends(s.Holder)[0].at.Sub(killed).Seconds())
	within(10*time.Second, "its beater exits and its file goes", func() bool {
		return !holder.Alive(s.Beater, beater) && onFile(s) == nil
	})
	if n := len(ends(sb.Holder)); n != 0 {
		t.Fatalf("the other agent's session ended %d times", n)
	}

	beater = holder.StartedAt(sb.Beater)
	b.mason("session end")
	if len(ends(sb.Holder)) != 1 || onFile(sb) != nil {
		t.Errorf("session end: %d ends", len(ends(sb.Holder)))
	}
	within(10*time.Second, "the ended session's beater exits", func() bool { return !holder.Alive(sb.Beater, beater) })
	if n := len(ends(sb.Holder)); n != 1 {
		t.Errorf("%d ends of one session", n)
	}
}

// An agent starts a session at each of three masters, and with a second key
// at one of them, by the files alone: MASON_HOLDER is never set. Each command
// then goes under the session of the master and the key it runs with.
func TestE2E_MasonSessionPerMasterAndKey(t *testing.T) {
	e := newBinE2E(t)
	var mu sync.Mutex
	// under is the session each machine listing went under, by master and key.
	under := map[string]string{}
	var ended []string
	var args []string
	for i := range 3 {
		hs := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			mu.Lock()
			defer mu.Unlock()
			key := strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer ")
			rest, ok := strings.CutPrefix(r.URL.Path, "/api/v2/holders/")
			if !ok {
				under[fmt.Sprintf("%d %s", i, key)] = r.Header.Get(holder.Header)
				fmt.Fprint(w, `{"machines":[]}`)
				return
			}
			if got := r.Header.Get(holder.Header); got != "" {
				t.Errorf("%s %s went under %s", r.Method, r.URL.Path, got)
			}
			id, _, _ := strings.Cut(rest, "/")
			if r.Method == http.MethodDelete {
				ended = append(ended, id)
			}
			fmt.Fprintf(w, `{"holder":{"id":%q,"sub":"key:7","startedAt":1,"lastSeenAt":1,"intervalSec":60,"missedLimit":2},"ended":{"leases":[],"machines":[],"ending":[],"unreached":[]}}`, id)
		}))
		defer hs.Close()
		args = append(args, fmt.Sprintf(" --url %s --pin %s", hs.URL, tlspin.Of(hs.Certificate().RawSubjectPublicKeyInfo)))
	}
	second := filepath.Join(t.TempDir(), "second.key")
	if err := os.WriteFile(second, []byte("second-key\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	a := startAgent(t, e, "MASON_API_KEY=agents-key")
	ids := map[string]string{}
	at := []struct{ who, args string }{{"0 agents-key", args[0]}, {"1 agents-key", args[1]}, {"2 agents-key", args[2]}, {"2 second-key", args[2] + " --key-file " + second}}
	for _, m := range at {
		var s struct{ Holder string }
		if err := json.Unmarshal([]byte(a.mason("session start --json"+m.args).Stdout), &s); err != nil || s.Holder == "" || slices.Contains(ended, s.Holder) {
			t.Fatalf("%s: %+v %v", m.who, s, err)
		}
		for who, id := range ids {
			if id == s.Holder {
				t.Fatalf("%s and %s share session %s", who, m.who, id)
			}
		}
		ids[m.who] = s.Holder
	}
	for _, m := range at {
		a.mason("machine list --json" + m.args)
		mu.Lock()
		if under[m.who] != ids[m.who] {
			t.Errorf("%s: machine list went under %q, want %s", m.who, under[m.who], ids[m.who])
		}
		mu.Unlock()
	}
	a.mason("session end" + at[3].args)
	mu.Lock()
	if !slices.Equal(ended, []string{ids["2 second-key"]}) {
		t.Errorf("ended %v, want the second key's alone of %v", ended, ids)
	}
	mu.Unlock()
	// The other sessions end while their masters still listen: a later test's
	// server may get the same port, and would be asked instead.
	a.kill()
	left := len(ids)
	for end := time.Now().Add(10 * time.Second); left != 0 && time.Now().Before(end); time.Sleep(20 * time.Millisecond) {
		mu.Lock()
		left = len(ids) - len(ended)
		mu.Unlock()
	}
	if left != 0 {
		t.Errorf("%d sessions outlived the agent", left)
	}
}
