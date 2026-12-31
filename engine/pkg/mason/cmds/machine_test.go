package cmds

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/urfave/cli/v2"

	"github.com/devicelab-dev/maestro-runner/pkg/holder"
	"github.com/devicelab-dev/maestro-runner/pkg/mason/client"
)

// recordedMachines is machine.api.json: the test-machine routes' answers,
// written by hand and checked against the route by testMachinesApi.test.ts.
type recordedMachines struct {
	Platforms    exchange `json:"platforms"`
	Resolution   exchange `json:"resolution"`
	Unmatched    exchange `json:"unmatched"`
	Failed       exchange `json:"failed"`
	Unanswered   exchange `json:"unanswered"`
	Create       exchange `json:"create"`
	CreateFailed exchange `json:"createFailed"`
	Show         exchange `json:"show"`
	ShowFailed   exchange `json:"showFailed"`
	List         exchange `json:"list"`
	ListAll      exchange `json:"listAll"`
	Logs         exchange `json:"logs"`
	Destroy      exchange `json:"destroy"`
	Destroyed    exchange `json:"destroyed"`
	Spend        exchange `json:"spend"`
	SpendLabel   exchange `json:"spendLabel"`
	SpendProject exchange `json:"spendProject"`
	Claim        exchange `json:"claim"`
	ClaimAgain   exchange `json:"claimAgain"`
	ShowPaired   exchange `json:"showPaired"`
	ListPaired   exchange `json:"listPaired"`
	Release      exchange `json:"release"`
	ReleaseNone  exchange `json:"releaseNone"`
	Restore      exchange `json:"restore"`
	ShowRestored exchange `json:"showRestored"`
	// ShowFromSnapshot is a machine made from a snapshot.
	ShowFromSnapshot exchange `json:"showFromSnapshot"`
	// PlatformsCPUClass is the resolution exchange with ?cpuClass=premium-amd.
	PlatformsCPUClass exchange `json:"platformsCpuClass"`
	// CreateCPUClassRefused is a create asking for a class no size is of; its body is recorded.
	CreateCPUClassRefused exchange `json:"createCpuClassRefused"`
	// CreatePoolsFull is a create whose every fitting pool is full; its body is recorded.
	CreatePoolsFull exchange `json:"createPoolsFull"`
	// CreateNoPool is a create with no tester pool; its body is recorded.
	CreateNoPool exchange `json:"createNoPool"`
	// PlatformsRegion is the platforms route with ?region= and a request.
	PlatformsRegion exchange `json:"platformsRegion"`
	// CreateRegionRefused is a create in a region nothing is offered in; its body is recorded.
	CreateRegionRefused exchange `json:"createRegionRefused"`
	// LogsSequence is the logs exchanges a followed create answers, in order.
	LogsSequence struct {
		Create       []exchange `json:"create"`
		CreateFailed []exchange `json:"createFailed"`
	} `json:"logsSequence"`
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

// machinesAPI is a master's test-machine routes: each method and request
// URI answers the exchanges set for it in order, the last one from then on.
type machinesAPI struct {
	*httptest.Server
	pin      string
	mu       sync.Mutex
	requests []string
	bodies   []string
	answers  map[string][]exchange
}

func newMachinesAPI(t *testing.T, exchanges ...exchange) *machinesAPI {
	t.Helper()
	m := &machinesAPI{answers: map[string][]exchange{}}
	for _, e := range exchanges {
		m.answers[e.Method+" "+e.Path] = append(m.answers[e.Method+" "+e.Path], e)
	}
	m.Server = httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		key := r.Method + " " + r.URL.RequestURI()
		m.mu.Lock()
		m.requests = append(m.requests, key)
		if len(body) != 0 {
			m.bodies = append(m.bodies, string(body))
		}
		queue := m.answers[key]
		var e exchange
		if len(queue) != 0 {
			e = queue[0]
		}
		if len(queue) > 1 {
			m.answers[key] = queue[1:]
		}
		m.mu.Unlock()
		// A master tells anyone what it runs.
		if r.URL.Path != "/api/v2/node" && r.Header.Get("Authorization") != "Bearer test-key" {
			w.WriteHeader(401)
			fmt.Fprint(w, `{"error":"Unauthorized"}`)
			return
		}
		if len(queue) == 0 {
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
		"PLATFORM          ARCH  LTS  CAPABILITIES       PROVIDERS",
		"almalinux 10      x64   -    publicIp snapshot  digitalocean do-test",
		"almalinux 9       x64   -    publicIp snapshot  digitalocean do-test",
		"almalinux 8       x64   -    publicIp snapshot  digitalocean do-test",
		"centos-stream 10  x64   -    publicIp snapshot  digitalocean do-test",
		"centos-stream 9   x64   -    publicIp snapshot  digitalocean do-test",
		"debian 13         x64   -    publicIp snapshot  digitalocean do-test",
		"fedora 44         x64   -    publicIp snapshot  digitalocean do-test",
		"fedora 43         x64   -    publicIp snapshot  digitalocean do-test",
		"rockylinux 10     x64   -    publicIp snapshot  digitalocean do-test",
		"rockylinux 9      x64   -    publicIp snapshot  digitalocean do-test",
		"rockylinux 8      x64   -    publicIp snapshot  digitalocean do-test",
		"ubuntu 26.04      x64   lts  publicIp snapshot  digitalocean do-test",
		"ubuntu 24.04      x64   lts  publicIp snapshot  digitalocean do-test",
		"ubuntu 22.04      x64   lts  publicIp snapshot  digitalocean do-test",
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
	want := "ubuntu 24.04 x64 on digitalocean do-test: s-2vcpu-4gb (regular) in nyc1\n" +
		"  2 cores, 4 GB memory, 80 GB disk, $0.03571 an hour\n" +
		"  pool: nyc1-s-2vcpu-4gb\n" +
		"  capabilities: publicIp snapshot\n"
	if err != nil || errOut != "" || out != want {
		t.Errorf("resolution = %q, %q, %v", out, errOut, err)
	}
	// The minimums go into the query as the route names them.
	if got := m.seen(); len(got) != 1 || got[0] != "GET "+rec.Resolution.Path {
		t.Errorf("requests = %v", got)
	}
	// --arch resolves for that architecture, as create does, and names it.
	path := "/api/v2/test-machines/platforms?arch=arm64&minCores=2&minMemoryGb=4&request=ubuntu%40%2A"
	arm := newMachinesAPI(t, exchange{Method: "GET", Status: 200, Answer: rec.Resolution.Answer, Path: path})
	out, errOut, err = runMachine(machineEnv(t), append([]string{"machine", "platforms", "ubuntu@*", "--arch", "arm64", "--min-cores", "2", "--min-memory", "4"}, arm.args()...)...)
	if err != nil || errOut != "" || !strings.HasPrefix(out, "ubuntu 24.04 arm64 on digitalocean do-test: ") {
		t.Errorf("arm64 resolution = %q, %q, %v (%v)", out, errOut, err, arm.seen())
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
		{"machine", "platforms", "--arch", "arm64"},
		{"machine", "platforms", "ubuntu", "--arch", "arm64", "--arch", "x64"},
		{"machine", "platforms", "ubuntu", "--min-cores", "0"},
		{"machine", "platforms", "ubuntu", "--min-memory", "x"},
		{"machine", "platforms", "a", "b"},
		{"machine", "platforms", "ubuntu", "--min-cores", "1", "--min-cores", "2"},
		{"machine", "platforms", "--bogus"},
		{"machine", "bogus"},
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
		if exitCode(err) != 1 || err.Error() != "HTTP 422: No platform satisfies debian@>=99 in the tester pools" || out != "" || errOut != "" {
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

func TestMachinePlatformsRegion(t *testing.T) {
	rec := loadMachines(t)
	m := newMachinesAPI(t, rec.PlatformsRegion)
	out, errOut, err := runMachine(machineEnv(t), append([]string{"machine", "platforms", "debian", "--region", "ams3"}, m.args()...)...)
	want := "debian 13 x64 on digitalocean do-test: s-1vcpu-512mb-10gb (regular) in ams3\n" +
		"  1 cores, 0.5 GB memory, 10 GB disk, $0.00595 an hour\n" +
		"  pool: ams3-s-1vcpu-512mb-10gb\n" +
		"  capabilities: publicIp snapshot\n"
	if err != nil || errOut != "" || out != want {
		t.Errorf("platforms --region = %q, %q, %v", out, errOut, err)
	}
	if got := m.seen(); len(got) != 1 || got[0] != "GET "+rec.PlatformsRegion.Path {
		t.Errorf("requests = %v", got)
	}
	// The region alone narrows the bare listing: it needs no <os>@<range>.
	bare := newMachinesAPI(t, exchange{Method: "GET", Path: "/api/v2/test-machines/platforms?region=sfo1", Status: 200,
		Answer: json.RawMessage(`{"platforms":[],"skipped":3,"failed":[]}`)})
	out, errOut, err = runMachine(machineEnv(t), append([]string{"machine", "platforms", "--region", "sfo1"}, bare.args()...)...)
	if err != nil || errOut != "" || out != "PLATFORM  ARCH  LTS  CAPABILITIES  PROVIDERS\n3 provider images are not a platform\n" {
		t.Errorf("platforms --region alone = %q, %q, %v (%v)", out, errOut, err, bare.seen())
	}
	// A region nothing is offered in: the route's 422, exit 1.
	refused := newMachinesAPI(t, exchange{Method: "GET", Path: "/api/v2/test-machines/platforms?region=sfo1&request=debian", Status: 422,
		Answer: json.RawMessage(`{"error":"No region sfo1 offers debian@*","failed":[]}`)})
	if _, _, err := runMachine(machineEnv(t), append([]string{"machine", "platforms", "debian", "--region", "sfo1"}, refused.args()...)...); exitCode(err) != 1 ||
		err.Error() != "HTTP 422: No region sfo1 offers debian@*" {
		t.Errorf("422: %v", err)
	}
	if _, _, err := runMachine(machineEnv(t), append([]string{"machine", "platforms", "--region", "a", "--region", "b"}, m.args()...)...); exitCode(err) != 2 {
		t.Errorf("two regions: %v", err)
	}
}

func TestMachineCreateRegion(t *testing.T) {
	fastMachines(t)
	rec := loadMachines(t)
	m := newMachinesAPI(t, rec.CreateRegionRefused)
	out, errOut, err := runMachine(machineEnv(t), append([]string{"machine", "create", "debian", "--region", "sfo1", "--ttl", "30m", "--purpose", "p"}, m.args()...)...)
	if exitCode(err) != 1 || err.Error() != "HTTP 422: No region sfo1 offers debian@* in the tester pools" || out != "" || errOut != "" {
		t.Errorf("create --region = %q, %q, %v", out, errOut, err)
	}
	if len(m.bodies) != 1 || !jsonEqual(t, []byte(m.bodies[0]), rec.CreateRegionRefused.Body) {
		t.Errorf("body = %v, want %s", m.bodies, rec.CreateRegionRefused.Body)
	}
	// With --from-snapshot the region goes with it.
	made := newMachinesAPI(t, rec.Create)
	if _, _, err := runMachine(machineEnv(t), append([]string{"machine", "create", "--from-snapshot", "frozen", "--region", "nyc3", "--ttl", "30m", "--purpose", "p", "--no-wait"}, made.args()...)...); err != nil ||
		len(made.bodies) != 1 || made.bodies[0] != `{"ttlMinutes":30,"purpose":"p","region":"nyc3","fromSnapshot":"frozen"}` {
		t.Errorf("--from-snapshot --region: %v %v", err, made.bodies)
	}
	if _, _, err := runMachine(machineEnv(t), append([]string{"machine", "create", "debian", "--ttl", "5m", "--region", "a", "--region", "b"}, made.args()...)...); exitCode(err) != 2 {
		t.Errorf("two regions: %v", err)
	}
}

func TestMachineCpuClass(t *testing.T) {
	fastMachines(t)
	rec := loadMachines(t)
	// platforms --cpu-class goes into the query, and the resolution names the class.
	m := newMachinesAPI(t, rec.PlatformsCPUClass)
	out, errOut, err := runMachine(machineEnv(t), append([]string{"machine", "platforms", "ubuntu@>=24.04 <26", "--min-cores", "2", "--min-memory", "4", "--cpu-class", "premium-amd"}, m.args()...)...)
	want := "ubuntu 24.04 x64 on digitalocean do-test: s-2vcpu-4gb-amd (premium-amd) in nyc1\n" +
		"  2 cores, 4 GB memory, 80 GB disk, $0.04167 an hour\n" +
		"  pool: nyc1-s-2vcpu-4gb-amd\n" +
		"  capabilities: publicIp snapshot\n"
	if err != nil || errOut != "" || out != want {
		t.Errorf("platforms --cpu-class = %q, %q, %v", out, errOut, err)
	}
	if got := m.seen(); len(got) != 1 || got[0] != "GET "+rec.PlatformsCPUClass.Path {
		t.Errorf("requests = %v", got)
	}
	// Like the region, the class narrows the bare listing.
	gpu := newMachinesAPI(t, exchange{Method: "GET", Status: 200, Answer: json.RawMessage(`{"platforms":[],"skipped":0,"failed":[]}`),
		Path: "/api/v2/test-machines/platforms?cpuClass=gpu"})
	if _, _, err := runMachine(machineEnv(t), append([]string{"machine", "platforms", "--cpu-class", "gpu"}, gpu.args()...)...); err != nil {
		t.Errorf("--cpu-class alone: %v (%v)", err, gpu.seen())
	}
	if _, _, err := runMachine(machineEnv(t), append([]string{"machine", "platforms", "debian", "--cpu-class", "a", "--cpu-class", "b"}, m.args()...)...); exitCode(err) != 2 {
		t.Errorf("two classes on platforms: %v", err)
	}
	// create --cpu-class sends it; the route's 422 is exit 1.
	c := newMachinesAPI(t, rec.CreateCPUClassRefused)
	out, errOut, err = runMachine(machineEnv(t), append([]string{"machine", "create", "debian", "--cpu-class", "cpu-optimized", "--ttl", "30m", "--purpose", "p"}, c.args()...)...)
	if exitCode(err) != 1 || err.Error() != "HTTP 422: No cpu-optimized size for debian 13 in the tester pools" || out != "" || errOut != "" {
		t.Errorf("create --cpu-class = %q, %q, %v", out, errOut, err)
	}
	if len(c.bodies) != 1 || !jsonEqual(t, []byte(c.bodies[0]), rec.CreateCPUClassRefused.Body) {
		t.Errorf("body = %v, want %s", c.bodies, rec.CreateCPUClassRefused.Body)
	}
	if _, _, err := runMachine(machineEnv(t), append([]string{"machine", "create", "debian", "--ttl", "5m", "--cpu-class", "a", "--cpu-class", "b"}, c.args()...)...); exitCode(err) != 2 {
		t.Errorf("two classes on create: %v", err)
	}
	// show prints the size slug and its class; --json passes both through.
	s := newMachinesAPI(t, rec.Show, rec.ShowFailed)
	out, _, err = runMachine(machineEnv(t), append([]string{"machine", "show", "tm-abcdefghij"}, s.args()...)...)
	if err != nil || !strings.Contains(out, "size:         2 cores, 4 GB memory, 80 GB disk\nsize slug:    s-2vcpu-4gb (regular)\nregion:") {
		t.Errorf("show = %q, %v", out, err)
	}
	out, _, err = runMachine(machineEnv(t), append([]string{"machine", "show", "tm-bcdefghijk"}, s.args()...)...)
	if err != nil || !strings.Contains(out, "size slug:    vm-small (regular)\n") {
		t.Errorf("show fixture = %q, %v", out, err)
	}
	out, _, err = runMachine(machineEnv(t), append([]string{"machine", "show", "tm-abcdefghij", "--json"}, s.args()...)...)
	if err != nil || !strings.Contains(out, `"size":"s-2vcpu-4gb","cpuClass":"regular"`) {
		t.Errorf("show --json = %q, %v", out, err)
	}
	// An older master's answer without them: no size slug line.
	old := newMachinesAPI(t, exchange{Method: "GET", Path: "/api/v2/test-machines/tm-abcdefghij", Status: 200,
		Answer: json.RawMessage(`{"id":"tm-abcdefghij","platform":{"os":"ubuntu","version":"24.04","arch":"x64"},"cores":2,"memoryGb":4,"diskGb":80,"region":"nyc3","provider":"digitalocean do-test","capabilities":{"publicIp":true,"addressPair":false,"snapshot":false},"state":"ready","purpose":"p","labels":[],"owner":"key:k1","createdAt":1796029200000,"expiresAt":1796036400000}`)})
	out, _, err = runMachine(machineEnv(t), append([]string{"machine", "show", "tm-abcdefghij"}, old.args()...)...)
	if err != nil || strings.Contains(out, "size slug") {
		t.Errorf("show without a size = %q, %v", out, err)
	}
	// A size with no class still prints its slug.
	bare := newMachinesAPI(t, exchange{Method: "GET", Path: "/api/v2/test-machines/tm-abcdefghij", Status: 200,
		Answer: json.RawMessage(`{"id":"tm-abcdefghij","platform":{"os":"ubuntu","version":"24.04","arch":"x64"},"cores":2,"memoryGb":4,"diskGb":80,"region":"nyc3","size":"s-2vcpu-4gb","provider":"digitalocean do-test","capabilities":{"publicIp":true,"addressPair":false,"snapshot":false},"state":"ready","purpose":"p","labels":[],"owner":"key:k1","createdAt":1796029200000,"expiresAt":1796036400000}`)})
	out, _, err = runMachine(machineEnv(t), append([]string{"machine", "show", "tm-abcdefghij"}, bare.args()...)...)
	if err != nil || !strings.Contains(out, "size slug:    s-2vcpu-4gb\n") {
		t.Errorf("show without a class = %q, %v", out, err)
	}
	// A resolution without a class prints the size alone.
	plain := newMachinesAPI(t, exchange{Method: "GET", Path: "/api/v2/test-machines/platforms?request=debian", Status: 200,
		Answer: json.RawMessage(`{"platforms":[],"skipped":0,"failed":[],"resolution":{"version":"12","provider":"fixture","region":"fixture","size":"vm","cores":1,"memoryGb":1,"diskGb":1,"priceHourly":0,"capabilities":{"publicIp":false,"addressPair":false,"snapshot":false}}}`)})
	out, _, err = runMachine(machineEnv(t), append([]string{"machine", "platforms", "debian"}, plain.args()...)...)
	if err != nil || !strings.HasPrefix(out, "debian 12 x64 on fixture: vm in fixture\n") {
		t.Errorf("resolution without a class = %q, %v", out, err)
	}
}

func TestMachineHelp(t *testing.T) {
	out, _, err := runMachine([]string{"HOME=" + t.TempDir()}, "machine", "--help")
	for _, sub := range []string{"platforms [<os>@<range>]", "create <os>@<range> --ttl <duration>", "list [--all]", "show <id>", "logs <id> [--follow]", "destroy <id>", "spend [--by key|label|project]", "address claim <id> [<name>]", "address release <id>", "snapshot <id> [--name <name>]", "restore <id> <s> [--no-wait] [--json]", "create --from-snapshot <s> --ttl <duration> [<os>@<range>]"} {
		if err != nil || !strings.Contains(out, "mason machine "+sub) {
			t.Errorf("help lacks %q: %q, %v", sub, out, err)
		}
	}
	if err != nil || !strings.Contains(out, "mason machine platforms [<os>@<range>] [--region <region>] [--cpu-class <class>] [--arch <arch>]") ||
		!strings.Contains(out, "mason machine create <os>@<range> --ttl <duration> [--region <region>] [--cpu-class <class>]") {
		t.Errorf("help = %q, %v", out, err)
	}
}

// fastMachines shortens the polls and names this computer devbox.
func fastMachines(t *testing.T) {
	t.Helper()
	poll, wait, host := machinePoll, machineDestroyWait, hostname
	t.Cleanup(func() { machinePoll, machineDestroyWait, hostname = poll, wait, host })
	machinePoll, machineDestroyWait = time.Millisecond, time.Minute
	hostname = func() (string, error) { return "devbox", nil }
}

// compact is an answer as printCompact prints it.
func compact(t *testing.T, answer json.RawMessage) string {
	t.Helper()
	var b strings.Builder
	if err := printCompact(&b, answer); err != nil {
		t.Fatal(err)
	}
	return b.String()
}

func TestMachineCreateWaits(t *testing.T) {
	fastMachines(t)
	rec := loadMachines(t)
	m := newMachinesAPI(t, append([]exchange{rec.Create, rec.Show}, rec.LogsSequence.Create...)...)
	out, errOut, err := runMachine(machineEnv(t), append([]string{"machine", "create", "ubuntu@24.04", "--ttl", "2h"}, m.args()...)...)
	want := "tm-abcdefghij\n" +
		"pool: nyc3-tests\n" +
		"creating\n" +
		"initializing\n" +
		"Setting up the machine\n" +
		"Installing packages\n" +
		"Done\n" +
		"Init finished\n" +
		"ready\n"
	if err != nil || errOut != "" || out != want {
		t.Errorf("create = %q, %q, %v", out, errOut, err)
	}
	// It asks again after the last chunk it printed, until the output is done.
	logs := "GET /api/v2/test-machines/tm-abcdefghij/logs?after="
	wantSeen := []string{"POST /api/v2/test-machines", logs + "0", logs + "0", logs + "1", logs + "3"}
	if got := m.seen(); strings.Join(got, "\n") != strings.Join(wantSeen, "\n") {
		t.Errorf("requests = %v", got)
	}
	want = `{"platform":{"os":"ubuntu","version":"24.04"},"ttlMinutes":120,"purpose":"mason machine create devbox"}`
	if len(m.bodies) != 1 || m.bodies[0] != want {
		t.Errorf("body = %v", m.bodies)
	}
}

func TestMachineCreateJSON(t *testing.T) {
	fastMachines(t)
	rec := loadMachines(t)
	m := newMachinesAPI(t, append([]exchange{rec.Create, rec.Show}, rec.LogsSequence.Create...)...)
	out, errOut, err := runMachine(machineEnv(t), append([]string{"machine", "create", "ubuntu@24.04", "--ttl", "2h", "--json"}, m.args()...)...)
	if err != nil || out != compact(t, rec.Show.Answer) ||
		errOut != "tm-abcdefghij\npool: nyc3-tests\ncreating\ninitializing\nSetting up the machine\nInstalling packages\nDone\nInit finished\nready\n" {
		t.Errorf("create --json = %q, %q, %v", out, errOut, err)
	}
	// --no-wait --json is the create answer alone.
	m = newMachinesAPI(t, rec.Create)
	out, errOut, err = runMachine(machineEnv(t), append([]string{"machine", "create", "ubuntu@24.04", "--ttl", "2h", "--json", "--no-wait"}, m.args()...)...)
	if err != nil || errOut != "" || out != compact(t, rec.Create.Answer) {
		t.Errorf("create --json --no-wait = %q, %q, %v", out, errOut, err)
	}
}

// A host from before holder sessions drops the session's header: the machine
// it answers has no holder, and the command says so on stderr.
func TestMachineCreateWarnsOfAHostWithoutSessions(t *testing.T) {
	fastMachines(t)
	rec := loadMachines(t)
	const id = "hs_aaaaaaaaaaaaaaaaaaaaaaaaaa"
	held := rec.Create
	held.Answer = json.RawMessage(strings.Replace(string(rec.Create.Answer), "{", `{"holder":"`+id+`",`, 1))
	for _, tc := range []struct {
		env    string
		answer exchange
		warns  bool
	}{{id, rec.Create, true}, {id, held, false}, {"", rec.Create, false}} {
		t.Setenv(holder.Env, tc.env)
		m := newMachinesAPI(t, tc.answer)
		out, errOut, err := runMachine(machineEnv(t), append([]string{"machine", "create", "ubuntu@24.04", "--ttl", "2h", "--no-wait"}, m.args()...)...)
		if err != nil || out != "tm-abcdefghij\n" || strings.Contains(errOut, "tm-abcdefghij was made under no holder session") != tc.warns || !tc.warns && errOut != "" {
			t.Errorf("under %q: %q, %q, %v", tc.env, out, errOut, err)
		}
	}
}

func TestMachineCreateInitFailed(t *testing.T) {
	fastMachines(t)
	rec := loadMachines(t)
	m := newMachinesAPI(t, append([]exchange{rec.CreateFailed, rec.ShowFailed}, rec.LogsSequence.CreateFailed...)...)
	out, errOut, err := runMachine(machineEnv(t), append([]string{"machine", "create", "debian@12", "--ttl", "30m"}, m.args()...)...)
	want := "tm-bcdefghijk\n" +
		"creating\n" +
		"initializing\n" +
		"+ apt-get install -y missing-package\n" +
		"E: Unable to locate package missing-package\n" +
		"init-failed: init script failed (exit 3)\n"
	if exitCode(err) != 1 || errOut != "" || out != want {
		t.Errorf("init-failed = %q, %q, %v", out, errOut, err)
	}
	// With --json the machine is on stdout, and the exit is still 1.
	m = newMachinesAPI(t, append([]exchange{rec.CreateFailed, rec.ShowFailed}, rec.LogsSequence.CreateFailed...)...)
	out, errOut, err = runMachine(machineEnv(t), append([]string{"machine", "create", "debian@12", "--ttl", "30m", "--json"}, m.args()...)...)
	if exitCode(err) != 1 || errOut != want || out != compact(t, rec.ShowFailed.Answer) {
		t.Errorf("init-failed --json = %q, %q, %v", out, errOut, err)
	}
}

// A machine whose initializing begins and ends between two polls still
// prints it, before its output: QA's Q4.
func TestMachineCreateFastInit(t *testing.T) {
	fastMachines(t)
	rec := loadMachines(t)
	script := filepath.Join(t.TempDir(), "init.sh")
	if err := os.WriteFile(script, []byte("#!/bin/sh\necho one\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	logs := func(answer string) exchange {
		return exchange{Method: "GET", Path: "/api/v2/test-machines/tm-abcdefghij/logs?after=0", Status: 200, Answer: json.RawMessage(answer)}
	}
	for _, c := range []struct {
		name, logs string
		init       bool
		want       string
	}{
		{"output", `{"state":"ready","chunks":[{"seq":1,"at":1,"data":"init: one\n"}],"done":false}`, true,
			"tm-abcdefghij\npool: nyc3-tests\ncreating\ninitializing\ninit: one\nready\n"},
		{"no output", `{"state":"ready","chunks":[],"done":false}`, true,
			"tm-abcdefghij\npool: nyc3-tests\ncreating\ninitializing\nready\n"},
		{"no script", `{"state":"ready","chunks":[],"done":false}`, false,
			"tm-abcdefghij\npool: nyc3-tests\ncreating\nready\n"},
	} {
		done := exchange{Method: "GET", Path: "/api/v2/test-machines/tm-abcdefghij/logs?after=", Status: 200,
			Answer: json.RawMessage(`{"state":"ready","chunks":[],"done":true}`)}
		if c.name == "output" {
			done.Path += "1"
		} else {
			done.Path += "0"
		}
		m := newMachinesAPI(t, rec.Create, logs(c.logs), done)
		argv := []string{"machine", "create", "ubuntu", "--ttl", "1m"}
		if c.init {
			argv = append(argv, "--init", script)
		}
		out, errOut, err := runMachine(machineEnv(t), append(argv, m.args()...)...)
		if err != nil || errOut != "" || out != c.want {
			t.Errorf("%s = %q, %q, %v", c.name, out, errOut, err)
		}
	}
}

func TestMachineCreateDestroyedWhileWaiting(t *testing.T) {
	fastMachines(t)
	rec := loadMachines(t)
	logs := exchange{Method: "GET", Path: "/api/v2/test-machines/tm-abcdefghij/logs?after=0", Status: 200,
		Answer: json.RawMessage(`{"state":"destroyed","chunks":[],"done":true}`)}
	gone := exchange{Method: "GET", Path: rec.Show.Path, Status: 200,
		Answer: json.RawMessage(`{"id":"tm-abcdefghij","state":"destroyed","reason":"stuck"}`)}
	m := newMachinesAPI(t, rec.Create, logs, gone)
	out, _, err := runMachine(machineEnv(t), append([]string{"machine", "create", "ubuntu", "--ttl", "1m"}, m.args()...)...)
	if exitCode(err) != 1 || out != "tm-abcdefghij\npool: nyc3-tests\ncreating\ndestroyed: stuck\n" {
		t.Errorf("destroyed = %q, %v", out, err)
	}
	// A machine whose teardown keeps failing stays destroying: create ends
	// there with the reason rather than polling forever.
	destroying := exchange{Method: "GET", Path: "/api/v2/test-machines/tm-abcdefghij/logs?after=0", Status: 200,
		Answer: json.RawMessage(`{"state":"destroying","chunks":[],"done":true}`)}
	stuck := exchange{Method: "GET", Path: rec.Show.Path, Status: 200,
		Answer: json.RawMessage(`{"id":"tm-abcdefghij","state":"destroying","reason":"tm-abcdefghij's provider digitalocean is gone; destroy 42 by hand"}`)}
	m = newMachinesAPI(t, rec.Create, destroying, stuck)
	out, _, err = runMachine(machineEnv(t), append([]string{"machine", "create", "ubuntu", "--ttl", "1m"}, m.args()...)...)
	if exitCode(err) != 1 || out != "tm-abcdefghij\npool: nyc3-tests\ncreating\ndestroying: tm-abcdefghij's provider digitalocean is gone; destroy 42 by hand\n" {
		t.Errorf("destroying = %q, %v", out, err)
	}
	// A machine the logs call final but GET finds ready ends at ready.
	ready := exchange{Method: "GET", Path: rec.Show.Path, Status: 200, Answer: json.RawMessage(`{"id":"tm-abcdefghij","state":"ready"}`)}
	m = newMachinesAPI(t, rec.Create, logs, ready)
	out, _, err = runMachine(machineEnv(t), append([]string{"machine", "create", "ubuntu", "--ttl", "1m"}, m.args()...)...)
	if err != nil || out != "tm-abcdefghij\npool: nyc3-tests\ncreating\nready\n" {
		t.Errorf("ready after all = %q, %v", out, err)
	}
	// A logs refusal ends the wait with it.
	m = newMachinesAPI(t, rec.Create)
	if _, _, err := runMachine(machineEnv(t), append([]string{"machine", "create", "ubuntu", "--ttl", "1m"}, m.args()...)...); exitCode(err) != 1 ||
		!strings.Contains(err.Error(), "HTTP 404") {
		t.Errorf("logs 404: %v", err)
	}
	// So does a GET refusal at the end.
	m = newMachinesAPI(t, rec.Create, logs)
	if _, _, err := runMachine(machineEnv(t), append([]string{"machine", "create", "ubuntu", "--ttl", "1m"}, m.args()...)...); exitCode(err) != 1 {
		t.Errorf("show 404: %v", err)
	}
}

func TestMachineCreateBody(t *testing.T) {
	fastMachines(t)
	rec := loadMachines(t)
	m := newMachinesAPI(t, rec.Create)
	script := filepath.Join(t.TempDir(), "init.sh")
	if err := os.WriteFile(script, []byte("#!/bin/sh\necho ready\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	out, errOut, err := runMachine(machineEnv(t), append([]string{"machine", "create", "ubuntu@>=24.04 <26", "--ttl", "90s",
		"--arch", "arm64", "--lts", "--min-cores", "2", "--min-memory", "4", "--min-disk", "50", "--purpose", "nightly",
		"--label", "ci", "--label", "nightly", "--init", script, "--public-ip", "--address-pair", "--snapshot", "--no-wait"}, m.args()...)...)
	if err != nil || errOut != "" || out != "tm-abcdefghij\n" {
		t.Errorf("create --no-wait = %q, %q, %v", out, errOut, err)
	}
	want := `{"platform":{"os":"ubuntu","version":">=24.04 <26","arch":"arm64","lts":true},"minCores":2,"minMemoryGb":4,"minDiskGb":50,` +
		`"ttlMinutes":2,"purpose":"nightly","labels":["ci","nightly"],"initScript":"#!/bin/sh\necho ready\n","publicIp":true,"addressPair":true,"snapshot":true}`
	if len(m.bodies) != 1 || !jsonEqual(t, []byte(m.bodies[0]), []byte(want)) {
		t.Errorf("body = %v", m.bodies)
	}
	// Without a host name the purpose is the command alone.
	hostname = func() (string, error) { return "", fmt.Errorf("no name") }
	m = newMachinesAPI(t, rec.Create)
	if _, _, err := runMachine(machineEnv(t), append([]string{"machine", "create", "ubuntu@", "--ttl", "5m", "--no-wait"}, m.args()...)...); err != nil ||
		len(m.bodies) != 1 || m.bodies[0] != `{"platform":{"os":"ubuntu","version":"*"},"ttlMinutes":5,"purpose":"mason machine create"}` {
		t.Errorf("no host name: %v %v", err, m.bodies)
	}
}

func TestMachineCreateRefusals(t *testing.T) {
	fastMachines(t)
	rec := loadMachines(t)
	m := newMachinesAPI(t, rec.Create)
	for _, argv := range [][]string{
		{"machine", "create", "ubuntu@24.04"},
		{"machine", "create", "ubuntu@24.04", "--ttl", "soon"},
		{"machine", "create", "ubuntu@24.04", "--ttl", "-5m"},
		{"machine", "create", "ubuntu@24.04", "--ttl", "5m", "--ttl", "6m"},
		{"machine", "create", "--ttl", "5m"},
		{"machine", "create", "@24.04", "--ttl", "5m"},
		{"machine", "create", "ubuntu", "--ttl", "5m", "--min-cores", "0"},
		{"machine", "create", "ubuntu", "--ttl", "5m", "--label"},
		{"machine", "create", "ubuntu", "--ttl", "5m", "--follow"},
	} {
		if _, _, err := runMachine(machineEnv(t), append(argv, m.args()...)...); exitCode(err) != 2 {
			t.Errorf("%v: exit %d (%v)", argv, exitCode(err), err)
		}
	}
	if len(m.seen()) != 0 {
		t.Errorf("a usage error asked the master: %v", m.seen())
	}
	if _, _, err := runMachine(machineEnv(t), append([]string{"machine", "create", "ubuntu", "--ttl", "5m", "--init", filepath.Join(t.TempDir(), "none")}, m.args()...)...); exitCode(err) != 1 {
		t.Errorf("a missing --init file: %v", err)
	}
	_, _, err := runMachine([]string{"HOME=" + t.TempDir()}, "machine", "create", "ubuntu", "--ttl", "5m", "--data", t.TempDir())
	if exitCode(err) != 2 || !strings.Contains(err.Error(), "needs an HTTPS target") {
		t.Errorf("--data: %v", err)
	}
	// A refusal prints as the other remote commands print one, and a 422
	// names the providers that did not answer.
	refused := exchange{Method: "POST", Path: "/api/v2/test-machines", Status: 422, Answer: json.RawMessage(
		`{"error":"No platform satisfies ubuntu@>=99","failed":[{"provider":"digitalocean","account":"do-refused","kind":"auth","reason":"401"}]}`)}
	m = newMachinesAPI(t, refused)
	out, errOut, err := runMachine(machineEnv(t), append([]string{"machine", "create", "ubuntu@>=99", "--ttl", "5m"}, m.args()...)...)
	if exitCode(err) != 1 || err.Error() != "HTTP 422: No platform satisfies ubuntu@>=99" || out != "" ||
		errOut != "mason: provider digitalocean do-refused did not answer: 401\n" {
		t.Errorf("422: %q %q %v", out, errOut, err)
	}
	notJSON := exchange{Method: "POST", Path: "/api/v2/test-machines", Status: 201, Answer: json.RawMessage(`[]`)}
	m = newMachinesAPI(t, notJSON)
	if _, _, err := runMachine(machineEnv(t), append([]string{"machine", "create", "ubuntu", "--ttl", "5m"}, m.args()...)...); err == nil ||
		!strings.Contains(err.Error(), "not the JSON expected") {
		t.Errorf("not JSON: %v", err)
	}
}

func TestMachineList(t *testing.T) {
	rec := loadMachines(t)
	m := newMachinesAPI(t, rec.List, rec.ListAll)
	out, errOut, err := runMachine(machineEnv(t), append([]string{"machine", "list"}, m.args()...)...)
	want := "ID             PLATFORM      STATE  REGION  PROVIDER              EXPIRES               FLAGS                          ADDRESS  PURPOSE\n" +
		"tm-abcdefghij  ubuntu 24.04  ready  nyc3    digitalocean do-test  2026-11-30T11:00:00Z  publicIp,addressPair,snapshot  -        mason machine create devbox\n"
	if err != nil || errOut != "" || out != want {
		t.Errorf("list = %q, %q, %v", out, errOut, err)
	}
	out, _, err = runMachine(machineEnv(t), append([]string{"machine", "list", "--all"}, m.args()...)...)
	want = "ID             PLATFORM      STATE        REGION  PROVIDER              EXPIRES               FLAGS                          ADDRESS  PURPOSE\n" +
		"tm-abcdefghij  ubuntu 24.04  ready        nyc3    digitalocean do-test  2026-11-30T11:00:00Z  publicIp,addressPair,snapshot  -        mason machine create devbox\n" +
		"tm-bcdefghijk  debian 12     init-failed  nyc3    fixture               2026-11-30T10:30:00Z  -                              -        nightly package check\n"
	if err != nil || out != want {
		t.Errorf("list --all = %q, %v", out, err)
	}
	out, _, err = runMachine(machineEnv(t), append([]string{"machine", "list", "--all", "--json"}, m.args()...)...)
	if err != nil || out != compact(t, rec.ListAll.Answer) {
		t.Errorf("list --json = %q, %v", out, err)
	}
	if got := m.seen(); strings.Join(got, " ") != "GET /api/v2/test-machines GET /api/v2/test-machines?all=1 GET /api/v2/test-machines?all=1" {
		t.Errorf("requests = %v", got)
	}
	empty := newMachinesAPI(t, exchange{Method: "GET", Path: "/api/v2/test-machines", Status: 200, Answer: json.RawMessage(`[]`)})
	if out, _, err := runMachine(machineEnv(t), append([]string{"machine", "list"}, empty.args()...)...); err != nil || out != "No test machines\n" {
		t.Errorf("empty = %q, %v", out, err)
	}
	bad := newMachinesAPI(t, exchange{Method: "GET", Path: "/api/v2/test-machines", Status: 200, Answer: json.RawMessage(`{}`)})
	if _, _, err := runMachine(machineEnv(t), append([]string{"machine", "list"}, bad.args()...)...); err == nil {
		t.Error("an object is not a list")
	}
	for _, argv := range [][]string{{"machine", "list", "x"}, {"machine", "list", "--follow"}} {
		if _, _, err := runMachine(machineEnv(t), append(argv, m.args()...)...); exitCode(err) != 2 {
			t.Errorf("%v: %v", argv, err)
		}
	}
	if _, _, err := runMachine([]string{"HOME=" + t.TempDir()}, "machine", "list", "--data", t.TempDir()); exitCode(err) != 2 {
		t.Errorf("--data: %v", err)
	}
	refused := newMachinesAPI(t)
	if _, _, err := runMachine(machineEnv(t), append([]string{"machine", "list"}, refused.args()...)...); exitCode(err) != 1 {
		t.Errorf("404: %v", err)
	}
}

func TestMachineShow(t *testing.T) {
	rec := loadMachines(t)
	m := newMachinesAPI(t, rec.Show, rec.ShowFailed)
	out, errOut, err := runMachine(machineEnv(t), append([]string{"machine", "show", "tm-abcdefghij"}, m.args()...)...)
	want := "id:           tm-abcdefghij\n" +
		"platform:     ubuntu 24.04 x64\n" +
		"size:         2 cores, 4 GB memory, 80 GB disk\n" +
		"size slug:    s-2vcpu-4gb (regular)\n" +
		"region:       nyc3\n" +
		"public ip:    198.51.100.20\n" +
		"provider:     digitalocean do-test\n" +
		"pool:         nyc3-tests\n" +
		"capabilities: publicIp addressPair snapshot\n" +
		"state:        ready\n" +
		"purpose:      mason machine create devbox\n" +
		"labels:       ci, nightly\n" +
		"owner:        key:k1\n" +
		"created:      2026-11-30T09:00:00Z\n" +
		"ready:        2026-11-30T09:01:35Z\n" +
		"expires:      2026-11-30T11:00:00Z\n" +
		"init sha256:  4cd170152c4cdc851a8d365a7ce19868dff1006779c2186108e6b7ae0253d8b4\n" +
		"init exit:    0\n"
	if err != nil || errOut != "" || out != want {
		t.Errorf("show =\n%s\nwant\n%s(%q %v)", out, want, errOut, err)
	}
	out, _, err = runMachine(machineEnv(t), append([]string{"machine", "show", "tm-bcdefghijk"}, m.args()...)...)
	for _, line := range []string{"region:       nyc3\npublic ip:    198.51.100.21\n", "capabilities: -\n", "state:        init-failed\n", "reason:       init script failed\n", "labels:       -\n", "init exit:    3\n"} {
		if err != nil || !strings.Contains(out, line) {
			t.Errorf("show failed lacks %q:\n%s(%v)", line, out, err)
		}
	}
	if strings.Contains(out, "ready:") {
		t.Errorf("show failed has a ready time:\n%s", out)
	}
	// A machine the provider has not given an address yet shows no public ip.
	waiting := newMachinesAPI(t, exchange{Method: "GET", Path: rec.Create.Path + "/tm-abcdefghij", Status: 200, Answer: rec.Create.Answer})
	out, _, err = runMachine(machineEnv(t), append([]string{"machine", "show", "tm-abcdefghij"}, waiting.args()...)...)
	if err != nil || strings.Contains(out, "public ip:") || !strings.Contains(out, "region:       nyc3\nprovider:") {
		t.Errorf("show waiting for an address =\n%s(%v)", out, err)
	}
	out, _, err = runMachine(machineEnv(t), append([]string{"machine", "show", "tm-abcdefghij", "--json"}, m.args()...)...)
	if err != nil || out != compact(t, rec.Show.Answer) {
		t.Errorf("show --json = %q, %v", out, err)
	}
	if !strings.Contains(out, `"address":"198.51.100.20"`) {
		t.Errorf("show --json lacks the address: %q", out)
	}
	gone := newMachinesAPI(t, rec.Destroyed)
	if out, _, err := runMachine(machineEnv(t), append([]string{"machine", "show", "tm-abcdefghij"}, gone.args()...)...); err != nil ||
		!strings.Contains(out, "destroyed:    2026-11-30T10:35:00Z\n") {
		t.Errorf("show destroyed = %q, %v", out, err)
	}
	if _, _, err := runMachine(machineEnv(t), append([]string{"machine", "show", "tm-zzzzzzzzzz"}, m.args()...)...); exitCode(err) != 1 ||
		err.Error() != "HTTP 404: No route /api/v2/test-machines/tm-zzzzzzzzzz" {
		t.Errorf("unknown: %v", err)
	}
	bad := newMachinesAPI(t, exchange{Method: "GET", Path: rec.Show.Path, Status: 200, Answer: json.RawMessage(`[]`)})
	if _, _, err := runMachine(machineEnv(t), append([]string{"machine", "show", "tm-abcdefghij"}, bad.args()...)...); err == nil ||
		!strings.Contains(err.Error(), "not the JSON expected") {
		t.Errorf("not JSON: %v", err)
	}
	for _, argv := range [][]string{{"machine", "show"}, {"machine", "show", "a", "b"}, {"machine", "show", "a", "--all"}} {
		if _, _, err := runMachine(machineEnv(t), append(argv, m.args()...)...); exitCode(err) != 2 {
			t.Errorf("%v: %v", argv, err)
		}
	}
	if _, _, err := runMachine([]string{"HOME=" + t.TempDir()}, "machine", "show", "tm-abcdefghij", "--data", t.TempDir()); exitCode(err) != 2 {
		t.Errorf("--data: %v", err)
	}
}

// withFields is a recorded machine's answer with more fields.
func withFields(t *testing.T, machine json.RawMessage, fields string) json.RawMessage {
	t.Helper()
	var m map[string]any
	for _, part := range []json.RawMessage{machine, json.RawMessage(fields)} {
		if err := json.Unmarshal(part, &m); err != nil {
			t.Fatal(err)
		}
	}
	out, err := json.Marshal(m)
	if err != nil {
		t.Fatal(err)
	}
	return out
}

const busyMonitor = `{"monitor":{"at":1796029260000,"cpuPercent":12.4,"cpuPeakPercent":48.2,"load":[0.42,0.3,0.1],"memoryUsedBytes":3328599654,"memoryTotalBytes":8375186227,"diskUsedBytes":53687091200,"diskTotalBytes":85899345920,"receivedKbps":26.2,"sentKbps":1712}}`

// idleFor is the fields of a machine idle for a time, with more after them.
func idleFor(d time.Duration, more string) string {
	return fmt.Sprintf(`{"idleSince":%d%s}`, time.Now().Add(-d).UnixMilli(), more)
}

func TestMachineKeep(t *testing.T) {
	rec := loadMachines(t)
	path := rec.Show.Path + "/keep"
	run := func(status int, answer json.RawMessage, flags ...string) (string, error) {
		t.Helper()
		m := newMachinesAPI(t, exchange{Method: "POST", Path: path, Status: status, Answer: answer},
			exchange{Method: "GET", Path: "/api/v2/node", Status: 200, Answer: json.RawMessage(`{"role":"master","version":"2.17.0"}`)})
		out, _, err := runMachine(machineEnv(t), append(append([]string{"machine", "keep", "tm-abcdefghij"}, flags...), m.args()...)...)
		// Only a master without keep is asked for its version.
		want := "POST " + path
		if string(answer) == `{"error":"Not found"}` {
			want += " GET /api/v2/node"
		}
		if got := strings.Join(m.seen(), " "); got != want {
			t.Errorf("requests = %v, want %v", got, want)
		}
		if err != nil {
			err = cli.Exit(strings.ReplaceAll(err.Error(), m.URL, "ORIGIN"), exitCode(err))
		}
		return out, err
	}
	out, err := run(200, rec.Show.Answer)
	if err != nil || !strings.HasPrefix(out, "id:           tm-abcdefghij\n") {
		t.Errorf("keep = %q, %v", out, err)
	}
	out, err = run(200, rec.Show.Answer, "--json")
	if err != nil || !strings.HasPrefix(out, `{"id":"tm-abcdefghij"`) {
		t.Errorf("keep --json = %q, %v", out, err)
	}
	for _, c := range []struct {
		status       int
		answer, want string
	}{
		{404, `{"error":"No test machine tm-abcdefghij"}`, "HTTP 404: No test machine tm-abcdefghij"},
		{404, `{"error":"Not found"}`, "this master does not have keep: it is older than this mason, and destroys no machine for being idle (ORIGIN runs Mason 2.17.0; this mason CLI is 1.2.2)"},
		{403, `{"error":"Forbidden"}`, "HTTP 403: Forbidden"},
		{409, `{"error":"Test machine tm-abcdefghij is destroyed"}`, "HTTP 409: Test machine tm-abcdefghij is destroyed"},
		{200, `[]`, "the test machine answer is not the JSON expected: json: cannot unmarshal array into Go value of type cmds.testMachine"},
	} {
		out, err := run(c.status, json.RawMessage(c.answer))
		if exitCode(err) != 1 || err.Error() != c.want || out != "" {
			t.Errorf("keep, %d = %q, %v; want %q", c.status, out, err, c.want)
		}
	}
	if _, _, err := runMachine(machineEnv(t), "machine", "keep"); exitCode(err) != 2 {
		t.Errorf("no id: %v", err)
	}
	if _, _, err := runMachine([]string{"HOME=" + t.TempDir()}, "machine", "keep", "tm-abcdefghij", "--data", t.TempDir()); exitCode(err) != 2 {
		t.Errorf("--data: %v", err)
	}
}

func TestMachineMonitor(t *testing.T) {
	rec := loadMachines(t)
	show := func(fields string) string {
		t.Helper()
		m := newMachinesAPI(t, exchange{Method: "GET", Path: rec.Show.Path, Status: 200, Answer: withFields(t, rec.Show.Answer, fields)})
		out, errOut, err := runMachine(machineEnv(t), append([]string{"machine", "show", "tm-abcdefghij"}, m.args()...)...)
		if err != nil || errOut != "" {
			t.Fatalf("show: %q %v", errOut, err)
		}
		_, after, _ := strings.Cut(out, "init exit:")
		_, after, _ = strings.Cut(after, "\n")
		return after
	}
	want := "cpu:          12% (peak 48% in the last 2 minutes)\n" +
		"load:         0.42 0.30 0.10\n" +
		"memory:       3.1 of 7.8 GB (40%)\n" +
		"disk:         50.0 of 80.0 GB (63%)\n" +
		"network:      26 kbps in, 1.7 Mbps out\n" +
		"read at:      2026-11-30T09:01:00Z\n"
	if got := show(busyMonitor); got != want {
		t.Errorf("show =\n%s\nwant\n%s", got, want)
	}
	// The first reading has nothing to measure CPU and bandwidth from.
	first := show(`{"monitor":{"at":1796029260000,"cpuPeakPercent":0.44,"load":[0,0,0],"memoryUsedBytes":0,"memoryTotalBytes":0,"diskUsedBytes":0,"diskTotalBytes":0},"monitorError":"the machine did not answer in 20 s"}`)
	for _, line := range []string{"- (peak 0.4% in", "0.0 of 0.0 GB\n", "network:       -\n", "monitor error: the machine did not answer in 20 s\n"} {
		if !strings.Contains(first, line) {
			t.Errorf("first reading lacks %q:\n%s", line, first)
		}
	}
	since := time.Now().Add(-time.Hour).UTC().Truncate(time.Second)
	idle := show(idleFor(time.Hour, `,"idleEndsAt":1796031060000`))
	if want := "idle:         60m, since " + since.Format(time.RFC3339) + "; destroyed at 2026-11-30T09:31:00Z if it stays idle\n"; idle != want {
		// The clock may pass a second between the two.
		if later := strings.Replace(want, since.Format(time.RFC3339), since.Add(time.Second).Format(time.RFC3339), 1); idle != later {
			t.Errorf("idle = %q, want %q", idle, want)
		}
	}
	if got := show(idleFor(-time.Minute, "")); !strings.HasPrefix(got, "idle:         0m, since ") || strings.Contains(got, "destroyed at") {
		t.Errorf("idle with no pool = %q", got)
	}
	if got := show(`{}`); got != "" {
		t.Errorf("no reading prints %q", got)
	}

	var plain []json.RawMessage
	if err := json.Unmarshal(rec.ListAll.Answer, &plain); err != nil {
		t.Fatal(err)
	}
	list, err := json.Marshal([]json.RawMessage{withFields(t, withFields(t, plain[0], busyMonitor), idleFor(12*time.Minute+30*time.Second, "")), withFields(t, plain[1], `{"monitorError":"the machine did not answer in 20 s"}`)})
	if err != nil {
		t.Fatal(err)
	}
	m := newMachinesAPI(t, exchange{Method: "GET", Path: rec.List.Path, Status: 200, Answer: list})
	out, _, err := runMachine(machineEnv(t), append([]string{"machine", "list"}, m.args()...)...)
	rows := strings.Split(out, "\n")
	if err != nil || !strings.HasSuffix(rows[0], "ADDRESS  CPU  IDLE  PURPOSE") ||
		!strings.HasSuffix(rows[1], "-        12%  12m   mason machine create devbox") ||
		!strings.HasSuffix(rows[2], "-        -    -     nightly package check") {
		t.Errorf("list =\n%s(%v)", out, err)
	}
}

// The table is the web app's too: src/shared/format.test.ts checks it there.
func TestFiguresMatchTheWebApp(t *testing.T) {
	data, err := os.ReadFile("testdata/format.api.json")
	if err != nil {
		t.Fatal(err)
	}
	var table struct {
		Percent []formatted `json:"percent"`
		BitRate []formatted `json:"bitRate"`
	}
	if err := json.Unmarshal(data, &table); err != nil {
		t.Fatal(err)
	}
	if len(table.Percent) == 0 || len(table.BitRate) == 0 {
		t.Fatal("the table is empty")
	}
	for _, c := range table.Percent {
		if got := percent(c.Value); got != c.Text {
			t.Errorf("percent(%v) = %q, want %q", c.Value, got, c.Text)
		}
	}
	for _, c := range table.BitRate {
		if got := bitRate(c.Value); got != c.Text {
			t.Errorf("bitRate(%v) = %q, want %q", c.Value, got, c.Text)
		}
	}
}

// formatted is a figure and how it is printed.
type formatted struct {
	Value float64 `json:"value"`
	Text  string  `json:"text"`
}

func TestMachineLogs(t *testing.T) {
	fastMachines(t)
	rec := loadMachines(t)
	m := newMachinesAPI(t, rec.Logs)
	out, errOut, err := runMachine(machineEnv(t), append([]string{"machine", "logs", "tm-abcdefghij"}, m.args()...)...)
	want := "Setting up the machine\nInstalling packages\nDone\nInit finished\n"
	if err != nil || errOut != "" || out != want {
		t.Errorf("logs = %q, %q, %v", out, errOut, err)
	}
	// --follow asks again after the last chunk until the output is done.
	m = newMachinesAPI(t, rec.LogsSequence.Create...)
	out, _, err = runMachine(machineEnv(t), append([]string{"machine", "logs", "tm-abcdefghij", "--follow"}, m.args()...)...)
	if err != nil || out != want || len(m.seen()) != 4 {
		t.Errorf("logs --follow = %q, %v (%v)", out, err, m.seen())
	}
	// Without --follow, a short answer is all, done or not.
	m = newMachinesAPI(t, rec.LogsSequence.Create...)
	if out, _, err := runMachine(machineEnv(t), append([]string{"machine", "logs", "tm-abcdefghij"}, m.args()...)...); err != nil || out != "" || len(m.seen()) != 1 {
		t.Errorf("logs, not done = %q, %v", out, err)
	}
	// A full page is followed by the next, --follow or not, until a short one
	// (review 3.harness-review.1).
	page := func(after, from, n int) exchange {
		chunks := make([]map[string]any, n)
		for i := range chunks {
			chunks[i] = map[string]any{"seq": from + i, "at": 1, "data": fmt.Sprintf("%d\n", from+i)}
		}
		answer, _ := json.Marshal(map[string]any{"state": "initializing", "chunks": chunks, "done": false})
		return exchange{Method: "GET", Path: fmt.Sprintf("/api/v2/test-machines/tm-abcdefghij/logs?after=%d", after), Status: 200, Answer: answer}
	}
	m = newMachinesAPI(t, page(0, 1, machineLogsPage), page(machineLogsPage, machineLogsPage+1, 2))
	out, _, err = runMachine(machineEnv(t), append([]string{"machine", "logs", "tm-abcdefghij"}, m.args()...)...)
	if lines := strings.Split(strings.TrimSuffix(out, "\n"), "\n"); err != nil || len(lines) != machineLogsPage+2 ||
		lines[0] != "1" || lines[len(lines)-1] != strconv.Itoa(machineLogsPage+2) || len(m.seen()) != 2 {
		t.Errorf("logs, full page = %d lines, %v (%v)", len(lines), err, m.seen())
	}
	if _, _, err := runMachine(machineEnv(t), append([]string{"machine", "logs", "tm-zzzzzzzzzz"}, m.args()...)...); exitCode(err) != 1 {
		t.Errorf("unknown: %v", err)
	}
	if _, _, err := runMachine(machineEnv(t), append([]string{"machine", "logs", "tm-abcdefghij", "--json"}, m.args()...)...); exitCode(err) != 2 {
		t.Errorf("--json: %v", err)
	}
	if _, _, err := runMachine([]string{"HOME=" + t.TempDir()}, "machine", "logs", "tm-abcdefghij", "--data", t.TempDir()); exitCode(err) != 2 {
		t.Errorf("--data: %v", err)
	}
}

func TestMachineDestroy(t *testing.T) {
	fastMachines(t)
	rec := loadMachines(t)
	destroying := exchange{Method: "GET", Path: rec.Show.Path, Status: 200, Answer: rec.Destroy.Answer}
	m := newMachinesAPI(t, rec.Destroy, destroying, rec.Destroyed)
	out, errOut, err := runMachine(machineEnv(t), append([]string{"machine", "destroy", "tm-abcdefghij"}, m.args()...)...)
	if err != nil || errOut != "" || out != "tm-abcdefghij destroyed\n" {
		t.Errorf("destroy = %q, %q, %v", out, errOut, err)
	}
	wantSeen := "DELETE /api/v2/test-machines/tm-abcdefghij GET /api/v2/test-machines/tm-abcdefghij GET /api/v2/test-machines/tm-abcdefghij"
	if got := strings.Join(m.seen(), " "); got != wantSeen {
		t.Errorf("requests = %v", got)
	}
	// It stops waiting at the cap, in the state it is in.
	machineDestroyWait = 5 * time.Millisecond
	m = newMachinesAPI(t, rec.Destroy, destroying)
	out, _, err = runMachine(machineEnv(t), append([]string{"machine", "destroy", "tm-abcdefghij"}, m.args()...)...)
	if exitCode(err) != 1 || out != "tm-abcdefghij destroying\n" {
		t.Errorf("destroy, stuck = %q, %v", out, err)
	}
	// An already destroyed machine is not asked for again.
	m = newMachinesAPI(t, exchange{Method: "DELETE", Path: rec.Destroy.Path, Status: 202, Answer: rec.Destroyed.Answer})
	if out, _, err := runMachine(machineEnv(t), append([]string{"machine", "destroy", "tm-abcdefghij"}, m.args()...)...); err != nil ||
		out != "tm-abcdefghij destroyed\n" || len(m.seen()) != 1 {
		t.Errorf("destroyed already = %q, %v", out, err)
	}
	// A refusal of the DELETE or of a later GET exits 1.
	m = newMachinesAPI(t, exchange{Method: "DELETE", Path: rec.Destroy.Path, Status: 403, Answer: json.RawMessage(`{"error":"Forbidden"}`)})
	if _, _, err := runMachine(machineEnv(t), append([]string{"machine", "destroy", "tm-abcdefghij"}, m.args()...)...); exitCode(err) != 1 ||
		err.Error() != "HTTP 403: Forbidden" {
		t.Errorf("403: %v", err)
	}
	m = newMachinesAPI(t, rec.Destroy)
	if _, _, err := runMachine(machineEnv(t), append([]string{"machine", "destroy", "tm-abcdefghij"}, m.args()...)...); exitCode(err) != 1 {
		t.Errorf("GET 404: %v", err)
	}
	if _, _, err := runMachine(machineEnv(t), append([]string{"machine", "destroy"}, m.args()...)...); exitCode(err) != 2 {
		t.Errorf("no id: %v", err)
	}
	if _, _, err := runMachine([]string{"HOME=" + t.TempDir()}, "machine", "destroy", "tm-abcdefghij", "--data", t.TempDir()); exitCode(err) != 2 {
		t.Errorf("--data: %v", err)
	}
}

func TestMachineSpend(t *testing.T) {
	rec := loadMachines(t)
	m := newMachinesAPI(t, rec.Spend, rec.SpendLabel, rec.SpendProject)
	out, errOut, err := runMachine(machineEnv(t), append([]string{"machine", "spend"}, m.args()...)...)
	want := "KEY     MACHINES  HOURS  DOLLARS\n" +
		"key:k1  3         4.50   $0.1600\n" +
		"key:k2  1         0.50   $0.0045\n" +
		"Total $0.1645 for 2026-11\n" +
		"snapshots  2 $0.0123 (included above, for whoever took them)\n"
	if err != nil || errOut != "" || out != want {
		t.Errorf("spend = %q, %q, %v", out, errOut, err)
	}
	if out2, _, err := runMachine(machineEnv(t), append([]string{"machine", "spend", "--by", "key"}, m.args()...)...); err != nil || out2 != want {
		t.Errorf("spend --by key = %q, %v", out2, err)
	}
	out, _, err = runMachine(machineEnv(t), append([]string{"machine", "spend", "--by", "project", "--month", "2026-10"}, m.args()...)...)
	want = "PROJECT  MACHINES  HOURS  DOLLARS\n" +
		"web      2         12.25  $0.4375\n" +
		"none     1         1.00   $0.0089\n" +
		"Total $0.4464 for 2026-10\n" +
		"snapshots  1 $0.1440 (included above, for whoever took them)\n"
	if err != nil || out != want {
		t.Errorf("spend --by project = %q, %v", out, err)
	}
	out, _, err = runMachine(machineEnv(t), append([]string{"machine", "spend", "--json"}, m.args()...)...)
	if err != nil || out != compact(t, rec.Spend.Answer) {
		t.Errorf("spend --json = %q, %v", out, err)
	}
	// A charge with several labels, and two kinds the master could not read.
	out, errOut, err = runMachine(machineEnv(t), append([]string{"machine", "spend", "--by", "label"}, m.args()...)...)
	want = "LABEL  MACHINES  HOURS  DOLLARS\n" +
		"sweep  3         4.50   $0.1600\n" +
		"gate   1         2.00   $0.0800\n" +
		"none   1         0.50   $0.0045\n" +
		"Total $0.1645 for 2026-11 (a charge with several labels is in each label's row)\n" +
		"snapshots  2 $0.0123 (included above, for whoever took them)\n"
	if err != nil || out != want || errOut != "Not read: pools, testStorage\n" {
		t.Errorf("spend --by label = %q, %q, %v", out, errOut, err)
	}
	out, errOut, err = runMachine(machineEnv(t), append([]string{"machine", "spend", "--by", "label", "--json"}, m.args()...)...)
	if err != nil || out != compact(t, rec.SpendLabel.Answer) || errOut != "" {
		t.Errorf("spend --by label --json = %q, %q, %v", out, errOut, err)
	}
	if _, _, err := runMachine(machineEnv(t), append([]string{"machine", "spend", "--by", "team"}, m.args()...)...); exitCode(err) != 2 || !strings.Contains(err.Error(), "--by is key, label or project") {
		t.Errorf("--by team: %v", err)
	}
	for _, argv := range [][]string{
		{"machine", "spend", "--month", "2026-13"},
		{"machine", "spend", "--month", "26-01"},
		{"machine", "spend", "--month", "2026-1"},
		{"machine", "spend", "--by", "owner"},
		{"machine", "spend", "--by", "key", "--by", "project"},
		{"machine", "spend", "x"},
	} {
		if _, _, err := runMachine(machineEnv(t), append(argv, m.args()...)...); exitCode(err) != 2 {
			t.Errorf("%v: exit %d (%v)", argv, exitCode(err), err)
		}
	}
	if got := len(m.seen()); got != 6 {
		t.Errorf("requests = %v", m.seen())
	}
	// A month the master holds nothing for is still asked for as given.
	if _, _, err := runMachine(machineEnv(t), append([]string{"machine", "spend", "--month", "2026-12"}, m.args()...)...); exitCode(err) != 1 {
		t.Errorf("404: %v", err)
	}
	// A master without the snapshots line prints no line for it.
	var older map[string]any
	if err := json.Unmarshal(rec.Spend.Answer, &older); err != nil {
		t.Fatal(err)
	}
	delete(older, "snapshots")
	olderAnswer, err := json.Marshal(older)
	if err != nil {
		t.Fatal(err)
	}
	prior := newMachinesAPI(t, exchange{Method: "GET", Path: rec.Spend.Path, Status: 200, Answer: olderAnswer})
	out, _, err = runMachine(machineEnv(t), append([]string{"machine", "spend"}, prior.args()...)...)
	if err != nil || strings.Contains(out, "snapshots") || !strings.HasSuffix(out, "Total $0.1645 for 2026-11\n") {
		t.Errorf("spend without snapshots = %q, %v", out, err)
	}
	// One whose rows leave the snapshots out does not say they are in them.
	older["snapshots"] = map[string]any{"count": 2, "dollars": 0.0123}
	if olderAnswer, err = json.Marshal(older); err != nil {
		t.Fatal(err)
	}
	apart := newMachinesAPI(t, exchange{Method: "GET", Path: rec.Spend.Path, Status: 200, Answer: olderAnswer})
	out, _, err = runMachine(machineEnv(t), append([]string{"machine", "spend"}, apart.args()...)...)
	if err != nil || !strings.HasSuffix(out, "Total $0.1645 for 2026-11\nsnapshots  2 $0.0123\n") {
		t.Errorf("spend with snapshots apart = %q, %v", out, err)
	}
	bad := newMachinesAPI(t, exchange{Method: "GET", Path: rec.Spend.Path, Status: 200, Answer: json.RawMessage(`[]`)})
	if _, _, err := runMachine(machineEnv(t), append([]string{"machine", "spend"}, bad.args()...)...); err == nil {
		t.Error("a list is not a spend")
	}
	if _, _, err := runMachine([]string{"HOME=" + t.TempDir()}, "machine", "spend", "--data", t.TempDir()); exitCode(err) != 2 {
		t.Errorf("--data: %v", err)
	}
}

func TestMachineAddress(t *testing.T) {
	rec := loadMachines(t)
	// claim with no name sends an empty body; the master picks the pair.
	m := newMachinesAPI(t, rec.Claim, rec.ClaimAgain)
	out, errOut, err := runMachine(machineEnv(t), append([]string{"machine", "address", "claim", "tm-abcdefghij"}, m.args()...)...)
	if err != nil || errOut != "" || out != "Assigned pair-1.example.com (203.0.113.10) to tm-abcdefghij\n" {
		t.Errorf("claim = %q, %q, %v", out, errOut, err)
	}
	if strings.Join(m.bodies, " ") != "{}" {
		t.Errorf("claim body = %v", m.bodies)
	}
	// A refusal exits 1 with the master's sentence.
	_, _, err = runMachine(machineEnv(t), append([]string{"machine", "address", "claim", "tm-abcdefghij"}, m.args()...)...)
	if exitCode(err) != 1 || err.Error() != "HTTP 409: Machine tm-abcdefghij already has pair-1.example.com" {
		t.Errorf("claim again: %v", err)
	}
	// claim with a name sends it; --json passes the answer through.
	m = newMachinesAPI(t, rec.Claim)
	out, _, err = runMachine(machineEnv(t), append([]string{"machine", "address", "claim", "tm-abcdefghij", "pair-1.example.com", "--json"}, m.args()...)...)
	if err != nil || out != compact(t, rec.Claim.Answer) {
		t.Errorf("claim --json = %q, %v", out, err)
	}
	if strings.Join(m.bodies, " ") != `{"name":"pair-1.example.com"}` || strings.Join(m.seen(), " ") != "POST "+rec.Claim.Path {
		t.Errorf("named claim = %v %v", m.bodies, m.seen())
	}
	bad := newMachinesAPI(t, exchange{Method: "POST", Path: rec.Claim.Path, Status: 200, Answer: json.RawMessage(`[]`)})
	if _, _, err := runMachine(machineEnv(t), append([]string{"machine", "address", "claim", "tm-abcdefghij"}, bad.args()...)...); err == nil ||
		!strings.Contains(err.Error(), "not the JSON expected") {
		t.Errorf("not JSON: %v", err)
	}
	m = newMachinesAPI(t, rec.Release, rec.ReleaseNone)
	out, errOut, err = runMachine(machineEnv(t), append([]string{"machine", "address", "release", "tm-abcdefghij"}, m.args()...)...)
	if err != nil || errOut != "" || out != "Released pair-1.example.com from tm-abcdefghij\n" {
		t.Errorf("release = %q, %q, %v", out, errOut, err)
	}
	_, _, err = runMachine(machineEnv(t), append([]string{"machine", "address", "release", "tm-abcdefghij"}, m.args()...)...)
	if exitCode(err) != 1 || err.Error() != "HTTP 404: Machine tm-abcdefghij has no address pair" {
		t.Errorf("release none: %v", err)
	}
	if strings.Join(m.seen(), " ") != "DELETE "+rec.Release.Path+" DELETE "+rec.Release.Path {
		t.Errorf("release requests = %v", m.seen())
	}
	for _, argv := range [][]string{
		{"machine", "address"},
		{"machine", "address", "claim"},
		{"machine", "address", "claim", "a", "b", "c"},
		{"machine", "address", "claim", "a", "--all"},
		{"machine", "address", "release"},
		{"machine", "address", "release", "a", "b"},
		{"machine", "address", "release", "a", "--json"},
		{"machine", "address", "bogus", "a"},
	} {
		if _, _, err := runMachine(machineEnv(t), append(argv, m.args()...)...); exitCode(err) != 2 {
			t.Errorf("%v: exit %d (%v)", argv, exitCode(err), err)
		}
	}
	for _, sub := range []string{"claim", "release"} {
		_, _, err := runMachine([]string{"HOME=" + t.TempDir()}, "machine", "address", sub, "tm-abcdefghij", "--data", t.TempDir())
		if exitCode(err) != 2 || !strings.Contains(err.Error(), "needs an HTTPS target") {
			t.Errorf("%s --data: %v", sub, err)
		}
	}
}

func TestMachineAddressInAnswers(t *testing.T) {
	rec := loadMachines(t)
	m := newMachinesAPI(t, rec.ShowPaired, rec.ListPaired)
	out, _, err := runMachine(machineEnv(t), append([]string{"machine", "show", "tm-abcdefghij"}, m.args()...)...)
	if err != nil || !strings.Contains(out, "capabilities: publicIp addressPair snapshot\naddress:      pair-1.example.com (203.0.113.10)\nstate:") {
		t.Errorf("show paired =\n%s(%v)", out, err)
	}
	out, _, err = runMachine(machineEnv(t), append([]string{"machine", "list"}, m.args()...)...)
	want := "ID             PLATFORM      STATE  REGION  PROVIDER              EXPIRES               FLAGS                          ADDRESS             PURPOSE\n" +
		"tm-abcdefghij  ubuntu 24.04  ready  nyc3    digitalocean do-test  2026-11-30T11:00:00Z  publicIp,addressPair,snapshot  pair-1.example.com  mason machine create devbox\n"
	if err != nil || out != want {
		t.Errorf("list paired = %q, %v", out, err)
	}
}

func TestMachineCreateLabelledPair(t *testing.T) {
	fastMachines(t)
	rec := loadMachines(t)
	m := newMachinesAPI(t, rec.Create)
	if _, _, err := runMachine(machineEnv(t), append([]string{"machine", "create", "ubuntu@24.04", "--ttl", "30m", "--purpose", "p",
		"--address-pair-label", "slice-a", "--no-wait"}, m.args()...)...); err != nil {
		t.Fatalf("create: %v", err)
	}
	want := `{"platform":{"os":"ubuntu","version":"24.04"},"ttlMinutes":30,"purpose":"p","addressPair":true,"addressPairLabel":"slice-a"}`
	if len(m.bodies) != 1 || m.bodies[0] != want {
		t.Errorf("body = %v", m.bodies)
	}
	for _, argv := range [][]string{
		{"--address-pair-label", "a", "--address-pair-label", "b"},
		{"--address-pair-label", "a", "--address-pair-name", "pair-1.example.com"},
	} {
		if _, _, err := runMachine(machineEnv(t), append(append([]string{"machine", "create", "ubuntu", "--ttl", "5m"}, argv...), m.args()...)...); exitCode(err) != 2 {
			t.Errorf("%v: %v", argv, err)
		}
	}
	if len(m.bodies) != 1 {
		t.Errorf("a usage error asked the master: %v", m.bodies)
	}
}

func TestMachineCreateAddressPairName(t *testing.T) {
	fastMachines(t)
	rec := loadMachines(t)
	m := newMachinesAPI(t, rec.Create)
	if _, _, err := runMachine(machineEnv(t), append([]string{"machine", "create", "ubuntu@24.04", "--ttl", "30m", "--purpose", "p",
		"--address-pair-name", "pair-1.example.com", "--no-wait"}, m.args()...)...); err != nil {
		t.Fatalf("create: %v", err)
	}
	want := `{"platform":{"os":"ubuntu","version":"24.04"},"ttlMinutes":30,"purpose":"p","addressPair":true,"addressPairName":"pair-1.example.com"}`
	if len(m.bodies) != 1 || m.bodies[0] != want {
		t.Errorf("body = %v", m.bodies)
	}
	if _, _, err := runMachine(machineEnv(t), append([]string{"machine", "create", "ubuntu", "--ttl", "5m",
		"--address-pair-name", "a", "--address-pair-name", "b"}, m.args()...)...); exitCode(err) != 2 {
		t.Errorf("two names: %v", err)
	}
}

// U13: a create the pools have no room for, or no pool serves, prints the
// master's sentence and exits 1, with nothing on stdout; a pool is printed
// only where the answer names one.
func TestMachinePools(t *testing.T) {
	rec := loadMachines(t)
	for _, c := range []struct {
		e    exchange
		want string
	}{
		{rec.CreatePoolsFull, "HTTP 503: No room for this test machine: ams3-s-8vcpu-16gb is at its 1-machine limit"},
		{rec.CreateNoPool, "HTTP 409: No pool serves test machines: add the tester label to a pool"},
	} {
		m := newMachinesAPI(t, c.e)
		out, errOut, err := runMachine(machineEnv(t), append([]string{"machine", "create", "debian", "--ttl", "30m", "--region", "ams3", "--min-cores", "8"}, m.args()...)...)
		if exitCode(err) != 1 || err.Error() != c.want || out != "" || errOut != "" {
			t.Errorf("create = %q, %q, %v; want %q", out, errOut, err, c.want)
		}
		if got := m.seen(); len(got) != 1 {
			t.Errorf("the create was sent again: %v", got)
		}
	}
	m := newMachinesAPI(t, rec.ShowFailed)
	out, _, err := runMachine(machineEnv(t), append([]string{"machine", "show", "tm-bcdefghijk"}, m.args()...)...)
	if err != nil || strings.Contains(out, "pool:") {
		t.Errorf("a machine of no pool = %q, %v", out, err)
	}
	path := "/api/v2/test-machines/platforms?request=ubuntu"
	bare := newMachinesAPI(t, exchange{Method: "GET", Status: 200, Path: path, Answer: json.RawMessage(`{"platforms":[],"skipped":0,"failed":[],"resolution":{"version":"24.04","provider":"fixture","region":"fixture","size":"vm-a","cpuClass":"regular","cores":1,"memoryGb":1,"diskGb":10,"priceHourly":0,"capabilities":{"publicIp":false,"addressPair":false,"snapshot":false}}}`)})
	out, _, err = runMachine(machineEnv(t), append([]string{"machine", "platforms", "ubuntu"}, bare.args()...)...)
	if err != nil || strings.Contains(out, "pool:") || !strings.Contains(out, "on fixture: vm-a") {
		t.Errorf("a resolution of no pool = %q, %v", out, err)
	}
}
