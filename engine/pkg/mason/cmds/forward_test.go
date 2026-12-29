package cmds

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/holder"
	"github.com/devicelab-dev/maestro-runner/pkg/mason/client"
	"github.com/devicelab-dev/maestro-runner/pkg/mason/forward"
	"github.com/devicelab-dev/maestro-runner/pkg/mason/forward/forwardtest"
)

// forwardEnv is a home with a key file for the fake node, and the env
// that reaches it with --url and --key-file.
type forwardEnv struct {
	node  *forwardtest.Node
	home  string
	env   []string
	where []string
	paths forward.Paths
	wg    sync.WaitGroup
}

func newForwardEnv(t *testing.T) *forwardEnv {
	t.Helper()
	home, err := os.MkdirTemp("/tmp", "fwc")
	if err != nil {
		t.Fatal(err)
	}
	n := forwardtest.New()
	keyFile := filepath.Join(home, "key")
	if err := os.WriteFile(keyFile, []byte(forwardtest.Key+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	fe := &forwardEnv{node: n, home: home, env: []string{"HOME=" + home},
		where: []string{"--url", n.URL, "--key-file", keyFile},
		paths: forward.PathsFor(home, n.URL, forwardtest.Key, "", "")}
	// add starts the broker in this process, with the lock it took.
	ctx, cancel := context.WithCancel(context.Background())
	prev := forwardSpawn
	var spawnedArgs []string
	forwardSpawn = func(p forward.Paths, args, environ []string) forward.Spawner {
		spawnedArgs = args
		return func(lock *os.File) error {
			fd, err := syscall.Dup(int(lock.Fd()))
			if err != nil {
				return err
			}
			r, err := forward.NewHTTPRemote(n.URL, "", forwardtest.Key, "test", "")
			if err != nil {
				return err
			}
			b := forward.NewBroker(forward.Options{Paths: p, Remote: r, Master: n.URL, Lock: os.NewFile(uintptr(fd), "lock"),
				Idle: time.Minute, OwnerEvery: 50 * time.Millisecond})
			fe.wg.Add(1)
			go func() { defer fe.wg.Done(); _ = b.Run(ctx) }()
			return nil
		}
	}
	t.Cleanup(func() {
		forwardSpawn = prev
		cancel()
		fe.wg.Wait()
		n.Close()
		_ = os.RemoveAll(home)
		if len(spawnedArgs) > 0 && strings.Join(spawnedArgs, " ") != strings.Join(fe.where, " ") {
			t.Errorf("the broker was started with %v", spawnedArgs)
		}
	})
	return fe
}

func (fe *forwardEnv) run(args ...string) (string, error) {
	argv := append([]string{"forward"}, args...)
	return runCmd(fe.env, append(argv, fe.where...)...)
}

// The broker is the one for the target's pin, so a corrected --pin does not
// reach the broker that holds the wrong one.
func TestForwardAdd_BrokerOfItsPin(t *testing.T) {
	fe := newForwardEnv(t)
	prev, socks := forwardSpawn, map[string]bool{}
	forwardSpawn = func(p forward.Paths, _, _ []string) forward.Spawner {
		socks[p.Sock] = true
		return func(*os.File) error { return errors.New("not started") }
	}
	defer func() { forwardSpawn = prev }()
	for _, c := range []string{"a", "b"} {
		_, err := fe.run("add", "--device", "d", "--lease", "l", "--local", "127.0.0.1:1", "--pin", client.PinOf([]byte(c)))
		if err == nil || !strings.Contains(err.Error(), "not started") {
			t.Fatal(err)
		}
	}
	if len(socks) != 2 {
		t.Fatalf("two pins, brokers %v", socks)
	}
}

// U13: forward add, ls (labels, --lease), rm and status; a seventh add
// exits non-zero with the node's FORWARD_LIMIT sentence; with no broker,
// status is {"running":false}.
func TestForwardCommands(t *testing.T) {
	fe := newForwardEnv(t)
	n := fe.node
	n.Lease("L1", "emulator-5554@node-a")
	n.Lease("L2", "sim-1@node-a")

	out, err := fe.run("status", "--json")
	if err != nil || strings.TrimSpace(out) != `{"running":false}` {
		t.Fatalf("status with no broker: %q %v", out, err)
	}
	if out, err := fe.run("status"); err != nil || !strings.Contains(out, "No forward broker is running for "+n.URL) {
		t.Fatalf("status text: %q %v", out, err)
	}
	if out, err := fe.run("ls", "--json"); err != nil || strings.TrimSpace(out) != `{"forwards":[]}` {
		t.Fatalf("ls with no broker: %q %v", out, err)
	}
	if _, err := fe.run("rm", "fwd-9"); exitCode(err) != 4 || !strings.Contains(err.Error(), "no forward broker is running") {
		t.Fatalf("rm with no broker: %v", err)
	}

	addr, stop, err := forwardtest.Echo("metro:")
	if err != nil {
		t.Fatal(err)
	}
	defer stop()
	out, err = fe.run("add", "--device", "emulator-5554@node-a", "--lease", "L1", "--local", addr, "--label", "metro", "--owner-pid", "1", "--json")
	if err != nil {
		t.Fatalf("add: %v", err)
	}
	var added struct {
		Forward    string `json:"forward"`
		DeviceHost string `json:"deviceHost"`
		DevicePort int    `json:"devicePort"`
		Label      string `json:"label"`
	}
	if err := json.Unmarshal([]byte(out), &added); err != nil || added.Forward == "" || added.DeviceHost != "127.0.0.1" || added.DevicePort == 0 || added.Label != "metro" {
		t.Fatalf("add printed %q: %v", out, err)
	}
	var keys map[string]any
	_ = json.Unmarshal([]byte(out), &keys)
	if len(keys) != 4 {
		t.Errorf("add printed keys %v", keys)
	}
	if got, err := n.Connect(added.Forward, "hi"); got != "metro:hi" {
		t.Fatalf("through the forward: %q %v", got, err)
	}
	// Five more on L1 (the default owner is the caller's parent), one on L2.
	for i := 0; i < 5; i++ {
		out, err := fe.run("add", "--device", "emulator-5554@node-a", "--lease", "L1", "--local", "127.0.0.1:9")
		if err != nil || !strings.HasPrefix(out, "Forward fwd-") || !strings.Contains(out, "on emulator-5554@node-a reaches 127.0.0.1:9") {
			t.Fatalf("add %d: %q %v", i, out, err)
		}
	}
	if out, err := fe.run("add", "--device", "sim-1@node-a", "--lease", "L2", "--local", "localhost:8081", "--label", "web"); err != nil || !strings.HasSuffix(strings.TrimSpace(out), "(web)") {
		t.Fatalf("add on L2: %q %v", out, err)
	}
	_, err = fe.run("add", "--device", "emulator-5554@node-a", "--lease", "L1", "--local", "127.0.0.1:9", "--json")
	if exitCode(err) == 0 || !strings.Contains(err.Error(), "emulator-5554@node-a already has 6 forwards on this lease") || !strings.Contains(err.Error(), "FORWARD_LIMIT") {
		t.Fatalf("seventh add: exit %d %v", exitCode(err), err)
	}

	out, err = fe.run("ls", "--json")
	var listed struct {
		Forwards []forward.Info `json:"forwards"`
	}
	if err != nil || json.Unmarshal([]byte(out), &listed) != nil || len(listed.Forwards) != 7 || listed.Forwards[0].Label != "metro" ||
		listed.Forwards[0].Local != addr || !listed.Forwards[0].OwnerAlive || listed.Forwards[0].DevicePort != added.DevicePort {
		t.Fatalf("ls: %q %v", out, err)
	}
	out, err = fe.run("ls", "--lease", "L2", "--json")
	if err != nil || json.Unmarshal([]byte(out), &listed) != nil || len(listed.Forwards) != 1 || listed.Forwards[0].Label != "web" || listed.Forwards[0].Lease != "L2" {
		t.Fatalf("ls --lease: %q %v", out, err)
	}
	out, err = fe.run("ls")
	if err != nil || !strings.Contains(out, "FORWARD") || !strings.Contains(out, "metro") || !strings.Contains(out, "127.0.0.1:"+strconv.Itoa(added.DevicePort)) {
		t.Fatalf("ls text: %q %v", out, err)
	}
	if out, err := fe.run("ls", "--lease", "none"); err != nil || strings.TrimSpace(out) != "No forwards." {
		t.Fatalf("ls of no lease: %q %v", out, err)
	}

	out, err = fe.run("status", "--json")
	var st forward.Status
	if err != nil || json.Unmarshal([]byte(out), &st) != nil || !st.Running || st.Pid != os.Getpid() || st.Forwards != 7 || st.Connection != "connected" {
		t.Fatalf("status: %q %v", out, err)
	}
	if out, err := fe.run("status"); err != nil || !strings.Contains(out, "7 forward(s), connected") {
		t.Fatalf("status text: %q %v", out, err)
	}

	if out, err := fe.run("rm", added.Forward, "--json"); err != nil || strings.TrimSpace(out) != `{"forward":"`+added.Forward+`","removed":true}` || n.Has(added.Forward) {
		t.Fatalf("rm: %q %v", out, err)
	}
	if _, err := fe.run("rm", added.Forward); exitCode(err) != 4 || !strings.Contains(err.Error(), "DEVICE_NOT_FOUND") {
		t.Fatalf("rm again: %v", err)
	}
	out, _ = fe.run("ls", "--lease", "L1", "--json")
	if json.Unmarshal([]byte(out), &listed) != nil || len(listed.Forwards) != 5 {
		t.Fatalf("after rm: %q", out)
	}
	// Owner pid 1 lives; the default owner, this test's parent, does too.
	for _, f := range listed.Forwards {
		if f.OwnerPid != os.Getppid() || !f.OwnerAlive {
			t.Errorf("owner %+v", f)
		}
	}
	// The freed slot takes a new forward.
	if out, err := fe.run("add", "--device", "emulator-5554@node-a", "--lease", "L1", "--local", "127.0.0.1:9"); err != nil {
		t.Fatalf("re-add: %q %v", out, err)
	}
	if out, err := fe.run("rm", listed.Forwards[0].Forward); err != nil || !strings.HasPrefix(out, "Removed forward fwd-") {
		t.Fatalf("rm text: %q %v", out, err)
	}
	// A second broker for the same master and key exits: the lock is held.
	if _, err := fe.run("broker"); exitCode(err) != 1 || !strings.Contains(err.Error(), "another forward broker holds the lock") {
		t.Fatalf("second broker: %v", err)
	}
}

// U17, U19: forward add --to-device prints the local address and the
// target; ls shows the direction, the target and the local address, without
// a device address for it; status counts both directions.
func TestForwardToDevice(t *testing.T) {
	fe := newForwardEnv(t)
	fe.node.Lease("L1", "sim-1@node-a")
	at := []string{"--device", "sim-1@node-a", "--lease", "L1"}
	add := func(args ...string) (string, error) {
		return fe.run(append(append([]string{"add"}, at...), args...)...)
	}

	out, err := add("--to-device", "tcp:8080", "--label", "web", "--owner-pid", "1", "--json")
	var added struct{ Forward, Direction, Target, LocalAddress, Label string }
	if err != nil || json.Unmarshal([]byte(out), &added) != nil {
		t.Fatalf("add: %q %v", out, err)
	}
	want := `{"forward":"` + added.Forward + `","direction":"toDevice","target":"tcp:8080","localAddress":"` + added.LocalAddress + `","label":"web"}`
	if strings.TrimSpace(out) != want || added.Forward == "" || !strings.HasPrefix(added.LocalAddress, "127.0.0.1:") {
		t.Fatalf("add printed %q, want %q", out, want)
	}
	c, err := net.Dial("tcp", added.LocalAddress)
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	_, _ = c.Write([]byte("hi"))
	_ = c.(*net.TCPConn).CloseWrite()
	if got, err := io.ReadAll(c); string(got) != "device:hi" {
		t.Fatalf("through the forward: %q %v", got, err)
	}

	out, err = add("--to-device", "devtools", "--local", "127.0.0.1:0")
	if err != nil || !strings.HasPrefix(out, "Forward fwd-2: 127.0.0.1:") || !strings.HasSuffix(out, " reaches devtools on sim-1@node-a\n") {
		t.Fatalf("add text: %q %v", out, err)
	}
	if out, err := add("--local", "127.0.0.1:9", "--label", "metro"); err != nil || out != "Forward fwd-3: 127.0.0.1:41001 on sim-1@node-a reaches 127.0.0.1:9 (metro)\n" {
		t.Fatalf("add toward the agent: %q %v", out, err)
	}

	out, err = fe.run("ls", "--json")
	var listed struct{ Forwards []map[string]any }
	if err != nil || json.Unmarshal([]byte(out), &listed) != nil || len(listed.Forwards) != 3 {
		t.Fatalf("ls: %q %v", out, err)
	}
	web, metro := listed.Forwards[0], listed.Forwards[2]
	if web["direction"] != "toDevice" || web["target"] != "tcp:8080" || web["local"] != added.LocalAddress {
		t.Errorf("ls of the forward toward the device: %v", web)
	}
	for _, k := range []string{"deviceHost", "devicePort"} {
		if _, has := web[k]; has {
			t.Errorf("ls gives a forward toward the device a %s: %v", k, web)
		}
	}
	if _, has := metro["target"]; has || metro["direction"] != "toAgent" || metro["deviceHost"] != "127.0.0.1" || metro["devicePort"] != 41001.0 {
		t.Errorf("ls of the forward toward the agent: %v", metro)
	}
	out, err = fe.run("ls")
	lines := strings.Split(out, "\n")
	if err != nil || len(lines) < 4 || strings.Join(strings.Fields(lines[0]), " ") != "FORWARD LABEL DEVICE DIRECTION ADDRESS TARGET LOCAL LEASE OWNER" ||
		strings.Join(strings.Fields(lines[1]), " ") != "fwd-1 web sim-1@node-a toDevice - tcp:8080 "+added.LocalAddress+" L1 1" ||
		!strings.HasPrefix(strings.Join(strings.Fields(lines[3]), " "), "fwd-3 metro sim-1@node-a toAgent 127.0.0.1:41001 - 127.0.0.1:9 L1 ") {
		t.Fatalf("ls text: %q %v", out, err)
	}
	if out, err := fe.run("status", "--json"); err != nil || !strings.Contains(out, `"forwards":3`) {
		t.Fatalf("status: %q %v", out, err)
	}

	fe.node.AlterCreates(forwardtest.PredatesToDevice)
	if _, err := add("--to-device", "tcp:8080"); exitCode(err) != 2 || !strings.Contains(err.Error(), "without forwarding toward the device (CAPABILITY_UNAVAILABLE)") {
		t.Fatalf("on an older node: %v", err)
	}
}

// A broker of an older mason: ls calls its forwards toAgent, and add
// --to-device says why it cannot.
func TestForward_OlderBroker(t *testing.T) {
	fe := newForwardEnv(t)
	if err := os.MkdirAll(fe.paths.Dir, 0o700); err != nil {
		t.Fatal(err)
	}
	ln, err := net.Listen("unix", fe.paths.Sock)
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			line, _ := bufio.NewReader(c).ReadString('\n')
			answer := `{"ok":true,"status":{"running":true,"forwards":1}}`
			switch {
			case strings.Contains(line, `"op":"ls"`):
				answer = `{"ok":true,"forwards":[{"forward":"fwd-1","device":"d","lease":"l","deviceHost":"127.0.0.1","devicePort":41000,"local":"127.0.0.1:9"}]}`
			case strings.Contains(line, `"op":"addToDevice"`):
				answer = `{"ok":false,"error":{"code":"USAGE","message":"forward broker: unknown op \"addToDevice\""}}`
			}
			_, _ = c.Write([]byte(answer + "\n"))
			_ = c.Close()
		}
	}()
	if out, err := fe.run("ls", "--json"); err != nil || !strings.Contains(out, `"direction":"toAgent"`) {
		t.Errorf("ls: %q %v", out, err)
	}
	if _, err := fe.run("add", "--device", "d", "--lease", "l", "--to-device", "tcp:1"); exitCode(err) != 2 || !strings.Contains(err.Error(), "Error: the running forward broker is older than this mason") {
		t.Errorf("add: %v", err)
	}
}

// Run by the npm package's launcher, which ends with the command, add's
// default owner is the launcher's caller; a launcher that is not this
// process's parent (one further up) says nothing.
func TestForwardAdd_OwnerBehindTheLauncher(t *testing.T) {
	fe := newForwardEnv(t)
	fe.node.Lease("L1", "sim-1@node-a")
	here := os.Getppid()
	for launcher, want := range map[string]int{
		strconv.Itoa(here) + ":1": 1, "1:4242": here, strconv.Itoa(here) + ":x": here, strconv.Itoa(here) + ":0": here, "": here,
	} {
		argv := append([]string{"forward", "add", "--device", "sim-1@node-a", "--lease", "L1", "--local", "127.0.0.1:9", "--json"}, fe.where...)
		if _, err := runCmd(append(slices.Clone(fe.env), "MASON_LAUNCHER="+launcher), argv...); err != nil {
			t.Fatal(err)
		}
		out, err := fe.run("ls", "--json")
		var listed struct {
			Forwards []forward.Info `json:"forwards"`
		}
		if err != nil || json.Unmarshal([]byte(out), &listed) != nil || len(listed.Forwards) != 1 {
			t.Fatalf("ls: %q %v", out, err)
		}
		if got := listed.Forwards[0].OwnerPid; got != want {
			t.Errorf("MASON_LAUNCHER=%q: owner %d, want %d", launcher, got, want)
		}
		if _, err := fe.run("rm", listed.Forwards[0].Forward); err != nil {
			t.Fatal(err)
		}
	}
}

// forward broker runs until it has been idle for --idle.
func TestForwardBroker_IdleExit(t *testing.T) {
	fe := newForwardEnv(t)
	done := make(chan error, 1)
	start := time.Now()
	go func() {
		_, err := fe.run("broker", "--idle", "300ms")
		done <- err
	}()
	select {
	case err := <-done:
		if err != nil || time.Since(start) < 300*time.Millisecond {
			t.Fatalf("broker: %v after %s", err, time.Since(start))
		}
	case <-time.After(10 * time.Second):
		t.Fatal("the broker did not exit")
	}
	log, _ := os.ReadFile(fe.paths.Log)
	if !strings.Contains(string(log), "exiting") {
		t.Fatalf("log %q", log)
	}
}

// The broker add starts runs in a directory of its own, so it is given no
// path relative to the caller's.
// The broker is the holder session's own, started under it whether
// MASON_HOLDER or a holder file named it, and another command's
// MASON_HOLDER never reaches it.
func TestForwardAdd_BrokerOfItsHolder(t *testing.T) {
	fe := newForwardEnv(t)
	prevSpawn, prevHolder := forwardSpawn, currentHolder
	t.Cleanup(func() { forwardSpawn, currentHolder = prevSpawn, prevHolder })
	socks := map[string]bool{}
	var environ []string
	forwardSpawn = func(p forward.Paths, _, e []string) forward.Spawner {
		socks[p.Sock], environ = true, e
		return func(*os.File) error { return errors.New("not started") }
	}
	fe.env = append(fe.env, holder.Env+"=stale")
	for _, id := range []string{"", "hs_" + strings.Repeat("a", 26), "hs_" + strings.Repeat("b", 26)} {
		currentHolder = func() (string, error) { return id, nil }
		if _, err := fe.run("add", "--device", "d", "--lease", "l", "--local", "127.0.0.1:1"); err == nil || !strings.Contains(err.Error(), "not started") {
			t.Fatal(err)
		}
		var got []string
		for _, kv := range environ {
			if v, ok := strings.CutPrefix(kv, holder.Env+"="); ok {
				got = append(got, v)
			}
		}
		if strings.Join(got, ",") != id || len(got) > 1 {
			t.Errorf("under %q the broker starts under %q", id, got)
		}
	}
	if len(socks) != 3 {
		t.Errorf("no session and two sessions: brokers %v, want 3", socks)
	}
	currentHolder = func() (string, error) { return "", errors.New("malformed") }
	if _, err := fe.run("ls"); err == nil || !strings.Contains(err.Error(), "malformed") {
		t.Errorf("ls with a malformed MASON_HOLDER: %v", err)
	}
}

func TestForwardAdd_BrokerPathsAreAbsolute(t *testing.T) {
	home := t.TempDir()
	t.Chdir(home)
	here, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile("key", []byte("k\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	prev := forwardSpawn
	t.Cleanup(func() { forwardSpawn = prev })
	var args, environ []string
	forwardSpawn = func(_ forward.Paths, a, e []string) forward.Spawner {
		args, environ = a, e
		return func(*os.File) error { return errors.New("not started") }
	}
	_, err = runCmd([]string{"HOME=.", "MASON_CONFIG=conf/config.json", "OTHER=x"}, "forward", "add", "--device", "d", "--lease", "l",
		"--local", "127.0.0.1:1", "--url", "http://127.0.0.1:1", "--key-file", "key")
	if err == nil || !strings.Contains(err.Error(), "not started") {
		t.Fatalf("add: %v", err)
	}
	if want := []string{"--url", "http://127.0.0.1:1", "--key-file", filepath.Join(here, "key")}; !slices.Equal(args, want) {
		t.Errorf("args %v, want %v", args, want)
	}
	if want := []string{"HOME=" + here, "MASON_CONFIG=" + filepath.Join(here, "conf/config.json"), "OTHER=x"}; !slices.Equal(environ, want) {
		t.Errorf("environment %v, want %v", environ, want)
	}
}

func TestForwardUsage(t *testing.T) {
	fe := newForwardEnv(t)
	for _, c := range []struct {
		args []string
		want string
	}{
		{nil, "usage: mason forward add"},
		{[]string{"nope"}, "usage: mason forward add"},
		{[]string{"add"}, "needs --device, --lease and --local"},
		{[]string{"add", "x", "--device", "d", "--lease", "l", "--local", "127.0.0.1:1"}, "usage: mason forward add"},
		{[]string{"add", "--device", "d", "--lease", "l", "--local", "8081"}, "give 127.0.0.1:<port>"},
		{[]string{"add", "--device", "d", "--lease", "l", "--local", "127.0.0.1:0"}, "the port is not 1-65535"},
		{[]string{"add", "--device", "d", "--lease", "l", "--local", "10.0.0.1:8081"}, "loopback"},
		{[]string{"add", "--device", "d", "--lease", "l", "--local", "127.0.0.1:1", "--owner-pid", "x"}, "is not a process id"},
		{[]string{"add", "--device", "d", "--device", "e", "--lease", "l", "--local", "127.0.0.1:1"}, "may be given once"},
		{[]string{"add", "--bogus"}, "Unknown option --bogus"},
		{[]string{"add", "--to-device", "tcp:1"}, "--to-device needs --device and --lease"},
		{[]string{"add", "--device", "d", "--lease", "l", "--to-device", ""}, "target"},
		{[]string{"add", "--device", "d", "--lease", "l", "--to-device", "udp:1"}, "udp:1"},
		{[]string{"add", "--device", "d", "--lease", "l", "--to-device", "tcp:1", "--to-device", "tcp:2"}, "may be given once"},
		{[]string{"add", "--device", "d", "--lease", "l", "--to-device", "tcp:1", "--local", "0.0.0.0:0"}, "listens on 127.0.0.1:<port> only"},
		{[]string{"ls", "x"}, "usage: mason forward ls"},
		{[]string{"ls", "--lease", "a", "--lease", "b"}, "may be given once"},
		{[]string{"ls", "--bogus"}, "Unknown option"},
		{[]string{"rm"}, "usage: mason forward rm"},
		{[]string{"rm", "--bogus"}, "Unknown option"},
		{[]string{"status", "x"}, "usage: mason forward status"},
		{[]string{"status", "--bogus"}, "Unknown option"},
		{[]string{"broker", "x"}, "usage: mason forward broker"},
		{[]string{"broker", "--idle", "soon"}, "is not a duration"},
		{[]string{"broker", "--idle", "1s", "--idle", "2s"}, "may be given once"},
		{[]string{"broker", "--bogus"}, "Unknown option"},
	} {
		_, err := fe.run(c.args...)
		if exitCode(err) != 2 || !strings.Contains(err.Error(), c.want) {
			t.Errorf("%v: exit %d %v, want %q", c.args, exitCode(err), err, c.want)
		}
	}
	// A control socket is not a forward target; a URL needs a key.
	for _, c := range []struct {
		argv []string
		want string
	}{
		{[]string{"forward", "status", "--data", fe.home}, "needs an HTTPS target"},
		{[]string{"forward", "ls", "--url", fe.node.URL, "--key-file", filepath.Join(fe.home, "missing")}, "no such file"},
		{[]string{"forward", "rm", "x", "--target", "nowhere"}, "no target"},
		{[]string{"forward", "add", "--device", "d", "--lease", "l", "--local", "127.0.0.1:1", "--target", "nowhere"}, "no target"},
		{[]string{"forward", "broker", "--target", "nowhere"}, "no target"},
	} {
		_, err := runCmd(fe.env, c.argv...)
		if err == nil || !strings.Contains(err.Error(), c.want) {
			t.Errorf("%v: %v, want %q", c.argv, err, c.want)
		}
	}
	if _, err := runCmd(append(fe.env, "MASON_URL="+fe.node.URL), "forward", "status"); err == nil || !strings.Contains(err.Error(), "MASON_URL needs") {
		t.Errorf("no key: %v", err)
	}
}

// U14: cmds.Commands resolves forward.
func TestCommandsHaveForward(t *testing.T) {
	var found bool
	for _, c := range Commands("1.2.3") {
		found = found || c.Name == "forward"
	}
	if !found {
		t.Fatal("forward is not among the commands")
	}
	out, err := runCmd(nil, "forward", "--help")
	if err != nil || !strings.Contains(out, "mason forward add --device <id@node>") {
		t.Fatalf("help: %q %v", out, err)
	}
}
