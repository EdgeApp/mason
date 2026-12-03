package cmds

import (
	"bytes"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/urfave/cli/v2"
	"golang.org/x/crypto/ssh"

	"github.com/devicelab-dev/maestro-runner/pkg/mason/client"
	"github.com/devicelab-dev/maestro-runner/pkg/mason/sshstore"
)

// relayStandIn is a master's side of mason ssh: the certificate trade,
// signed by its own CA, and the WebSocket, which echoes bytes.
type relayStandIn struct {
	*httptest.Server
	pin      string
	ca       ssh.Signer
	hostKey  ssh.Signer
	mu       sync.Mutex
	trades   []string // each trade's bearer
	sockets  []string // each upgrade's bearer
	validFor time.Duration
	warning  string
}

func newSigner(t *testing.T) ssh.Signer {
	t.Helper()
	_, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	s, err := ssh.NewSignerFromKey(priv)
	if err != nil {
		t.Fatal(err)
	}
	return s
}

func newRelayStandIn(t *testing.T) *relayStandIn {
	t.Helper()
	r := &relayStandIn{ca: newSigner(t), hostKey: newSigner(t), validFor: 24 * time.Hour}
	r.Server = httptest.NewTLSServer(http.HandlerFunc(r.serve))
	t.Cleanup(r.Close)
	r.pin = client.PinOf(r.Certificate().RawSubjectPublicKeyInfo)
	return r
}

func (r *relayStandIn) serve(w http.ResponseWriter, req *http.Request) {
	bearer := strings.TrimPrefix(req.Header.Get("Authorization"), "Bearer ")
	if id, ok := strings.CutPrefix(req.URL.Path, "/api/v2/ssh/"); ok {
		r.mu.Lock()
		r.sockets = append(r.sockets, bearer)
		r.mu.Unlock()
		switch id {
		case "tm-busy":
			w.Header().Set("Content-Type", "text/plain")
			w.WriteHeader(503)
			fmt.Fprint(w, "This Mason host is waiting for its master.\nsecond line\n")
			return
		}
		c, err := websocket.Accept(w, req, nil)
		if err != nil {
			return
		}
		defer c.CloseNow()
		if id == "tm-gone" {
			_ = c.Close(websocket.StatusPolicyViolation, "The test machine was destroyed")
			return
		}
		if id == "tm-quiet" {
			_ = c.Close(websocket.StatusInternalError, "")
			return
		}
		for {
			typ, data, err := c.Read(req.Context())
			if err != nil {
				return
			}
			if id == "tm-done" {
				_ = c.Close(websocket.StatusNormalClosure, "")
				return
			}
			if err := c.Write(req.Context(), typ, data); err != nil {
				return
			}
		}
	}
	rest, ok := strings.CutPrefix(req.URL.Path, "/api/v2/test-machines/")
	id, ok2 := strings.CutSuffix(rest, "/ssh-certificate")
	if !ok || !ok2 || req.Method != "POST" {
		w.WriteHeader(404)
		fmt.Fprint(w, `{"error":"Not found"}`)
		return
	}
	r.mu.Lock()
	r.trades = append(r.trades, bearer)
	validFor, warning := r.validFor, r.warning
	r.mu.Unlock()
	w.Header().Set("Content-Type", "application/json")
	if id == "tm-missing" {
		w.WriteHeader(404)
		fmt.Fprintf(w, `{"error":"No test machine %s"}`, id)
		return
	}
	var body struct {
		PublicKey string `json:"publicKey"`
	}
	_ = json.NewDecoder(req.Body).Decode(&body)
	pub, _, _, _, err := ssh.ParseAuthorizedKey([]byte(body.PublicKey))
	if err != nil {
		w.WriteHeader(400)
		fmt.Fprint(w, `{"error":"The public key is not an ssh-ed25519 key"}`)
		return
	}
	line := ""
	if id == "tm-plain" {
		line = body.PublicKey // not a certificate
	} else {
		cert := &ssh.Certificate{Key: pub, Serial: uint64(len(r.trades)), CertType: ssh.UserCert, KeyId: "key:k1/" + id,
			ValidPrincipals: []string{id}, ValidAfter: uint64(time.Now().Add(-time.Minute).Unix()), ValidBefore: uint64(time.Now().Add(validFor).Unix())}
		if err := cert.SignCert(rand.Reader, r.ca); err != nil {
			w.WriteHeader(500)
			return
		}
		line = strings.TrimSpace(string(ssh.MarshalAuthorizedKey(cert))) + " key:k1/" + id
	}
	hostKey := strings.TrimSpace(string(ssh.MarshalAuthorizedKey(r.hostKey.PublicKey())))
	if id == "tm-badhost" {
		hostKey = "junk"
	}
	out := map[string]any{"certificate": line, "serial": len(r.trades), "user": id, "relayHostKey": hostKey,
		"validAfter": time.Now().UnixMilli(), "validBefore": time.Now().Add(validFor).UnixMilli()}
	if warning != "" {
		out["warning"] = warning
	}
	_ = json.NewEncoder(w).Encode(out)
}

func (r *relayStandIn) tradeBearers() []string {
	r.mu.Lock()
	defer r.mu.Unlock()
	return slices.Clone(r.trades)
}

func (r *relayStandIn) socketBearers() []string {
	r.mu.Lock()
	defer r.mu.Unlock()
	return slices.Clone(r.sockets)
}

// runSSH runs mason with stdin and answers stdout, stderr and the error.
func runSSH(env []string, stdin io.Reader, argv ...string) (string, string, error) {
	var out, errOut bytes.Buffer
	if stdin == nil {
		stdin = strings.NewReader("")
	}
	app := &cli.App{Name: "mason", Commands: Commands("1.2.2"), Reader: stdin, Writer: &out, ErrWriter: &errOut, ExitErrHandler: func(*cli.Context, error) {}}
	SetEnv(app, env)
	err := app.Run(append([]string{"mason"}, argv...))
	return out.String(), errOut.String(), err
}

// sshHome is a HOME, with a space, whose config.json names the relay as
// target scratch with key test-key.
func sshHome(t *testing.T, r *relayStandIn) string {
	t.Helper()
	home := filepath.Join(t.TempDir(), "the home")
	writeTarget(t, home, "scratch", r.URL, r.pin, "test-key")
	return home
}

func TestSSHEnsureCertTradesStoresAndRenews(t *testing.T) {
	r := newRelayStandIn(t)
	home := sshHome(t, r)
	env := []string{"HOME=" + home}
	dir := filepath.Join(home, ".mason", "ssh")
	tag := sshstore.KeyTag("test-key")
	want := filepath.Join(dir, "certs", "scratch", tag, "tm-aaaa-cert.pub")

	r.warning = "The SSH CA is not backed up yet."
	out, errOut, err := runSSH(env, nil, "ssh", "--ensure-cert", "tm-aaaa")
	if err != nil || out != want+"\n" || errOut != "mason: The SSH CA is not backed up yet.\n" {
		t.Fatalf("ensure-cert: %q %q %v", out, errOut, err)
	}
	priv, _ := os.ReadFile(filepath.Join(dir, "id_ed25519"))
	for _, p := range []string{filepath.Join(dir, "id_ed25519"), filepath.Join(dir, "id_ed25519.pub"), want} {
		if fi, err := os.Stat(p); err != nil || fi.Mode().Perm() != 0o600 {
			t.Errorf("%s: %v %v", p, fi, err)
		}
	}
	known, _ := os.ReadFile(filepath.Join(dir, "known_hosts"))
	if string(known) != "mason-relay-scratch "+string(ssh.MarshalAuthorizedKey(r.hostKey.PublicKey())) {
		t.Errorf("known_hosts %q", known)
	}
	// Reused while more than an hour is left; the key stays the one made.
	r.warning = ""
	if out, _, err := runSSH(env, nil, "ssh", "--ensure-cert", "tm-aaaa", "--target", "scratch"); err != nil || out != want+"\n" {
		t.Fatalf("again: %q %v", out, err)
	}
	if got := r.tradeBearers(); !slices.Equal(got, []string{"test-key"}) {
		t.Errorf("trades %v", got)
	}
	// A lost known_hosts line is traded for again.
	if err := os.WriteFile(filepath.Join(dir, "known_hosts"), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if _, _, err := runSSH(env, nil, "ssh", "--ensure-cert", "tm-aaaa"); err != nil || len(r.tradeBearers()) != 2 {
		t.Fatalf("known_hosts lost: %v %d", err, len(r.tradeBearers()))
	}
	// Less than an hour left: renewed on each use until a longer one comes.
	r.validFor = 30 * time.Minute
	if err := os.Remove(want); err != nil {
		t.Fatal(err)
	}
	for range 2 {
		if _, _, err := runSSH(env, nil, "ssh", "--ensure-cert", "tm-aaaa"); err != nil {
			t.Fatal(err)
		}
	}
	if n := len(r.tradeBearers()); n != 4 {
		t.Errorf("trades %d, want 4", n)
	}
	r.validFor = 24 * time.Hour
	for range 2 {
		if _, _, err := runSSH(env, nil, "ssh", "--ensure-cert", "tm-aaaa"); err != nil {
			t.Fatal(err)
		}
	}
	if n := len(r.tradeBearers()); n != 5 {
		t.Errorf("trades %d, want 5", n)
	}
	if priv2, _ := os.ReadFile(filepath.Join(dir, "id_ed25519")); !bytes.Equal(priv, priv2) {
		t.Error("the key was made again")
	}
}

func TestSSHKeyTagPerKey(t *testing.T) {
	r := newRelayStandIn(t)
	home := sshHome(t, r)
	env := []string{"HOME=" + home}
	keys := t.TempDir()
	k1, k2 := filepath.Join(keys, "one"), filepath.Join(keys, "two")
	if err := os.WriteFile(k1, []byte("key-one\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(k2, []byte("key-two\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	var paths []string
	for _, k := range []string{k1, k2, k1, k2} {
		out, _, err := runSSH(env, nil, "ssh", "--ensure-cert", "--target", "scratch", "--key-file", k, "tm-aaaa")
		if err != nil {
			t.Fatal(err)
		}
		paths = append(paths, strings.TrimSpace(out))
	}
	// Two trades, each with its own bearer; the second key never reused the
	// first's still-valid certificate.
	if got := r.tradeBearers(); !slices.Equal(got, []string{"key-one", "key-two"}) {
		t.Errorf("trades %v", got)
	}
	dir := filepath.Join(home, ".mason", "ssh", "certs", "scratch")
	want1 := filepath.Join(dir, sshstore.KeyTag("key-one"), "tm-aaaa-cert.pub")
	want2 := filepath.Join(dir, sshstore.KeyTag("key-two"), "tm-aaaa-cert.pub")
	if !slices.Equal(paths, []string{want1, want2, want1, want2}) {
		t.Errorf("paths %v", paths)
	}
	entries, _ := os.ReadDir(dir)
	if len(entries) != 2 {
		t.Errorf("certs/scratch: %v", entries)
	}
}

func TestSSHKeyTagChanged(t *testing.T) {
	r := newRelayStandIn(t)
	env := []string{"HOME=" + sshHome(t, r)}
	line := "mason: the key for scratch changed since mason ssh-config printed this block; print it again"
	out, errOut, err := runSSH(env, nil, "ssh", "--ensure-cert", "--target", "scratch", "--key-tag", "0123456789abcdef", "tm-aaaa")
	if err != nil || out != "" || errOut != line+"\n" {
		t.Errorf("ensure-cert: %q %q %v", out, errOut, err)
	}
	out, _, err = runSSH(env, nil, "ssh", "--proxy", "--target", "scratch", "--key-tag", "0123456789abcdef", "tm-aaaa")
	if exitCode(err) != 1 || err.Error() != line || out != "" {
		t.Errorf("proxy: %q %v", out, err)
	}
	if n := len(r.tradeBearers()) + len(r.socketBearers()); n != 0 {
		t.Errorf("%d requests", n)
	}
	// The block's own tag still works.
	if out, _, err := runSSH(env, nil, "ssh", "--ensure-cert", "--key-tag", sshstore.KeyTag("test-key"), "tm-aaaa"); err != nil || out == "" {
		t.Errorf("matching tag: %q %v", out, err)
	}
}

func TestSSHEnsureCertFailuresExitZero(t *testing.T) {
	r := newRelayStandIn(t)
	home := sshHome(t, r)
	env := []string{"HOME=" + home}
	for name, c := range map[string]struct {
		argv []string
		want string
	}{
		"unknown machine":   {[]string{"tm-missing"}, "mason: HTTP 404: No test machine tm-missing\n"},
		"control socket":    {[]string{"tm-aaaa", "--data", t.TempDir()}, "mason: mason ssh needs an HTTPS target"},
		"not a certificate": {[]string{"tm-plain"}, "mason: scratch: the certificate is a plain key"},
		"bad host key":      {[]string{"tm-badhost"}, "mason: scratch: the relay's host key does not parse"},
		"usage":             {[]string{"tm-aaaa", "--bogus"}, "mason: Unknown option --bogus\n"},
		"no target":         {[]string{"tm-aaaa", "--target", "nope"}, `mason: no target "nope"`},
	} {
		out, errOut, err := runSSH(env, nil, append([]string{"ssh", "--ensure-cert"}, c.argv...)...)
		if err != nil || out != "" || !strings.HasPrefix(errOut, c.want) {
			t.Errorf("%s: %q %q %v", name, out, errOut, err)
		}
	}
	// mason ssh itself exits 1 with the master's sentence, as every command
	// prints an error answer.
	_, _, err := runSSH(env, nil, "ssh", "tm-missing")
	if exitCode(err) != 1 || err.Error() != "HTTP 404: No test machine tm-missing" {
		t.Errorf("ssh: %v", err)
	}
	if _, _, err := runSSH(env, nil, "ssh", "--proxy", "tm-missing"); exitCode(err) != 1 || err.Error() != "HTTP 404: No test machine tm-missing" {
		t.Errorf("proxy: %v", err)
	}
}

func TestSSHProxyCopiesBothWays(t *testing.T) {
	r := newRelayStandIn(t)
	env := []string{"HOME=" + sshHome(t, r)}
	inR, inW := io.Pipe()
	outR, outW := io.Pipe()
	done := make(chan error, 1)
	app := &cli.App{Name: "mason", Commands: Commands("1.2.2"), Reader: inR, Writer: outW, ErrWriter: io.Discard, ExitErrHandler: func(*cli.Context, error) {}}
	SetEnv(app, env)
	go func() { done <- app.Run([]string{"mason", "ssh", "--proxy", "--target", "scratch", "tm-aaaa"}) }()
	for _, msg := range []string{"SSH-2.0-OpenSSH_10.3\r\n", strings.Repeat("x", 100000)} {
		go func() { _, _ = inW.Write([]byte(msg)) }()
		buf := make([]byte, len(msg))
		if _, err := io.ReadFull(outR, buf); err != nil || string(buf) != msg {
			t.Fatalf("echo: %v", err)
		}
	}
	inW.Close()
	select {
	case err := <-done:
		if err != nil {
			t.Errorf("proxy: %v", err)
		}
	case <-time.After(20 * time.Second):
		t.Fatal("the proxy did not end when stdin closed")
	}
	if got := r.socketBearers(); !slices.Equal(got, []string{"test-key"}) {
		t.Errorf("sockets %v", got)
	}
}

func TestSSHProxyEnds(t *testing.T) {
	r := newRelayStandIn(t)
	env := []string{"HOME=" + sshHome(t, r)}
	// Refused before the upgrade: one line, nothing on stdout, exit 1.
	out, _, err := runSSH(env, nil, "ssh", "--proxy", "tm-busy")
	if exitCode(err) != 1 || out != "" || err.Error() != "mason: scratch refused the SSH connection: 503 This Mason host is waiting for its master." {
		t.Errorf("503: %q %v", out, err)
	}
	// Closed by the master with a reason, or with none.
	// stdin stays open: the master ends the session.
	open, _ := io.Pipe()
	out, _, err = runSSH(env, open, "ssh", "--proxy", "tm-gone")
	if exitCode(err) != 1 || out != "" || err.Error() != "mason: scratch closed the SSH connection: The test machine was destroyed" {
		t.Errorf("closed: %q %v", out, err)
	}
	if _, _, err = runSSH(env, open, "ssh", "--proxy", "tm-quiet"); exitCode(err) != 1 || err.Error() != "mason: scratch closed the SSH connection: 1011" {
		t.Errorf("closed without a reason: %v", err)
	}
	// A normal close after the client spoke: exit 0.
	inR, inW := io.Pipe()
	go func() { _, _ = inW.Write([]byte("hi")) }()
	if _, _, err = runSSH(env, inR, "ssh", "--proxy", "tm-done"); err != nil {
		t.Errorf("normal close: %v", err)
	}
	// --url: the origin names the endpoint.
	env = []string{"HOME=" + t.TempDir(), "MASON_API_KEY=test-key"}
	if _, _, err = runSSH(env, nil, "ssh", "--proxy", "--url", r.URL, "--pin", r.pin, "tm-busy"); err == nil || err.Error() != "mason: "+r.URL+" refused the SSH connection: 503 This Mason host is waiting for its master." {
		t.Errorf("--url 503: %v", err)
	}
}

func TestSSHProxyWrongPin(t *testing.T) {
	r := newRelayStandIn(t)
	home := sshHome(t, r)
	env := []string{"HOME=" + home}
	if _, _, err := runSSH(env, nil, "ssh", "--ensure-cert", "tm-aaaa"); err != nil {
		t.Fatal(err)
	}
	// The certificate is fresh, so only the WebSocket checks the pin.
	wrong := "sha256//" + strings.Repeat("A", 43) + "="
	_, _, err := runSSH(env, nil, "ssh", "--proxy", "--pin", wrong, "tm-aaaa")
	if exitCode(err) != 1 || !strings.Contains(err.Error(), "does not match the pin") {
		t.Errorf("wrong pin: %v", err)
	}
	if n := len(r.socketBearers()); n != 0 {
		t.Errorf("%d upgrades reached the server", n)
	}
	// The master is gone.
	r.Close()
	_, _, err = runSSH(env, nil, "ssh", "--proxy", "tm-aaaa")
	if exitCode(err) != 1 || !strings.Contains(err.Error(), "cannot reach") {
		t.Errorf("gone: %v", err)
	}
}

// stubOpenSSH writes ssh and scp scripts into a new directory that print
// their argv, one word per line, and exit with $STUB_EXIT; -G prints
// $STUB_USER as the user.
func stubOpenSSH(t *testing.T) string {
	t.Helper()
	dir := t.TempDir()
	script := `#!/bin/sh
if [ "$1" = "-G" ]; then
  [ -n "$STUB_G_FAIL" ] && exit 255
  echo "hostname tm-probe"
  echo "user ${STUB_USER:-tm-probe}"
  exit 0
fi
echo "$0"
for a in "$@"; do echo "$a"; done
echo "HOME=$HOME"
exit ${STUB_EXIT:-0}
`
	for _, name := range []string{"ssh", "scp"} {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(script), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	return dir
}

// fakeExecutable makes mason's own path one with a space and a quote.
func fakeExecutable(t *testing.T) string {
	t.Helper()
	exe := filepath.Join(t.TempDir(), "mason bin", `ma"son`)
	old := executable
	executable = func() (string, error) { return exe, nil }
	t.Cleanup(func() { executable = old })
	return exe
}

func TestSSHRunsOpenSSH(t *testing.T) {
	r := newRelayStandIn(t)
	home := sshHome(t, r)
	stubs := stubOpenSSH(t)
	exe := fakeExecutable(t)
	env := []string{"HOME=" + home, "PATH=" + stubs}
	dir := filepath.Join(home, ".mason", "ssh")
	tag := sshstore.KeyTag("test-key")
	q := func(p string) string { return `"` + p + `"` }
	quotedExe := `"` + strings.ReplaceAll(exe, `"`, `\"`) + `"`
	opts := func(target, alias, id string, extra ...string) []string {
		return []string{
			"-o", "User=" + id,
			"-o", "ProxyCommand=" + quotedExe + " ssh --proxy " + strings.Join(append(target2(target), extra...), " ") + " %n",
			"-o", "IdentityFile=" + q(filepath.Join(dir, "id_ed25519")),
			"-o", "CertificateFile=" + q(filepath.Join(dir, "certs", alias, tag, id+"-cert.pub")),
			"-o", "IdentitiesOnly=yes",
			"-o", "UserKnownHostsFile=" + q(filepath.Join(dir, "known_hosts")),
			"-o", "HostKeyAlias=mason-relay-" + alias,
		}
	}
	lines := func(out string) []string { return strings.Split(strings.TrimSuffix(out, "\n"), "\n") }
	check := func(name, out string, program string, want []string) {
		t.Helper()
		got := lines(out)
		want = append(append([]string{filepath.Join(stubs, program)}, want...), "HOME="+home)
		if !slices.Equal(got, want) {
			t.Errorf("%s:\n%s\nwant\n%s", name, strings.Join(got, "\n"), strings.Join(want, "\n"))
		}
		for _, w := range got {
			if strings.Contains(w, "~") || strings.Contains(w, "%d") {
				t.Errorf("%s: %q holds ~ or %%d", name, w)
			}
		}
	}

	out, _, err := runSSH(env, nil, "ssh", "tm-aaaa")
	if err != nil {
		t.Fatal(err)
	}
	check("shell", out, "ssh", append(opts("scratch", "scratch", "tm-aaaa"), "--", "tm-aaaa"))

	out, _, err = runSSH(env, nil, "ssh", "tm-aaaa", "--forward", "8080:80", "--forward", "5433:5432")
	if err != nil {
		t.Fatal(err)
	}
	check("forward", out, "ssh", append(opts("scratch", "scratch", "tm-aaaa"), "-N", "-L", "8080:127.0.0.1:80", "-L", "5433:127.0.0.1:5432", "--", "tm-aaaa"))

	out, _, err = runSSH(env, nil, "ssh", "tm-aaaa", "--forward", "8080:80", "--", "ls", "-la", "--help")
	if err != nil {
		t.Fatal(err)
	}
	check("command", out, "ssh", append(opts("scratch", "scratch", "tm-aaaa"), "-L", "8080:127.0.0.1:80", "--", "tm-aaaa", "ls", "-la", "--help"))

	// --key-file is passed on as an absolute path.
	cwd, _ := os.Getwd()
	keyFile := filepath.Join(t.TempDir(), "k")
	if err := os.WriteFile(keyFile, []byte("test-key"), 0o600); err != nil {
		t.Fatal(err)
	}
	rel, err := filepath.Rel(cwd, keyFile)
	if err != nil {
		t.Fatal(err)
	}
	out, _, err = runSSH(env, nil, "ssh", "tm-aaaa", "--key-file", rel)
	if err != nil {
		t.Fatal(err)
	}
	check("key file", out, "ssh", append(opts("scratch", "scratch", "tm-aaaa", "--key-file", keyFile), "--", "tm-aaaa"))

	// --url and --pin name the endpoint when they chose it.
	urlEnv := []string{"HOME=" + home, "PATH=" + stubs, "MASON_API_KEY=test-key"}
	out, _, err = runSSH(urlEnv, nil, "ssh", "tm-aaaa", "--url", r.URL, "--pin", r.pin)
	if err != nil {
		t.Fatal(err)
	}
	alias := sshstore.URLName(r.URL)
	check("url", out, "ssh", append(opts("url:"+r.URL+" "+r.pin, alias, "tm-aaaa"), "--", "tm-aaaa"))

	// scp: either side.
	out, _, err = runSSH(env, nil, "scp", "./local file", "tm-aaaa:/tmp/x")
	if err != nil {
		t.Fatal(err)
	}
	check("scp to", out, "scp", append(opts("scratch", "scratch", "tm-aaaa"), "--", "./local file", "tm-aaaa:/tmp/x"))
	out, _, err = runSSH(env, nil, "scp", "tm-bbbb:/etc/hosts", "/tmp/a:b")
	if err != nil {
		t.Fatal(err)
	}
	check("scp from", out, "scp", append(opts("scratch", "scratch", "tm-bbbb"), "--", "tm-bbbb:/etc/hosts", "/tmp/a:b"))

	// mason exits with ssh's status.
	_, _, err = runSSH(append(env, "STUB_EXIT=7"), nil, "ssh", "tm-aaaa", "--", "false")
	if exitCode(err) != 7 {
		t.Errorf("exit %d: %v", exitCode(err), err)
	}
	_, _, err = runSSH(append(env, "STUB_EXIT=3"), nil, "scp", "a", "tm-aaaa:b")
	if exitCode(err) != 3 {
		t.Errorf("scp exit %d: %v", exitCode(err), err)
	}
	if n := len(r.tradeBearers()); n != 3 {
		t.Errorf("trades %d, want 3 (tm-aaaa on scratch and by --url, tm-bbbb)", n)
	}
}

// target2 is the ProxyCommand's endpoint options in TestSSHRunsOpenSSH:
// a target's name, or "url:<origin> <pin>".
func target2(target string) []string {
	if rest, ok := strings.CutPrefix(target, "url:"); ok {
		origin, pin, _ := strings.Cut(rest, " ")
		return []string{"--url", origin, "--pin", pin}
	}
	return []string{"--target", target}
}

func TestSSHUsage(t *testing.T) {
	r := newRelayStandIn(t)
	home := sshHome(t, r)
	env := []string{"HOME=" + home, "PATH=" + t.TempDir()}
	for _, argv := range [][]string{
		{"ssh"},
		{"ssh", "tm-a", "tm-b"},
		{"ssh", "--proxy", "tm-a", "--", "ls"},
		{"ssh", "--proxy", "tm-a", "--forward", "1:2"},
		{"ssh", "tm-a", "--key-tag", "x"},
		{"ssh", "tm-a", "--key-tag", "x", "--key-tag", "y", "--proxy"},
		{"ssh", "tm-a", "--forward", "80"},
		{"ssh", "tm-a", "--forward", "0:80"},
		{"ssh", "tm-a", "--forward", "x:80"},
		{"ssh", "tm-a", "--forward", "80:070"},
		{"ssh", "-x"},
		{"ssh", "tm/a"},
		{"ssh", "tm-a", "--data", t.TempDir()},
		{"ssh", "tm-a", "--bogus"},
		{"scp", "a"},
		{"scp", "a", "b"},
		{"scp", "tm-a:x", "tm-b:y"},
		{"scp", "a", "b", "--bogus"},
		{"scp", "a", "x/y:b", "--data", t.TempDir()},
		{"scp", "a", ":b"},
	} {
		if _, _, err := runSSH(env, nil, argv...); exitCode(err) != 2 {
			t.Errorf("%v: exit %d %v", argv, exitCode(err), err)
		}
	}
	// --ensure-cert exits 0 even then, saying why.
	if _, errOut, err := runSSH(env, nil, "ssh", "--proxy", "--ensure-cert", "tm-a"); err != nil || !strings.HasPrefix(errOut, "mason: usage: mason ssh") {
		t.Errorf("--proxy --ensure-cert: %q %v", errOut, err)
	}
	// No ssh on the PATH given: exit 1, after the certificate.
	if _, _, err := runSSH(env, nil, "ssh", "tm-aaaa"); exitCode(err) != 1 || !strings.Contains(err.Error(), "needs OpenSSH's ssh on PATH") {
		t.Errorf("no ssh: %v", err)
	}
	// No key.
	if _, _, err := runSSH([]string{"HOME=" + home}, nil, "ssh", "tm-a", "--url", r.URL, "--pin", r.pin); err == nil || err != client.ErrNoKey {
		t.Errorf("no key: %v", err)
	}
	// Help comes from the words before -- only.
	out, _, err := runSSH(env, nil, "ssh", "--help")
	if err != nil || !strings.Contains(out, "mason ssh --ensure-cert <id>") {
		t.Errorf("help: %q %v", out, err)
	}
	if out, _, _ := runSSH(env, nil, "scp", "--help"); !strings.Contains(out, "mason scp <src> <dst>") {
		t.Errorf("scp help: %q", out)
	}
	// mason's own path unknown.
	old := executable
	executable = func() (string, error) { return "", fmt.Errorf("no path") }
	defer func() { executable = old }()
	if _, _, err := runSSH(env, nil, "ssh", "tm-aaaa"); err == nil || !strings.Contains(err.Error(), "cannot find its own path") {
		t.Errorf("no executable: %v", err)
	}
}

func TestLookPathAndQuoting(t *testing.T) {
	stubs := stubOpenSSH(t)
	notExec := filepath.Join(stubs, "plain")
	if err := os.WriteFile(notExec, nil, 0o644); err != nil {
		t.Fatal(err)
	}
	env := Env{Getenv: func(k string) string {
		if k == "PATH" {
			return string(filepath.ListSeparator) + stubs
		}
		return ""
	}}
	if p, err := lookPath(env, "ssh"); err != nil || p != filepath.Join(stubs, "ssh") {
		t.Errorf("ssh: %q %v", p, err)
	}
	if _, err := lookPath(env, "plain"); err == nil {
		t.Error("a file that is not executable")
	}
	// No PATH in mason's environment: the process's own.
	if _, err := lookPath(Env{Getenv: func(string) string { return "" }}, "sh"); err != nil {
		t.Errorf("sh: %v", err)
	}
	for in, want := range map[string]string{
		"/a/b":       "/a/b",
		"/a b/c":     `"/a b/c"`,
		`/a"b`:       `"/a\"b"`,
		`/a\b`:       `"/a\\b"`,
		"/it's/here": `"/it's/here"`,
	} {
		if got := configWord(in); got != want {
			t.Errorf("configWord(%q) = %q, want %q", in, got, want)
		}
	}
	if got := shellLine([]string{"/x y/m", "--a", `q"$` + "`" + `\`, "50%", "ok"}); got != `"/x y/m" --a "q\"\$\`+"`"+`\\" 50%% ok` {
		t.Errorf("shellLine = %s", got)
	}
	if got := tokenSafe("/a%d/b"); got != "/a%%d/b" {
		t.Errorf("tokenSafe = %s", got)
	}
}
