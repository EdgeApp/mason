package holder

import (
	"os"
	"path/filepath"
	"testing"
)

// fakeProc is a /proc with these files.
func fakeProc(t *testing.T, files map[string]string) {
	t.Helper()
	old, dir := proc, t.TempDir()
	t.Cleanup(func() { proc = old })
	proc = dir
	for name, body := range files {
		path := filepath.Join(dir, name)
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
	}
}

// ticks 4242 is the 22nd field; the wall clock is in none of them.
const statTail = " S 41 1 1 0 -1 4194560 1 2 3 4 5 6 7 8 20 0 1 0 4242 1 2 3\n"

func TestLook_Stat(t *testing.T) {
	fakeProc(t, map[string]string{
		"self/stat": "9 (x)" + statTail,
		"42/stat":   "42 (a (b) c)" + statTail,
		"43/stat":   "43 (gone) Z 1 1 1 0 -1 4194560 1 2 3 4 5 6 7 8 20 0 1 0 77 1\n",
		"44/stat":   "44 no name",
		"45/stat":   "45 (short) S 1",
		"46/stat":   "46 (parent) S x 1 1 0 -1 4194560 1 2 3 4 5 6 7 8 20 0 1 0 77 1\n",
	})
	if p, err := Look(42); err != nil || p == nil || *p != (Process{Parent: 41, Started: "4242", Name: "a (b) c"}) {
		t.Errorf("%+v %v", p, err)
	}
	if p, err := Look(43); err != nil || p == nil || !p.Exited {
		t.Errorf("a zombie: %+v %v", p, err)
	}
	for _, pid := range []int{44, 45, 46} {
		if p, err := Look(pid); err == nil || p != nil {
			t.Errorf("%d: %+v %v", pid, p, err)
		}
	}
	if p, err := Look(47); err != nil || p != nil {
		t.Errorf("no process: %+v %v", p, err)
	}
	if err := os.MkdirAll(filepath.Join(proc, "48", "stat"), 0o755); err != nil {
		t.Fatal(err)
	}
	if _, err := Look(48); err == nil {
		t.Error("a stat that cannot be read is taken for no process")
	}
	if !Alive(48, "1") {
		t.Error("a process that cannot be looked at is taken for dead")
	}
	fakeProc(t, nil)
	if _, err := Look(42); err == nil {
		t.Error("with no /proc every process is taken for gone")
	}
}

// The kernel names an executable script's process after the script: its
// program is the interpreter's, and none for a process whose cannot be read.
func TestLook_Program(t *testing.T) {
	fakeProc(t, map[string]string{
		"42/stat": "42 (setup.sh)" + statTail,
		"43/stat": "43 (agent.py)" + statTail,
		"44/stat": "44 (sudo)" + statTail,
		"41/stat": "41 (claude)" + statTail,
	})
	for pid, exe := range map[string]string{"42": "/usr/bin/bash (deleted)", "43": "/usr/bin/python3.12", "41": "/usr/bin/node"} {
		if err := os.Symlink(exe, filepath.Join(proc, pid, "exe")); err != nil {
			t.Fatal(err)
		}
	}
	for pid, want := range map[int]string{42: "bash", 43: "python3.12", 44: ""} {
		if p, err := Look(pid); err != nil || p == nil || p.Program != want {
			t.Errorf("%d: %+v %v, want program %q", pid, p, err, want)
		}
	}
	for from, want := range map[int]int{42: 41, 43: 43, 44: 44} {
		if pid, _, _, err := Agent(Look, from); err != nil || pid != want {
			t.Errorf("the agent from %d is %d (%v), want %d", from, pid, err, want)
		}
	}
}

// A script is told from a shell by any name by what its interpreter was
// started with.
func TestLook_Script(t *testing.T) {
	for _, tc := range []struct {
		name, exe, cmdline string
		script             bool
	}{
		{"agent.sh", "/usr/bin/dash", "/bin/sh\x00./agent.sh\x00-v\x00", true},
		{"agent.sh", "/usr/bin/bash", "/bin/bash\x00-e\x00/opt/agent.sh\x00", true},
		{"agent.sh", "/bin/busybox", "/bin/sh\x00/opt/agent.sh\x00", true},
		{"my-long-agent-n", "/usr/bin/bash", "/bin/bash\x00./my-long-agent-name.sh\x00", true},
		{"bash", "/usr/bin/bash", "-bash\x00", false},
		{"rbash", "/usr/bin/bash", "rbash\x00", false},
		{"ash", "/bin/busybox", "ash\x00-c\x00mason session start\x00", false},
		{"zsh5", "/usr/bin/zsh5", "/usr/bin/zsh5\x00", false},
		{"agent.py", "/usr/bin/python3.12", "/usr/bin/python3\x00./agent.py\x00", false},
		{"agent.sh", "/usr/bin/dash", "", false},
	} {
		files := map[string]string{"42/stat": "42 (" + tc.name + ")" + statTail}
		if tc.cmdline != "" {
			files["42/cmdline"] = tc.cmdline
		}
		fakeProc(t, files)
		if err := os.Symlink(tc.exe, filepath.Join(proc, "42", "exe")); err != nil {
			t.Fatal(err)
		}
		if p, err := Look(42); err != nil || p == nil || p.Script != tc.script {
			t.Errorf("%+v: %+v %v", tc, p, err)
		}
	}
}

// The files of two pid namespaces, or two computers, are apart.
func TestComputer(t *testing.T) {
	at := func(boot, ns string) string {
		t.Helper()
		fakeProc(t, map[string]string{"sys/kernel/random/boot_id": boot + "\n", "self/ns/x": ""})
		if err := os.Symlink(ns, filepath.Join(proc, "self/ns/pid")); err != nil {
			t.Fatal(err)
		}
		id, err := computer()
		if err != nil {
			t.Fatal(err)
		}
		return id
	}
	a := at("boot-1", "pid:[1]")
	if a != at("boot-1", "pid:[1]") || a == at("boot-1", "pid:[2]") || a == at("boot-2", "pid:[1]") {
		t.Errorf("%q", a)
	}
	fakeProc(t, map[string]string{"sys/kernel/random/boot_id": "b"})
	if _, err := computer(); err == nil {
		t.Error("no namespace")
	}
	fakeProc(t, map[string]string{"sys/kernel/random/boot_id": "\n", "self/ns/x": ""})
	if err := os.Symlink("pid:[1]", filepath.Join(proc, "self/ns/pid")); err != nil {
		t.Fatal(err)
	}
	if id, err := computer(); err == nil {
		t.Errorf("an empty boot id names every computer: %q", id)
	}
	fakeProc(t, nil)
	if _, err := computer(); err == nil {
		t.Error("no boot id")
	}
	if d := Dir(); d != "" {
		t.Errorf("a directory for an unknown computer: %q", d)
	}
}
