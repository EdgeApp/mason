package cmds

import (
	"encoding/json"
	"os"
	"strings"
	"testing"
)

// recordedAddresses is address.api.json: the address routes' answers,
// checked against the routes by addressesApi.test.ts.
type recordedAddresses struct {
	Candidates        exchange `json:"candidates"`
	CandidatesAccount exchange `json:"candidatesAccount"`
	Import            exchange `json:"import"`
	ImportAgain       exchange `json:"importAgain"`
	List              exchange `json:"list"`
	ListAvailable     exchange `json:"listAvailable"`
	Remove            exchange `json:"remove"`
	RemoveUnknown     exchange `json:"removeUnknown"`
	ListEmpty         exchange `json:"listEmpty"`
	ImportBoth        exchange `json:"importBoth"`
	Labels            exchange `json:"labels"`
	ListLabel         exchange `json:"listLabel"`
	LabelsCleared     exchange `json:"labelsCleared"`
	ListHeld          exchange `json:"listHeld"`
	SpendMonth        exchange `json:"spendMonth"`
	SpendBadMonth     exchange `json:"spendBadMonth"`
}

func loadAddresses(t *testing.T) recordedAddresses {
	t.Helper()
	var r recordedAddresses
	data, err := os.ReadFile("testdata/address.api.json")
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(data, &r); err != nil {
		t.Fatal(err)
	}
	return r
}

func TestAddressList(t *testing.T) {
	rec := loadAddresses(t)
	m := newMachinesAPI(t, rec.ListHeld, rec.ListAvailable)
	out, errOut, err := runMachine(machineEnv(t), append([]string{"address", "list"}, m.args()...)...)
	want := "NAME                IP            ACCOUNT  REGION  HOST  STATE     MACHINE        LABELS  REASON\n" +
		"pair-1.example.com  203.0.113.10  do-test  nyc3    -     assigned  tm-abcdefghij  -       -\n" +
		"pair-2.example.com  203.0.113.11  do-test  sfo3    -     outside   -              -       -\n"
	if err != nil || errOut != "" || out != want {
		t.Errorf("list = %q, %q, %v", out, errOut, err)
	}
	out, _, err = runMachine(machineEnv(t), append([]string{"address", "list", "--available"}, m.args()...)...)
	want = "NAME                IP            ACCOUNT  REGION  HOST  STATE  MACHINE  LABELS  REASON\n" +
		"pair-1.example.com  203.0.113.10  do-test  nyc3    -     free   -        -       -\n"
	if err != nil || out != want {
		t.Errorf("list --available = %q, %v", out, err)
	}
	out, _, err = runMachine(machineEnv(t), append([]string{"address", "list", "--json"}, m.args()...)...)
	if err != nil || out != compact(t, rec.ListHeld.Answer) {
		t.Errorf("list --json = %q, %v", out, err)
	}
	if got := m.seen(); strings.Join(got, " ") != "GET /api/v2/addresses GET /api/v2/addresses?available=1 GET /api/v2/addresses" {
		t.Errorf("requests = %v", got)
	}
	invalid := newMachinesAPI(t, exchange{Method: "GET", Path: "/api/v2/addresses", Status: 200,
		Answer: json.RawMessage(`{"pairs":[{"name":"pair-3.example.com","ip":"203.0.113.12","account":"do-test","region":"nyc3","state":"invalid","reason":"the reserved IP 203.0.113.12 is gone"}]}`)})
	out, _, err = runMachine(machineEnv(t), append([]string{"address", "list"}, invalid.args()...)...)
	if err != nil || !strings.Contains(out, "invalid  -        -       the reserved IP 203.0.113.12 is gone\n") {
		t.Errorf("invalid = %q, %v", out, err)
	}
	// A host pair's HOST is its node's name; a reserved IP's is empty. A
	// pool machine's lease shows its poolMachine under MACHINE.
	hosts := newMachinesAPI(t, exchange{Method: "GET", Path: "/api/v2/addresses", Status: 200,
		Answer: json.RawMessage(`{"pairs":[{"name":"do-1.example-ip.test","ip":"203.0.113.10","account":"do-a","region":"nyc3","state":"free"},{"name":"sample1.example-ip.test","ip":"198.51.100.136","account":"do-a","region":"local-vmh4","host":{"fingerprint":"fp-vmh4","name":"vmh4"},"state":"assigned","machine":"tm-abcdefghij"},{"name":"sample2.example-ip.test","ip":"198.51.100.140","account":"do-a","region":"local-vmh4","host":{"fingerprint":"fp-vmh4","name":"vmh4"},"state":"assigned","poolMachine":"pve-public · 7"}]}`)})
	out, _, err = runMachine(machineEnv(t), append([]string{"address", "list"}, hosts.args()...)...)
	want = "NAME                     IP              ACCOUNT  REGION      HOST  STATE     MACHINE         LABELS  REASON\n" +
		"do-1.example-ip.test     203.0.113.10    do-a     nyc3        -     free      -               -       -\n" +
		"sample1.example-ip.test  198.51.100.136  do-a     local-vmh4  vmh4  assigned  tm-abcdefghij   -       -\n" +
		"sample2.example-ip.test  198.51.100.140  do-a     local-vmh4  vmh4  assigned  pve-public · 7  -       -\n"
	if err != nil || out != want {
		t.Errorf("host pairs = %q, %v", out, err)
	}
	empty := newMachinesAPI(t, rec.ListEmpty, exchange{Method: "GET", Path: "/api/v2/addresses?available=1", Status: 200, Answer: json.RawMessage(`{"pairs":[]}`)})
	if out, _, err := runMachine(machineEnv(t), append([]string{"address", "list"}, empty.args()...)...); err != nil || out != "No address pairs\n" {
		t.Errorf("empty = %q, %v", out, err)
	}
	if out, _, err := runMachine(machineEnv(t), append([]string{"address", "list", "--available"}, empty.args()...)...); err != nil || out != "No free address pairs\n" {
		t.Errorf("empty --available = %q, %v", out, err)
	}
	bad := newMachinesAPI(t, exchange{Method: "GET", Path: "/api/v2/addresses", Status: 200, Answer: json.RawMessage(`[]`)})
	if _, _, err := runMachine(machineEnv(t), append([]string{"address", "list"}, bad.args()...)...); err == nil || !strings.Contains(err.Error(), "not the JSON expected") {
		t.Errorf("a list is not the answer: %v", err)
	}
	refused := newMachinesAPI(t, exchange{Method: "GET", Path: "/api/v2/addresses", Status: 403,
		Answer: json.RawMessage(`{"error":"Not allowed for the developer role"}`)})
	if _, _, err := runMachine(machineEnv(t), append([]string{"address", "list"}, refused.args()...)...); exitCode(err) != 1 || err.Error() != "HTTP 403: Not allowed for the developer role" {
		t.Errorf("403: %v", err)
	}
}

func TestAddressCandidates(t *testing.T) {
	rec := loadAddresses(t)
	m := newMachinesAPI(t, rec.Candidates, rec.CandidatesAccount)
	out, errOut, err := runMachine(machineEnv(t), append([]string{"address", "candidates"}, m.args()...)...)
	want := "NAME                IP            REGION  HOST  DOMAIN       IN POOL  HELD\n" +
		"pair-1.example.com  203.0.113.10  nyc3    -     example.com  no       free\n" +
		"pair-2.example.com  203.0.113.11  sfo3    -     example.com  no       outside\n" +
		"Skipped twice.example.com: twice.example.com has 2 A records\n"
	if err != nil || errOut != "" || out != want {
		t.Errorf("candidates = %q, %q, %v", out, errOut, err)
	}
	out, _, err = runMachine(machineEnv(t), append([]string{"address", "candidates", "--account", "do-test", "--json"}, m.args()...)...)
	if err != nil || out != compact(t, rec.CandidatesAccount.Answer) {
		t.Errorf("candidates --account --json = %q, %v", out, err)
	}
	if got := m.seen(); strings.Join(got, " ") != "GET /api/v2/addresses/candidates GET /api/v2/addresses/candidates?account=do-test" {
		t.Errorf("requests = %v", got)
	}
	hosts := newMachinesAPI(t, exchange{Method: "GET", Path: "/api/v2/addresses/candidates", Status: 200,
		Answer: json.RawMessage(`{"account":"do-a","candidates":[{"name":"do-1.example-ip.test","ip":"203.0.113.10","region":"nyc3","domain":"example-ip.test","inPool":false,"held":"free"},{"name":"sample2.example-ip.test","ip":"198.51.100.173","region":"local-vmh4","domain":"example-ip.test","inPool":true,"held":"mason","host":{"fingerprint":"fp-vmh4","name":"vmh4"}}],"skipped":[]}`)})
	out, _, err = runMachine(machineEnv(t), append([]string{"address", "candidates"}, hosts.args()...)...)
	want = "NAME                     IP              REGION      HOST  DOMAIN           IN POOL  HELD\n" +
		"do-1.example-ip.test     203.0.113.10    nyc3        -     example-ip.test  no       free\n" +
		"sample2.example-ip.test  198.51.100.173  local-vmh4  vmh4  example-ip.test  yes      mason\n"
	if err != nil || out != want {
		t.Errorf("host candidates = %q, %v", out, err)
	}
	none := newMachinesAPI(t, exchange{Method: "GET", Path: "/api/v2/addresses/candidates", Status: 200,
		Answer: json.RawMessage(`{"account":"do-test","candidates":[],"skipped":[]}`)})
	if out, _, err := runMachine(machineEnv(t), append([]string{"address", "candidates"}, none.args()...)...); err != nil || out != "No candidates in do-test\n" {
		t.Errorf("none = %q, %v", out, err)
	}
	bad := newMachinesAPI(t, exchange{Method: "GET", Path: "/api/v2/addresses/candidates", Status: 200, Answer: json.RawMessage(`[]`)})
	if _, _, err := runMachine(machineEnv(t), append([]string{"address", "candidates"}, bad.args()...)...); err == nil || !strings.Contains(err.Error(), "not the JSON expected") {
		t.Errorf("a list is not the answer: %v", err)
	}
	refused := newMachinesAPI(t, exchange{Method: "GET", Path: "/api/v2/addresses/candidates", Status: 400,
		Answer: json.RawMessage(`{"error":"Name the account: do-a, do-b"}`)})
	if _, _, err := runMachine(machineEnv(t), append([]string{"address", "candidates"}, refused.args()...)...); exitCode(err) != 1 || err.Error() != "HTTP 400: Name the account: do-a, do-b" {
		t.Errorf("400: %v", err)
	}
}

func TestAddressImport(t *testing.T) {
	rec := loadAddresses(t)
	m := newMachinesAPI(t, rec.Import, rec.ImportAgain)
	out, errOut, err := runMachine(machineEnv(t), append([]string{"address", "import", "pair-1.example.com"}, m.args()...)...)
	if err != nil || errOut != "" || out != "Added pair-1.example.com (203.0.113.10, nyc3)\n" {
		t.Errorf("import = %q, %q, %v", out, errOut, err)
	}
	_, _, err = runMachine(machineEnv(t), append([]string{"address", "import", "pair-1.example.com"}, m.args()...)...)
	if exitCode(err) != 1 || err.Error() != "HTTP 409: pair-1.example.com is already in the pool" {
		t.Errorf("again: %v", err)
	}
	if got := m.bodies; len(got) != 2 || !jsonEqual(t, []byte(got[0]), rec.Import.Body) {
		t.Errorf("bodies = %v", got)
	}
	both := newMachinesAPI(t, rec.ImportBoth)
	out, _, err = runMachine(machineEnv(t), append([]string{"address", "import", "pair-1.example.com", "--account", "do-test", "pair-2.example.com"}, both.args()...)...)
	if err != nil || out != "Added pair-1.example.com (203.0.113.10, nyc3)\nAdded pair-2.example.com (203.0.113.11, sfo3)\n" {
		t.Errorf("import both = %q, %v", out, err)
	}
	if got := both.bodies; len(got) != 1 || !jsonEqual(t, []byte(got[0]), rec.ImportBoth.Body) {
		t.Errorf("bodies = %v", got)
	}
	out, _, err = runMachine(machineEnv(t), append([]string{"address", "import", "pair-1.example.com", "pair-2.example.com", "--account", "do-test", "--json"}, both.args()...)...)
	if err != nil || out != compact(t, rec.ImportBoth.Answer) {
		t.Errorf("import --json = %q, %v", out, err)
	}
	bad := newMachinesAPI(t, exchange{Method: "POST", Path: "/api/v2/addresses", Status: 201, Answer: json.RawMessage(`[]`)})
	if _, _, err := runMachine(machineEnv(t), append([]string{"address", "import", "x"}, bad.args()...)...); err == nil || !strings.Contains(err.Error(), "not the JSON expected") {
		t.Errorf("a list is not the answer: %v", err)
	}
}

func TestAddressRemove(t *testing.T) {
	rec := loadAddresses(t)
	m := newMachinesAPI(t, rec.Remove, rec.RemoveUnknown)
	out, errOut, err := runMachine(machineEnv(t), append([]string{"address", "remove", "pair-1.example.com"}, m.args()...)...)
	if err != nil || errOut != "" || out != "Removed pair-1.example.com\n" {
		t.Errorf("remove = %q, %q, %v", out, errOut, err)
	}
	_, _, err = runMachine(machineEnv(t), append([]string{"address", "remove", "pair-1.example.com"}, m.args()...)...)
	if exitCode(err) != 1 || err.Error() != "HTTP 404: No address pair pair-1.example.com" {
		t.Errorf("unknown: %v", err)
	}
	if got := m.seen(); strings.Join(got, " ") != "DELETE /api/v2/addresses/pair-1.example.com DELETE /api/v2/addresses/pair-1.example.com" {
		t.Errorf("requests = %v", got)
	}
}

func TestAddressUsage(t *testing.T) {
	m := newMachinesAPI(t)
	for _, argv := range [][]string{
		{"address"},
		{"address", "nope"},
		{"address", "list", "x"},
		{"address", "list", "--all"},
		{"address", "candidates", "x"},
		{"address", "candidates", "--account"},
		{"address", "import"},
		{"address", "import", "--bogus"},
		{"address", "label"},
		{"address", "label", "--bogus", "a"},
		{"address", "list", "--label"},
		{"address", "remove"},
		{"address", "remove", "a", "b"},
		{"address", "remove", "--json", "a"},
		{"address", "spend", "x"},
		{"address", "spend", "--month"},
	} {
		if _, _, err := runMachine(machineEnv(t), append(argv, m.args()...)...); exitCode(err) != 2 {
			t.Errorf("%v: %v", argv, err)
		}
	}
	for _, argv := range [][]string{
		{"address", "candidates", "--account", "a", "--account", "b"},
		{"address", "import", "x", "--account", "a", "--account", "b"},
		{"address", "spend", "--month", "2026-10", "--month", "2026-11"},
		{"address", "list", "--label", "a", "--label", "b"},
	} {
		if _, _, err := runMachine(machineEnv(t), append(argv, m.args()...)...); exitCode(err) != 2 || !strings.Contains(err.Error(), "may be given once") {
			t.Errorf("%v: %v", argv, err)
		}
	}
	if len(m.seen()) != 0 {
		t.Errorf("a usage error asked the master: %v", m.seen())
	}
	// A control socket is refused, for each subcommand.
	for _, argv := range [][]string{
		{"address", "list"},
		{"address", "candidates"},
		{"address", "import", "x"},
		{"address", "remove", "x"},
		{"address", "label", "x", "a"},
		{"address", "spend"},
	} {
		_, _, err := runMachine([]string{"HOME=" + t.TempDir()}, append(argv, "--data", t.TempDir())...)
		if exitCode(err) != 2 || !strings.Contains(err.Error(), "mason address needs an HTTPS target") {
			t.Errorf("%v --data: %v", argv, err)
		}
	}
	// An unknown target is refused before anything is asked.
	if _, _, err := runMachine([]string{"HOME=" + t.TempDir()}, "address", "list", "--target", "nope"); err == nil {
		t.Error("an unknown target is not refused")
	}
}

func TestAddressHelp(t *testing.T) {
	out, _, err := runMachine([]string{"HOME=" + t.TempDir()}, "address", "--help")
	for _, sub := range []string{"list [--available] [--label <label>]", "candidates [--account <id>]", "import <name>...", "label <name> [<label>...]", "remove <name>", "spend [--month YYYY-MM]"} {
		if err != nil || !strings.Contains(out, "mason address "+sub) {
			t.Errorf("help lacks %q: %q, %v", sub, out, err)
		}
	}
	if !strings.Contains(out, "An address pair is a DNS name with a DigitalOcean reserved IP or a Proxmox\n   host's public address") {
		t.Errorf("help does not say what a pair is: %q", out)
	}
}

func TestAddressSpend(t *testing.T) {
	rec := loadAddresses(t)
	thisMonth := rec.SpendMonth
	thisMonth.Path = "/api/v2/addresses/spend"
	m := newMachinesAPI(t, rec.SpendMonth, thisMonth, rec.SpendBadMonth)
	out, errOut, err := runMachine(machineEnv(t), append([]string{"address", "spend", "--month", "2026-10"}, m.args()...)...)
	want := "NAME                IP            ACCOUNT  UNASSIGNED  ASSIGNED  OUTSIDE  GONE   DOLLARS\n" +
		"pair-1.example.com  203.0.113.10  do-test  504.00h     240.00h   0.00h    0.00h  $3.7500\n" +
		"pair-2.example.com  203.0.113.11  do-test  384.00h     0.00h     24.00h   0.00h  $2.8571\n" +
		"Total for 2026-10: $6.6071 (not counted against the cloud budget)\n"
	if err != nil || errOut != "" || out != want {
		t.Errorf("spend = %q, %q, %v", out, errOut, err)
	}
	if out, _, err := runMachine(machineEnv(t), append([]string{"address", "spend"}, m.args()...)...); err != nil || out != want {
		t.Errorf("spend this month = %q, %v", out, err)
	}
	out, _, err = runMachine(machineEnv(t), append([]string{"address", "spend", "--month", "2026-10", "--json"}, m.args()...)...)
	if err != nil || out != compact(t, rec.SpendMonth.Answer) {
		t.Errorf("spend --json = %q, %v", out, err)
	}
	_, _, err = runMachine(machineEnv(t), append([]string{"address", "spend", "--month", "2026-13"}, m.args()...)...)
	if exitCode(err) != 1 || err.Error() != "HTTP 400: month is YYYY-MM" {
		t.Errorf("a bad month: %v", err)
	}
	if got := m.seen(); strings.Join(got, " ") != "GET /api/v2/addresses/spend?month=2026-10 GET /api/v2/addresses/spend GET /api/v2/addresses/spend?month=2026-10 GET /api/v2/addresses/spend?month=2026-13" {
		t.Errorf("requests = %v", got)
	}
	empty := newMachinesAPI(t, exchange{Method: "GET", Path: "/api/v2/addresses/spend", Status: 200,
		Answer: json.RawMessage(`{"month":"2026-12","pairs":[],"total":0}`)})
	if out, _, err := runMachine(machineEnv(t), append([]string{"address", "spend"}, empty.args()...)...); err != nil || out != "No DigitalOcean address pairs in 2026-12\n" {
		t.Errorf("empty = %q, %v", out, err)
	}
	bad := newMachinesAPI(t, exchange{Method: "GET", Path: "/api/v2/addresses/spend", Status: 200, Answer: json.RawMessage(`[]`)})
	if _, _, err := runMachine(machineEnv(t), append([]string{"address", "spend"}, bad.args()...)...); err == nil || !strings.Contains(err.Error(), "not the JSON expected") {
		t.Errorf("a list is not the answer: %v", err)
	}
}

func TestAddressLabel(t *testing.T) {
	rec := loadAddresses(t)
	m := newMachinesAPI(t, rec.Labels, rec.LabelsCleared, rec.Labels)
	out, errOut, err := runMachine(machineEnv(t), append([]string{"address", "label", "pair-1.example.com", "slice-a", "ci"}, m.args()...)...)
	if err != nil || errOut != "" || out != "pair-1.example.com is labelled slice-a, ci\n" {
		t.Errorf("label = %q, %q, %v", out, errOut, err)
	}
	out, _, err = runMachine(machineEnv(t), append([]string{"address", "label", "pair-1.example.com"}, m.args()...)...)
	if err != nil || out != "pair-1.example.com has no labels\n" {
		t.Errorf("clear = %q, %v", out, err)
	}
	out, _, err = runMachine(machineEnv(t), append([]string{"address", "label", "pair-1.example.com", "slice-a", "ci", "--json"}, m.args()...)...)
	if err != nil || out != compact(t, rec.Labels.Answer) {
		t.Errorf("label --json = %q, %v", out, err)
	}
	if got := m.bodies; len(got) != 3 || !jsonEqual(t, []byte(got[0]), rec.Labels.Body) || !jsonEqual(t, []byte(got[1]), rec.LabelsCleared.Body) {
		t.Errorf("bodies = %v", got)
	}
	if got := m.seen(); strings.Join(got, " ") != "PUT /api/v2/addresses/pair-1.example.com/labels PUT /api/v2/addresses/pair-1.example.com/labels PUT /api/v2/addresses/pair-1.example.com/labels" {
		t.Errorf("requests = %v", got)
	}
	refused := newMachinesAPI(t, exchange{Method: "PUT", Path: "/api/v2/addresses/nope.example.com/labels", Status: 404,
		Answer: json.RawMessage(`{"error":"No address pair nope.example.com"}`)})
	if _, _, err := runMachine(machineEnv(t), append([]string{"address", "label", "nope.example.com", "a"}, refused.args()...)...); exitCode(err) != 1 || err.Error() != "HTTP 404: No address pair nope.example.com" {
		t.Errorf("404: %v", err)
	}
	bad := newMachinesAPI(t, exchange{Method: "PUT", Path: "/api/v2/addresses/x/labels", Status: 200, Answer: json.RawMessage(`[]`)})
	if _, _, err := runMachine(machineEnv(t), append([]string{"address", "label", "x", "a"}, bad.args()...)...); err == nil || !strings.Contains(err.Error(), "not the JSON expected") {
		t.Errorf("a list is not the answer: %v", err)
	}

	// list --label sends the label and shows the LABELS column.
	listed := newMachinesAPI(t, rec.ListLabel,
		exchange{Method: "GET", Path: "/api/v2/addresses?available=1&label=slice-a", Status: 200, Answer: json.RawMessage(`{"pairs":[]}`)})
	out, _, err = runMachine(machineEnv(t), append([]string{"address", "list", "--label", "slice-a"}, listed.args()...)...)
	want := "NAME                IP            ACCOUNT  REGION  HOST  STATE  MACHINE  LABELS      REASON\n" +
		"pair-1.example.com  203.0.113.10  do-test  nyc3    -     free   -        slice-a,ci  -\n"
	if err != nil || out != want {
		t.Errorf("list --label = %q, %v", out, err)
	}
	out, _, err = runMachine(machineEnv(t), append([]string{"address", "list", "--available", "--label", "slice-a"}, listed.args()...)...)
	if err != nil || out != "No free address pairs labelled slice-a\n" {
		t.Errorf("list --available --label = %q, %v", out, err)
	}
	if got := listed.seen(); strings.Join(got, " ") != "GET /api/v2/addresses?label=slice-a GET /api/v2/addresses?available=1&label=slice-a" {
		t.Errorf("requests = %v", got)
	}
}
