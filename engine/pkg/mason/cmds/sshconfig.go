package cmds

import (
	"bytes"
	"context"
	"fmt"
	"os/exec"
	"path/filepath"
	"strings"
	"time"

	"github.com/urfave/cli/v2"

	"github.com/devicelab-dev/maestro-runner/pkg/mason/sshstore"
)

// oldOpenSSH is the sentence of a client whose User takes no %n.
const oldOpenSSH = "OpenSSH before 10.2: name the user, ssh <id>@<id>"

func sshConfigCommand(version string) *cli.Command {
	return command("ssh-config", "Print an ssh_config block that reaches test machines through the master", `mason ssh-config [--target <name>] [--key-file <file>]
   (or --url <origin> with --key-file)

Prints a block to Include from ~/.ssh/config: every host named tm-* is a
test machine of the target, reached through mason ssh --proxy with a
certificate mason ssh --ensure-cert keeps fresh, so ssh <id>, scp and
rsync -e ssh work. The block names the API key it was printed for by its
tag: when the target's key changes, print it again. Every path in it is
absolute. OpenSSH before 10.2 takes no %n in User: the block then leaves
User out, says so in a comment and on stderr, and needs ssh <id>@<id>.`, func(c *cli.Context, argv []string) error {
		return sshConfig(envOf(c, version), environOf(c), argv)
	})
}

func sshConfig(env Env, environ, argv []string) error {
	a, err := parseArgs(argv, valued(), nil)
	if err != nil {
		return err
	}
	if len(a.positional) != 0 {
		return usagef("usage: mason ssh-config [--target <name>] [--key-file <file>] (see `mason ssh-config --help`)")
	}
	// Any machine id: the block names none, only %n.
	s, err := sshSetup(env, a, "tm-probe", "mason ssh-config")
	if err != nil {
		return err
	}
	exe, err := executable()
	if err != nil {
		return fmt.Errorf("mason ssh-config cannot find its own path for the ProxyCommand: %w", err)
	}
	opts := append(append(s.targetOpts(), s.keyOpt...), "--key-tag", s.tag)
	ensure := shellLine(append([]string{exe, "ssh", "--ensure-cert"}, opts...)) + " %n"
	proxy := shellLine(append([]string{exe, "ssh", "--proxy"}, opts...)) + " %n"
	var b strings.Builder
	tokens := userTakesTokens(env, environ)
	if !tokens {
		fmt.Fprintf(&b, "# %s\n", oldOpenSSH)
		fmt.Fprintf(env.Stderr, "mason: %s\n", oldOpenSSH)
	}
	fmt.Fprintf(&b, "Match host tm-* exec %s\n", quoteExec(ensure))
	if tokens {
		b.WriteString("  User %n\n")
	}
	fmt.Fprintf(&b, "  ProxyCommand %s\n", proxy)
	fmt.Fprintf(&b, "  IdentityFile %s\n", configWord(tokenSafe(filepath.Join(s.dir, sshstore.KeyFile))))
	fmt.Fprintf(&b, "  CertificateFile %s\n", configWord(tokenSafe(filepath.Join(s.dir, "certs", s.name, s.tag))+"/%n-cert.pub"))
	b.WriteString("  IdentitiesOnly yes\n")
	fmt.Fprintf(&b, "  UserKnownHostsFile %s\n", configWord(tokenSafe(filepath.Join(s.dir, "known_hosts"))))
	fmt.Fprintf(&b, "  HostKeyAlias %s\n", sshstore.Alias(s.name))
	_, err = fmt.Fprint(env.Stdout, b.String())
	return err
}

// quoteExec is a Match exec command as one double-quoted word, \ and "
// escaped, as OpenSSH splits a config line.
func quoteExec(command string) string {
	return `"` + strings.NewReplacer(`\`, `\\`, `"`, `\"`).Replace(command) + `"`
}

// userTakesTokens probes the local OpenSSH: from 10.2 User takes %n, so
// ssh -G prints the host name as the user; before, it prints %n itself.
// No ssh, or a probe that fails, counts as before.
func userTakesTokens(env Env, environ []string) bool {
	path, err := lookPath(env, "ssh")
	if err != nil {
		return false
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, path, "-G", "-F", "/dev/null", "-o", "User=%n", "tm-probe")
	cmd.Env = environ
	out, err := cmd.Output()
	if err != nil {
		return false
	}
	for _, line := range bytes.Split(out, []byte("\n")) {
		if string(bytes.TrimSpace(line)) == "user tm-probe" {
			return true
		}
	}
	return false
}
