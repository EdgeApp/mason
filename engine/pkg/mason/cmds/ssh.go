package cmds

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/url"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/coder/websocket"
	"github.com/urfave/cli/v2"
	"golang.org/x/crypto/ssh"

	"github.com/devicelab-dev/maestro-runner/pkg/mason/client"
	"github.com/devicelab-dev/maestro-runner/pkg/mason/sshstore"
)

const sshUsage = `mason ssh <id> [--forward <local>:<remote>]... [-- <command>...]
   mason ssh --proxy <id> [--key-tag <tag>]
   mason ssh --ensure-cert <id> [--key-tag <tag>]
   (each with --target <name>, or --url <origin> with --key-file)`

const sshLine = "mason ssh <id> [--forward <local>:<remote>]... [-- <command>...] | --proxy <id> | --ensure-cert <id>"

func sshCommand(version string) *cli.Command {
	return dashCommand("ssh", "Open a shell or run a command on a test machine, through the master", sshUsage+`

Runs OpenSSH's ssh as the machine's user, every byte through the target's
SSH relay over a pinned WebSocket (mason ssh --proxy as the ProxyCommand),
with a short-lived certificate the master signs for this computer's key
(~/.mason/ssh/id_ed25519, made once). A certificate belongs to the API key
that bought it, and is traded again when less than an hour of it is left.
mason exits with ssh's status. --forward <local>:<remote> (repeatable)
forwards a local port to the machine's 127.0.0.1:<remote>; without a
command, nothing else runs.

--proxy is the ProxyCommand: it copies stdin and stdout to the machine's
relay until either side closes. --ensure-cert gets a certificate and
prints its path, for mason ssh-config's block; it always exits 0. With
--key-tag, a key whose tag differs (the target's key changed since the
block was printed) gets no certificate.
Over HTTPS only (--target, else MASON_TARGET, else the builds default): a
control socket is refused. OpenSSH 8 or later is needed for ssh itself.`, func(c *cli.Context, argv []string) error {
		return sshMain(envOf(c, version), environOf(c), argv)
	})
}

func scpCommand(version string) *cli.Command {
	return command("scp", "Copy a file to or from a test machine, through the master", `mason scp <src> <dst>
   (either side <id>:<path>; with --target <name>, or --url <origin> with --key-file)

Runs OpenSSH's scp with mason ssh's options: the machine's user, its
certificate and the relay as the ProxyCommand. mason exits with scp's
status.`, func(c *cli.Context, argv []string) error {
		return scpMain(envOf(c, version), environOf(c), argv)
	})
}

// dashCommand is command for a command line whose words after -- belong to
// another program: only the words before it are mason's, help included.
func dashCommand(name, usage, usageText string, run func(c *cli.Context, argv []string) error) *cli.Command {
	cmd := command(name, usage, usageText, run)
	cmd.Action = func(c *cli.Context) error {
		argv := c.Args().Slice()
		before, _ := splitDash(argv)
		if slices.Contains(before, "--help") || slices.Contains(before, "-h") {
			return cli.ShowSubcommandHelp(c)
		}
		return run(c, argv)
	}
	return cmd
}

// splitDash is argv's words before the first --, and those after it (nil
// when there is no --).
func splitDash(argv []string) ([]string, []string) {
	if i := slices.Index(argv, "--"); i >= 0 {
		return argv[:i], slices.Clone(argv[i+1:])
	}
	return argv, nil
}

// environOf is the environment SetEnv gave the app, for a child process.
func environOf(c *cli.Context) []string {
	env, _ := c.App.Metadata[envKey].([]string)
	return env
}

// executable is mason's own absolute path, for the ProxyCommand.
var executable = os.Executable

var machineID = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]*$`)

// sshSession is one invocation's machine, endpoint and key.
type sshSession struct {
	env    Env
	r      *remote
	id     string
	name   string // the store's name for the target: its own, else url-<host>-<port>
	shown  string // the target's name, else its origin, for messages
	tag    string
	dir    string
	keyOpt []string // --key-file <absolute path>, when given
}

// sshSetup resolves a's endpoint for machine id: HTTPS only.
func sshSetup(env Env, a *args, id, command string) (*sshSession, error) {
	if !machineID.MatchString(id) {
		return nil, usagef("%s: %q is not a test machine id", command, id)
	}
	ep, err := resolve(env, a)
	if err != nil {
		return nil, err
	}
	if !ep.HTTPS() {
		return nil, usagef("%s needs an HTTPS target: test machines are the master's. Use --target, or sign in with mason login.", command)
	}
	r, err := open(env, ep)
	if err != nil {
		return nil, err
	}
	s := &sshSession{env: env, r: r, id: id, name: ep.Target, shown: ep.Target, tag: sshstore.KeyTag(ep.Key), dir: sshstore.Dir(env.Home)}
	if s.name == "" {
		s.name, s.shown = sshstore.URLName(r.https.Origin()), r.https.Origin()
	}
	if f, _ := a.single("--key-file"); f != "" {
		abs, err := filepath.Abs(f)
		if err != nil {
			return nil, err
		}
		s.keyOpt = []string{"--key-file", abs}
	}
	return s, nil
}

// targetOpts are the options that name s's endpoint to another mason:
// --target, else --url and --pin.
func (s *sshSession) targetOpts() []string {
	if s.r.ep.Target != "" {
		return []string{"--target", s.r.ep.Target}
	}
	out := []string{"--url", s.r.https.Origin()}
	if s.r.ep.Pin != "" {
		out = append(out, "--pin", s.r.ep.Pin)
	}
	return out
}

func (s *sshSession) certPath() string { return sshstore.CertPath(s.dir, s.name, s.tag, s.id) }

// keyChanged is the refusal of a block printed for another key's tag.
func (s *sshSession) keyChanged() string {
	return fmt.Sprintf("mason: the key for %s changed since mason ssh-config printed this block; print it again", s.shown)
}

// sshCertificate is the trade's answer (src/shared/api/testMachines.ts).
type sshCertificate struct {
	Certificate  string `json:"certificate"`
	RelayHostKey string `json:"relayHostKey"`
	Warning      string `json:"warning"`
}

// ensure is the path of a certificate for s's key and machine, valid for
// at least an hour: the stored one, else one traded for now.
func (s *sshSession) ensure() (string, error) {
	pub, err := sshstore.Key(s.dir)
	if err != nil {
		return "", err
	}
	path := s.certPath()
	if sshstore.Cert(path, pub, s.id, now()) != nil && sshstore.HasKnownHost(s.dir, sshstore.Alias(s.name)) {
		return path, nil
	}
	var out sshCertificate
	body := map[string]string{"publicKey": strings.TrimSpace(string(ssh.MarshalAuthorizedKey(pub)))}
	if err := s.r.json("POST", "/api/v2/test-machines/"+url.PathEscape(s.id)+"/ssh-certificate", body, &out); err != nil {
		return "", err
	}
	if out.Warning != "" {
		fmt.Fprintf(s.env.Stderr, "mason: %s\n", out.Warning)
	}
	if _, err := sshstore.WriteCert(path, []byte(out.Certificate), pub, s.id); err != nil {
		return "", fmt.Errorf("%s: %w", s.shown, err)
	}
	if err := sshstore.SetKnownHost(s.dir, sshstore.Alias(s.name), out.RelayHostKey); err != nil {
		return "", fmt.Errorf("%s: %w", s.shown, err)
	}
	return path, nil
}

func sshMain(env Env, environ, argv []string) error {
	before, command := splitDash(argv)
	ensureCert := slices.Contains(before, "--ensure-cert")
	err := sshRun(env, environ, before, command)
	if ensureCert && err != nil {
		// Match exec: a failure would only skip the block, hiding why.
		fmt.Fprintf(env.Stderr, "mason: %s\n", strings.TrimPrefix(err.Error(), "mason: "))
		return nil
	}
	return err
}

func sshRun(env Env, environ, before, command []string) error {
	a, err := parseArgs(before, valued("--forward", "--key-tag"), []string{"--proxy", "--ensure-cert"})
	if err != nil {
		return err
	}
	proxy, ensureCert := a.flags["--proxy"], a.flags["--ensure-cert"]
	keyTag, err := a.single("--key-tag")
	if err != nil {
		return err
	}
	if len(a.positional) != 1 || (proxy && ensureCert) || ((proxy || ensureCert) && (command != nil || len(a.values["--forward"]) != 0)) ||
		(keyTag != "" && !proxy && !ensureCert) {
		return usagef("usage: %s (see `mason ssh --help`)", sshLine)
	}
	forwards, err := sshForwards(a.values["--forward"])
	if err != nil {
		return err
	}
	s, err := sshSetup(env, a, a.positional[0], "mason ssh")
	if err != nil {
		return err
	}
	if keyTag != "" && keyTag != s.tag {
		if ensureCert {
			return errors.New(s.keyChanged())
		}
		return cli.Exit(s.keyChanged(), 1)
	}
	path, err := s.ensure()
	if err != nil {
		return refusedExit(err)
	}
	switch {
	case ensureCert:
		fmt.Fprintln(env.Stdout, path)
		return nil
	case proxy:
		return s.proxy()
	}
	args, err := s.options("ssh")
	if err != nil {
		return err
	}
	if len(forwards) != 0 && command == nil {
		args = append(args, "-N")
	}
	args = append(append(append(args, forwards...), "--", s.id), command...)
	return runOpenSSH(env, environ, "ssh", args)
}

// sshForwards is each --forward <local>:<remote> as -L <local>:127.0.0.1:<remote>.
func sshForwards(values []string) ([]string, error) {
	var out []string
	for _, v := range values {
		local, remotePort, ok := strings.Cut(v, ":")
		if !ok || !isPort(local) || !isPort(remotePort) {
			return nil, usagef("--forward takes <local port>:<remote port>, not %s", v)
		}
		out = append(out, "-L", local+":127.0.0.1:"+remotePort)
	}
	return out, nil
}

func isPort(s string) bool {
	n, err := strconv.Atoi(s)
	return err == nil && n >= 1 && n <= 65535 && strconv.Itoa(n) == s
}

// options are the -o options mason ssh and mason scp give OpenSSH: every
// path absolute, from the store and mason's own path.
func (s *sshSession) options(program string) ([]string, error) {
	exe, err := executable()
	if err != nil {
		return nil, fmt.Errorf("mason %s cannot find its own path for the ProxyCommand: %w", program, err)
	}
	proxy := append(append([]string{exe, "ssh", "--proxy"}, s.targetOpts()...), s.keyOpt...)
	return []string{
		"-o", "User=" + s.id,
		"-o", "ProxyCommand=" + shellLine(proxy) + " %n",
		"-o", "IdentityFile=" + configWord(tokenSafe(filepath.Join(s.dir, sshstore.KeyFile))),
		"-o", "CertificateFile=" + configWord(tokenSafe(s.certPath())),
		"-o", "IdentitiesOnly=yes",
		"-o", "UserKnownHostsFile=" + configWord(tokenSafe(filepath.Join(s.dir, "known_hosts"))),
		"-o", "HostKeyAlias=" + sshstore.Alias(s.name),
	}, nil
}

// proxy copies stdin and stdout to the machine's relay until either side
// closes. It writes nothing else to stdout.
func (s *sshSession) proxy() error {
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	conn, err := client.DialWebSocket(ctx, s.r.https.Origin(), s.r.ep.Pin, s.r.ep.Key, s.env.Version, "/api/v2/ssh/"+url.PathEscape(s.id))
	if err != nil {
		var refused *client.UpgradeRefused
		if errors.As(err, &refused) {
			return cli.Exit(fmt.Sprintf("mason: %s refused the SSH connection: %s", s.shown, refused), 1)
		}
		return err
	}
	up := make(chan struct{})
	go func() {
		_, _ = io.Copy(conn, s.env.Stdin)
		close(up)
	}()
	down := make(chan error, 1)
	go func() {
		_, err := io.Copy(s.env.Stdout, conn)
		down <- err
	}()
	select {
	case <-up:
		// ssh closed our stdin: the session is over.
		_ = conn.Close()
		<-down
		return nil
	case err := <-down:
		_ = conn.Close()
		var ce websocket.CloseError
		if errors.As(err, &ce) {
			reason := ce.Reason
			if reason == "" {
				reason = strconv.Itoa(int(ce.Code))
			}
			return cli.Exit(fmt.Sprintf("mason: %s closed the SSH connection: %s", s.shown, reason), 1)
		}
		if err != nil {
			return fmt.Errorf("%s: %w", s.shown, err)
		}
		return nil
	}
}

// runOpenSSH runs program (ssh, scp) with args, mason's environment and
// stdio, and exits with its status.
func runOpenSSH(env Env, environ []string, program string, args []string) error {
	path, err := lookPath(env, program)
	if err != nil {
		return fmt.Errorf("mason %s needs OpenSSH's %s on PATH: %w", program, program, err)
	}
	cmd := exec.Command(path, args...)
	cmd.Env = environ
	cmd.Stdin, cmd.Stdout, cmd.Stderr = env.Stdin, env.Stdout, env.Stderr
	// Ctrl-C reaches ssh too, which decides; mason waits for its status.
	sig := make(chan os.Signal, 1)
	signal.Notify(sig, os.Interrupt)
	defer signal.Stop(sig)
	err = cmd.Run()
	var ee *exec.ExitError
	if errors.As(err, &ee) {
		code := ee.ExitCode()
		if code < 0 {
			code = 1
		}
		return cli.Exit("", code)
	}
	return err
}

// lookPath finds program on the PATH of mason's environment, else on the
// process's own when that environment has none.
func lookPath(env Env, program string) (string, error) {
	p := env.Getenv("PATH")
	if p == "" {
		return exec.LookPath(program)
	}
	for _, dir := range filepath.SplitList(p) {
		if dir == "" {
			dir = "."
		}
		full := filepath.Join(dir, program)
		if fi, err := os.Stat(full); err == nil && !fi.IsDir() && fi.Mode()&0o111 != 0 {
			return filepath.Abs(full)
		}
	}
	return "", exec.ErrNotFound
}

// tokenSafe escapes OpenSSH's % tokens in a path: %% is a %.
func tokenSafe(path string) string { return strings.ReplaceAll(path, "%", "%%") }

// configWord is a word of an OpenSSH option's value: double-quoted, with
// " and \ escaped, when it holds a space, a quote or a backslash.
func configWord(w string) string {
	if !strings.ContainsAny(w, " \t\"'\\") {
		return w
	}
	return `"` + strings.NewReplacer(`\`, `\\`, `"`, `\"`).Replace(w) + `"`
}

var shellSafe = regexp.MustCompile(`^[A-Za-z0-9_@%+=:,./-]+$`)

// shellLine is words as the shell OpenSSH runs a ProxyCommand or a Match
// exec with reads them back: a word with anything but plain characters is
// double-quoted, with ", \, $ and ` escaped, and every % is %%.
func shellLine(words []string) string {
	out := make([]string, len(words))
	for i, w := range words {
		w = tokenSafe(w)
		if !shellSafe.MatchString(w) {
			w = `"` + strings.NewReplacer(`\`, `\\`, `"`, `\"`, `$`, `\$`, "`", "\\`").Replace(w) + `"`
		}
		out[i] = w
	}
	return strings.Join(out, " ")
}

// scpSide is the machine id of an <id>:<path> argument: a colon before any
// slash, as scp reads it.
func scpSide(arg string) (string, bool) {
	i := strings.Index(arg, ":")
	if i <= 0 || strings.Contains(arg[:i], "/") {
		return "", false
	}
	return arg[:i], true
}

func scpMain(env Env, environ, argv []string) error {
	a, err := parseArgs(argv, valued(), nil)
	if err != nil {
		return err
	}
	if len(a.positional) != 2 {
		return usagef("usage: mason scp <src> <dst>, one of them <id>:<path> (see `mason scp --help`)")
	}
	src, dst := a.positional[0], a.positional[1]
	srcID, fromMachine := scpSide(src)
	dstID, toMachine := scpSide(dst)
	if fromMachine == toMachine {
		return usagef("mason scp copies between this computer and one test machine: exactly one of <src> and <dst> is <id>:<path>")
	}
	id := srcID + dstID
	s, err := sshSetup(env, a, id, "mason scp")
	if err != nil {
		return err
	}
	if _, err := s.ensure(); err != nil {
		return refusedExit(err)
	}
	args, err := s.options("scp")
	if err != nil {
		return err
	}
	return runOpenSSH(env, environ, "scp", append(args, "--", src, dst))
}
