package cmds

import (
	"strings"
	"testing"
)

// TestCloudAccountsAddAWS: an AWS account's secret comes only from stdin;
// --key is refused whatever else is given, the AWS fields need
// --provider aws, and aws needs an access key id. None sends a request.
func TestCloudAccountsAddAWS(t *testing.T) {
	ctl := newFakeControl(t, `{"ok":true,"result":null}`)
	env := []string{"HOME=" + t.TempDir()}
	for _, c := range []struct {
		argv []string
		want string
	}{
		{[]string{"--provider", "aws", "--name", "n", "--access-key-id", "AKIAIOSFODNN7EXAMPLE", "--key", "AKIAsecret"}, "--key is not taken"},
		{[]string{"--provider", "aws", "--name", "n", "--access-key-id", "AKIAIOSFODNN7EXAMPLE", "--key-stdin", "--key", "s"}, "pipe it to --key-stdin"},
		{[]string{"--provider", "aws", "--name", "n", "--key-stdin"}, "--access-key-id <id>"},
		{[]string{"--provider", "digitalocean", "--name", "n", "--region", "us-west-2", "--key-stdin"}, "are for --provider aws"},
		{[]string{"--provider", "nomac", "--name", "n", "--access-key-id", "AKIAIOSFODNN7EXAMPLE", "--key-stdin"}, "are for --provider aws"},
		{[]string{"--provider", "aws", "--name", "n", "--access-key-id", "a", "--access-key-id", "b", "--key-stdin"}, "may be given once"},
		{[]string{"--provider", "aws", "--name", "n", "--access-key-id", "--key-stdin"}, "needs a value"},
	} {
		argv := append([]string{"cloud", "accounts", "add"}, c.argv...)
		_, err := runCmdIn(env, "secret", append(argv, "--data", ctl.dir)...)
		if exitCode(err) != 2 || err == nil || !strings.Contains(err.Error(), c.want) {
			t.Errorf("%v: %v, want a usage error saying %q", c.argv, err, c.want)
		}
	}
	if n := len(ctl.requests()); n != 0 {
		t.Errorf("%d control requests", n)
	}
	out, err := runCmd(env, "cloud", "--help")
	if err != nil || !strings.Contains(out, "--provider aws") || !strings.Contains(out, "--access-key-id") {
		t.Errorf("cloud --help = %q, %v", out, err)
	}
}

// TestCloudAccountsAWSAnswers: an AWS check without a project is an
// answer of the wrong shape, and an AWS key id of four characters or fewer
// is shown whole.
func TestCloudAccountsAWSAnswers(t *testing.T) {
	env := []string{"HOME=" + t.TempDir()}
	noProject := newFakeControl(t, `{"ok":true,"result":{"id":"df","provider":"aws","check":{"state":"ok","aws":{"unmeteredDevices":{}}}}}`)
	if _, err := runCmd(env, "cloud", "accounts", "check", "df", "--data", noProject.dir); err == nil || !strings.Contains(err.Error(), "no Device Farm project") {
		t.Errorf("no project: %v", err)
	}
	short := newFakeControl(t, `{"ok":true,"result":[{"id":"df","name":"N","provider":"aws","accessKeyId":"AKI","region":"us-west-2","deviceFarmProject":"mason"}]}`)
	out, err := runCmd(env, "cloud", "accounts", "list", "--data", short.dir)
	if err != nil || out != "df  aws  N  key …AKI, region us-west-2, project mason  not checked\n" {
		t.Errorf("short key id: %q, %v", out, err)
	}
}
