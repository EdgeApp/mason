package cmds

import (
	"bufio"
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/urfave/cli/v2"

	"github.com/devicelab-dev/maestro-runner/pkg/mason/client"
)

// TestOperatorUsage: each releases, apple, cluster, recover, host and
// backup command line that names no request is a usage error, exit 2,
// sending nothing.
func TestOperatorUsage(t *testing.T) {
	ctl := newFakeControl(t, `{"ok":true,"result":null}`)
	env := []string{"HOME=" + t.TempDir()}
	for _, argv := range [][]string{
		{"releases"}, {"releases", "frob"}, {"releases", "list", "x"}, {"releases", "add"}, {"releases", "add", "a", "b"},
		{"releases", "fetch"}, {"releases", "current", "a", "b"}, {"releases", "list", "--bogus"},
		{"apple"}, {"apple", "frob"}, {"apple", "status", "x"}, {"apple", "sign-in", "--apple-id"},
		{"apple", "sign-in", "--apple-id", "a", "--apple-id", "b"},
		{"cluster"}, {"cluster", "frob"}, {"cluster", "check", "x"}, {"cluster", "check", "--bogus"},
		{"recover", "x"}, {"recover", "--json"},
		{"host"}, {"host", "frob"}, {"host", "trust-root"}, {"host", "trust-root", "--file", "a", "x"},
		{"host", "trust-root", "--file", "a", "--file", "b"},
		{"backup", "now"}, {"backup", "--bogus"}, {"backup", "--data", "a", "--data", "b"},
	} {
		_, err := runCmd(env, append(argv, "--data", ctl.dir)...)
		if exitCode(err) != 2 {
			t.Errorf("%v: %v, want a usage error", argv, err)
		}
	}
	if n := len(ctl.requests()); n != 0 {
		t.Errorf("%d control requests", n)
	}
	for _, name := range []string{"releases", "apple", "cluster", "recover", "host", "backup"} {
		if out, err := runCmd(env, name, "--help"); err != nil || !strings.Contains(out, "mason "+name+" ") {
			t.Errorf("%s --help = %q, %v", name, out, err)
		}
	}
}

// TestOperatorCommandsAreControlOnly: a target, an origin, MASON_TARGET or
// MASON_URL is refused before connecting, naming the node that runs it.
func TestOperatorCommandsAreControlOnly(t *testing.T) {
	home := t.TempDir()
	api := newFakeAPI(t, nil)
	writeTarget(t, home, "scratch", api.URL, api.pin, "test-key")
	inDir(t, map[string]string{"root.pem": "PEM"}, func(string) {
		for _, c := range []struct {
			argv []string
			role string
		}{
			{[]string{"releases", "list"}, "master"}, {[]string{"releases", "add", "d"}, "master"}, {[]string{"releases", "current"}, "master"},
			{[]string{"apple", "status"}, "master"}, {[]string{"apple", "sign-in"}, "master"}, {[]string{"cluster", "check"}, "master"},
			{[]string{"backup"}, "master"}, {[]string{"runs", "cleanup"}, "master"}, {[]string{"recover"}, "worker"}, {[]string{"host", "trust-root", "--file", "root.pem"}, "host"},
		} {
			for _, extra := range []struct{ env, argv []string }{
				{nil, []string{"--target", "scratch"}},
				{nil, []string{"--url", api.URL}},
				{[]string{"MASON_TARGET=scratch"}, nil},
				{[]string{"MASON_URL=" + api.URL}, nil},
			} {
				_, err := runCmd(append([]string{"HOME=" + home}, extra.env...), append(c.argv, extra.argv...)...)
				if exitCode(err) != 2 || !strings.Contains(err.Error(), "runs on the "+c.role+", over its control socket") {
					t.Errorf("%v %v: %v", c.argv, extra, err)
				}
			}
			// --data wins over MASON_TARGET and MASON_URL: the socket is tried.
			gone := filepath.Join(home, "gone")
			for _, extra := range []string{"MASON_TARGET=scratch", "MASON_URL=" + api.URL} {
				var nr *client.NotRunning
				if _, err := runCmd([]string{"HOME=" + home, extra}, append(c.argv, "--data", gone)...); !errorsAs(err, &nr) {
					t.Errorf("%v %s --data: %v", c.argv, extra, err)
				}
			}
		}
	})
}

// TestOperatorErrors: a node that is not running, a refusal, and answers of
// the wrong shape.
func TestOperatorErrors(t *testing.T) {
	env := []string{"HOME=" + t.TempDir()}
	gone := filepath.Join(t.TempDir(), "gone")
	refusing := newFakeControl(t, `{"ok":false,"error":"Refused by the node"}`)
	inDir(t, map[string]string{"root.pem": "PEM"}, func(string) {
		for _, argv := range [][]string{{"releases", "list"}, {"releases", "add", "d"}, {"releases", "fetch", "v1"}, {"releases", "current"},
			{"apple", "status"}, {"apple", "sign-out"}, {"apple", "sign-in", "--apple-id", "a", "--password-stdin"},
			{"cluster", "check"}, {"recover"}, {"host", "trust-root", "--file", "root.pem"}, {"backup"}} {
			var nr *client.NotRunning
			if _, err := runCmd(env, append(argv, "--data", gone)...); !errorsAs(err, &nr) {
				t.Errorf("%v not running: %v", argv, err)
			}
			if _, err := runCmd(env, append(argv, "--data", refusing.dir)...); err == nil || err.Error() != "Refused by the node" || exitCode(err) != 1 {
				t.Errorf("%v refused: %v", argv, err)
			}
		}
	})
	if _, err := runCmd(env, "host", "trust-root", "--file", filepath.Join(t.TempDir(), "none.pem"), "--data", refusing.dir); err == nil || !errors.Is(err, os.ErrNotExist) {
		t.Errorf("missing pem: %v", err)
	}
	for reply, argvs := range map[string][][]string{
		`{"ok":true,"result":{}}`:                {{"releases", "list"}},
		`{"ok":true,"result":[]}`:                {{"cluster", "check"}, {"backup"}, {"apple", "status"}},
		`{"ok":true,"result":"x"}`:               {{"cluster", "check", "--json"}},
		`{"ok":true,"result":{"backedUp":true}}`: {{"backup"}},
	} {
		ctl := newFakeControl(t, reply)
		for _, argv := range argvs {
			if _, err := runCmd(env, append(argv, "--data", ctl.dir)...); err == nil || exitCode(err) != 1 {
				t.Errorf("%v of %s: %v", argv, reply, err)
			}
		}
	}
}

// TestReleasesAddResolvesTheDirectory: add sends the directory's absolute
// path, as lib/cli.js's path.resolve.
func TestReleasesAddResolvesTheDirectory(t *testing.T) {
	ctl := newFakeControl(t, `{"ok":true,"result":"1.2.3"}`)
	inDir(t, nil, func(dir string) {
		out, err := runCmd([]string{"HOME=" + dir}, "releases", "add", "rel", "--data", ctl.dir)
		if err != nil || out != "Stored release 1.2.3\n" {
			t.Fatalf("add = %q, %v", out, err)
		}
		real, _ := filepath.EvalSymlinks(dir)
		var req struct{ Args struct{ Dir string } }
		_ = json.Unmarshal([]byte(ctl.requests()[0]), &req)
		if got, _ := filepath.EvalSymlinks(filepath.Dir(req.Args.Dir)); got != real || filepath.Base(req.Args.Dir) != "rel" {
			t.Errorf("dir %q, want %s/rel", req.Args.Dir, real)
		}
	})
	ctl = newFakeControl(t, `{"ok":true,"result":[{"version":"1.0.0","platforms":["a",null,"b"],"current":false}]}`)
	if out, err := runCmd([]string{"HOME=" + t.TempDir()}, "releases", "list", "--data", ctl.dir); err != nil || out != "  1.0.0  a  b\n" {
		t.Errorf("list = %q, %v", out, err)
	}
}

// TestClusterCheckFormat: the inventory's age, rounded as Math.round, and
// a role wider than its column.
func TestClusterCheckFormat(t *testing.T) {
	at := time.UnixMilli(1_000_000_000_000)
	nodes := []nodeCheck{
		{Name: raw(`"w"`), Role: raw(`"worker"`), Linked: raw(`true`), InventoryAt: raw(`999999975500`)},
		{Name: raw(`"x"`), Role: raw(`"builder"`), Linked: raw(`false`), InventoryAt: raw(`999999976501`), Problems: []raw{raw(`"not linked"`)}},
		{Name: raw(`"y"`), Role: raw(`"é"`), Linked: raw(`1`), InventoryAt: raw(`"soon"`)},
	}
	got := formatCheck(raw(`"1.2.2"`), raw(`3`), nodes, false, at)
	want := "Master  Mason 1.2.2, revision 3\n" +
		"✓ worker w  linked · inventory 25s ago\n" +
		"✗ builder x  NOT LINKED · inventory 23s ago\n" +
		"    x not linked\n" +
		"✓ é      y  linked · inventory NaNs ago\n" +
		"Something needs a person."
	if got != want {
		t.Errorf("formatCheck =\n%s\nwant\n%s", got, want)
	}
	old := now
	t.Cleanup(func() { now = old })
	now = func() time.Time { return at }
	ctl := newFakeControl(t, `{"ok":true,"result":{"master":{"version":"1.2.2","revision":1},"nodes":[{"name":"w","role":"worker","linked":true,"inventoryAt":999999976000,"problems":[]}],"green":true}}`)
	out, err := runCmd([]string{"HOME=" + t.TempDir()}, "cluster", "check", "--data", ctl.dir)
	if err != nil || !strings.Contains(out, "inventory 24s ago\nAll green.\n") {
		t.Errorf("check = %q, %v", out, err)
	}
}

// scriptedControl is a node's control socket answering each command with
// the next of its replies, recording each request line.
type scriptedControl struct {
	dir     string
	mu      sync.Mutex
	replies map[string][]string
	lines   []string
}

func newScriptedControl(t *testing.T, replies map[string][]string) *scriptedControl {
	t.Helper()
	d, err := os.MkdirTemp("/tmp", "msc")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(d) })
	d, _ = filepath.EvalSymlinks(d)
	l, err := net.Listen("unix", filepath.Join(d, "control.sock"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { l.Close() })
	s := &scriptedControl{dir: d, replies: replies}
	go func() {
		for {
			conn, err := l.Accept()
			if err != nil {
				return
			}
			line, _ := bufio.NewReader(conn).ReadString('\n')
			var req struct{ Command string }
			_ = json.Unmarshal([]byte(line), &req)
			s.mu.Lock()
			s.lines = append(s.lines, strings.TrimSpace(line))
			reply := `{"ok":false,"error":"unexpected ` + req.Command + `"}`
			if r := s.replies[req.Command]; len(r) > 0 {
				reply, s.replies[req.Command] = r[0], r[1:]
			}
			s.mu.Unlock()
			fmt.Fprint(conn, reply)
			conn.Close()
		}
	}()
	return s
}

func (s *scriptedControl) requests() []string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return append([]string(nil), s.lines...)
}

// fakeTerminal is /dev/tty: what was typed, what was shown, and the echo.
type fakeTerminal struct {
	typed   *strings.Reader
	shown   bytes.Buffer
	hidden  bool
	hides   int
	closed  int
	hideErr error
}

func (f *fakeTerminal) Read(p []byte) (int, error) {
	if len(p) != 1 {
		return 0, errors.New("read more than one byte")
	}
	return f.typed.Read(p)
}

func (f *fakeTerminal) Write(p []byte) (int, error) { return f.shown.Write(p) }

// useTerminal makes every prompt open term.
func useTerminal(t *testing.T, term *fakeTerminal) {
	t.Helper()
	old := openTerminal
	t.Cleanup(func() { openTerminal = old })
	openTerminal = func() (*terminal, error) {
		return &terminal{rw: term, close: func() error { term.closed++; return nil }, hide: func() (func(), error) {
			if term.hideErr != nil {
				return nil, term.hideErr
			}
			term.hides++
			term.hidden = true
			return func() { term.hidden = false }, nil
		}}, nil
	}
}

// TestAppleSignIn: the Apple ID asked in the open, the password and the
// two-factor code read hidden from the terminal, never from stdout.
func TestAppleSignIn(t *testing.T) {
	ctl := newScriptedControl(t, map[string][]string{
		"apple.status": {`{"ok":true,"result":{"state":"signedOut"}}`},
		"apple.signIn": {`{"ok":true,"result":{"appleId":"a@example.com","state":"needsCode","codeVia":"SMS to •••42"}}`},
		"apple.code":   {`{"ok":true,"result":{"appleId":"a@example.com","state":"signedIn"}}`},
	})
	term := &fakeTerminal{typed: strings.NewReader(" a@example.com \nsecret pw\n123456\nleft\n")}
	useTerminal(t, term)
	out, err := runCmd([]string{"HOME=" + t.TempDir()}, "apple", "sign-in", "--data", ctl.dir)
	if err != nil || out != "Apple ID: a@example.com\nState: signedIn\n" {
		t.Fatalf("sign-in = %q, %v", out, err)
	}
	if shown := term.shown.String(); shown != "Apple ID: Password for a@example.com: \nTwo-factor code (sent to SMS to •••42): \n" {
		t.Errorf("terminal showed %q", shown)
	}
	if term.hides != 2 || term.hidden || term.closed != 3 {
		t.Errorf("hides %d, hidden %v, closed %d", term.hides, term.hidden, term.closed)
	}
	if rest, _ := io.ReadAll(term.typed); string(rest) != "left\n" {
		t.Errorf("read past the code: %q left", rest)
	}
	want := []string{`{"command":"apple.status","args":{}}`, `{"command":"apple.signIn","args":{"appleId":"a@example.com","password":"secret pw"}}`,
		`{"command":"apple.code","args":{"code":"123456"}}`}
	if got := ctl.requests(); len(got) != 3 || got[0] != want[0] || !jsonEqual(t, []byte(got[1]), []byte(want[1])) || !jsonEqual(t, []byte(got[2]), []byte(want[2])) {
		t.Errorf("requests %q", got)
	}
}

// TestAppleSignInPasswordStdin: the stored Apple ID, the password from
// stdin less its line end, and no prompt when Apple asks for no code.
func TestAppleSignInPasswordStdin(t *testing.T) {
	ctl := newScriptedControl(t, map[string][]string{
		"apple.status": {`{"ok":true,"result":{"appleId":"s@example.com","state":"signedOut"}}`},
		"apple.signIn": {`{"ok":true,"result":{"appleId":"s@example.com","state":"signedIn","notice":"n"}}`},
	})
	term := &fakeTerminal{typed: strings.NewReader("")}
	useTerminal(t, term)
	out, err := runCmdIn([]string{"HOME=" + t.TempDir()}, "p w\r\n", "apple", "sign-in", "--password-stdin", "--json", "--data", ctl.dir)
	if err != nil || out != `{"appleId":"s@example.com","state":"signedIn","notice":"n"}`+"\n" || term.closed != 0 {
		t.Fatalf("sign-in = %q, %v, terminal opened %d", out, err, term.closed)
	}
	if got := ctl.requests(); len(got) != 2 || !jsonEqual(t, []byte(got[1]), []byte(`{"command":"apple.signIn","args":{"appleId":"s@example.com","password":"p w"}}`)) {
		t.Errorf("requests %q", got)
	}
	// --apple-id wins over the stored one; a password of "x\n\n" keeps one line end.
	ctl = newScriptedControl(t, map[string][]string{
		"apple.status": {`{"ok":true,"result":{"appleId":"s@example.com","state":"signedOut"}}`},
		"apple.signIn": {`{"ok":true,"result":{"state":"signedIn"}}`},
	})
	if _, err := runCmdIn([]string{"HOME=" + t.TempDir()}, "x\n\n", "apple", "sign-in", "--apple-id", "o@example.com", "--password-stdin", "--data", ctl.dir); err != nil {
		t.Fatal(err)
	}
	if got := ctl.requests(); len(got) != 2 || !jsonEqual(t, []byte(got[1]), []byte(`{"command":"apple.signIn","args":{"appleId":"o@example.com","password":"x\n"}}`)) {
		t.Errorf("requests %q", got)
	}
	if p, err := readPassword(nil); p != "" || err != nil {
		t.Errorf("readPassword(nil) = %q, %v", p, err)
	}
	if _, err := readPassword(failingReader{}); err == nil || !strings.Contains(err.Error(), "reading the password") {
		t.Errorf("readPassword(failing) = %v", err)
	}
}

// TestAppleSignInCodeRefused: a refused code is said on stderr and asked
// again, three times at most; not signed in is exit 1.
func TestAppleSignInCodeRefused(t *testing.T) {
	needs := `{"ok":true,"result":{"appleId":"a","state":"needsCode"}}`
	ctl := newScriptedControl(t, map[string][]string{
		"apple.status": {`{"ok":true,"result":{"appleId":"a","state":"signedOut"}}`},
		"apple.signIn": {needs},
		"apple.code":   {`{"ok":false,"error":"Incorrect verification code"}`, needs, `{"ok":false,"error":"Incorrect verification code"}`},
	})
	term := &fakeTerminal{typed: strings.NewReader("pw\n1\n2\n3\n4\n")}
	useTerminal(t, term)
	var out, errOut bytes.Buffer
	app := &cli.App{Name: "mason", Commands: Commands("1.2.2"), Reader: strings.NewReader(""), Writer: &out, ErrWriter: &errOut, ExitErrHandler: func(*cli.Context, error) {}}
	SetEnv(app, []string{"HOME=" + t.TempDir()})
	err := app.Run([]string{"mason", "apple", "sign-in", "--data", ctl.dir})
	if exitCode(err) != 1 || out.String() != "Apple ID: a\nState: needsCode\n" || errOut.String() != "Incorrect verification code\nIncorrect verification code\n" {
		t.Errorf("sign-in = %q, %q, %v", out.String(), errOut.String(), err)
	}
	if !strings.Contains(term.shown.String(), "Two-factor code (sent to a trusted device): ") || len(ctl.requests()) != 5 {
		t.Errorf("shown %q, requests %q", term.shown.String(), ctl.requests())
	}
}

// TestTerminalPromptFailures: no terminal, Ctrl-D, an echo that cannot be
// turned off, and a terminal that fails mid-line.
func TestTerminalPromptFailures(t *testing.T) {
	old := openTerminal
	t.Cleanup(func() { openTerminal = old })
	// The real one: a test run may or may not have a controlling terminal.
	if term, err := old(); err == nil {
		_ = term.close()
	}
	openTerminal = func() (*terminal, error) { return nil, errors.New("device not configured") }
	if _, err := terminalPrompt("Apple ID: ", false); err == nil || !strings.Contains(err.Error(), `no terminal to ask "Apple ID:"`) {
		t.Errorf("no terminal: %v", err)
	}
	ctl := newScriptedControl(t, map[string][]string{"apple.status": {`{"ok":true,"result":{"state":"signedOut"}}`}})
	if _, err := runCmd([]string{"HOME=" + t.TempDir()}, "apple", "sign-in", "--data", ctl.dir); err == nil || !strings.Contains(err.Error(), "no terminal") {
		t.Errorf("sign-in without a terminal: %v", err)
	}

	term := &fakeTerminal{typed: strings.NewReader("partial")}
	useTerminal(t, term)
	if _, err := terminalPrompt("Q: ", true); !errors.Is(err, errNoAnswer) || term.hidden || term.shown.String() != "Q: \n" {
		t.Errorf("Ctrl-D: %v, hidden %v, shown %q", err, term.hidden, term.shown.String())
	}
	term = &fakeTerminal{typed: strings.NewReader("x\n"), hideErr: errors.New("not a tty")}
	useTerminal(t, term)
	if _, err := terminalPrompt("Q: ", true); err == nil || err.Error() != "not a tty" {
		t.Errorf("hide: %v", err)
	}
	if _, err := readLine(failingReader{}); err == nil || err.Error() != "broken pipe" {
		t.Errorf("readLine(failing) = %v", err)
	}
	f, err := os.CreateTemp(t.TempDir(), "notatty")
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	if _, err := hideInput(f.Fd()); err == nil || !strings.Contains(err.Error(), "echo cannot be turned off") {
		t.Errorf("hideInput(file) = %v", err)
	}
	for _, step := range []struct {
		replies map[string][]string
		typed   string
	}{
		{map[string][]string{"apple.status": {`{"ok":true,"result":{}}`}}, ""},
		{map[string][]string{"apple.status": {`{"ok":true,"result":{"appleId":"a"}}`}}, ""},
		{map[string][]string{"apple.status": {`{"ok":true,"result":{"appleId":"a"}}`}, "apple.signIn": {`{"ok":true,"result":{"state":"needsCode"}}`}}, "pw\n"},
		{map[string][]string{"apple.status": {`{"ok":false,"error":"down"}`}}, ""},
	} {
		useTerminal(t, &fakeTerminal{typed: strings.NewReader(step.typed)})
		ctl := newScriptedControl(t, step.replies)
		if _, err := runCmd([]string{"HOME=" + t.TempDir()}, "apple", "sign-in", "--data", ctl.dir); err == nil {
			t.Errorf("%v: no error", step.replies)
		}
	}
}

// ptyTerminal makes every prompt open a fresh handle on a real
// pseudo-terminal, echo control included; it returns the typing side.
func ptyTerminal(t *testing.T) *os.File {
	t.Helper()
	m, tty, err := openPty()
	if err != nil {
		t.Skipf("no pseudo-terminal: %v", err)
	}
	t.Cleanup(func() { m.Close(); tty.Close() })
	old := openTerminal
	t.Cleanup(func() { openTerminal = old })
	openTerminal = func() (*terminal, error) {
		f, err := os.OpenFile(tty.Name(), os.O_RDWR|syscall.O_NOCTTY, 0)
		if err != nil {
			return nil, err
		}
		return &terminal{rw: f, hide: func() (func(), error) { return hideInput(f.Fd()) }, close: f.Close}, nil
	}
	return m
}

// readUntil reads the typing side until it has shown want.
func readUntil(t *testing.T, m *os.File, want string) string {
	t.Helper()
	var got []byte
	b := make([]byte, 256)
	_ = m.SetReadDeadline(time.Now().Add(5 * time.Second))
	for !strings.Contains(string(got), want) {
		n, err := m.Read(b)
		got = append(got, b[:n]...)
		if err != nil {
			t.Fatalf("read %q: %v", got, err)
		}
	}
	return string(got)
}

// TestTerminalPromptOnAPty: a hidden answer is not echoed and the echo is
// back on after it; a visible one is echoed.
func TestTerminalPromptOnAPty(t *testing.T) {
	m := ptyTerminal(t)
	tty, _ := openTerminal()
	defer tty.close()
	fd := tty.rw.(*os.File).Fd()
	before, err := getTermios(fd)
	if err != nil {
		t.Fatal(err)
	}
	type answer struct {
		text string
		err  error
	}
	answers := make(chan answer, 1)
	go func() {
		a, err := terminalPrompt("Password: ", true)
		answers <- answer{a, err}
	}()
	readUntil(t, m, "Password: ")
	if _, err := m.WriteString("s3cret word\n"); err != nil {
		t.Fatal(err)
	}
	if a := <-answers; a.err != nil || a.text != "s3cret word" {
		t.Fatalf("hidden answer %+v", a)
	}
	if shown := readUntil(t, m, "\n"); strings.Contains(shown, "s3cret") {
		t.Errorf("the hidden answer was echoed: %q", shown)
	}
	after, _ := getTermios(fd)
	if after.Lflag != before.Lflag || after.Lflag&syscall.ECHO == 0 {
		t.Errorf("echo flags %x after, %x before", after.Lflag, before.Lflag)
	}
	go func() {
		a, err := terminalPrompt("Apple ID: ", false)
		answers <- answer{a, err}
	}()
	readUntil(t, m, "Apple ID: ")
	_, _ = m.WriteString("me@example.com\n")
	if a := <-answers; a.err != nil || a.text != "me@example.com" {
		t.Fatalf("visible answer %+v", a)
	}
	readUntil(t, m, "me@example.com")
}

// TestTerminalPromptInterrupted: Ctrl-C during a hidden prompt turns the
// echo back on before mason stops.
func TestTerminalPromptInterrupted(t *testing.T) {
	m := ptyTerminal(t)
	raised := make(chan syscall.Signal, 1)
	old := raise
	t.Cleanup(func() { raise = old })
	raise = func(sig syscall.Signal) { raised <- sig }
	tty, _ := openTerminal()
	defer tty.close()
	fd := tty.rw.(*os.File).Fd()
	done := make(chan error, 1)
	go func() {
		_, err := terminalPrompt("Code: ", true)
		done <- err
	}()
	readUntil(t, m, "Code: ")
	for i := 0; ; i++ {
		if st, _ := getTermios(fd); st.Lflag&syscall.ECHO == 0 {
			break
		}
		if i > 500 {
			t.Fatal("the echo never went off")
		}
		time.Sleep(time.Millisecond)
	}
	if err := syscall.Kill(os.Getpid(), syscall.SIGINT); err != nil {
		t.Fatal(err)
	}
	select {
	case sig := <-raised:
		if sig != syscall.SIGINT {
			t.Errorf("raised %v", sig)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("SIGINT was not passed on")
	}
	if st, _ := getTermios(fd); st.Lflag&syscall.ECHO == 0 {
		t.Error("the echo is still off after Ctrl-C")
	}
	_, _ = m.WriteString("\n")
	<-done
}
