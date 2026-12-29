package cmds

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
	"github.com/devicelab-dev/maestro-runner/pkg/holder"
	"github.com/devicelab-dev/maestro-runner/pkg/mason/client"
)

// testKey is the fingerprint of the key run sends.
var testKey = holder.KeyFingerprint("k")

// sessionMaster is a master's holder routes: it keeps each session for the
// key that began it, and answers an ended one 410.
type sessionMaster struct {
	*httptest.Server
	pin  string
	home string

	mu       sync.Mutex
	requests []string
	labels   []string
	ended    map[string]bool
	// keys is each session's Authorization.
	keys map[string]string
	// refuse answers every request with this status.
	refuse int
	// answer is what DELETE answers as ended.
	answer string
	// hold runs before a beat is served.
	hold func(id string)
}

func newSessionMaster(t *testing.T) *sessionMaster {
	t.Helper()
	m := &sessionMaster{home: t.TempDir(), ended: map[string]bool{}, keys: map[string]string{}, answer: `{"leases":[],"machines":[],"ending":[],"unreached":[]}`}
	m.Server = httptest.NewTLSServer(http.HandlerFunc(m.serve))
	t.Cleanup(m.Close)
	m.pin = client.PinOf(m.Certificate().RawSubjectPublicKeyInfo)
	t.Setenv("HOME", m.home)
	t.Setenv(holder.Env, "")
	return m
}

func (m *sessionMaster) isEnded(id string) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.ended[id]
}

func (m *sessionMaster) serve(w http.ResponseWriter, r *http.Request) {
	id, beat := strings.CutSuffix(strings.TrimPrefix(r.URL.Path, "/api/v2/holders/"), "/heartbeat")
	if beat && m.hold != nil {
		m.hold(id)
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	what := map[bool]string{true: "BEAT", false: r.Method}[beat]
	m.requests = append(m.requests, what+" "+id)
	w.Header().Set("Content-Type", "application/json")
	if m.refuse != 0 {
		w.WriteHeader(m.refuse)
		fmt.Fprint(w, `{"error":"refused"}`)
		return
	}
	key := r.Header.Get("Authorization")
	if beat && m.keys[id] == "" {
		m.keys[id] = key
	}
	if of := m.keys[id]; of != "" && of != key {
		w.WriteHeader(http.StatusForbidden)
		fmt.Fprint(w, `{"error":"Holder session belongs to another caller"}`)
		return
	}
	if m.ended[id] && r.Method != http.MethodGet {
		w.WriteHeader(http.StatusGone)
		fmt.Fprint(w, `{"error":"Holder session has ended","code":"HOLDER_ENDED"}`)
		return
	}
	if beat {
		var body struct{ Label string }
		_ = json.NewDecoder(r.Body).Decode(&body)
		m.labels = append(m.labels, body.Label)
	}
	end := ""
	if r.Method == http.MethodDelete {
		m.ended[id] = true
	}
	if m.ended[id] {
		end = `,"endedAt":1700000060000,"endedVia":"end"`
	}
	fmt.Fprintf(w, `{"holder":{"id":%q,"sub":"key:7","startedAt":1700000000000,"lastSeenAt":1700000030000%s,"intervalSec":60,"missedLimit":2},"ended":%s}`, id, end, m.answer)
}

func (m *sessionMaster) seen() []string {
	m.mu.Lock()
	defer m.mu.Unlock()
	return slices.Clone(m.requests)
}

// run is mason session <args> against the master.
func (m *sessionMaster) run(args ...string) (string, string, error) {
	return m.runEnv(nil, args...)
}

func (m *sessionMaster) runEnv(env []string, args ...string) (string, string, error) {
	return runMachine(append([]string{"HOME=" + m.home, "MASON_API_KEY=k"}, env...), append([]string{"session", args[0], "--url", m.URL, "--pin", m.pin}, args[1:]...)...)
}

// startBeside is mason session start for a test that runs several at once,
// which are processes of their own in use: runs of the app in one process
// share the flags it is made of.
func (m *sessionMaster) startBeside(pid string) (string, error) {
	var out bytes.Buffer
	vars := map[string]string{"HOME": m.home, "MASON_API_KEY": "k"}
	env := Env{Getenv: func(k string) string { return vars[k] }, Home: m.home, Version: "1.2.2", Stdout: &out, Stderr: io.Discard}
	err := session(env, []string{"start", "--url", m.URL, "--pin", m.pin, "--pid", pid})
	return out.String(), err
}

// sleeper is a process to watch, or to stand in for a beater.
func sleeper(t *testing.T) int {
	t.Helper()
	cmd := exec.Command("sleep", "300")
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = cmd.Process.Kill(); _ = cmd.Wait() })
	return cmd.Process.Pid
}

// fakeBeater swaps the beater for a sleeper, and records what it was given.
func fakeBeater(t *testing.T) *[][]string {
	t.Helper()
	old := spawnBeater
	t.Cleanup(func() { spawnBeater = old })
	calls := &[][]string{}
	var mu sync.Mutex
	spawnBeater = func(args, environ []string) (int, error) {
		mu.Lock()
		defer mu.Unlock()
		*calls = append(*calls, args, environ)
		return sleeper(t), nil
	}
	return calls
}

type startedSession struct {
	OK     bool   `json:"ok"`
	Holder string `json:"holder"`
	PID    int    `json:"pid"`
	Beater int    `json:"beater"`
}

func startSession(t *testing.T, m *sessionMaster, args ...string) startedSession {
	t.Helper()
	out, errOut, err := m.run(append([]string{"start", "--json"}, args...)...)
	var s startedSession
	if err != nil || json.Unmarshal([]byte(out), &s) != nil || !s.OK || !daemon.ValidHolderID(s.Holder) {
		t.Fatalf("start: %v\n%s%s", err, out, errOut)
	}
	return s
}

func TestSessionStart(t *testing.T) {
	m := newSessionMaster(t)
	calls := fakeBeater(t)
	t.Setenv("MASON_TARGET", "elsewhere")
	watched := sleeper(t)
	pid := strconv.Itoa(watched)
	s := startSession(t, m, "--pid", pid, "--label", "agent 7")
	if got := m.seen(); !slices.Equal(got, []string{"BEAT " + s.Holder}) || !slices.Equal(m.labels, []string{"agent 7"}) {
		t.Errorf("requests %v, labels %v", got, m.labels)
	}
	f := savedHolder(holder.Dir(), watched, m.URL, testKey)
	if f == nil || f.ID != s.Holder || f.Started != holder.StartedAt(watched) || f.Beater != s.Beater || f.BeaterStarted != holder.StartedAt(s.Beater) || f.URL != m.URL {
		t.Fatalf("file %+v of %+v", f, s)
	}
	args, environ := (*calls)[0], (*calls)[1]
	if want := []string{"session", "beat", "--holder", s.Holder, "--pid", pid, "--started", f.Started, "--interval", "1m0s"}; !slices.Equal(args, want) {
		t.Errorf("beater: %v", args)
	}
	for _, kv := range []string{"MASON_URL=" + m.URL, "MASON_API_KEY=k", "MASON_PIN=" + m.pin, "HOME=" + m.home} {
		if !slices.Contains(environ, kv) {
			t.Errorf("the beater's environment lacks %s", kv)
		}
	}
	if slices.ContainsFunc(environ, func(kv string) bool {
		return strings.HasPrefix(kv, "MASON_TARGET=") || strings.HasPrefix(kv, holder.Env+"=")
	}) {
		t.Errorf("the beater's environment: %v", environ)
	}

	// Again under the same process: the same session and beater, said so
	// where MASON_HOLDER names another.
	other := holder.NewID()
	out, errOut, err := m.runEnv([]string{holder.Env + "=" + other}, "start", "--pid", pid)
	if err != nil || out != "export MASON_HOLDER="+s.Holder+"\n" || !strings.Contains(errOut, "watching sleep (pid "+pid+")") || !strings.Contains(errOut, "MASON_HOLDER is set to "+other) {
		t.Errorf("again: %v %q %q", err, out, errOut)
	}
	if len(*calls) != 2 {
		t.Errorf("%d beaters", len(*calls)/2)
	}
	// Its beater died: a new one takes the session on.
	p, _ := os.FindProcess(s.Beater)
	_ = p.Kill()
	_, _ = p.Wait()
	if again := startSession(t, m, "--pid", pid); again.Holder != s.Holder || again.Beater == s.Beater {
		t.Errorf("after its beater died: %+v", again)
	}
	// The master ended it: a new session.
	m.ended[s.Holder] = true
	if next := startSession(t, m, "--pid", pid); next.Holder == s.Holder || savedHolder(holder.Dir(), watched, m.URL, testKey).ID != next.Holder {
		t.Errorf("after it ended: %+v", next)
	}
	// Another master holds a session of its own for the process, and each
	// one's status and end act on that alone.
	m2 := &sessionMaster{home: m.home, ended: map[string]bool{}, keys: map[string]string{}, answer: m.answer}
	m2.Server = httptest.NewTLSServer(http.HandlerFunc(m2.serve))
	defer m2.Close()
	m2.pin = client.PinOf(m2.Certificate().RawSubjectPublicKeyInfo)
	was := savedHolder(holder.Dir(), watched, m.URL, testKey)
	s2 := startSession(t, m2, "--pid", pid)
	f2 := savedHolder(holder.Dir(), watched, m2.URL, testKey)
	if s2.Holder == was.ID || f2 == nil || f2.ID != s2.Holder || *savedHolder(holder.Dir(), watched, m.URL, testKey) != *was {
		t.Errorf("at another master: %+v on file as %+v", s2, f2)
	}
	if m.isEnded(was.ID) {
		t.Error("the first master's session was ended")
	}
}

// A session is its key's: a second key at the same master begins one of its
// own, and each key's status and end act on that alone.
func TestSessionPerKey(t *testing.T) {
	m := newSessionMaster(t)
	calls := fakeBeater(t)
	with := func(key string, args ...string) (string, error) {
		out, _, err := runMachine([]string{"HOME=" + m.home, "MASON_API_KEY=" + key}, append([]string{"session", args[0], "--url", m.URL, "--pin", m.pin}, args[1:]...)...)
		return out, err
	}
	first := startSession(t, m)
	out, err := with("k2", "start", "--json")
	var second startedSession
	if err != nil || json.Unmarshal([]byte(out), &second) != nil || second.Holder == first.Holder || second.PID != first.PID {
		t.Fatalf("the second key's start: %v %s", err, out)
	}
	if environ := (*calls)[3]; !slices.Contains(environ, "MASON_API_KEY=k2") {
		t.Errorf("its beater's environment: %v", environ)
	}
	key2 := holder.KeyFingerprint("k2")
	if f := savedHolder(holder.Dir(), second.PID, m.URL, key2); f == nil || f.ID != second.Holder || f.Beater != second.Beater {
		t.Errorf("its file: %+v", f)
	}
	if again := startSession(t, m); again.Holder != first.Holder {
		t.Errorf("the first key's start then: %+v", again)
	}
	for key, id := range map[string]string{"k": first.Holder, "k2": second.Holder} {
		if out, err := with(key, "status"); err != nil || !strings.Contains(out, id) {
			t.Errorf("%s: status %v %q", key, err, out)
		}
	}
	if _, err := with("k3", "end"); err == nil || !strings.Contains(err.Error(), "no holder session") {
		t.Errorf("a key with none: %v", err)
	}
	// MASON_HOLDER still names the first key's.
	t.Setenv(holder.Env, first.Holder)
	before := len(m.seen())
	for _, verb := range []string{"status", "end"} {
		if _, err := with("k2", verb); exitCode(err) != 2 || !strings.Contains(err.Error(), "belongs to another API key") {
			t.Errorf("%s of the first key's with the second: %v", verb, err)
		}
	}
	if len(m.seen()) != before {
		t.Errorf("sent: %v", m.seen()[before:])
	}
	t.Setenv(holder.Env, "")
	if _, err := with("k2", "end"); err != nil {
		t.Error(err)
	}
	if !m.isEnded(second.Holder) || m.isEnded(first.Holder) || savedHolder(holder.Dir(), second.PID, m.URL, key2) != nil || savedHolder(holder.Dir(), first.PID, m.URL, testKey) == nil {
		t.Errorf("after the second key's end: %v", m.seen())
	}
	for _, path := range []string{holder.Path("", first.PID, m.URL, "k2"), holder.Path("", first.PID, m.URL, key2)} {
		if strings.Contains(path, "k2") {
			t.Errorf("the key is in %s", path)
		}
	}
}

// Only a session's first start gives it the default label: a later one
// keeps what it has, unless it names another.
func TestSessionLabel(t *testing.T) {
	m := newSessionMaster(t)
	fakeBeater(t)
	pid := strconv.Itoa(sleeper(t))
	s := startSession(t, m, "--pid", pid, "--label", "nightly e2e")
	startSession(t, m, "--pid", pid)
	startSession(t, m, "--pid", pid, "--label", "weekly")
	if !slices.Equal(m.labels, []string{"nightly e2e", "", "weekly"}) {
		t.Errorf("labels %q", m.labels)
	}
	m.ended[s.Holder] = true
	startSession(t, m, "--pid", pid)
	if last := m.labels[len(m.labels)-1]; last != userAtHost() || last == "" {
		t.Errorf("a new session's label %q", last)
	}
}

// Started from a shell script, a session watches what is above it. stderr
// names the script and the --pid that watches it, with --json too, and says
// nothing of a plain shell, or of the script that --pid names.
func TestSessionStart_NamesTheScriptItSkipped(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("only Linux tells a script from its shell")
	}
	m := newSessionMaster(t)
	fakeBeater(t)
	script := filepath.Join(t.TempDir(), "agent.sh")
	if err := os.WriteFile(script, []byte("#!/bin/sh\necho up\nread line\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	for _, cmd := range []*exec.Cmd{exec.Command(script), exec.Command("sh", "-c", "echo up; read line")} {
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
		t.Cleanup(func() { _ = in.Close(); _ = cmd.Wait() })
		if _, err := out.Read(make([]byte, 3)); err != nil {
			t.Fatal(err)
		}
		pid := cmd.Process.Pid
		// The launcher's variable names the process that ran the command.
		env := []string{fmt.Sprintf("%s=%d:%d", launcherEnv, os.Getppid(), pid)}
		says := ""
		if cmd.Path == script {
			says = fmt.Sprintf("Skipped agent.sh (pid %d), a shell script: if it is the agent, --pid %d watches it\n", pid, pid)
		}
		for _, args := range [][]string{{"start"}, {"start", "--json"}} {
			_, errOut, err := m.runEnv(env, args...)
			if before, _, ok := strings.Cut(errOut, "Holder session "); err != nil || !ok || before != says || !strings.Contains(errOut, fmt.Sprintf("(pid %d)\n", os.Getpid())) {
				t.Errorf("%v from %v: %v %q, want %q", args, cmd.Args, err, errOut, says)
			}
		}
		if _, errOut, err := m.runEnv(env, "start", "--pid", strconv.Itoa(pid)); err != nil || strings.Contains(errOut, "Skipped") || !strings.Contains(errOut, fmt.Sprintf("(pid %d)", pid)) {
			t.Errorf("--pid of %v: %v %q", cmd.Args, err, errOut)
		}
	}
}

// With no --pid the process watched is the nearest above this command that
// is not a shell, and the file is found from here.
func TestSessionDefaultPIDStatusAndEnd(t *testing.T) {
	m := newSessionMaster(t)
	fakeBeater(t)
	want, _, _, err := holder.Agent(holder.Look, os.Getppid())
	if err != nil {
		t.Fatal(err)
	}
	for _, verb := range []string{"status", "end"} {
		if _, _, err := m.run(verb); err == nil || !strings.Contains(err.Error(), "no holder session") {
			t.Errorf("%s under none: %v", verb, err)
		}
	}
	s := startSession(t, m)
	if s.PID != want {
		t.Fatalf("watching %d, want %d", s.PID, want)
	}
	if m.labels[0] == "" || !strings.Contains(m.labels[0], "@") {
		t.Errorf("default label %q", m.labels[0])
	}
	out, _, err := m.run("status")
	if err != nil || !strings.Contains(out, "from "+holder.Path(holder.Dir(), s.PID, m.URL, testKey)) || !strings.Contains(out, fmt.Sprintf("Watching pid %d; beater running (pid %d)", s.PID, s.Beater)) || !strings.Contains(out, "Live; last beat 2023-11-14T22:13:50Z, one every 60s") {
		t.Errorf("status: %v %q", err, out)
	}
	t.Setenv(holder.Env, s.Holder)
	out, _, err = m.run("status", "--json")
	var st struct {
		Holder, From  string
		PID, Beater   int
		BeaterRunning bool
		Session       struct{ ID, Sub string }
	}
	if err != nil || json.Unmarshal([]byte(out), &st) != nil || st.Holder != s.Holder || st.From != "env" || st.PID != s.PID || !st.BeaterRunning || st.Session.Sub != "key:7" {
		t.Errorf("status --json from the environment: %v %s", err, out)
	}
	m.answer = `{"leases":["a","b"],"machines":["m"],"ending":["n1"],"unreached":["n2","n3"]}`
	out, _, err = m.run("end")
	if err != nil || !strings.Contains(out, "2 leases, 1 test machine\n") || !strings.Contains(out, "Still ending its leases: n1") || !strings.Contains(out, "7 days: n2, n3") {
		t.Errorf("end: %v %q", err, out)
	}
	if f := savedHolder(holder.Dir(), s.PID, m.URL, testKey); f != nil {
		t.Errorf("the file stayed: %+v", f)
	}
	// Named by the environment alone, and ended.
	if out, _, err = m.run("status"); err != nil || !strings.Contains(out, "from MASON_HOLDER") || !strings.Contains(out, "Ended 2023-11-14T22:14:20Z (end): start a new one") || strings.Contains(out, "Watching") {
		t.Errorf("status of an ended one: %v %q", err, out)
	}
	if out, _, err = m.run("end"); err != nil || !strings.Contains(out, "had already ended") {
		t.Errorf("end again: %v %q", err, out)
	}
	if out, _, err = m.run("end", "--json"); err != nil || !strings.Contains(out, `"already": true`) {
		t.Errorf("end --json: %v %q", err, out)
	}
}

func TestSessionRefusals(t *testing.T) {
	m := newSessionMaster(t)
	fakeBeater(t)
	for _, args := range [][]string{{"start", "x"}, {"pause"}, {"status", "--pid", "5"}, {"start", "--holder", "h"}, {"start", "--pid", "one"}, {"start", "--pid", "0"}, {"start", "--pid", "99999999"},
		{"start", "--nope"}, {"start", "--pid", "5", "--pid", "6"}, {"beat"}, {"beat", "--holder", holder.NewID(), "--holder", "x"}} {
		if _, _, err := m.run(args...); exitCode(err) != 2 {
			t.Errorf("%v: %v", args, err)
		}
	}
	if _, _, err := runMachine([]string{"HOME=" + m.home}, "session", "status", "--data", m.home); exitCode(err) != 2 || !strings.Contains(err.Error(), "needs an HTTPS target") {
		t.Errorf("a control socket: %v", err)
	}
	if _, _, err := runMachine([]string{"HOME=" + m.home}, "session", "status", "--url", m.URL); err == nil || !strings.Contains(err.Error(), "API key") {
		t.Errorf("no key: %v", err)
	}
	if out, _, err := m.run("start", "--help"); err != nil || !strings.Contains(out, "mason session start") || strings.Contains(out, "session beat") {
		t.Errorf("help: %v %q", err, out)
	}
	if len(m.seen()) != 0 {
		t.Errorf("requests: %v", m.seen())
	}
	// The master refuses the first beat: nothing is left behind.
	pid := sleeper(t)
	m.refuse = 403
	if _, _, err := m.run("start", "--pid", strconv.Itoa(pid)); err == nil || !strings.Contains(err.Error(), "HTTP 403") || savedHolder(holder.Dir(), pid, m.URL, testKey) != nil {
		t.Errorf("refused: %v", err)
	}
	// The beater does not start: the session is ended.
	m.refuse = 0
	spawnBeater = func([]string, []string) (int, error) { return 0, errors.New("no forks left") }
	_, _, err := m.run("start", "--pid", strconv.Itoa(pid))
	if err == nil || !strings.Contains(err.Error(), "no forks left") || savedHolder(holder.Dir(), pid, m.URL, testKey) != nil || !strings.HasPrefix(m.seen()[len(m.seen())-1], "DELETE ") {
		t.Errorf("no beater: %v %v", err, m.seen())
	}
	// A session whose master fails is neither shown nor ended.
	id := holder.NewID()
	t.Setenv(holder.Env, id)
	m.refuse = 500
	for _, verb := range []string{"status", "end"} {
		if _, _, err := m.run(verb); err == nil || !strings.Contains(err.Error(), "HTTP 500") {
			t.Errorf("%s: %v", verb, err)
		}
	}
	t.Setenv(holder.Env, "bad")
	for _, verb := range []string{"status", "end"} {
		if _, _, err := m.run(verb); err == nil || !strings.Contains(err.Error(), holder.Env) {
			t.Errorf("%s with a malformed id: %v", verb, err)
		}
	}
	// A session on file that another master holds.
	t.Setenv(holder.Env, "")
	agent, p, _, err := holder.Agent(holder.Look, os.Getppid())
	if err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(holder.Dir(), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := holder.Save(holder.Dir(), holder.File{ID: id, PID: agent, Started: p.Started, URL: "https://other", Key: testKey}); err != nil {
		t.Fatal(err)
	}
	for _, verb := range []string{"status", "end"} {
		if _, _, err := m.run(verb); exitCode(err) != 2 || !strings.Contains(err.Error(), "held by https://other") {
			t.Errorf("%s at another master: %v", verb, err)
		}
	}
	// No home, and a home that takes no directory.
	t.Setenv("HOME", holder.Path(holder.Dir(), agent, "https://other", testKey))
	if _, _, err := m.run("start", "--pid", strconv.Itoa(pid)); err == nil {
		t.Error("started in a home that is a file")
	}
	t.Setenv("HOME", "")
	if _, _, err := m.run("start"); err == nil || !strings.Contains(err.Error(), "home directory") {
		t.Errorf("no home: %v", err)
	}
}

// A start with a live session whose beater died, and that cannot start
// another, leaves the session as it was: the agent still uses it.
func TestSessionStart_KeepsASessionItDidNotMake(t *testing.T) {
	m := newSessionMaster(t)
	fakeBeater(t)
	pid := sleeper(t)
	s := startSession(t, m, "--pid", strconv.Itoa(pid))
	p, _ := os.FindProcess(s.Beater)
	_ = p.Kill()
	_, _ = p.Wait()
	spawnBeater = func([]string, []string) (int, error) { return 0, errors.New("no forks left") }
	if _, _, err := m.run("start", "--pid", strconv.Itoa(pid)); err == nil || !strings.Contains(err.Error(), "no forks left") {
		t.Errorf("no beater: %v", err)
	}
	if f := savedHolder(holder.Dir(), pid, m.URL, testKey); f == nil || f.ID != s.Holder || slices.Contains(m.seen(), "DELETE "+s.Holder) {
		t.Errorf("the session was ended: file %+v, %v", f, m.seen())
	}
	fakeBeater(t)
	if again := startSession(t, m, "--pid", strconv.Itoa(pid)); again.Holder != s.Holder {
		t.Errorf("the next start: %+v, want %s", again, s.Holder)
	}
}

// Starts at once under one process make one session with one beater. While
// a master keeps one start waiting, others go on, and lose no file to it.
func TestSessionStart_AtOnce(t *testing.T) {
	m := newSessionMaster(t)
	calls := fakeBeater(t)
	pid := strconv.Itoa(sleeper(t))
	// Both ask for a session of their own before either has one on file.
	both := make(chan struct{})
	var held atomic.Int32
	m.hold = func(string) {
		if n := held.Add(1); n < 2 {
			<-both
		} else if n == 2 {
			close(both)
		}
	}
	ids := make([]string, 2)
	var wg sync.WaitGroup
	for i := range ids {
		wg.Add(1)
		go func() {
			defer wg.Done()
			out, err := m.startBeside(pid)
			if err != nil {
				t.Error(err)
			}
			ids[i] = strings.TrimSpace(strings.TrimPrefix(out, "export MASON_HOLDER="))
		}()
	}
	wg.Wait()
	if ids[0] != ids[1] || len(*calls) != 2 {
		t.Errorf("sessions %v, %d beaters", ids, len(*calls)/2)
	}
	minted := map[string]bool{}
	for _, r := range m.seen() {
		if id, ok := strings.CutPrefix(r, "BEAT "); ok {
			minted[id] = true
		}
	}
	if len(minted) != 2 || m.isEnded(ids[0]) {
		t.Errorf("minted %v, kept %s (ended: %v)", minted, ids[0], m.isEnded(ids[0]))
	}
	for id := range minted {
		if id != ids[0] && !m.isEnded(id) {
			t.Errorf("%s, which nothing uses, was not ended", id)
		}
	}

	waiting, release := make(chan struct{}), make(chan struct{})
	var once sync.Once
	m.hold = func(string) {
		first := false
		once.Do(func() { first = true })
		if first {
			close(waiting)
			<-release
		}
	}
	slow := make(chan error, 1)
	slowPID, quickPID := sleeper(t), sleeper(t)
	go func() {
		_, err := m.startBeside(strconv.Itoa(slowPID))
		slow <- err
	}()
	<-waiting
	quick := startSession(t, m, "--pid", strconv.Itoa(quickPID))
	close(release)
	if err := <-slow; err != nil {
		t.Error(err)
	}
	if f := savedHolder(holder.Dir(), quickPID, m.URL, testKey); f == nil || f.ID != quick.Holder {
		t.Errorf("the other start took the file: %+v", f)
	}
	if savedHolder(holder.Dir(), slowPID, m.URL, testKey) == nil {
		t.Error("the start that waited has no file")
	}
}

// A start whose session is taken away while it beats begins again, and
// gives up on one that never stays.
func TestSessionStart_ChangedMeanwhile(t *testing.T) {
	m := newSessionMaster(t)
	fakeBeater(t)
	pid := sleeper(t)
	s := startSession(t, m, "--pid", strconv.Itoa(pid))
	file := *savedHolder(holder.Dir(), pid, m.URL, testKey)
	m.hold = func(id string) {
		if id == s.Holder {
			holder.Remove(holder.Dir(), file)
		}
	}
	if next := startSession(t, m, "--pid", strconv.Itoa(pid)); next.Holder == s.Holder {
		t.Errorf("a session that was ended meanwhile: %+v", next)
	}
	m.hold = func(string) {
		if err := holder.Save(holder.Dir(), holder.File{ID: holder.NewID(), PID: pid, Started: file.Started, URL: m.URL, Key: testKey}); err != nil {
			t.Error(err)
		}
	}
	if _, _, err := m.run("start", "--pid", strconv.Itoa(pid)); err == nil || !strings.Contains(err.Error(), "kept changing") {
		t.Errorf("a session that never stays: %v", err)
	}
}

// savedHolder is holder.Read of a file that can be read.
func savedHolder(dir string, pid int, origin, key string) *holder.File {
	f, err := holder.Read(dir, pid, origin, key)
	if err != nil {
		panic(err)
	}
	return f
}

const beaterMaster = "https://m.example"

// loop is a beater on a fake clock, for a process that dies at died (0:
// never) and whose beats each take takes, and what it did, by the second.
func loop(t *testing.T, died, takes time.Duration, answers func(n int) (holderView, error), at map[time.Duration]func(dir string), steps map[time.Duration]time.Duration) (did []string, onFile bool) {
	t.Helper()
	dir := t.TempDir()
	f := holder.File{ID: holder.NewID(), PID: 900001, Started: "s", URL: beaterMaster}
	if err := holder.Save(dir, f); err != nil {
		t.Fatal(err)
	}
	zero := time.Unix(1_700_000_000, 0)
	now := zero
	// stepped is how far the wall clock is off now.
	stepped := time.Duration(0)
	since := func() time.Duration { return now.Sub(zero) }
	beats := 0
	(&beater{
		dir: dir, file: f, interval: 60 * time.Second,
		beat: func() (holderView, error) {
			beats++
			did = append(did, fmt.Sprintf("beat %v", since()))
			now = now.Add(takes)
			return answers(beats)
		},
		end: func() { did = append(did, fmt.Sprintf("end %v", since())) },
		alive: func(pid int, started string) bool {
			return pid == f.PID && started == "s" && (died == 0 || since() < died)
		},
		now: func() time.Time { return now.Add(stepped) },
		sleep: func(d time.Duration) {
			if now = now.Add(d); since() > time.Hour {
				t.Fatalf("still running after an hour: %v", did)
			}
			stepped += steps[since()]
			if do := at[since()]; do != nil {
				do(dir)
			}
		},
	}).run()
	return did, savedHolder(dir, f.PID, f.URL, f.Key) != nil
}

func TestBeater(t *testing.T) {
	every := func(sec int) func(int) (holderView, error) {
		return func(int) (holderView, error) { return holderView{IntervalSec: sec}, nil }
	}
	endedAt2 := func(n int) (holderView, error) {
		if n == 2 {
			return holderView{}, &client.StatusError{Status: http.StatusGone}
		}
		return holderView{IntervalSec: 60}, nil
	}
	for _, tc := range []struct {
		name    string
		died    time.Duration
		takes   time.Duration
		answers func(int) (holderView, error)
		at      map[time.Duration]func(string)
		// steps moves the wall clock.
		steps  map[time.Duration]time.Duration
		want   []string
		onFile bool
	}{
		{name: "beats at the interval answered, and ends with its process", died: 101 * time.Second, answers: every(15),
			want: []string{"beat 1m0s", "beat 1m15s", "beat 1m30s", "end 1m42s"}},
		{name: "a dead process is seen between beats", died: 3 * time.Second, answers: every(60), want: []string{"end 4s"}},
		{name: "an interval under a second is one", died: 62 * time.Second, answers: every(0), want: []string{"beat 1m0s", "beat 1m1s", "end 1m2s"}},
		{name: "the master ended it: no more beats, and the file goes with the process", died: 301 * time.Second, answers: endedAt2,
			want: []string{"beat 1m0s", "beat 2m0s"},
			at: map[time.Duration]func(string){300 * time.Second: func(dir string) {
				if savedHolder(dir, 900001, beaterMaster, "") == nil {
					t.Error("the file went while its process lived, so its next lease would be under no session")
				}
			}}},
		{name: "a session started after the ended one has the process", answers: endedAt2, onFile: true, want: []string{"beat 1m0s", "beat 2m0s"},
			at: map[time.Duration]func(string){200 * time.Second: func(dir string) {
				_ = holder.Save(dir, holder.File{ID: holder.NewID(), PID: 900001, Started: "s", URL: beaterMaster})
			}}},
		{name: "a failed beat waits for the next", died: 121 * time.Second, answers: func(int) (holderView, error) { return holderView{}, errors.New("away") },
			want: []string{"beat 1m0s", "beat 2m0s", "end 2m2s"}},
		{name: "a beat that hangs does not delay the next", died: 121 * time.Second, takes: beatTimeout,
			answers: func(int) (holderView, error) { return holderView{}, context.DeadlineExceeded },
			want:    []string{"beat 1m0s", "beat 2m0s", "end 2m12s"}},
		{name: "a beat that came due while the computer slept goes out on waking", died: 121 * time.Second, answers: every(60),
			steps: map[time.Duration]time.Duration{10 * time.Second: 50 * time.Second},
			want:  []string{"beat 10s", "beat 1m10s", "end 2m2s"}},
		{name: "a clock set back delays no beat", died: 121 * time.Second, answers: every(60),
			steps: map[time.Duration]time.Duration{10 * time.Second: -time.Hour},
			want:  []string{"beat 10s", "beat 1m10s", "end 2m2s"}},
		{name: "mason session end took the file", answers: every(60),
			at: map[time.Duration]func(string){10 * time.Second: func(dir string) { _ = os.Remove(holder.Path(dir, 900001, beaterMaster, "")) }}},
		{name: "a file that cannot be read for a while stops no beat", died: 181 * time.Second, answers: every(60),
			want: []string{"beat 1m0s", "beat 2m0s", "beat 3m0s", "end 3m2s"},
			at: map[time.Duration]func(string){
				10 * time.Second: func(dir string) {
					path := holder.Path(dir, 900001, beaterMaster, "")
					if err := errors.Join(os.Rename(path, path+".kept"), os.Mkdir(path, 0o700)); err != nil {
						t.Error(err)
					}
				},
				130 * time.Second: func(dir string) {
					path := holder.Path(dir, 900001, beaterMaster, "")
					if err := errors.Join(os.Remove(path), os.Rename(path+".kept", path)); err != nil {
						t.Error(err)
					}
				}}},
		{name: "another session has the process", answers: every(60), onFile: true,
			at: map[time.Duration]func(string){10 * time.Second: func(dir string) {
				_ = holder.Save(dir, holder.File{ID: holder.NewID(), PID: 900001, Started: "s", URL: beaterMaster})
			}}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			did, onFile := loop(t, tc.died, tc.takes, tc.answers, tc.at, tc.steps)
			if !slices.Equal(did, tc.want) || onFile != tc.onFile {
				t.Errorf("did %v (on file %v), want %v", did, onFile, tc.want)
			}
		})
	}
}

// A start that cannot read the process's file begins no session in its place,
// and an end that cannot read it says so.
func TestSession_UnreadableFile(t *testing.T) {
	m := newSessionMaster(t)
	fakeBeater(t)
	pid := sleeper(t)
	s := startSession(t, m, "--pid", strconv.Itoa(pid))
	path := holder.Path(holder.Dir(), pid, m.URL, testKey)
	if err := errors.Join(os.Rename(path, path+".kept"), os.Mkdir(path, 0o700)); err != nil {
		t.Fatal(err)
	}
	before := len(m.seen())
	if _, _, err := m.run("start", "--pid", strconv.Itoa(pid)); err == nil || !strings.Contains(err.Error(), fmt.Sprintf("the holder session of pid %d", pid)) {
		t.Errorf("start: %v", err)
	}
	t.Setenv(holder.Env, s.Holder)
	if _, _, err := m.run("end"); err == nil || !strings.Contains(err.Error(), s.Holder) {
		t.Errorf("end: %v", err)
	}
	if got := m.seen()[before:]; len(got) != 0 {
		t.Errorf("asked the master: %v", got)
	}
	// Once it is read again, the session is still the process's.
	t.Setenv(holder.Env, "")
	if err := errors.Join(os.Remove(path), os.Rename(path+".kept", path)); err != nil {
		t.Fatal(err)
	}
	if again := startSession(t, m, "--pid", strconv.Itoa(pid)); again.Holder != s.Holder {
		t.Errorf("the next start: %+v, want %s", again, s.Holder)
	}
}

// The beater's clock goes on while the computer sleeps, which Go's
// monotonic reading does not.
func TestWallClock(t *testing.T) {
	if s := wallClock().String(); strings.Contains(s, " m=") {
		t.Error(s)
	}
}

// A beater marks its file as in use, so another computer that shares the
// home keeps it.
func TestBeater_Touches(t *testing.T) {
	dir := t.TempDir()
	f := holder.File{ID: holder.NewID(), PID: 900001, Started: "s", URL: beaterMaster}
	if err := holder.Save(dir, f); err != nil {
		t.Fatal(err)
	}
	old := time.Now().Add(-1000 * time.Hour)
	if err := os.Chtimes(holder.Path(dir, f.PID, f.URL, f.Key), old, old); err != nil {
		t.Fatal(err)
	}
	now, looks := time.Now(), 0
	(&beater{dir: dir, file: f, interval: time.Minute,
		beat: func() (holderView, error) { return holderView{}, &client.StatusError{Status: http.StatusGone} },
		end:  func() {},
		alive: func(int, string) bool {
			looks++
			if looks == 4 {
				if st, err := os.Stat(holder.Path(dir, f.PID, f.URL, f.Key)); err != nil || time.Since(st.ModTime()) > time.Hour {
					t.Errorf("not touched: %v", err)
				}
			}
			return looks < 4
		},
		now: func() time.Time { return now }, sleep: func(time.Duration) { now = now.Add(25 * time.Hour) }}).run()
}

// A beater that could not tell this computer's directory at its start looks
// again, and beats meanwhile.
func TestBeater_DirectoryNotKnown(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	dir := holder.Dir()
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	f := holder.File{ID: holder.NewID(), PID: 900001, Started: "s", URL: beaterMaster}
	if err := holder.Save(dir, f); err != nil {
		t.Fatal(err)
	}
	t.Setenv("HOME", "")
	now, beats := time.Now(), 0
	(&beater{file: f, interval: time.Minute,
		beat: func() (holderView, error) {
			if beats++; beats == 2 {
				_ = os.Setenv("HOME", home)
			}
			if beats == 4 {
				if err := holder.Remove(dir, f); err != nil {
					t.Error(err)
				}
			}
			return holderView{IntervalSec: 60}, nil
		},
		end:   func() { t.Error("ended a live process's session") },
		alive: func(int, string) bool { return true },
		now:   func() time.Time { return now }, sleep: func(d time.Duration) { now = now.Add(d) }}).run()
	if beats != 4 {
		t.Errorf("%d beats, want 4: two in no directory, then until its file was gone", beats)
	}
}

// The beat command ends the session of a process whose pid is another's now.
func TestSessionBeatCommand(t *testing.T) {
	m := newSessionMaster(t)
	f := holder.File{ID: holder.NewID(), PID: sleeper(t), Started: "1", URL: m.URL, Key: testKey}
	if err := os.MkdirAll(holder.Dir(), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := holder.Save(holder.Dir(), f); err != nil {
		t.Fatal(err)
	}
	if _, _, err := m.run("beat", "--holder", f.ID, "--pid", strconv.Itoa(f.PID), "--started", f.Started, "--interval", "10ms"); err != nil {
		t.Fatal(err)
	}
	if got := m.seen(); !slices.Equal(got, []string{"DELETE " + f.ID}) || savedHolder(holder.Dir(), f.PID, f.URL, f.Key) != nil {
		t.Errorf("requests %v", got)
	}
}

// The real spawn runs this binary detached: here the test binary, asked
// for its test list.
func TestSpawnBeater(t *testing.T) {
	pid, err := spawnBeater([]string{"-test.run", "^$"}, os.Environ())
	if err != nil || pid <= 1 {
		t.Fatalf("%d %v", pid, err)
	}
}
