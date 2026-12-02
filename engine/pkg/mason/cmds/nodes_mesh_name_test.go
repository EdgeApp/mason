package cmds

import (
	"encoding/json"
	"io"
	"os"
	"strings"
	"testing"
)

// TestNodesMeshNameOnATerminal shows the preview, asks, and renames on a
// y; anything else renames nothing.
func TestNodesMeshNameOnATerminal(t *testing.T) {
	old := isTerminal
	t.Cleanup(func() { isTerminal = old })
	isTerminal = func(io.Reader) bool { return true }
	preview := `{"fingerprint":"mldsa65:b","from":"bravo","to":"bravo-two","devices":[],"devicesListed":false,"leases":0}`
	ctl := newScriptedControl(t, map[string][]string{
		"nodes.meshName": {`{"ok":true,"result":` + preview + `}`, `{"ok":true,"result":{"fingerprint":"mldsa65:b","from":"bravo","to":"bravo-two","devices":[],"devicesListed":false,"leases":0,"renamed":true}}`},
	})
	term := &fakeTerminal{typed: strings.NewReader("y\n")}
	useTerminal(t, term)
	out, err := runCmd(nil, "nodes", "mesh-name", "bravo", "bravo-two", "--data", ctl.dir)
	want := "bravo → bravo-two\n  The devices of bravo could not be listed: it is not linked, or the master's engine is not running.\nLive leases on them: 0 (their holders must use the new ids)\nRenamed bravo to bravo-two\n"
	if err != nil || out != want {
		t.Fatalf("rename = %q, %v", out, err)
	}
	if shown := term.shown.String(); shown != "Rename? [y/N] " {
		t.Errorf("terminal showed %q", shown)
	}
	reqs := ctl.requests()
	if len(reqs) != 2 || !jsonEqual(t, []byte(reqs[0]), []byte(`{"command":"nodes.meshName","args":{"node":"bravo","meshName":"bravo-two","confirm":false}}`)) ||
		!jsonEqual(t, []byte(reqs[1]), []byte(`{"command":"nodes.meshName","args":{"node":"bravo","meshName":"bravo-two","confirm":true}}`)) {
		t.Errorf("requests %q", reqs)
	}

	// No: nothing renamed, exit 1.
	ctl = newScriptedControl(t, map[string][]string{"nodes.meshName": {`{"ok":true,"result":` + preview + `}`}})
	useTerminal(t, &fakeTerminal{typed: strings.NewReader("n\n")})
	if _, err := runCmd(nil, "nodes", "mesh-name", "bravo", "bravo-two", "--data", ctl.dir); exitCode(err) != 1 || err.Error() != "Not renamed" {
		t.Errorf("no: %v", err)
	}
	if len(ctl.requests()) != 1 {
		t.Errorf("no: %d requests", len(ctl.requests()))
	}
}

// TestNodesMeshNameResolves finds the member over HTTPS by its mesh name,
// its fingerprint or master, and refuses a word that names none: a
// node's name (nodes.name) is not in the mesh status, so it never matches.
func TestNodesMeshNameResolves(t *testing.T) {
	mesh := `{"state":"ready","members":[{"name":"main","role":"master","fingerprint":"mldsa65:m"},{"name":"alpha","role":"worker","fingerprint":"mldsa65:a"}],"revoked":[]}`
	answer := `{"fingerprint":"mldsa65:m","from":"main","to":"hq","devices":[],"devicesListed":true,"leases":0,"renamed":true}`
	for _, word := range []string{"master", "main", "mldsa65:m"} {
		api := newFakeAPI(t, []exchange{
			{Method: "GET", Path: "/api/v2/mesh", Status: 200, Answer: json.RawMessage(mesh)},
			{Method: "POST", Path: "/api/v2/nodes/mldsa65:m/mesh-name", Body: json.RawMessage(`{"meshName":"hq","confirm":true}`), Status: 200, Answer: json.RawMessage(answer)},
		})
		out, err := runCmd([]string{"HOME=" + t.TempDir(), "MASON_API_KEY=test-key"}, "nodes", "mesh-name", word, "hq", "--yes", "--url", api.URL, "--pin", api.pin)
		if err != nil || !strings.HasSuffix(out, "Renamed main to hq\n") {
			t.Errorf("%s: %q, %v", word, out, err)
		}
	}
	api := newFakeAPI(t, []exchange{{Method: "GET", Path: "/api/v2/mesh", Status: 200, Answer: json.RawMessage(mesh)}})
	_, err := runCmd([]string{"HOME=" + t.TempDir(), "MASON_API_KEY=test-key"}, "nodes", "mesh-name", "Lab worker", "hq", "--yes", "--url", api.URL, "--pin", api.pin)
	if exitCode(err) != 1 || err.Error() != "No member has the mesh name or fingerprint Lab worker" {
		t.Errorf("unknown word: %v", err)
	}
}

// TestNodesMeshNameUsage wants both names, and refuses a non-object answer.
func TestNodesMeshNameUsage(t *testing.T) {
	if _, err := runCmd(nil, "nodes", "mesh-name", "bravo"); exitCode(err) != 2 || !strings.Contains(err.Error(), "mesh-name <mesh name|fingerprint|master> <new name>") {
		t.Errorf("one name: %v", err)
	}
	ctl := newFakeControl(t, `{"ok":true,"result":[1]}`)
	if _, err := runCmd(nil, "nodes", "mesh-name", "bravo", "b2", "--yes", "--data", ctl.dir); err == nil || !strings.Contains(err.Error(), "not an object") {
		t.Errorf("a list: %v", err)
	}
	ctl = newFakeControl(t, `{"ok":true,"result":{"from":"bravo","to":"b2","devices":[],"devicesListed":true,"leases":0}}`)
	out, err := runCmd(nil, "nodes", "mesh-name", "bravo", "b2", "--json", "--data", ctl.dir)
	if exitCode(err) != 1 || out != `{"from":"bravo","to":"b2","devices":[],"devicesListed":true,"leases":0}`+"\n" {
		t.Errorf("--json without --yes: %q, %v", out, err)
	}
	if isTerminal(strings.NewReader("")) {
		t.Error("a reader is not a terminal")
	}
	// /dev/null is a character device but no terminal: no question, exit 1.
	null, err := os.Open(os.DevNull)
	if err != nil {
		t.Fatal(err)
	}
	defer null.Close()
	if isTerminal(null) {
		t.Error("/dev/null is not a terminal")
	}
}
