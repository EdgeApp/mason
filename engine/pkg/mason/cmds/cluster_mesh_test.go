package cmds

import (
	"encoding/json"
	"strings"
	"testing"
)

// TestFormatMeshStates prints a mesh with no CA yet, no members and a
// pending reason, and an address when a member has one.
func TestFormatMeshStates(t *testing.T) {
	var pending meshStatus
	if err := json.Unmarshal([]byte(`{"state":"pending","reason":"Not saved: the backup could not be pushed (remote refused)","members":[],"revoked":[]}`), &pending); err != nil {
		t.Fatal(err)
	}
	want := "CA  none yet\nState  pending: Not saved: the backup could not be pushed (remote refused)\nNo members.\nRevoked: none"
	if got := formatMesh(pending); got != want {
		t.Errorf("pending:\n%s\nwant\n%s", got, want)
	}
	var addressed meshStatus
	if err := json.Unmarshal([]byte(`{"state":"ready","ca":{"fingerprint":"sha256:00","createdAt":"soon","masterName":"m","backedUp":true},"members":[{"name":"m","role":"master","addr":"https://192.0.2.1:9330","version":"1.2.2","connected":true}],"revoked":[]}`), &addressed); err != nil {
		t.Fatal(err)
	}
	got := formatMesh(addressed)
	if !strings.Contains(got, "made soon") || !strings.Contains(got, "m     master  https://192.0.2.1:9330  1.2.2    -                  yes") {
		t.Errorf("addressed:\n%s", got)
	}
}

// TestClusterMeshUsage refuses a stray word and an answer that is not a
// mesh status.
func TestClusterMeshUsage(t *testing.T) {
	out, err := runCmd(nil, "cluster", "mesh", "extra", "--data", t.TempDir())
	if exitCode(err) != 2 || !strings.Contains(err.Error(), "mason cluster check [--json] [--data <dir>] | mesh [--json]") {
		t.Errorf("stray word: %q, %v", out, err)
	}
	if _, err := runCmd(nil, "cluster", "mesh", "--bogus"); exitCode(err) != 2 {
		t.Errorf("unknown flag: %v", err)
	}
	ctl := newFakeControl(t, `{"ok":true,"result":[1,2]}`)
	if _, err := runCmd(nil, "cluster", "mesh", "--data", ctl.dir); err == nil || !strings.Contains(err.Error(), "not a mesh status") {
		t.Errorf("a list: %v", err)
	}
	ctl = newFakeControl(t, `{"ok":false,"error":"refused"}`)
	if _, err := runCmd(nil, "cluster", "mesh", "--data", ctl.dir); err == nil {
		t.Error("an error answer: no error")
	}
	if _, err := runCmd(nil, "cluster", "mesh", "--target", "nowhere"); err == nil {
		t.Error("an unknown target: no error")
	}
}
