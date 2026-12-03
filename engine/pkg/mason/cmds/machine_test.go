package cmds

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync"
	"testing"

	"github.com/urfave/cli/v2"

	"github.com/devicelab-dev/maestro-runner/pkg/mason/client"
)

// recordedMachines is machine.api.json: the test-machine routes' answers,
// written by hand and checked against the route by testMachinesApi.test.ts.
type recordedMachines struct {
	Platforms  exchange `json:"platforms"`
	Resolution exchange `json:"resolution"`
	Unmatched  exchange `json:"unmatched"`
	Failed     exchange `json:"failed"`
	Unanswered exchange `json:"unanswered"`
}

func loadMachines(t *testing.T) recordedMachines {
	t.Helper()
	var r recordedMachines
	data, err := os.ReadFile("testdata/machine.api.json")
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(data, &r); err != nil {
		t.Fatal(err)
	}
	return r
}

// machinesAPI is a master's test-machine routes: each request URI answers
// the exchange it is set to.
type machinesAPI struct {
	*httptest.Server
	pin      string
	mu       sync.Mutex
	requests []string
	answers  map[string]exchange
}

func newMachinesAPI(t *testing.T, exchanges ...exchange) *machinesAPI {
	t.Helper()
	m := &machinesAPI{answers: map[string]exchange{}}
	for _, e := range exchanges {
		m.answers[e.Path] = e
	}
	m.Server = httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		m.mu.Lock()
		m.requests = append(m.requests, r.Method+" "+r.URL.RequestURI())
		e, ok := m.answers[r.URL.RequestURI()]
		m.mu.Unlock()
		if r.Header.Get("Authorization") != "Bearer test-key" {
			w.WriteHeader(401)
			fmt.Fprint(w, `{"error":"Unauthorized"}`)
			return
		}
		if !ok || e.Method != r.Method {
			w.WriteHeader(404)
			fmt.Fprintf(w, `{"error":"No route %s"}`, r.URL.RequestURI())
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(e.Status)
		_, _ = w.Write(e.Answer)
	}))
	t.Cleanup(m.Close)
	m.pin = client.PinOf(m.Certificate().RawSubjectPublicKeyInfo)
	return m
}

func (m *machinesAPI) args() []string { return []string{"--url", m.URL, "--pin", m.pin} }

func (m *machinesAPI) seen() []string {
	m.mu.Lock()
	defer m.mu.Unlock()
	return append([]string(nil), m.requests...)
}

// runMachine runs mason with argv and answers stdout, stderr and the error.
func runMachine(env []string, argv ...string) (string, string, error) {
	var out, errOut bytes.Buffer
	app := &cli.App{Name: "mason", Commands: Commands("1.2.2"), Writer: &out, ErrWriter: &errOut, ExitErrHandler: func(*cli.Context, error) {}}
	SetEnv(app, env)
	err := app.Run(append([]string{"mason"}, argv...))
	return out.String(), errOut.String(), err
}

func machineEnv(t *testing.T) []string {
	return []string{"HOME=" + t.TempDir(), "MASON_API_KEY=test-key"}
}

func TestMachinePlatformsTable(t *testing.T) {
	rec := loadMachines(t)
	m := newMachinesAPI(t, rec.Platforms)
	out, errOut, err := runMachine(machineEnv(t), append([]string{"machine", "platforms"}, m.args()...)...)
	if err != nil || errOut != "" {
		t.Fatalf("platforms: %v %q", err, errOut)
	}
	lines := strings.Split(strings.TrimSuffix(out, "\n"), "\n")
	want := []string{
		"PLATFORM          ARCH  LTS  CAPABILITIES                   PROVIDERS",
		"almalinux 10      x64   -    publicIp addressPair snapshot  digitalocean do-test",
		"almalinux 9       x64   -    publicIp addressPair snapshot  digitalocean do-test",
		"almalinux 8       x64   -    publicIp addressPair snapshot  digitalocean do-test",
		"centos-stream 10  x64   -    publicIp addressPair snapshot  digitalocean do-test",
		"centos-stream 9   x64   -    publicIp addressPair snapshot  digitalocean do-test",
		"debian 13         x64   -    publicIp addressPair snapshot  digitalocean do-test",
		"fedora 44         x64   -    publicIp addressPair snapshot  digitalocean do-test",
		"fedora 43         x64   -    publicIp addressPair snapshot  digitalocean do-test",
		"rockylinux 10     x64   -    publicIp addressPair snapshot  digitalocean do-test",
		"rockylinux 9      x64   -    publicIp addressPair snapshot  digitalocean do-test",
		"rockylinux 8      x64   -    publicIp addressPair snapshot  digitalocean do-test",
		"ubuntu 26.04      x64   lts  publicIp addressPair snapshot  digitalocean do-test",
		"ubuntu 24.04      x64   lts  publicIp addressPair snapshot  digitalocean do-test",
		"ubuntu 22.04      x64   lts  publicIp addressPair snapshot  digitalocean do-test",
		"3 provider images are not a platform",
	}
	if strings.Join(lines, "\n") != strings.Join(want, "\n") {
		t.Errorf("platforms =\n%s\nwant\n%s", out, strings.Join(want, "\n"))
	}
	// --json passes the answer through.
	out, _, err = runMachine(machineEnv(t), append([]string{"machine", "platforms", "--json"}, m.args()...)...)
	var compact strings.Builder
	_ = printCompact(&compact, rec.Platforms.Answer)
	if err != nil || out != compact.String() {
		t.Errorf("platforms --json = %q, %v", out, err)
	}
}

func TestMachinePlatformsResolution(t *testing.T) {
	rec := loadMachines(t)
	m := newMachinesAPI(t, rec.Resolution)
	out, errOut, err := runMachine(machineEnv(t), append([]string{"machine", "platforms", "ubuntu@>=24.04 <26", "--min-cores", "2", "--min-memory", "4"}, m.args()...)...)
	want := "ubuntu 24.04 x64 on digitalocean do-test: s-2vcpu-4gb in nyc1\n" +
		"  2 cores, 4 GB memory, 80 GB disk, $0.03571 an hour\n" +
		"  capabilities: publicIp addressPair snapshot\n"
	if err != nil || errOut != "" || out != want {
		t.Errorf("resolution = %q, %q, %v", out, errOut, err)
	}
	// The minimums go into the query as the route names them.
	if got := m.seen(); len(got) != 1 || got[0] != "GET "+rec.Resolution.Path {
		t.Errorf("requests = %v", got)
	}
}

func TestMachinePlatformsFlags(t *testing.T) {
	m := newMachinesAPI(t, exchange{Method: "GET", Status: 200, Answer: json.RawMessage(`{"platforms":[],"skipped":0,"failed":[]}`),
		Path: "/api/v2/test-machines/platforms?addressPair=true&lts=true&minDiskGb=50&publicIp=true&request=ubuntu&snapshot=true"})
	_, _, err := runMachine(machineEnv(t), append([]string{"machine", "platforms", "ubuntu", "--lts", "--public-ip", "--address-pair", "--snapshot", "--min-disk", "50"}, m.args()...)...)
	if err != nil {
		t.Errorf("flags: %v (%v)", err, m.seen())
	}
	for _, argv := range [][]string{
		{"machine", "platforms", "--min-cores", "2"},
		{"machine", "platforms", "ubuntu", "--min-cores", "0"},
		{"machine", "platforms", "ubuntu", "--min-memory", "x"},
		{"machine", "platforms", "a", "b"},
		{"machine", "platforms", "ubuntu", "--min-cores", "1", "--min-cores", "2"},
		{"machine", "platforms", "--bogus"},
		{"machine", "list"},
		{"machine"},
	} {
		if _, _, err := runMachine(machineEnv(t), append(argv, m.args()...)...); exitCode(err) != 2 {
			t.Errorf("%v: exit %d (%v)", argv, exitCode(err), err)
		}
	}
}

func TestMachinePlatformsRefusals(t *testing.T) {
	rec := loadMachines(t)
	t.Run("422", func(t *testing.T) {
		m := newMachinesAPI(t, rec.Unmatched)
		out, errOut, err := runMachine(machineEnv(t), append([]string{"machine", "platforms", "debian@>=99"}, m.args()...)...)
		if exitCode(err) != 1 || err.Error() != "HTTP 422: No platform satisfies debian@>=99" || out != "" || errOut != "" {
			t.Errorf("422: %q %q %v", out, errOut, err)
		}
	})
	t.Run("one provider failed", func(t *testing.T) {
		m := newMachinesAPI(t, rec.Failed)
		out, errOut, err := runMachine(machineEnv(t), append([]string{"machine", "platforms"}, m.args()...)...)
		if err != nil || !strings.Contains(out, "ubuntu 24.04") ||
			errOut != "mason: provider digitalocean do-refused did not answer: DigitalOcean GET /regions: 401 Unable to authenticate you\n" {
			t.Errorf("failed: %q %q %v", out, errOut, err)
		}
	})
	t.Run("502", func(t *testing.T) {
		m := newMachinesAPI(t, rec.Unanswered)
		out, errOut, err := runMachine(machineEnv(t), append([]string{"machine", "platforms"}, m.args()...)...)
		if exitCode(err) != 1 || out != "" ||
			err.Error() != "HTTP 502: No test-machine provider answered: digitalocean do-refused: DigitalOcean GET /regions: 401 Unable to authenticate you" ||
			errOut != "mason: provider digitalocean do-refused did not answer: DigitalOcean GET /regions: 401 Unable to authenticate you\n" {
			t.Errorf("502: %q %q %v", out, errOut, err)
		}
	})
	t.Run("not JSON", func(t *testing.T) {
		m := newMachinesAPI(t, exchange{Method: "GET", Path: "/api/v2/test-machines/platforms", Status: 200, Answer: json.RawMessage(`[]`)})
		if _, _, err := runMachine(machineEnv(t), append([]string{"machine", "platforms"}, m.args()...)...); err == nil || !strings.Contains(err.Error(), "not the JSON expected") {
			t.Errorf("not JSON: %v", err)
		}
	})
	t.Run("unauthorized", func(t *testing.T) {
		m := newMachinesAPI(t, rec.Platforms)
		env := []string{"HOME=" + t.TempDir(), "MASON_API_KEY=bad"}
		if _, _, err := runMachine(env, append([]string{"machine", "platforms"}, m.args()...)...); err == nil || err.Error() != "HTTP 401: Unauthorized" {
			t.Errorf("401: %v", err)
		}
	})
	t.Run("a control socket is refused", func(t *testing.T) {
		_, _, err := runMachine([]string{"HOME=" + t.TempDir()}, "machine", "platforms", "--data", t.TempDir())
		if exitCode(err) != 2 || !strings.Contains(err.Error(), "needs an HTTPS target") {
			t.Errorf("--data: %v", err)
		}
	})
	t.Run("through a target", func(t *testing.T) {
		m := newMachinesAPI(t, rec.Platforms)
		home := t.TempDir()
		writeTarget(t, home, "maple", m.URL, m.pin, "test-key")
		if out, _, err := runMachine([]string{"HOME=" + home}, "machine", "platforms"); err != nil || !strings.HasPrefix(out, "PLATFORM") {
			t.Errorf("target: %q %v", out, err)
		}
		if _, _, err := runMachine([]string{"HOME=" + home}, "machine", "platforms", "--target", "nope"); err == nil {
			t.Error("an unknown target is not refused")
		}
	})
}

func TestMachineHelp(t *testing.T) {
	out, _, err := runMachine([]string{"HOME=" + t.TempDir()}, "machine", "--help")
	if err != nil || !strings.Contains(out, "mason machine platforms [<os>@<range>]") {
		t.Errorf("help = %q, %v", out, err)
	}
}
