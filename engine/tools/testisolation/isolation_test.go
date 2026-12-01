package testisolation

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// engineAllow is every site in the engine's tests that the rules flag and
// that must stay, keyed by "file.go:FunctionName", each with its reason.
var engineAllow = map[string]string{
	"pkg/cli/daemon_e2e_test.go:TestE2E_TargetHub":                     "--target-hub=127.0.0.1:1 is the unreachable hub: port 1 is never served, so the dial is refused",
	"pkg/cli/remote_target_test.go:TestRemoteParsePerApp":              "maestro-d lease --target-hub=127.0.0.1:1 is the unreachable hub: port 1 is never served, so the dial is refused",
	"pkg/cli/hubcmd/hub_test.go:TestHubService_InstallPlistAndSecrets": "--listen :7433 and --web-port 9876 are parsed into a LaunchAgent plist under a fake launchd; nothing binds",
	"pkg/cli/hubcmd/hub_test.go:TestServiceLabel_PerHomeAndDaemon":     "reads the home path only to derive the default service label; nothing is read or written there",
	"pkg/cli/hubcmd/lifecycle_test.go:TestHubStart_Helpers":            "--listen :1 is redactArgs input; nothing binds",
	"pkg/cli/hubcmd/start_test.go:TestHubDefaultWebPortOccupied":       "tests the default dashboard port itself, and skips when the port is held",
	"pkg/cli/split_e2e_test.go:TestE2E_ServeLoopbackOnly":              "start --http :7433 is refused with USAGE before any bind",
	"pkg/cli/split_e2e_test.go:TestE2E_HubAlias":                       "the legacy hub start --listen :7433 is refused with USAGE before any bind",
	"pkg/cli/target_test.go:TestTargetHub_OptionalValue":               "parses --target-hub values only; nothing dials",
	"pkg/cli/test_remote_test.go:TestTargetHubTestArguments":           "rewrites --target-hub arguments only; nothing dials",
	"pkg/mason/target_test.go:TestMasonTargetRefusals":                 "mason refuses --target-hub localhost:7433 as an unknown flag before any dial",
}

func TestEngineTestsAreIsolated(t *testing.T) {
	// One pass over the engine feeds both checks: a site off the allow-list
	// fails, and so does an allow-list entry that no longer matches a site.
	used := map[string]bool{}
	for _, f := range Check(filepath.Join("..", ".."), nil) {
		if _, ok := engineAllow[f.Key()]; !ok {
			t.Errorf("%s", f)
		}
		used[f.Key()] = true
	}
	for k := range engineAllow {
		if !used[k] {
			t.Errorf("allow-list entry %s matches no site: remove it", k)
		}
	}
}

// module writes a scratch module holding files (slash paths to contents)
// and returns its root.
func module(t *testing.T, files map[string]string) string {
	t.Helper()
	t.Setenv("GOWORK", "off")
	t.Setenv("GOFLAGS", "")
	root := t.TempDir()
	if _, ok := files["go.mod"]; !ok {
		files["go.mod"] = "module example.com/m\n\ngo 1.24\n"
	}
	for name, body := range files {
		p := filepath.Join(root, filepath.FromSlash(name))
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	return root
}

// snippet checks one test file in package p and returns its findings.
func snippet(t *testing.T, body string) []Finding {
	t.Helper()
	src := "package p\n\nimport (\n\t\"context\"\n\t\"crypto/tls\"\n\t\"net\"\n\t\"net/http\"\n\t\"os\"\n\t\"os/exec\"\n\t\"testing\"\n)\n\n" +
		"var _ = []any{context.Background, tls.Dial, net.Listen, http.Get, os.Getenv, exec.Command, testing.Main}\n\n" + body
	return Check(module(t, map[string]string{"p/x_test.go": src}), nil)
}

func TestRules_FlagAndPassTheirIsolatedTwin(t *testing.T) {
	cases := []struct {
		name, body string
		want       []string // substrings, one per expected finding, in order
	}{
		{"home dir", `func TestA(t *testing.T) { os.UserHomeDir() }`, []string{"TestA: os.UserHomeDir"}},
		{"home env", `func TestA(t *testing.T) { os.Getenv("HOME"); os.LookupEnv("USERPROFILE"); os.Getenv("PATH") }`,
			[]string{`os.Getenv("HOME")`, `os.LookupEnv("USERPROFILE")`}},
		{"home after t.Setenv", `func TestA(t *testing.T) { t.Setenv("HOME", t.TempDir()); os.UserHomeDir(); os.Getenv("HOME") }`, nil},
		{"home before t.Setenv", `func TestA(t *testing.T) { os.UserHomeDir(); t.Setenv("HOME", t.TempDir()) }`, []string{"os.UserHomeDir"}},
		{"os.Setenv does not isolate", `func TestA(t *testing.T) { os.Setenv("HOME", "/x"); os.UserHomeDir() }`, []string{"os.UserHomeDir"}},
		{"USERPROFILE does not isolate", `func TestA(t *testing.T) { t.Setenv("USERPROFILE", t.TempDir()); os.UserHomeDir() }`, []string{"os.UserHomeDir"}},
		{"a subtest's t.Setenv ends with it", `func TestA(t *testing.T) { t.Run("s", func(t *testing.T) { t.Setenv("HOME", t.TempDir()); os.UserHomeDir() }); os.Getenv("HOME") }`,
			[]string{`os.Getenv("HOME")`}},
		{"t.Setenv holds in a subtest", `func TestA(t *testing.T) { t.Setenv("HOME", t.TempDir()); t.Run("s", func(t *testing.T) { os.UserHomeDir() }) }`, nil},
		{"fixed listen", `func TestA(t *testing.T) { net.Listen("tcp", ":7433"); net.ListenPacket("udp", "127.0.0.1:9400") }`,
			[]string{`net.Listen on the fixed address ":7433"`, `net.ListenPacket on the fixed address "127.0.0.1:9400"`}},
		{"port 0 listen", `func TestA(t *testing.T) { net.Listen("tcp", "127.0.0.1:0"); net.Dial("tcp", addr()) }; func addr() string { return "" }`, nil},
		{"fixed dial and get", `func TestA(t *testing.T) { net.DialTimeout("tcp", "localhost:7433", 0); tls.Dial("tcp", "h:443", nil); http.Get("http://127.0.0.1:9400/x"); http.Post("https://h", "", nil) }`,
			[]string{"net.DialTimeout", "tls.Dial", "http.Get"}},
		{"named port", `func TestA(t *testing.T) { tls.Dial("tcp", "localhost:https", nil); net.Dial("tcp", "::1") }`, nil},
		{"flag pair", `func TestA(t *testing.T) { exec.Command("d", "--http", ":7433"); _ = []string{"--web-port", "9400"} }`,
			[]string{`--http on the fixed address ":7433"`, `--web-port on the fixed address "9400"`}},
		{"flag pair port 0", `func TestA(t *testing.T) { exec.Command("d", "--listen", "127.0.0.1:0", "--http", "127.0.0.1:0", "--http") }`, nil},
		{"flag literal", `func TestA(t *testing.T) { _ = []string{"--http=:7433", "--target-hub=https://h:9", "-listen=h:1"} }`,
			[]string{`--http on the fixed address ":7433"`, `--target-hub on the fixed address "https://h:9"`, `--listen on the fixed address "h:1"`}},
		{"flag literal port 0 or built", `func TestA(t *testing.T) { a := "x"; _ = []string{"--http=127.0.0.1:0", "--target-hub=" + a, "--target-hub=::1", "--target-hub=h", "--name", "9400", "http", ":7433", "--http", a} }`, nil},
		{"launchctl", `func TestA(t *testing.T) { exec.Command("launchctl", "list"); exec.CommandContext(context.Background(), "/bin/launchctl", "print") }`,
			[]string{"runs launchctl", "runs launchctl"}},
		{"fake launchctl", `func TestA(t *testing.T) { fake := t.TempDir() + "/launchctl"; exec.Command(fake); exec.CommandContext(context.Background(), fake); exec.CommandContext(context.Background()) }`, nil},
		{"method and value names", `type s struct{}; type g[T any] struct{}
func (s) A() { os.UserHomeDir() }
func (*s) B() { os.UserHomeDir() }
func (*g[T]) C() { os.UserHomeDir() }
var v = func() string { h, _ := os.UserHomeDir(); return h }()`,
			[]string{"s.A:", "(*s).B:", "(*g).C:", "v:"}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := snippet(t, tc.body)
			if len(got) != len(tc.want) {
				t.Fatalf("got %d findings, want %d: %v", len(got), len(tc.want), got)
			}
			for i, f := range got {
				if !strings.Contains(f.String(), tc.want[i]) || f.File != "p/x_test.go" || f.Line == 0 {
					t.Errorf("finding %d = %s, want %q in p/x_test.go", i, f, tc.want[i])
				}
			}
		})
	}
}

// daemonModule is rule 5's scratch module: pkg/c's test imports only pkg/b,
// which imports pkg/daemon.
func daemonModule(t *testing.T, cTestMain string) string {
	t.Helper()
	return module(t, map[string]string{
		"internal/testhome/testhome.go": "package testhome\n\nimport \"testing\"\n\nfunc Main(m *testing.M) {}\n",
		"pkg/daemon/daemon.go":          "package daemon\n\nfunc Home() string { return \"\" }\n",
		"pkg/b/b.go":                    "package b\n\nimport \"example.com/m/pkg/daemon\"\n\nfunc B() string { return daemon.Home() }\n",
		"pkg/c/c.go":                    "package c\n",
		"pkg/c/c_test.go":               "package c\n\nimport (\n\t\"testing\"\n\n\t\"example.com/m/pkg/b\"\n)\n\nfunc TestC(t *testing.T) { _ = b.B() }\n",
		"pkg/c/main_test.go":            cTestMain,
		"pkg/d/d_test.go":               "package d\n\nimport \"testing\"\n\nfunc TestD(t *testing.T) {}\n",
	})
}

func TestRule5_NamesAPackageThatReachesDaemonThroughAnother(t *testing.T) {
	for _, tc := range []struct {
		name, main string
		flagged    bool
	}{
		{"no TestMain", "package c\n", true},
		{"TestMain without testhome", "package c\n\nimport \"testing\"\n\nfunc TestMain(m *testing.M) { m.Run() }\n", true},
		{"testhome imported but not called", "package c\n\nimport (\n\t\"testing\"\n\n\t\"example.com/m/internal/testhome\"\n)\n\nvar _ = testhome.Main\n\nfunc TestMain(m *testing.M) { m.Run() }\n", true},
		{"testhome.Main", "package c\n\nimport (\n\t\"testing\"\n\n\t\"example.com/m/internal/testhome\"\n)\n\nfunc TestMain(m *testing.M) { testhome.Main(m) }\n", false},
		{"aliased", "package c\n\nimport (\n\t\"testing\"\n\n\th \"example.com/m/internal/testhome\"\n)\n\nfunc TestMain(m *testing.M) { h.Main(m) }\n", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got := Check(daemonModule(t, tc.main), nil)
			if tc.flagged {
				if len(got) != 1 || got[0].File != "pkg/c" || got[0].Func != "TestMain" || got[0].Line != 0 || !strings.Contains(got[0].String(), "example.com/m/pkg/c:") {
					t.Fatalf("want pkg/c named, got %v", got)
				}
				return
			}
			if len(got) != 0 {
				t.Fatalf("want none, got %v", got)
			}
		})
	}
}

func TestRule5_DaemonItself(t *testing.T) {
	root := module(t, map[string]string{
		"pkg/daemon/daemon.go":      "package daemon\n",
		"pkg/daemon/daemon_test.go": "package daemon\n\nimport \"testing\"\n\nfunc TestX(t *testing.T) {}\n",
	})
	if got := Check(root, nil); len(got) != 1 || got[0].File != "pkg/daemon" {
		t.Fatalf("want pkg/daemon named, got %v", got)
	}
}

func TestAllow_SuppressesOnlyItsOwnFunction(t *testing.T) {
	root := module(t, map[string]string{"p/x_test.go": "package p\n\nimport \"os\"\n\nfunc A() { os.UserHomeDir() }\n\nfunc B() { os.UserHomeDir() }\n"})
	got := Check(root, map[string]string{"p/x_test.go:A": "reason"})
	if len(got) != 1 || got[0].Func != "B" {
		t.Fatalf("got %v", got)
	}
}

func TestCheck_Errors(t *testing.T) {
	t.Run("unparsable file", func(t *testing.T) {
		root := module(t, map[string]string{
			"p/x_test.go":          "package p\n\nfunc (\n",
			"p/testdata/y_test.go": "not go",
			"p/.hidden/z_test.go":  "not go",
			"p/x.go":               "not go either, and not a test file",
		})
		got := Check(root, nil)
		if len(got) != 1 || got[0].File != "p/x_test.go" || !strings.Contains(got[0].Msg, "does not parse") {
			t.Fatalf("got %v", got)
		}
	})
	t.Run("no go.mod", func(t *testing.T) {
		got := Check(t.TempDir(), nil)
		if len(got) != 1 || got[0].File != "go.mod" {
			t.Fatalf("got %v", got)
		}
	})
	t.Run("no module line", func(t *testing.T) {
		got := Check(module(t, map[string]string{"go.mod": "go 1.24\n"}), nil)
		if len(got) != 1 || !strings.Contains(got[0].Msg, "no module line") {
			t.Fatalf("got %v", got)
		}
	})
	t.Run("go list fails", func(t *testing.T) {
		old := listTests
		t.Cleanup(func() { listTests = old })
		listTests = func(string) ([]byte, error) { return nil, errors.New("list broke") }
		got := Check(module(t, map[string]string{}), nil)
		if len(got) != 1 || !strings.Contains(got[0].Msg, "list broke") {
			t.Fatalf("got %v", got)
		}
	})
	t.Run("go missing", func(t *testing.T) {
		root := module(t, map[string]string{})
		t.Setenv("PATH", t.TempDir())
		got := Check(root, nil)
		if len(got) != 1 || !strings.Contains(got[0].Msg, "go list") {
			t.Fatalf("got %v", got)
		}
	})
	t.Run("unreadable directory", func(t *testing.T) {
		root := module(t, map[string]string{"p/x_test.go": "package p\n"})
		locked := filepath.Join(root, "p")
		if err := os.Chmod(locked, 0); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { os.Chmod(locked, 0o755) })
		if os.Geteuid() == 0 {
			t.Skip("root reads any directory")
		}
		got := Check(root, nil)
		if len(got) == 0 || got[0].File != "." {
			t.Fatalf("got %v", got)
		}
	})
}
