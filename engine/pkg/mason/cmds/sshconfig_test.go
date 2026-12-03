package cmds

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/devicelab-dev/maestro-runner/pkg/mason/sshstore"
)

func TestSSHConfigBlock(t *testing.T) {
	r := newRelayStandIn(t)
	home := sshHome(t, r)
	stubs := stubOpenSSH(t)
	exe := fakeExecutable(t)
	quotedExe := `"` + strings.ReplaceAll(exe, `"`, `\"`) + `"`
	dir := filepath.Join(home, ".mason", "ssh")
	tag := sshstore.KeyTag("test-key")
	block := func(opts string, user bool, alias, tag string) string {
		var b strings.Builder
		if !user {
			b.WriteString("# OpenSSH before 10.2: name the user, ssh <id>@<id>\n")
		}
		ensure := quotedExe + " ssh --ensure-cert " + opts + " --key-tag " + tag + " %n"
		fmt.Fprintf(&b, "Match host tm-* exec \"%s\"\n", strings.NewReplacer(`\`, `\\`, `"`, `\"`).Replace(ensure))
		if user {
			b.WriteString("  User %n\n")
		}
		fmt.Fprintf(&b, "  ProxyCommand %s ssh --proxy %s --key-tag %s %%n\n", quotedExe, opts, tag)
		fmt.Fprintf(&b, "  IdentityFile \"%s/id_ed25519\"\n", dir)
		fmt.Fprintf(&b, "  CertificateFile \"%s/certs/%s/%s/%%n-cert.pub\"\n", dir, alias, tag)
		b.WriteString("  IdentitiesOnly yes\n")
		fmt.Fprintf(&b, "  UserKnownHostsFile \"%s/known_hosts\"\n", dir)
		fmt.Fprintf(&b, "  HostKeyAlias mason-relay-%s\n", alias)
		return b.String()
	}

	// OpenSSH 10.2 or later: User %n.
	env := []string{"HOME=" + home, "PATH=" + stubs}
	out, errOut, err := runSSH(env, nil, "ssh-config", "--target", "scratch")
	if err != nil || errOut != "" {
		t.Fatalf("ssh-config: %v %q", err, errOut)
	}
	if want := block("--target scratch", true, "scratch", tag); out != want {
		t.Errorf("block:\n%s\nwant\n%s", out, want)
	}
	for _, line := range strings.Split(out, "\n") {
		if strings.Contains(line, "~") || strings.Contains(line, "%d") {
			t.Errorf("%q holds ~ or %%d", line)
		}
	}

	// OpenSSH 9.x, a probe that fails, and no ssh: no User line, the comment,
	// and the same sentence on stderr.
	for name, e := range map[string][]string{
		"9.x":    append(env[:2:2], "STUB_USER=%n"),
		"failed": append(env[:2:2], "STUB_G_FAIL=1"),
		"no ssh": {"HOME=" + home, "PATH=" + t.TempDir()},
	} {
		out, errOut, err := runSSH(e, nil, "ssh-config")
		if err != nil || errOut != "mason: OpenSSH before 10.2: name the user, ssh <id>@<id>\n" {
			t.Errorf("%s: %v %q", name, err, errOut)
		}
		if want := block("--target scratch", false, "scratch", tag); out != want {
			t.Errorf("%s:\n%s\nwant\n%s", name, out, want)
		}
	}

	// --key-file: passed on, absolute, with its own key's tag.
	keyFile := filepath.Join(t.TempDir(), "k")
	if err := os.WriteFile(keyFile, []byte("other-key\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	out, _, err = runSSH(env, nil, "ssh-config", "--key-file", keyFile)
	if err != nil {
		t.Fatal(err)
	}
	if want := block("--target scratch --key-file "+keyFile, true, "scratch", sshstore.KeyTag("other-key")); out != want {
		t.Errorf("--key-file:\n%s\nwant\n%s", out, want)
	}

	// --url: the origin and the pin name the endpoint.
	out, _, err = runSSH(append(env, "MASON_API_KEY=test-key"), nil, "ssh-config", "--url", r.URL, "--pin", r.pin)
	if err != nil {
		t.Fatal(err)
	}
	if want := block("--url "+r.URL+" --pin "+r.pin, true, sshstore.URLName(r.URL), tag); out != want {
		t.Errorf("--url:\n%s\nwant\n%s", out, want)
	}
	// Printing a block trades nothing.
	if n := len(r.tradeBearers()); n != 0 {
		t.Errorf("%d trades", n)
	}
}

func TestSSHConfigUsage(t *testing.T) {
	r := newRelayStandIn(t)
	home := sshHome(t, r)
	env := []string{"HOME=" + home}
	for _, argv := range [][]string{
		{"ssh-config", "tm-a"},
		{"ssh-config", "--bogus"},
		{"ssh-config", "--data", t.TempDir()},
	} {
		if _, _, err := runSSH(env, nil, argv...); exitCode(err) != 2 {
			t.Errorf("%v: exit %d %v", argv, exitCode(err), err)
		}
	}
	if _, _, err := runSSH(env, nil, "ssh-config", "--target", "nope"); exitCode(err) != 1 {
		t.Errorf("no target: %v", err)
	}
	old := executable
	executable = func() (string, error) { return "", fmt.Errorf("no path") }
	defer func() { executable = old }()
	if _, _, err := runSSH(env, nil, "ssh-config"); err == nil || !strings.Contains(err.Error(), "cannot find its own path") {
		t.Errorf("no executable: %v", err)
	}
}
