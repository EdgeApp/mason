package cmds

import (
	"encoding/json"
	"errors"
	"math"
	"path/filepath"
	"strings"
	"testing"

	"github.com/devicelab-dev/maestro-runner/pkg/mason/client"
)

// TestAdminUsage: each cloud, nodes, people, groups and settings command
// line that names no request is a usage error, exit 2, sending nothing.
func TestAdminUsage(t *testing.T) {
	ctl := newFakeControl(t, `{"ok":true,"result":null}`)
	env := []string{"HOME=" + t.TempDir()}
	inDir(t, map[string]string{"v.json": `{}`, "null.json": `null`}, func(string) {
		for _, argv := range [][]string{
			{"cloud"}, {"cloud", "frob"}, {"cloud", "accounts"}, {"cloud", "accounts", "frob"}, {"cloud", "accounts", "list", "x"},
			{"cloud", "accounts", "add", "--provider", "nomac", "--name", "n"}, {"cloud", "accounts", "add", "--name", "n", "--key-stdin"},
			{"cloud", "accounts", "add", "--provider", "p", "--key-stdin"}, {"cloud", "accounts", "add", "--provider", "a", "--provider", "b", "--name", "n", "--key-stdin"},
			{"cloud", "accounts", "check"}, {"cloud", "accounts", "remove"}, {"cloud", "accounts", "list", "--bogus"},
			{"cloud", "hosts"}, {"cloud", "hosts", "add"}, {"cloud", "nodes", "add", "x", "--file", "v.json"}, {"cloud", "hosts", "reconcile"},
			{"cloud", "nodes", "remove"}, {"cloud", "hosts", "list", "x"}, {"cloud", "hosts", "add", "--file", "a", "--file", "b"},
			{"nodes"}, {"nodes", "frob"}, {"nodes", "add", "--address", "a"}, {"nodes", "add", "--key", "k"}, {"nodes", "add", "--address", "a", "--key", "k", "x"},
			{"nodes", "add", "--address", "a", "--address", "b", "--key", "k"}, {"nodes", "set"}, {"nodes", "set", "a", "b"},
			{"nodes", "set", "a", "--slots", "1", "--slots", "2"}, {"nodes", "remove"}, {"nodes", "list", "--bogus"},
			{"people"}, {"people", "frob"}, {"people", "add"}, {"people", "add", "--file", "null.json"}, {"people", "set", "1"},
			{"people", "set", "--file", "v.json"}, {"people", "remove"}, {"people", "list", "x"}, {"groups", "add", "x", "--file", "v.json"},
			{"people", "list", "--file", "a", "--file", "b"},
			{"settings"}, {"settings", "get"}, {"settings", "get", "host", "x"}, {"settings", "set", "host"}, {"settings", "frob", "host"},
			{"settings", "set", "host", "--file", "a", "--file", "b"}, {"settings", "get", "host", "--bogus"},
		} {
			_, err := runCmd(env, append(argv, "--data", ctl.dir)...)
			if exitCode(err) != 2 {
				t.Errorf("%v: %v, want a usage error", argv, err)
			}
		}
	})
	if n := len(ctl.requests()); n != 0 {
		t.Errorf("%d control requests", n)
	}
	for _, name := range []string{"cloud", "nodes", "people", "groups", "settings"} {
		if out, err := runCmd(env, name, "--help"); err != nil || !strings.Contains(out, "mason "+name+" ") {
			t.Errorf("%s --help = %q, %v", name, out, err)
		}
	}
}

// TestCloudAccountsAddKey: the key is read from stdin, trimmed, sent, and
// never printed; --id goes only when given.
func TestCloudAccountsAddKey(t *testing.T) {
	const key = "dop_v1_0123456789abcdef0123456789abcdef0123456789abcdef0123456789ab"
	ctl := newFakeControl(t, `{"ok":true,"result":{"id":"golden","provider":"digitalocean","name":"Golden"}}`)
	env := []string{"HOME=" + t.TempDir(), "MASON_API_KEY=test-key"}
	out, err := runCmdIn(env, "  "+key+"\n\n", "cloud", "accounts", "add", "--provider", "digitalocean", "--name", "Golden", "--key-stdin", "--data", ctl.dir)
	if err != nil || out != "Added cloud account golden\n" || strings.Contains(out, key) {
		t.Errorf("add = %q, %v", out, err)
	}
	want := `{"command":"cloud.accounts.add","args":{"provider":"digitalocean","name":"Golden","key":"` + key + `"}}`
	if reqs := ctl.requests(); len(reqs) != 1 || !jsonEqual(t, []byte(reqs[0]), []byte(want)) {
		t.Errorf("requests %q", reqs)
	}
	api := newFakeAPI(t, []exchange{{Method: "POST", Path: "/api/v2/cloud/accounts", Body: json.RawMessage(`{"provider":"nomac","name":"N","key":"nmk_x","id":""}`),
		Status: 201, Answer: json.RawMessage(`{"id":"n"}`)}})
	if out, err := runCmdIn(env, "nmk_x", "cloud", "accounts", "add", "--key-stdin", "--provider", "nomac", "--name", "N", "--id", "", "--url", api.URL, "--pin", api.pin); err != nil || out != "Added cloud account n\n" {
		t.Errorf("add over https = %q, %v", out, err)
	}
	if k, err := readKey(nil); k != "" || err != nil {
		t.Errorf("readKey(nil) = %q, %v", k, err)
	}
	if _, err := readKey(failingReader{}); err == nil || !strings.Contains(err.Error(), "reading the key") {
		t.Errorf("readKey(failing) = %v", err)
	}
}

// TestNoMacLimit: the limit the master last read stands for the check's, and
// shows with no check and beside a failed one.
func TestNoMacLimit(t *testing.T) {
	ctl := newFakeControl(t, `{"ok":true,"result":[
		{"id":"d","provider":"nomac","name":"D","check":{"state":"ok","nomac":{"credit":5,"concurrency":0}}},
		{"id":"a","provider":"nomac","name":"A","mostMacs":10,"check":{"state":"ok","nomac":{"credit":5,"concurrency":2}}},
		{"id":"b","provider":"nomac","name":"B","mostMacs":4},
		{"id":"c","provider":"nomac","name":"C","mostMacs":3,"check":{"state":"timeout","message":"late"}}]}`)
	out, err := runCmd([]string{"HOME=" + t.TempDir()}, "cloud", "accounts", "list", "--data", ctl.dir)
	want := "d  nomac  D  ok: $5.00 credit\na  nomac  A  ok: $5.00 credit, 10 at a time\nb  nomac  B  not checked, 4 at a time\nc  nomac  C  timeout: late, 3 at a time\n"
	if err != nil || out != want {
		t.Errorf("list = %q, %v", out, err)
	}
}

type failingReader struct{}

func (failingReader) Read([]byte) (int, error) { return 0, errors.New("broken pipe") }

// TestNodesSet: the fields lib/cli.js sends, and the HTTPS lookup of a node
// by name or fingerprint.
func TestNodesSet(t *testing.T) {
	env := []string{"HOME=" + t.TempDir(), "MASON_API_KEY=test-key"}
	answer := `{"name":"w","type":"mac","labels":["a"],"slots":3}`
	ctl := newFakeControl(t, `{"ok":true,"result":`+answer+`}`)
	out, err := runCmd(env, "nodes", "set", "w", "--name", "w", "--type", "mac", "--label", "a", "--slots", "x", "--workspace-root", "/a", "--workspace-root", "/b", "--data", ctl.dir)
	if err != nil || out != "w: type mac, labels a, 3 slot(s)\n" {
		t.Errorf("set = %q, %v", out, err)
	}
	want := `{"command":"nodes.set","args":{"node":"w","value":{"name":"w","type":"mac","labels":["a"],"slots":null,"workspaceRoots":["/a","/b"]}}}`
	if reqs := ctl.requests(); len(reqs) != 1 || !jsonEqual(t, []byte(reqs[0]), []byte(want)) {
		t.Errorf("requests %q", reqs)
	}
	list := json.RawMessage(`[{"fingerprint":"f1","name":"one"},{"fingerprint":"f2","name":"two"}]`)
	t.Run("by name", func(t *testing.T) {
		api := newFakeAPI(t, []exchange{
			{Method: "GET", Path: "/api/v2/nodes", Status: 200, Answer: list},
			{Method: "PUT", Path: "/api/v2/nodes/f2", Body: json.RawMessage(`{"slots":4}`), Status: 200, Answer: json.RawMessage(`{"name":"two","type":"","labels":[],"slots":4}`)},
		})
		out, err := runCmd(env, "nodes", "set", "two", "--slots", "4", "--url", api.URL, "--pin", api.pin)
		if err != nil || out != "two: type (none), labels (none), 4 slot(s)\n" {
			t.Errorf("set = %q, %v", out, err)
		}
	})
	t.Run("no slots", func(t *testing.T) {
		api := newFakeAPI(t, []exchange{
			{Method: "GET", Path: "/api/v2/nodes", Status: 200, Answer: list},
			{Method: "PUT", Path: "/api/v2/nodes/f1", Body: json.RawMessage(`{"slots":0}`), Status: 200, Answer: json.RawMessage(`{"name":"one","type":"","labels":[],"slots":0}`)},
		})
		out, err := runCmd(env, "nodes", "set", "one", "--slots", "0", "--url", api.URL, "--pin", api.pin)
		if err != nil || out != "one: type (none), labels (none), disabled\n" {
			t.Errorf("set = %q, %v", out, err)
		}
	})
	t.Run("no such node", func(t *testing.T) {
		api := newFakeAPI(t, []exchange{{Method: "GET", Path: "/api/v2/nodes", Status: 200, Answer: list}})
		if _, err := runCmd(env, "nodes", "set", "three", "--name", "x", "--url", api.URL, "--pin", api.pin); err == nil || err.Error() != "No such node" {
			t.Errorf("set = %v", err)
		}
	})
	t.Run("the list fails", func(t *testing.T) {
		api := newFakeAPI(t, []exchange{{Method: "GET", Path: "/api/v2/nodes", Status: 403, Answer: json.RawMessage(`{"error":"no"}`)}})
		if _, err := runCmd(env, "nodes", "set", "one", "--url", api.URL, "--pin", api.pin); err == nil || err.Error() != "HTTP 403: no" {
			t.Errorf("set = %v", err)
		}
	})
	notObject := newFakeControl(t, `{"ok":true,"result":[]}`)
	if _, err := runCmd(env, "nodes", "set", "w", "--data", notObject.dir); err == nil || !strings.Contains(err.Error(), "not an object") {
		t.Errorf("set of a list: %v", err)
	}
}

// TestAdminErrors: refusals, answers of the wrong shape, and each
// transport's failures, for every command.
func TestAdminErrors(t *testing.T) {
	env := []string{"HOME=" + t.TempDir(), "MASON_API_KEY=test-key"}
	notList := newFakeControl(t, `{"ok":true,"result":{}}`)
	for _, argv := range [][]string{{"nodes", "list"}, {"cloud", "accounts", "list"}, {"cloud", "hosts", "list"}, {"cloud", "nodes", "list"}} {
		if _, err := runCmd(env, append(argv, "--data", notList.dir)...); err == nil || !strings.Contains(err.Error(), "is not a list") {
			t.Errorf("%v: %v", argv, err)
		}
	}
	notObject := newFakeControl(t, `{"ok":true,"result":[1]}`)
	if _, err := runCmd(env, "cloud", "hosts", "reconcile", "h", "--data", notObject.dir); err == nil || !strings.Contains(err.Error(), "not an object") {
		t.Errorf("reconcile: %v", err)
	}
	badCheck := newFakeControl(t, `{"ok":true,"result":[{"id":"a","check":[1]}]}`)
	if _, err := runCmd(env, "cloud", "accounts", "list", "--data", badCheck.dir); err == nil || !strings.Contains(err.Error(), "check is not an object") {
		t.Errorf("bad check: %v", err)
	}
	noCredit := newFakeControl(t, `{"ok":true,"result":{"id":"a","check":{"state":"ok"}}}`)
	if _, err := runCmd(env, "cloud", "accounts", "check", "a", "--data", noCredit.dir); err == nil || !strings.Contains(err.Error(), "no credit") {
		t.Errorf("no credit: %v", err)
	}
	refusing := newFakeControl(t, `{"ok":false,"error":"No cloud account named a"}`)
	if _, err := runCmd(env, "cloud", "accounts", "remove", "a", "--data", refusing.dir); err == nil || err.Error() != "No cloud account named a" || exitCode(err) != 1 {
		t.Errorf("refusal: %v", err)
	}
	inDir(t, map[string]string{"bad.json": `{`}, func(string) {
		for _, argv := range [][]string{{"people", "add", "--file", "bad.json"}, {"settings", "set", "a", "--file", "bad.json"},
			{"cloud", "hosts", "add", "--file", "bad.json"}, {"groups", "list", "--file", "missing.json"}} {
			if _, err := runCmd(env, append(argv, "--data", notList.dir)...); err == nil {
				t.Errorf("%v: no error", argv)
			}
		}
	})
	gone := filepath.Join(t.TempDir(), "gone")
	inDir(t, map[string]string{"v.json": `{"name":"x"}`}, func(string) {
		for _, argv := range [][]string{{"nodes", "list"}, {"nodes", "add", "--address", "a", "--key", "k"}, {"nodes", "set", "n"}, {"nodes", "remove", "f"},
			{"cloud", "accounts", "list"}, {"cloud", "accounts", "check", "a"}, {"cloud", "accounts", "remove", "a"},
			{"cloud", "accounts", "add", "--provider", "p", "--name", "n", "--key-stdin"},
			{"cloud", "hosts", "list"}, {"cloud", "hosts", "add", "--file", "v.json"}, {"cloud", "nodes", "reconcile", "n"}, {"cloud", "hosts", "remove", "n"},
			{"people", "list"}, {"people", "add", "--file", "v.json"}, {"groups", "set", "1", "--file", "v.json"}, {"groups", "remove", "1"},
			{"settings", "get", "host"}, {"settings", "set", "host", "--file", "v.json"}} {
			var nr *client.NotRunning
			if _, err := runCmd(env, append(argv, "--data", gone)...); !errorsAs(err, &nr) {
				t.Errorf("%v not running: %v", argv, err)
			}
			if _, err := runCmd(env, append(argv, "--target", "x", "--target", "y")...); exitCode(err) != 2 {
				t.Errorf("%v twice: %v", argv, err)
			}
			if _, err := runCmd(env, append(argv, "--url", "ftp://x")...); err == nil {
				t.Errorf("%v ftp: no error", argv)
			}
		}
	})
}

func TestJavaScriptValues(t *testing.T) {
	for in, want := range map[string]string{
		"": "0", " 12 ": "12", "1.50": "1.5", "-0": "0", ".5": "0.5", "5.": "5", "1e3": "1000", "1e21": "1e+21", "1.5e-7": "1.5e-7",
		"0.000001": "0.000001", "1e-7": "1e-7", "123456789012345678901": "123456789012345680000", "0x1F": "31", "0o17": "15", "0B11": "3",
		"0xZZ": "null", "-0x1": "null", "abc": "null", "Infinity": "null", "1e400": "null", "1_000": "null", "0x": "null",
	} {
		if got := string(jsNumber(in)); got != want {
			t.Errorf("jsNumber(%q) = %s, want %s", in, got, want)
		}
	}
	for x, want := range map[float64]string{
		12.345: "12.35", 0.125: "0.13", 1.005: "1.00", 0: "0.00", -1.5: "-1.50", -0.001: "-0.00", 0.5: "0.50", 1e21: "1e+21", 123: "123.00",
	} {
		if got := toFixed(x, 2); got != want {
			t.Errorf("toFixed(%v, 2) = %s, want %s", x, got, want)
		}
	}
	if toFixed(2.5, 0) != "3" || toFixed(math.NaN(), 2) != "NaN" || toFixed(0.001, 5) != "0.00100" {
		t.Error("toFixed")
	}
	for in, want := range map[string]string{
		`null`: "null", `true`: "true", `[1,null,"a",[2,3]]`: "1,,a,2,3", `{"a":1}`: "[object Object]", `"s"`: "s", `{`: "{",
	} {
		if got := text(json.RawMessage(in)); got != want {
			t.Errorf("text(%s) = %q, want %q", in, got, want)
		}
	}
	if textOr(nil, "-") != "-" || textOr(json.RawMessage("null"), "-") != "-" || textOr(json.RawMessage(`"a"`), "-") != "a" {
		t.Error("textOr")
	}
	if !isString(json.RawMessage(`"ok"`), "ok") || isString(json.RawMessage(`null`), "") || isString(nil, "") || isString(json.RawMessage(`1`), "1") {
		t.Error("isString")
	}
}
